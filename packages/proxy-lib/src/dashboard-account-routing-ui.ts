export const accountRoutingHtml = '<details id="account-routing" hidden><summary>Advanced routing rules</summary>' +
  '<button id="routing-refresh" type="button">Load account routing</button>' +
  '<fieldset id="routing-editor" disabled><legend>Routing settings</legend>' +
  '<label>Account<select id="routing-account"></select></label><label>Local label<input id="routing-label" maxlength="100"></label>' +
  '<label><input type="checkbox" id="routing-enabled">Enabled</label><p id="routing-readiness"></p>' +
  '<label>Edit routing for<select id="routing-kind"><option value="keys">Application key</option><option value="models">Model</option><option value="default">Gateway default</option></select></label>' +
  '<label id="routing-rule-label">Select rule<select id="routing-rule"></select></label>' +
  '<fieldset id="routing-model-options"><legend>Allowed models</legend><div id="routing-models"></div>' +
  '<label>Default model<select id="routing-default-model"></select></label></fieldset>' +
  '<label id="routing-strategy-label" hidden>How new chats are assigned<select id="routing-strategy"><option value="priority">Primary + backup</option><option value="rotate">Round robin · keep chats together</option></select></label>' +
  '<label>Account routing<select id="routing-mode"><option value="deny">Deny</option><option value="ordered">Ordered accounts</option><option value="default">Use gateway default</option></select></label>' +
  '<label>Account order<select id="routing-order" size="4"></select></label>' +
  '<button type="button" id="routing-up">Move up</button><button type="button" id="routing-down">Move down</button><button type="button" id="routing-remove">Remove</button>' +
  '<label>Eligible account<select id="routing-add-choice"></select></label><button type="button" id="routing-add">Add to account order</button></fieldset>' +
  '<button type="button" id="routing-preview" disabled>Preview changes</button><button type="button" id="routing-apply" disabled>Apply preview</button>' +
  '<pre id="routing-diff" hidden></pre><p id="routing-status" role="status"></p></details>';

