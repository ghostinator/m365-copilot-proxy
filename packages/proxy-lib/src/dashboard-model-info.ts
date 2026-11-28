const rangeOptions = [
  ["Minutes", [5, 10, 15, 30, 45], "m"],
  ["Hours", Array.from({ length: 99 }, (_, index) => index + 1), "h"],
  ["Days", Array.from({ length: 99 }, (_, index) => index + 1), "d"],
] as const;

export const modelInfoHtml = `<section><h2>Model usage</h2><label id="model-account-label" hidden>Serving account<select id="model-account"></select></label>
<label>Usage window <select id="model-usage-range">${rangeOptions.map(([label, values, unit]) =>
  `<optgroup label="${label}">${values.map(value => `<option value="${value}${unit}"${value === 24 && unit === "h" ? " selected" : ""}>Last ${value} ${label.toLowerCase().replace(/s$/, value === 1 ? "" : "s")}</option>`).join("")}</optgroup>`).join("")}
<option value="archive">Archive, older than 99 days</option><option value="all">All time</option></select></label>
<button id="refresh-model-usage" type="button">Refresh usage</button>
<p id="model-usage-status" role="status"></p>
<div class="request-box"><table><thead><tr><th>Requested model</th><th>Requests</th><th>Upstream attempts</th><th>Failed</th><th>Cancelled</th><th>Fallbacks</th><th>Check attempts</th><th>Last seen</th></tr></thead><tbody id="model-usage-rows"></tbody></table></div>
</section><section><h2>Model info</h2>
<label>Model <select id="model-info-selection"></select></label>
<button id="get-model-info" type="button">Get model info</button>
<p id="model-info-status" role="status"></p><dl id="model-info-details"></dl>
</section><section><h2>Model route configuration</h2>
<p>Edit <code>model-routes.json</code> on the proxy host. To preview and load route changes, unlock Operator access in <a href="#settings">Settings</a>. If you use read-only access by IP, connect your API key under Settings → Connection first.</p>
<fieldset id="model-route-controls" disabled><legend>Manage verified routes</legend>
<button id="model-routes-preview" type="button">Preview route changes</button>
<button id="model-routes-reload" type="button" disabled>Reload model routes</button></fieldset>
<p id="model-route-status" role="status"></p><ul id="model-route-changes" hidden></ul>
</section>`;

