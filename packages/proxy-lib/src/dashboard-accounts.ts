export const dashboardAccountsHtml = String.raw`<section><h2>Accounts</h2>
<ul id="accounts-list"><li>Loading accounts…</li></ul>
<div id="accounts-sign-in"><p>Connect an application key and sign in to enroll accounts, verify a model, or change routing.</p>
<button type="button" id="accounts-access">Open operator sign-in</button></div></section>
<section id="enrollment-panel" hidden><h2>Enroll a Microsoft account</h2>
<p>Finish Microsoft sign-in and MFA in the browser window on the Windows VM.</p>
<form id="enrollment-form"><fieldset id="enrollment-controls" disabled>
<label>Account ID <input id="enrollment-id" required maxlength="64" pattern="[a-z0-9][a-z0-9_\-]{0,63}" placeholder="work-account"></label>
<button type="submit">Enroll account</button>
</fieldset></form><p id="enrollment-status" role="status"></p></section>
<section id="quick-routing" hidden><h2>Connect an account to an app</h2>
<div class="filter-controls"><label for="quick-account">Account</label><select id="quick-account"></select>
<label for="quick-key">Application</label><select id="quick-key"></select>
<label for="quick-strategy">How new chats are assigned</label><select id="quick-strategy"><option value="rotate">Round robin · keep chats together</option><option value="priority">Prefer this account · primary + backup</option></select></div>
<details id="quick-model-picker"><summary id="quick-model-count">Choose models</summary><fieldset id="quick-model-select"><legend>Models to connect</legend></fieldset></details>
<p>Each chat stays on its assigned account.</p>
<button type="button" id="quick-preview">Preview routing</button>
<button type="button" id="quick-apply" disabled>Save routing</button>
<p id="quick-routing-status" role="status"></p><ul id="quick-routing-models"></ul></section>
<section id="application-routing-summary" hidden><h2>Routing by application</h2><div class="table-wrap"><table>
<thead><tr><th>Application</th><th>Routing mode</th><th>Eligible accounts</th><th>Models</th><th></th></tr></thead><tbody id="application-routing-rows"></tbody>
</table></div></section>
<section id="account-checks-panel" hidden><h2>Account checks</h2>
<button type="button" id="check-all-accounts">Check all accounts</button>
<p id="account-checks-status" role="status">Uses local worker status and routing configuration.</p>
<div id="account-checks-table" class="table-wrap" role="region" aria-label="Local account checks" tabindex="0" hidden>
<table><thead><tr><th>Account</th><th>Status</th><th>Enrolled</th><th>Enabled</th><th>Worker auth</th><th>Registry match</th><th>Granted model routes</th><th>Checked</th></tr></thead>
<tbody id="account-checks-results"></tbody></table></div>
<details id="account-recent-assignments" hidden><summary>Recent new assignments</summary><ul id="account-assignment-results"></ul></details>
</section>
<section id="verify-account-panel" hidden><h2>Verify a model</h2>
<form id="verify-account-form"><fieldset id="verify-account-controls"><legend>Choose a route</legend>
<div class="filter-controls">
<label for="verify-account-app">Application key</label><select id="verify-account-app" required></select>
<label for="verify-account-model">Configured model</label><select id="verify-account-model" required></select>
<label for="verify-account-target">Account</label><select id="verify-account-target" required></select>
</div>
<p id="verify-account-coverage"></p>
<label><input type="checkbox" id="verify-account-confirm" required> I approve sending one Microsoft chat per selected account. This can use model quota.</label>
<button type="submit" id="verify-account-submit" disabled>Verify a model</button>
</fieldset></form>
<p id="verify-account-status" role="status"></p>
<ul id="verify-account-results"></ul>
<small>Each result describes one sample on the tested route at the recorded time.</small>
</section>`;

