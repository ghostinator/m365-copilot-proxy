export const dashboardAccountsHtml = String.raw`<section><h2>Accounts</h2>
<ul id="accounts-list"><li>Loading accounts…</li></ul>
<div id="accounts-sign-in"><p>Connect an application key and sign in to enroll accounts or change routing.</p>
<button type="button" id="accounts-access">Open operator sign-in</button></div></section>
<section id="enrollment-panel" hidden><h2>Enroll a Microsoft account</h2>
<p>Finish Microsoft sign-in and MFA in the browser window on the Windows VM.</p>
<form id="enrollment-form"><fieldset id="enrollment-controls" disabled>
<label>Account ID <input id="enrollment-id" required maxlength="64" pattern="[a-z0-9][a-z0-9_\-]{0,63}" placeholder="work-account"></label>
<button type="submit">Enroll account</button>
</fieldset></form><p id="enrollment-status" role="status"></p></section>
<section id="quick-routing" hidden><h2>Enable and route traffic</h2>
<div class="filter-controls"><label for="quick-account">New account</label><select id="quick-account"></select>
<label for="quick-key">Application key</label><select id="quick-key"></select></div>
<button type="button" id="quick-preview">Preview traffic switch</button>
<button type="button" id="quick-apply" disabled>Enable and route traffic</button>
<p id="quick-routing-status" role="status"></p><ul id="quick-routing-models"></ul></section>`;

export const dashboardAccountsScript = String.raw`
let enrollmentPending=false,enrollmentState=null,lastEnrollment=null,lastActivated=null,quickRouting=null,quickPreview=null,quickBusy=false;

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
  clearQuickPreview();
}

function renderEnrollmentRouting(result) {
  renderDashboardAccounts(result.accounts);
  if(!operatorToken||!key)return;
  el('accounts-sign-in').hidden=true;el('enrollment-panel').hidden=false;
  if(quickRouting?.revision!==result.revision)clearQuickPreview();
  quickRouting=result;
  const routed=new Set(result.policy.accounts.map(account=>account.id));
  const eligible=result.accounts.filter(account=>!routed.has(account.id)&&account.state==='disabled');
  const selectedAccount=el('quick-account').value,selectedKey=el('quick-key').value;
  routingOptions('quick-account',eligible.map(account=>[account.id,account.label]));
  if(eligible.some(account=>account.id===selectedAccount))el('quick-account').value=selectedAccount;
  routingOptions('quick-key',[['','Select an application key'],...result.keys.map(app=>[app.id,app.label])]);
  if(result.keys.some(app=>app.id===selectedKey))el('quick-key').value=selectedKey;
  el('quick-routing').hidden=!eligible.length||!result.keys.length;
  el('quick-preview').disabled=!el('quick-key').value||quickBusy;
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
    el('enrollment-status').textContent='Routing enabled. New chats prefer '+lastActivated+' when its worker is ready.';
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
  const accountId=el('quick-account').value,keyId=el('quick-key').value;
  if(!accountId||!keyId||apply&&!quickPreview)return;
  const preview=quickPreview;
  clearQuickPreview();
  quickBusy=true;
  el('quick-preview').disabled=true;
  for(const id of ['quick-account','quick-key'])el(id).disabled=true;
  try {
    if(apply){
      const {revision,previewDigest,policy}=preview;
      await operatorCommand({action:'account-routing-quick-apply',revision,previewDigest,policy});
      if(generation!==operatorLoginGeneration)return;
      lastActivated=accountId;
      el('enrollment-status').textContent='Routing enabled. New chats prefer '+accountId+' when its worker is ready.';
      await loadAccountRouting();
      return;
    }
    const result=await operatorCommand({action:'account-routing-quick-preview',revision:quickRouting.revision,accountId,keyId});
    if(generation!==operatorLoginGeneration||result.revision!==quickRouting?.revision)return;
    quickPreview=result;
    const app=quickRouting.keys.find(row=>row.id===keyId)?.label||keyId;
    const account=quickRouting.accounts.find(row=>row.id===accountId)?.label||accountId;
    el('quick-routing-status').textContent=app+' will prefer '+account+' for '+result.models.length+' configured models.'
      +(result.losesLegacyFallback?' Older chats on this key without a gateway assignment may need a new conversation.':'');
    const names=new Map(quickRouting.accounts.map(row=>[row.id,row.label]));
    el('quick-routing-models').replaceChildren(...result.models.map(model=>{
      const li=document.createElement('li');
      const fallback=(result.fallbackOrder?.[model]||[]).map(id=>names.get(id)||id);
      li.textContent=model+' · '+[account,...fallback].join(' → ');return li;
    }));
  }catch(error){
    if(generation===operatorLoginGeneration)el('quick-routing-status').textContent=error.message;
  }finally{
    if(generation===operatorLoginGeneration){
      quickBusy=false;
      for(const id of ['quick-account','quick-key'])el(id).disabled=false;
      el('quick-preview').disabled=!el('quick-key').value;
      el('quick-apply').disabled=!quickPreview;
    }
  }
}

el('accounts-access').addEventListener('click',()=>jumpToDashboardSettings(key?'admin-password':'key'));
el('enrollment-form').addEventListener('submit',event=>{
  event.preventDefault();
  if(el('enrollment-controls').disabled)return;
  const id=el('enrollment-id').value.trim();
  if(id)void checkDashboardEnrollment(id);
});
for(const id of ['quick-account','quick-key'])el(id).addEventListener('change',()=>{
  clearQuickPreview();el('quick-preview').disabled=!el('quick-key').value;
});
el('quick-preview').addEventListener('click',()=>quickRoute(false));
el('quick-apply').addEventListener('click',()=>quickRoute(true));
resetDashboardEnrollment();
`;