export const accountRoutingScript = String.raw`
let routingState=null,routingDraft=null,routingPreview=null;
function dashboardReadHeaders(){return {...(key?{Authorization:'Bearer '+key}:{}),...(operatorToken?{'X-M365-Operator':operatorToken}:{})}}
function clearRoutingPreview(){routingPreview=null;el('routing-diff').hidden=true;el('routing-diff').textContent='';el('routing-apply').disabled=true}
function accountRoutingAccess(enabled){
  routingState=routingDraft=null;clearRoutingPreview();el('account-routing').hidden=!enabled;el('routing-editor').disabled=true;
  el('routing-preview').disabled=true;el('routing-label').value='';el('routing-enabled').checked=false;el('routing-readiness').textContent='';
  el('routing-strategy-label').hidden=true;el('routing-strategy').value='priority';
  el('routing-status').textContent='';for(const id of ['routing-rule','routing-models','routing-default-model','routing-account','routing-order','routing-add-choice','model-account'])el(id).replaceChildren();
  el('model-account-label').hidden=true;
}
function routingOptions(id,choices,value){const target=el(id);target.replaceChildren(...choices.map(([value,label])=>new Option(label,value)));if(value!==undefined)target.value=value}
function routingLabel(id){return routingDraft.accounts.find(account=>account.id===id)?.label||routingState.accounts.find(account=>account.id===id)?.label||id}
function routingAccountEditor(){
  const id=el('routing-account').value, saved=routingState?.accounts.find(account=>account.id===id);
  const account=routingDraft?.accounts.find(account=>account.id===id)||saved;
  el('routing-label').value=account?.label||'';el('routing-label').disabled=!account;el('routing-enabled').checked=!!account?.enabled;el('routing-enabled').disabled=!account;
  el('routing-readiness').textContent=saved?.state.replaceAll('-',' ')||'';
}
function routingChangeAccount(){
  const id=el('routing-account').value;if(!id)return;
  const next={id,label:el('routing-label').value,enabled:el('routing-enabled').checked}, index=routingDraft.accounts.findIndex(account=>account.id===id);
  if(index<0)routingDraft.accounts.push(next);else routingDraft.accounts[index]=next;
  clearRoutingPreview();
  routingOptions('routing-account',routingState.accounts.map(account=>[account.id,routingLabel(account.id)]),id);
  routingRuleEditor(false);
}
function routingRule(kind,id){
  if(kind==='default')return {accounts:routingDraft.defaultAccountOrder};
  return routingDraft[kind].find(rule=>(rule.keyId||rule.modelId)===id);
}
function routingRuleEditor(resetSelect=true){
  const kind=el('routing-kind').value;
  const choices=kind==='keys'?routingState.keys.map(key=>[key.id,key.label]):kind==='models'?routingState.models.map(model=>[model,model]):[];
  if(resetSelect)routingOptions('routing-rule',choices);
  el('routing-rule-label').hidden=kind==='default';
  const id=el('routing-rule').value,rule=routingRule(kind,id),accounts=Array.isArray(rule?.accounts)?rule.accounts:[];
  el('routing-mode').replaceChildren(new Option('Deny','deny'),new Option('Ordered accounts','ordered'),...(kind==='keys'?[new Option('Use gateway default','default')]:[]));
  el('routing-mode').value=Array.isArray(rule?.accounts)?'ordered':rule?.accounts||'deny';
  el('routing-model-options').hidden=kind!=='keys';
  el('routing-strategy-label').hidden=kind!=='keys';
  el('routing-strategy').disabled=!id;el('routing-strategy').value=rule?.strategy||'priority';
  const models=kind==='keys'&&Array.isArray(rule?.models)?rule.models:[];
  el('routing-models').replaceChildren(...(kind==='keys'&&id?routingState.models.map(model=>{
    const label=document.createElement('label'),input=document.createElement('input');input.type='checkbox';input.value=model;input.checked=models.includes(model);
    input.addEventListener('change',()=>storeRoutingRule([...el('routing-order').options].map(option=>option.value)));label.append(input,' '+model);return label;
  }):[]));
  routingOptions('routing-default-model',[['','Use proxy default'],...models.map(model=>[model,model])],rule?.defaultModel||'');
  renderRoutingOrder(accounts);
}
function renderRoutingOrder(accounts,index=0){
  const explicit=el('routing-mode').value==='ordered';
  routingOptions('routing-order',accounts.map(id=>[id,routingLabel(id)]));el('routing-order').selectedIndex=accounts.length?index:-1;
  routingOptions('routing-add-choice',routingDraft.accounts.filter(account=>!accounts.includes(account.id)).map(account=>[account.id,account.label]));
  for(const id of ['routing-up','routing-down','routing-remove','routing-order'])el(id).disabled=!explicit||!accounts.length;
  for(const id of ['routing-add','routing-add-choice'])el(id).disabled=!explicit||!el('routing-add-choice').options.length;
}
function storeRoutingRule(order){
  const kind=el('routing-kind').value,id=el('routing-rule').value;
  if(kind!=='default'&&!id)return;
  const mode=el('routing-mode').value,accounts=mode==='ordered'?order:mode;
  if(kind==='default')routingDraft.defaultAccountOrder=accounts;
  else {
    const index=routingDraft[kind].findIndex(rule=>(rule.keyId||rule.modelId)===id);
    const rule=kind==='keys'?{keyId:id,accounts}:{modelId:id,accounts};
    if(kind==='keys'){
      const models=[...el('routing-models').querySelectorAll('input:checked')].map(input=>input.value);
      const defaultModel=el('routing-default-model').value, strategy=el('routing-strategy').value;
      if(strategy==='rotate'||routingDraft.keys[index]?.strategy==='priority')rule.strategy=strategy;
      rule.models=models.length?models:'deny';if(models.includes(defaultModel))rule.defaultModel=defaultModel;
      routingOptions('routing-default-model',[['','Use proxy default'],...models.map(model=>[model,model])],rule.defaultModel||'');
    }
    if(index<0)routingDraft[kind].push(rule);else routingDraft[kind][index]=rule;
  }
  clearRoutingPreview();
}
function changeRoutingOrder(action){
  const select=el('routing-order'),order=[...select.options].map(option=>option.value),index=select.selectedIndex;
  let next=index;
  if(action==='add'&&el('routing-add-choice').value){order.push(el('routing-add-choice').value);next=order.length-1}
  else if(action==='remove'&&index>=0){order.splice(index,1);next=Math.min(index,order.length-1)}
  else if(index>=0){next=index+(action==='up'?-1:1);if(next<0||next>=order.length)return;[order[index],order[next]]=[order[next],order[index]]}
  storeRoutingRule(order);renderRoutingOrder(order,next);
}
async function loadAccountRouting(){
  const generation=operatorLoginGeneration;
  try {
    const result=await operatorCommand({action:'account-routing-status'});
    if(generation!==operatorLoginGeneration)return;
    accountRoutingAccess(result.enabled);if(!result.enabled)return;
    dashboardGateway=true;el('legacy-application-profiles').hidden=true;el('profile-controls').disabled=true;
    routingState=result;routingDraft=structuredClone(result.policy);
    renderEnrollmentRouting(result);
    if(typeof renderAccountHandoff==='function')renderAccountHandoff(result);
    el('key-allow-keyless').disabled=true;el('key-require').disabled=true;
    routingOptions('routing-account',result.accounts.map(account=>[account.id,account.label]));routingAccountEditor();
    routingRuleEditor();el('routing-editor').disabled=false;el('routing-preview').disabled=false;
    routingOptions('model-account',[['','All account activity'],['~legacy','Legacy / unassigned'],...result.accounts.map(account=>[account.id,account.label])]);
    el('model-account-label').hidden=false;
    el('routing-status').textContent='Routing revision '+result.revision+(result.accounts.length?'':'. Enroll an account to get started.');
  }catch(error){if(generation===operatorLoginGeneration)el('routing-status').textContent=error.message}
}
async function previewOrApplyRouting(apply=false){
  if(!routingState||apply&&!routingPreview)return;
  const generation=operatorLoginGeneration, state=routingState;
  const body=apply?{action:'account-routing-apply',...routingPreview}:{action:'account-routing-preview',revision:state.revision,policy:routingDraft};
  el('routing-editor').disabled=true;el('routing-preview').disabled=true;el('routing-apply').disabled=true;
  try {
    const result=await operatorCommand(body);if(generation!==operatorLoginGeneration||state!==routingState)return;
    if(apply){await loadAccountRouting();if(generation===operatorLoginGeneration){el('routing-status').textContent='Applied routing revision '+result.revision;refreshHistory(false)}return}
    routingPreview=result;const changes=[];
    for(const section of ['accounts','keys','models'])for(const row of result.policy[section]){
      const id=row.id||row.keyId||row.modelId;if(!state.policy[section].some(old=>(old.id||old.keyId||old.modelId)===id&&JSON.stringify(old)===JSON.stringify(row))){
        if(section==='accounts')changes.push(row.label+' · '+(row.enabled?'enabled':'disabled'));
        if(section==='keys')changes.push((state.keys.find(key=>key.id===id)?.label||id)+' · models '+row.models+' · accounts '+(Array.isArray(row.accounts)?row.accounts.map(routingLabel).join(' → '):row.accounts)+' · default '+(row.defaultModel||'proxy default')+' · '+(row.strategy==='rotate'?'Round robin · keep chats together':'Primary + backup'));
        if(section==='models')changes.push(row.modelId+' · accounts '+(Array.isArray(row.accounts)?row.accounts.map(routingLabel).join(' → '):row.accounts));
      }
    }
    if(JSON.stringify(state.policy.defaultAccountOrder)!==JSON.stringify(result.policy.defaultAccountOrder))changes.push('Gateway account order · '+(Array.isArray(result.policy.defaultAccountOrder)?result.policy.defaultAccountOrder.map(routingLabel).join(' → '):result.policy.defaultAccountOrder));
    el('routing-diff').textContent=changes.join('\n')||'No policy settings changed.';
    el('routing-diff').hidden=false;el('routing-status').textContent='Preview ready for revision '+result.revision;
  }catch(error){if(generation===operatorLoginGeneration&&state===routingState){clearRoutingPreview();el('routing-status').textContent=error.message}}
  finally{if(generation===operatorLoginGeneration&&state===routingState){el('routing-editor').disabled=false;el('routing-preview').disabled=false;el('routing-apply').disabled=!routingPreview}}
}
el('routing-refresh').addEventListener('click',loadAccountRouting);
el('routing-account').addEventListener('change',routingAccountEditor);
for(const id of ['routing-enabled','routing-label'])el(id).addEventListener('change',routingChangeAccount);
el('routing-kind').addEventListener('change',()=>routingRuleEditor());
el('routing-rule').addEventListener('change',()=>routingRuleEditor(false));
for(const id of ['routing-mode','routing-default-model','routing-strategy'])el(id).addEventListener('change',()=>{const order=[...el('routing-order').options].map(option=>option.value);storeRoutingRule(order);renderRoutingOrder(order);if(id==='routing-strategy')void previewOrApplyRouting()});
for(const action of ['up','down','add','remove'])el('routing-'+action).addEventListener('click',()=>changeRoutingOrder(action));
el('routing-preview').addEventListener('click',()=>previewOrApplyRouting());
el('routing-apply').addEventListener('click',()=>previewOrApplyRouting(true));
`;