export const dashboardAccountsScript = String.raw`
let enrollmentPending=false,enrollmentState=null,lastEnrollment=null,lastActivated=null,quickRouting=null,quickPreview=null,quickBusy=false;
let accountChecksBusy=false,accountVerifyBusy=false,accountVerifyTargets=[];

function renderDashboardAccounts(accounts) {
  const list=el('accounts-list');
  const items=accounts.map(account=>{
    const row=document.createElement('li');
    row.textContent=account.label+(account.label===account.id?'':' ('+account.id+')')+' · '+(account.state||'configured').replaceAll('-',' ');
    return row;
  });
  if(!items.length){
    const empty=document.createElement('li');empty.textContent='No accounts are visible in this dashboard view.';items.push(empty);
  }
  list.replaceChildren(...items);
}

const accountCheckLabels={
  ready:'Ready', 'ready-unrouted':'Ready with no traffic routes', disabled:'Disabled', starting:'Starting',
  'sign-in-required':'Sign-in required', unavailable:'Unavailable', unknown:'Unknown',
  match:'Match', mismatch:'Mismatch', verified:'Verified', throttled:'Throttled', failed:'Failed'
};
function accountCheckLabel(value){return accountCheckLabels[value]||value}
function checkedAt(timestamp){return new Date(timestamp).toLocaleString()}
function verificationAccountName(id){
  const label=quickRouting?.accounts.find(account=>account.id===id)?.label;
  return label&&label!==id?label+' ('+id+')':id;
}

function renderAccountVerification(results) {
  list('verify-account-results',results.map(result=>{
    const application=quickRouting?.keys.find(app=>app.id===result.keyId)?.label||result.keyId;
    return [verificationAccountName(result.accountId),result.model,accountCheckLabel(result.status),
      application,checkedAt(result.timestamp),result.message].filter(Boolean).join(' · ');
  }), 'No verification results yet.');
}

function renderAccountChecks(result) {
  el('account-checks-status').textContent='Service readiness: '+(result.ready?'Ready':'Unavailable')+' · Checked '+checkedAt(result.timestamp);
  el('account-checks-table').hidden=!result.accounts.length;
  el('account-checks-results').replaceChildren(...result.accounts.map(account=>{
    const row=document.createElement('tr');
    for(const value of [account.label===account.id?account.id:account.label+' ('+account.id+')',
      accountCheckLabel(account.state),account.enrolled?'Yes':'No',account.enabled?'Yes':'No',
      account.workerAuth==='ready'?'Authenticated':accountCheckLabel(account.workerAuth),
      accountCheckLabel(account.registry),account.routeCount,checkedAt(account.timestamp)]){
      const cell=document.createElement('td');cell.textContent=String(value);row.append(cell);
    }
    return row;
  }));
  el('account-recent-assignments').hidden=false;
  list('account-assignment-results',(result.recentAssignments||[]).map(assignment=>
    verificationAccountName(assignment.accountId)+' · '+checkedAt(assignment.timestamp)
  ), 'No recent assignments.');
  if(!accountVerifyBusy)renderAccountVerification(result.modelChecks||[]);
}

let accountViewer=false;
function setDashboardAccountCheckAccess(scope) {
  accountViewer=scope==='viewer';
  el('account-checks-panel').hidden=!accountViewer&&scope!=='operator';
}

async function checkDashboardAccounts() {
  if(accountChecksBusy||!operatorToken&&!accountViewer)return;
  const generation=operatorLoginGeneration;
  accountChecksBusy=true;
  el('check-all-accounts').disabled=true;
  el('account-checks-status').textContent='Checking local account status…';
  try {
    const result=operatorToken?await operatorCommand({action:'account-checks'}):await fetch('/v1/proxy/status?view=account-checks',{
      headers:dashboardReadHeaders(),cache:'no-store',signal:AbortSignal.timeout(8000)
    }).then(response=>{if(!response.ok)throw Error('The all-account dashboard view is required.');return response.json()});
    if(generation===operatorLoginGeneration)renderAccountChecks(result);
  }catch(error){
    if(generation===operatorLoginGeneration)el('account-checks-status').textContent=error.message;
  }finally{
    if(generation===operatorLoginGeneration){
      accountChecksBusy=false;el('check-all-accounts').disabled=false;
    }
  }
}

function accountVerificationAccounts(rule,model) {
  const {policy,accounts}=quickRouting;
  const grant=policy.models?.find(route=>route.modelId===model)?.accounts;
  if(!Array.isArray(grant))return [];
  const defaults=policy.defaultAccountOrder;
  const ids=Array.isArray(rule.accounts)?rule.accounts
    :rule.accounts==='default'&&Array.isArray(defaults)?grant.filter(id=>defaults.includes(id)):[];
  return ids.filter(id=>grant.includes(id)&&accounts.some(account=>account.id===id&&account.enabled));
}

function updateAccountVerificationSelection() {
  if(!quickRouting)return;
  const app=el('verify-account-app'),model=el('verify-account-model'),target=el('verify-account-target');
  const rule=quickRouting.policy.keys?.find(rule=>rule.keyId===app.value);
  const models=Array.isArray(rule?.models)
    ?(quickRouting.models||[]).filter(model=>rule.models.includes(model)&&accountVerificationAccounts(rule,model).length):[];
  routingOptions('verify-account-model',[['','Select a model'],...models.map(model=>[model,model])],models.includes(model.value)?model.value:'');
  accountVerifyTargets=model.value?accountVerificationAccounts(rule,model.value):[];
  const allLabel='All eligible accounts ('+accountVerifyTargets.length+')';
  routingOptions('verify-account-target',[['','Select an account'],...(accountVerifyTargets.length?[['*',allLabel]]:[]),
    ...accountVerifyTargets.map(id=>[id,verificationAccountName(id)])],
    accountVerifyTargets.length&&(target.value==='*'||accountVerifyTargets.includes(target.value))?target.value:'');
  el('verify-account-coverage').textContent=app.value&&!models.length?'No model is granted to an enabled account for this application.'
    :accountVerifyTargets.length?'Configured account order · '+accountVerifyTargets.map(verificationAccountName).join(' → '):'';
  el('verify-account-submit').disabled=accountVerifyBusy||!target.value;
}

async function verifyDashboardAccount(event) {
  event.preventDefault();
  const accountId=el('verify-account-target').value;
  if(accountVerifyBusy||!operatorToken||!key||!el('verify-account-confirm').checked
    ||!accountVerifyTargets.length||(accountId!=='*'&&!accountVerifyTargets.includes(accountId)))return;
  const generation=operatorLoginGeneration;
  const model=el('verify-account-model').value,keyId=el('verify-account-app').value;
  accountVerifyBusy=true;
  el('verify-account-controls').disabled=true;
  el('verify-account-confirm').checked=false;
  el('verify-account-status').textContent='Verifying '+model+'…';
  try {
    const result=await operatorCommand({action:'account-model-verify',keyId,model,...(accountId==='*'?{}:{accountId}),confirm:true});
    if(generation!==operatorLoginGeneration)return;
    renderAccountVerification(result.results);
    el('verify-account-status').textContent=result.stopped?'Verification stopped.'
      :'Verification finished for '+result.results.length+' account'+(result.results.length===1?'':'s')+'.';
  }catch(error){
    if(generation===operatorLoginGeneration)el('verify-account-status').textContent=error.message;
  }finally{
    if(generation===operatorLoginGeneration){
      accountVerifyBusy=false;el('verify-account-controls').disabled=false;
      updateAccountVerificationSelection();
    }
  }
}

function clearQuickPreview() {
  quickPreview=null;
  el('quick-routing-status').textContent='';
  el('quick-routing-models').replaceChildren();
  el('quick-apply').disabled=true;
}

function resetDashboardEnrollment() {
  enrollmentPending=false;enrollmentState=null;lastEnrollment=null;lastActivated=null;quickRouting=null;quickBusy=false;
  el('accounts-sign-in').hidden=false;el('enrollment-panel').hidden=true;el('quick-routing').hidden=true;
  el('enrollment-controls').disabled=true;el('enrollment-id').value='';el('enrollment-status').textContent='';
  el('quick-account').replaceChildren();el('quick-key').replaceChildren();
  el('application-routing-summary').hidden=true;el('application-routing-rows').replaceChildren();
  accountChecksBusy=false;accountVerifyBusy=false;accountVerifyTargets=[];
  for(const id of ['account-checks-panel','account-checks-table','account-recent-assignments','verify-account-panel'])el(id).hidden=true;
  for(const id of ['account-checks-results','account-assignment-results','verify-account-app','verify-account-model','verify-account-target','verify-account-results'])el(id).replaceChildren();
  for(const id of ['verify-account-coverage','verify-account-status'])el(id).textContent='';
  el('account-checks-status').textContent='Uses local worker status and routing configuration.';
  el('check-all-accounts').disabled=false;el('verify-account-controls').disabled=false;
  el('verify-account-confirm').checked=false;el('verify-account-submit').disabled=true;
  clearQuickPreview();
}

function renderEnrollmentRouting(result) {
  renderDashboardAccounts(result.accounts);
  if(!operatorToken||!key)return;
  el('accounts-sign-in').hidden=true;el('enrollment-panel').hidden=false;
  if(quickRouting?.revision!==result.revision)clearQuickPreview();
  const previousRevision=quickRouting?.revision;
  quickRouting=result;
  el('account-checks-panel').hidden=false;el('verify-account-panel').hidden=false;
  const selectedApp=el('verify-account-app').value;
  routingOptions('verify-account-app',[['','Select an application key'],...result.keys.map(app=>[app.id,app.label])],
    result.keys.some(app=>app.id===selectedApp)?selectedApp:'');
  if(previousRevision!==result.revision||el('verify-account-app').value!==selectedApp)el('verify-account-confirm').checked=false;
  updateAccountVerificationSelection();
  const eligible=result.accounts.filter(account=>account.state!=='sign-in-required');
  const selectedAccount=el('quick-account').value,selectedKey=el('quick-key').value;
  routingOptions('quick-account',eligible.map(account=>[account.id,account.label+(account.enabled?'':' · ready to connect')]));
  if(eligible.some(account=>account.id===selectedAccount))el('quick-account').value=selectedAccount;
  routingOptions('quick-key',[['','Select an application key'],...result.keys.map(app=>[app.id,app.label])]);
  if(result.keys.some(app=>app.id===selectedKey))el('quick-key').value=selectedKey;
  el('quick-routing').hidden=!eligible.length||!result.keys.length;
  if(previousRevision!==result.revision)selectQuickModels();
  renderApplicationRouting(result);
}

function appModelAccounts(policy,rule,model){
  const allowed=policy.models.find(row=>row.modelId===model)?.accounts;
  const accounts=rule?.accounts==='default'?policy.defaultAccountOrder:rule?.accounts;
  return Array.isArray(allowed)&&Array.isArray(accounts)?accounts.filter(id=>allowed.includes(id)):[];
}
function renderApplicationRouting(result){
  const {policy,keys}=result;
  el('application-routing-summary').hidden=!keys.length;
  el('application-routing-rows').replaceChildren(...keys.map(app=>{
    const row=document.createElement('tr'),rule=policy.keys.find(rule=>rule.keyId===app.id);
    const models=(Array.isArray(rule?.models)?rule.models:[]).map(model=>appModelAccounts(policy,rule,model)
      .filter(id=>policy.accounts.some(account=>account.id===id&&account.enabled))).filter(ids=>ids.length);
    const accountCounts=new Map();
    for(const ids of models)for(const id of ids)accountCounts.set(id,(accountCounts.get(id)||0)+1);
    const names=[...accountCounts].map(([id,count])=>(result.accounts.find(row=>row.id===id)?.label||id)+' ('+count+' models)');
    for(const value of [app.label,models.length?(rule.strategy==='rotate'?'Round robin':'Primary + backup'):'No routes',names.join(', ')||'None',models.length]){
      const cell=document.createElement('td');cell.textContent=String(value);row.append(cell);
    }
    const button=document.createElement('button');button.type='button';button.textContent='Edit routing';button.setAttribute('aria-label','Edit routing for '+app.label);
    button.addEventListener('click',()=>openGuidedRouting(app.id));const action=document.createElement('td');action.append(button);row.append(action);return row;
  }));
}
function selectQuickModels(){
  const policy=quickRouting?.policy,rule=policy?.keys?.find(row=>row.keyId===el('quick-key').value);
  const models=Array.isArray(rule?.models)?rule.models.filter(model=>appModelAccounts(policy,rule,model).length):[];
  const legend=document.createElement('legend');legend.textContent='Models to connect';
  el('quick-model-select').replaceChildren(legend,...models.map(model=>{
    const label=document.createElement('label'),input=document.createElement('input');
    input.type='checkbox';input.value=model;input.checked=true;label.append(input,' '+model);return label;
  }));
  el('quick-model-count').textContent=models.length?'Choose models ('+models.length+' selected)':'No configured models to connect';
  el('quick-preview').disabled=!models.length||!el('quick-account').value||quickBusy;
}
function quickSelectedModels(){return [...el('quick-model-select').querySelectorAll('input:checked')].map(input=>input.value)}
function openGuidedRouting(appId,accountId){
  if(el('quick-routing').hidden)return false;
  el('quick-key').value=appId;
  const rule=quickRouting?.policy.keys.find(row=>row.keyId===appId);
  const ordered=rule?.accounts==='default'?quickRouting.policy.defaultAccountOrder:rule?.accounts;
  const selected=accountId||(Array.isArray(ordered)?ordered[0]:'');
  if(selected&&[...el('quick-account').options].some(option=>option.value===selected))el('quick-account').value=selected;
  el('quick-strategy').value=rule?.strategy==='rotate'?'rotate':'priority';
  clearQuickPreview();selectQuickModels();el('quick-key').focus();return true;
}

function showEnrollmentState(result) {
  enrollmentState=result.state;
  const messages={
    unavailable:'Set up the Windows helper on the proxy host with m365-proxy accounts install-enrollment.',
    idle:'Enter a new account ID to begin.',
    queued:'Waiting for the Windows sign-in helper.',
    'signing-in':'Complete Microsoft sign-in in the window on the Windows VM.',
    complete:'Enrollment complete. Choose an application key below to start routing new chats.',
    failed:'Enrollment could not finish. Check the Windows VM and try again.'
  };
  if(result.state==='complete'&&result.accountId===lastActivated){
    el('enrollment-status').textContent='Routing enabled for '+lastActivated+'.';
  }else el('enrollment-status').textContent=result.message||messages[result.state]||'Enrollment status unavailable.';
}

async function checkDashboardEnrollment(accountId) {
  if(enrollmentPending||!operatorToken||!key||!dashboardGateway||activeDashboardTab!=='accounts')return;
  const generation=operatorLoginGeneration;
  enrollmentPending=true;el('enrollment-controls').disabled=true;
  try {
    const result=await operatorCommand(accountId
      ?{action:'account-enrollment-start',accountId}
      :{action:'account-enrollment-status'});
    if(generation!==operatorLoginGeneration)return;
    showEnrollmentState(result);
    if(result.state==='complete'&&result.accountId&&result.accountId!==lastEnrollment){
      lastEnrollment=result.accountId;
      await loadAccountRouting();
      if([...el('quick-account').options].some(option=>option.value===result.accountId))el('quick-account').value=result.accountId;
    }
  }catch(error){
    if(generation===operatorLoginGeneration){
      el('enrollment-status').textContent=error.message;
      if(!accountId)enrollmentState=null;
    }
  }finally{
    if(generation===operatorLoginGeneration){
      enrollmentPending=false;
      el('enrollment-controls').disabled=!['idle','failed','complete'].includes(enrollmentState);
    }
  }
}

async function quickRoute(apply) {
  if(!quickRouting||quickBusy||!operatorToken||!key)return;
  const generation=operatorLoginGeneration;
  const accountId=el('quick-account').value,keyId=el('quick-key').value,strategy=el('quick-strategy').value;
  const modelIds=quickSelectedModels();
  if(!accountId||!keyId||!modelIds.length||apply&&!quickPreview)return;
  const preview=quickPreview;
  clearQuickPreview();
  quickBusy=true;
  el('quick-preview').disabled=true;
  el('quick-routing-status').textContent=apply?'Saving routing…':'Checking routing changes…';
  for(const id of ['quick-account','quick-key','quick-strategy','quick-model-select'])el(id).disabled=true;
  try {
    if(apply){
      const {revision,previewDigest,policy}=preview;
      await operatorCommand({action:'account-routing-quick-apply',revision,previewDigest,policy,keyId});
      if(generation!==operatorLoginGeneration)return;
      lastActivated=accountId;
      await loadAccountRouting();
      el('quick-routing-status').textContent='Routing saved.';
      el('enrollment-status').textContent='Routing enabled for '+accountId+'.';
      return;
    }
    const result=await operatorCommand({action:'account-routing-quick-preview',revision:quickRouting.revision,accountId,keyId,strategy,modelIds});
    if(generation!==operatorLoginGeneration||result.revision!==quickRouting?.revision)return;
    quickPreview=result;
    const app=quickRouting.keys.find(row=>row.id===keyId)?.label||keyId;
    const account=quickRouting.accounts.find(row=>row.id===accountId)?.label||accountId;
    const affected=(result.affectedApplications||[]).map(row=>row.label+' ('+row.models.length+' models)');
    el('quick-routing-status').textContent=(strategy==='rotate'?app+' will include '+account+' in round robin':app+' will prefer '+account)+' for '+result.models.length+' models.'
      +(result.additionalModels?.length?' Existing shared grants also enable '+result.additionalModels.join(', ')+'.':'')
      +(affected.length?' Shared grants also change routing for '+affected.join(', ')+'.':'')
      +(result.losesLegacyFallback?' Older chats on this key without a gateway assignment may need a new conversation.':'');
    const names=new Map(quickRouting.accounts.map(row=>[row.id,row.label]));
    el('quick-routing-models').replaceChildren(...result.models.map(model=>{
      const li=document.createElement('li');
      const order=(result.accountOrder?.[model]||[]).map(id=>names.get(id)||id);
      li.textContent=model+' · '+order.join(strategy==='rotate'?', ':' → ');return li;
    }));
  }catch(error){
    if(generation===operatorLoginGeneration)el('quick-routing-status').textContent=error.message;
  }finally{
    if(generation===operatorLoginGeneration){
      quickBusy=false;
      for(const id of ['quick-account','quick-key','quick-strategy','quick-model-select'])el(id).disabled=false;
      el('quick-preview').disabled=!el('quick-key').value||!quickSelectedModels().length;
      el('quick-apply').disabled=!quickPreview;
    }
  }
}

el('accounts-access').addEventListener('click',()=>jumpToDashboardSettings(key?'admin-password':'key'));
el('check-all-accounts').addEventListener('click',checkDashboardAccounts);
el('verify-account-form').addEventListener('submit',verifyDashboardAccount);
for(const id of ['verify-account-app','verify-account-model','verify-account-target'])el(id).addEventListener('change',()=>{
  el('verify-account-confirm').checked=false;
  updateAccountVerificationSelection();
});
el('enrollment-form').addEventListener('submit',event=>{
  event.preventDefault();
  if(el('enrollment-controls').disabled)return;
  const id=el('enrollment-id').value.trim();
  if(id)void checkDashboardEnrollment(id);
});
for(const id of ['quick-account','quick-key','quick-strategy','quick-model-select'])el(id).addEventListener('change',()=>{
  clearQuickPreview();if(id==='quick-key')selectQuickModels();
  const count=quickSelectedModels().length;
  if(id==='quick-model-select')el('quick-model-count').textContent='Choose models ('+count+' selected)';
  el('quick-preview').disabled=!el('quick-key').value||!el('quick-account').value||!count;
  if(!el('quick-preview').disabled)void quickRoute(false);
});
el('quick-preview').addEventListener('click',()=>quickRoute(false));
el('quick-apply').addEventListener('click',()=>quickRoute(true));
resetDashboardEnrollment();
`;