export const modelInfoScript = String.raw`
let modelInfoLoad = 0, modelInfoLoading = false;
let modelRouteRevision = null, modelRoutesBusy = false;
function modelRouteAccess(unlocked) {
  el('model-route-controls').disabled = !unlocked;
  if (unlocked) return;
  modelRouteRevision = null;
  modelRoutesBusy = false;
  el('model-routes-preview').disabled = false;
  el('model-routes-reload').disabled = true;
  el('model-route-status').textContent = '';
  el('model-route-changes').hidden = true;
  el('model-route-changes').replaceChildren();
}
async function changeModelRoutes(reload) {
  const controls = el('model-route-controls');
  if (controls.disabled || modelRoutesBusy || (reload && !modelRouteRevision)) return;
  const generation = operatorLoginGeneration;
  const preview = el('model-routes-preview'), apply = el('model-routes-reload');
  const status = el('model-route-status'), list = el('model-route-changes');
  const revision = modelRouteRevision;
  modelRouteRevision = null;
  modelRoutesBusy = true;
  preview.disabled = apply.disabled = true;
  status.textContent = 'Reading model-routes.json…';
  list.hidden = true;
  list.replaceChildren();
  try {
    const result = await operatorCommand(reload ? {action:'model-routes-reload',revision} : {action:'model-routes-preview'});
    if (generation !== operatorLoginGeneration || controls.disabled) return;
    const rows = [['Added',result.added],['Changed',result.changed],['Removed',result.removed]]
      .filter(([, ids]) => ids.length).map(([label, ids]) => {
        const row = document.createElement('li');
        row.textContent = label+': '+ids.join(', ');
        return row;
      });
    list.replaceChildren(...rows);
    list.hidden = !rows.length;
    if (reload) {
      status.textContent = 'Model routes reloaded.';
      if (result.removed.includes(el('activity-model').value)) el('activity-model').value = '';
      void loadModelInfo();
      void refresh();
    } else if (rows.length) {
      modelRouteRevision = result.revision;
      status.textContent = 'Review these changes before reloading.';
    } else status.textContent = result.missing ? 'No model-routes.json on the proxy host. Built-in routes are available.' : 'The live registry already matches the route file.';
  } catch (error) {
    if (generation === operatorLoginGeneration && !controls.disabled) status.textContent = error.message;
  } finally {
    if (generation === operatorLoginGeneration) {
      modelRoutesBusy = false;
      preview.disabled = false;
      apply.disabled = !modelRouteRevision;
    }
  }
}
el('model-routes-preview').addEventListener('click', () => changeModelRoutes(false));
el('model-routes-reload').addEventListener('click', () => changeModelRoutes(true));
function clearModelInfo() {
  modelInfoLoad++;
  modelInfoLoading = false;
  for (const id of ['model-usage-rows','model-info-details','model-info-selection']) el(id).replaceChildren();
  for (const id of ['model-usage-status','model-info-status']) el(id).textContent = '';
  for (const id of ['refresh-model-usage','get-model-info']) el(id).disabled = false;
}
function renderModelInfoOptions(ids) {
  const select = el('model-info-selection');
  if (select.options.length === ids.length && ids.every((id, i) => select.options[i].value === id)) return;
  const selected = select.value;
  select.replaceChildren(...ids.map(id => new Option(id, id)));
  if (ids.includes(selected)) select.value = selected;
}
function showModelUsage(usage) {
  const rows = usage.models.map(model => {
    const row = document.createElement('tr');
    for (const value of [model.model,model.requests,model.attempts,model.failed,model.cancelled,model.fallbacks,model.checkAttempts,new Date(model.lastSeen).toLocaleString()]) {
      row.insertCell().textContent = value;
    }
    return row;
  });
  el('model-usage-rows').replaceChildren(...rows);
  el('model-usage-status').textContent = (rows.length ? rows.length+' models with saved activity' : 'No saved model activity in this window') +
    (usage.pendingSave || usage.lostRecords ? ' · History is incomplete.' : '');
}
function showModelInfo(model) {
  if (!model) return;
  const fields = [['Model', model.id], ['Copilot tone', model.tone], ['Scenario', model.scenario], ['License type', model.licenseType],
    ['Proxy context limit', model.contextWindow.toLocaleString()], ['Proxy output limit', model.maxTokens.toLocaleString()],
    ['Tool agent on tool requests', model.toolAgent ? 'Enabled' : 'Disabled'], ['Quota budget', model.budget || 'None configured']];
  if (model.budget) {
    if(model.exhausted)fields.push(['Allowance exhausted',model.exhaustedUntil===null?'Reset time unknown':new Date(model.exhaustedUntil).toLocaleString()]);
    fields.push(['Daily remaining', model.allowance?.daily ?? 'Unknown'], ['Weekly remaining', model.allowance?.weekly ?? 'Unknown']);
    if (model.allowance) fields.push(['Quota last observed', new Date(model.allowance.at).toLocaleString()]);
    for (const window of ['daily', 'weekly']) {
      const increase = model.allowanceIncreases?.[window];
      if (increase) fields.push(['Last '+window+' allowance increase', increase.from+' → '+increase.to+' between '+new Date(increase.fromAt).toLocaleString()+' and '+new Date(increase.toAt).toLocaleString()]);
    }
  }
  el('model-info-details').replaceChildren(...fields.flatMap(([name, value]) => {
    const term = document.createElement('dt'), detail = document.createElement('dd');
    term.textContent = name;
    detail.textContent = value;
    return [term, detail];
  }));
}
async function loadModelInfo(showDetails = false, background = false) {
  if (background && modelInfoLoading) return;
  modelInfoLoading = true;
  const id = ++modelInfoLoad;
  const range = el('model-usage-range').value;
  const status = el(showDetails ? 'model-info-status' : 'model-usage-status');
  if (!background) {
    if (!showDetails) el('model-info-status').textContent = '';
    for (const button of ['refresh-model-usage','get-model-info']) el(button).disabled = true;
    status.textContent = 'Loading…';
  }
  try {
    const response = await fetch('/v1/proxy/model-info?' + new URLSearchParams({range,...(!el('model-account-label').hidden&&el('model-account').value?{account:el('model-account').value}:{})}), {
      headers: dashboardReadHeaders(), cache: 'no-store', signal: AbortSignal.timeout(8000)
    });
    if (response.status===403&&dashboardGateway&&operatorToken){lockOperator('Operator access expired. Sign in again.');return}
    if (!response.ok) throw Error('Model information unavailable (HTTP '+response.status+').');
    const result = await response.json();
    if (id !== modelInfoLoad) return;
    renderModelInfoOptions(result.catalog.map(model => model.id));
    showModelUsage(result.usage);
    if (showDetails || (background && el('model-info-details').childElementCount)) {
      showModelInfo(result.catalog.find(model => model.id === el('model-info-selection').value));
      el('model-info-status').textContent = '';
    }
  } catch (error) {
    if (id === modelInfoLoad) status.textContent = error.message;
  } finally {
    if (id === modelInfoLoad) {
      modelInfoLoading = false;
      for (const button of ['refresh-model-usage','get-model-info']) el(button).disabled = false;
    }
  }
}
el('refresh-model-usage').addEventListener('click', () => loadModelInfo());
el('get-model-info').addEventListener('click', () => loadModelInfo(true));
el('model-account').addEventListener('change',()=>{el('model-info-details').replaceChildren();void loadModelInfo(true)});
el('model-usage-range').addEventListener('change', () => loadModelInfo());
el('model-info-selection').addEventListener('change', () => el('model-info-details').replaceChildren());
`;
