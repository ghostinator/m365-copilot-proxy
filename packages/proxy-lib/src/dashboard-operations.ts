import { DASHBOARD_OPERATOR } from "./operator-access.js";

export const operationsHtml = `<section><h2>Operator access</h2><p>Sign in with your dashboard administrator password to manage this proxy remotely. If you use read-only dashboard access by IP, connect an application key under Settings → Connection before signing in.</p>
<form id="admin-login"><label>Administrator password<input id="admin-password" type="password" autocomplete="current-password" maxlength="256"></label><button type="submit">Sign in</button><button type="button" id="operator-lock">Lock / sign out</button></form>
<details><summary>First-time setup or password recovery</summary><p>Use a one-time host grant below, then set your administrator password. A portable Windows release includes <code>.\\m365-proxy.cmd operator authorize</code>; run it from the extracted release folder with no development environment. Installed copies include the same launcher in their installation folder.</p><form id="operator-unlock"><label for="operator-token">One-time operator token</label><input id="operator-token" type="password" autocomplete="off" spellcheck="false"><button type="submit">Unlock setup</button></form></details>
<fieldset id="admin-settings" disabled><legend>Administrator password and sessions</legend><label>New password (12–256 characters)<input id="admin-new-password" type="password" autocomplete="new-password" minlength="12" maxlength="256"></label><label>Confirm new password<input id="admin-confirm-password" type="password" autocomplete="new-password" maxlength="256"></label><button id="admin-save" type="button">Set / change password</button><label><input id="admin-revoke-confirm" type="checkbox">Sign out every administrator session</label><button id="admin-revoke" type="button">Revoke all sessions</button></fieldset><p id="operator-message" role="status">Management locked. Application access is unchanged.</p></section>
<section><h2>Service controls</h2><p id="service-state">Unlock operator access to inspect sign-in startup.</p><p id="service-drain" role="status"></p><fieldset id="service-controls" disabled><legend>Manage this proxy</legend><button type="button" id="service-status">Refresh service status</button><button type="button" id="startup-enable">Enable start at my sign-in</button><button type="button" id="startup-disable">Disable sign-in startup</button><button type="button" id="service-restart">Restart after active requests finish</button></fieldset><small>Startup runs under your existing Windows sign-in or Linux user session, with your existing account state. Linux lingering must be enabled explicitly on the host if needed. Disabling startup preserves the running process. Restart waits up to two minutes, then cancels if chats or tests are still active. The dashboard reconnects afterward. A stopped proxy must be started on the host with <code>m365-proxy service start</code> or <code>m365-proxy serve</code>.</small></section>`;

export const keyManagementHtml = `<fieldset id="key-management" disabled><legend>Manage application keys</legend><label for="key-label">New application label</label><input id="key-label" maxlength="100" placeholder="Production application"><button id="key-create" type="button">Create application key</button><button id="key-allow-keyless" type="button">Allow connections without a key</button><button id="key-require" type="button">Require an API key</button><label for="managed-key">Existing application key</label><select id="managed-key"><option value="">Select a key</option></select><label for="key-new-label">New label</label><input id="key-new-label" maxlength="100"><button id="key-rename" type="button">Rename selected key</button><label><input type="checkbox" id="key-revoke-confirm">I understand revocation affects new requests; optional keyless access remains available.</label><button id="key-revoke" type="button">Revoke selected key</button></fieldset><div id="created-key" hidden><p class="warning">Save this application token now. It cannot be retrieved again. Put it in the application’s API-key setting.</p><label for="created-key-token">New application token</label><input id="created-key-token" readonly autocomplete="off" spellcheck="false"><button id="created-key-dismiss" type="button">I saved it · dismiss</button></div><p id="key-action-status" role="status"></p>`;

export const operationsScript = String.raw`
const dashboardOperatorMarker='${DASHBOARD_OPERATOR}';
let operatorToken='',operatorExpiry=0,operatorBusy=false,operatorTimer=null,operatorLoginGeneration=0;
function dismissCreatedKey(){el('created-key-token').value='';el('created-key').hidden=true}
function clearGatewayOperatorView(){
  requestId++;controller?.abort();busy=false;keyEpoch++;checkController?.abort();checking=false;autoChecked=false;
  clearStatus('Operator view locked.');
  for(const id of ['managed-key','activity-model','request-key','source-filter','alerts-model-options']){
    el(id).replaceChildren();el(id).value='';
  }
  for(const id of ['key-label','key-new-label','request-id','backup-choice'])el(id).value='';
  for(const id of ['service-drain','storage-history-status','key-action-status','export-status','scope-warning'])el(id).textContent='';
  el('key-revoke-confirm').checked=false;el('request-export').disabled=true;el('run-checks').disabled=true;
  el('service-state').textContent='Unlock operator access to inspect sign-in startup.';
  appliedRequestId='';historyOffset=0;errorOffset=0;backupOffset=0;backupTotal=0;
}
function lockOperator(message='Management locked. Application access is unchanged.'){
  resetConversationRecording();
  if(dashboardGateway)clearGatewayOperatorView();
  accountRoutingAccess(false);resetDashboardEnrollment();
  if(typeof resetAccountHandoff==='function')resetAccountHandoff(true);
  modelRouteAccess(false);
  maintenanceAccess(false);operatorLoginGeneration++;for(const id of ['admin-password','admin-new-password','admin-confirm-password'])el(id).value='';el('admin-settings').disabled=true;el('admin-revoke-confirm').checked=false;
  backupScheduleAccess(false);backupManifest=null;el('backup-manifest').disabled=true;operatorToken='';notificationAccess(false);alertAccess(false);operatorExpiry=0;clearTimeout(operatorTimer);operatorTimer=null;el('operator-token').value='';
  el('backup-rows').replaceChildren();el('backup-choice').replaceChildren();el('backup-status').textContent='Unlock operator access to manage backups.';el('history-controls').disabled=true;el('history-export').disabled=true;el('restore-plan').textContent='';el('key-management').disabled=true;el('service-controls').disabled=true;dismissCreatedKey();el('operator-message').textContent=message;if(dashboardGateway)refreshHistory(false);
}
function operatorHeaders(token){
  return {'Content-Type':'application/json',...(key?{Authorization:'Bearer '+key}:{}),...(token?{'X-M365-Operator':token}:{})};
}
async function operatorSessionRequest(action, token, extra={}, keepalive=false){
  return fetch('/v1/proxy/operator',{method:'POST',headers:operatorHeaders(token),
    body:JSON.stringify({action,...extra}),cache:'no-store',keepalive,signal:AbortSignal.timeout(15000)});
}
async function restoreDashboardOperator(){
  const generation=operatorLoginGeneration;
  try{
    const response=await operatorSessionRequest('admin-session',dashboardOperatorMarker);
    if(!response.ok)return;
    const {expiresAt}=await response.json(), expiry=Date.parse(expiresAt);
    if(generation===operatorLoginGeneration&&!operatorBusy&&expiry>Date.now())await activateOperator(dashboardOperatorMarker,expiry);
  }catch{}
}
async function operatorCommand(command){
  if(!operatorToken||Date.now()>=operatorExpiry){lockOperator('Operator access expired. Sign in again.');throw Error('Management is locked.')}
  const timeout=command.action==='account-model-verify'?125000
    :['backup-create','backup-verify','backup-download'].includes(command.action)?120000:35000;
  const grant=operatorToken;const response=await fetch('/v1/proxy/operator',{method:'POST',headers:operatorHeaders(grant),body:JSON.stringify(command),cache:'no-store',signal:AbortSignal.timeout(timeout)});
  const result=await response.json();if(grant!==operatorToken)throw Error('Management was locked while the operation was running.');if(!response.ok){if(response.status===403)lockOperator();throw Error(result.error?.message||'Operator command failed (HTTP '+response.status+').')}return result;
}
function renderService(s){if(!s)return;el('service-drain').textContent=s.phase==='running'?(s.message||''):s.phase+': '+s.message;if(s.startup)el('service-state').textContent=s.startup.supported?(s.startup.installed?'User startup: '+(s.startup.enabled?'enabled':'disabled')+' · '+s.startup.state:'User startup: not installed'):'Startup controls support Windows sign-in tasks and Linux user systemd units.'}
async function managementAction(action){if(operatorBusy)return;operatorBusy=true;const generation=operatorLoginGeneration;try{const result=await operatorCommand(action);renderService(result);if(action.action==='key-create'){el('created-key-token').value=result.token;el('created-key').hidden=false;el('key-label').value='';el('key-action-status').textContent='Key created. Access mode was preserved; save the token now.'}else if(action.action.startsWith('key-')){el('key-action-status').textContent='Key updated. Changes apply to new requests.';el('key-revoke-confirm').checked=false;el('key-new-label').value=''}else el('operator-message').textContent=action.action==='restart'?'Restart requested. Waiting for admitted work; the dashboard will reconnect.':'Service settings updated.';refreshHistory(false)}catch(error){if(!dashboardGateway||generation===operatorLoginGeneration){el('operator-message').textContent=error.message;el('key-action-status').textContent=error.message}}finally{operatorBusy=false}}
async function activateOperator(token,expiresAt){
  operatorToken=token;operatorExpiry=expiresAt;operatorBusy=true;
  try{await operatorCommand({action:'unlock'});await loadAccountRouting();if(!operatorToken)return;maintenanceAccess(true);if(!dashboardGateway)renderProfiles(await operatorCommand({action:'profile-list'}));renderUpdates(await operatorCommand({action:'update-status'}));notificationAccess(true);backupScheduleAccess(true);alertAccess(true);el('admin-settings').disabled=false;el('backup-status').textContent='Refresh the backup list or create a verified snapshot.';el('history-controls').disabled=false;el('history-export').disabled=false;el('key-management').disabled=false;el('service-controls').disabled=false;modelRouteAccess(true);el('operator-message').textContent='Management unlocked until '+new Date(operatorExpiry).toLocaleString()+'. Lock signs out this session.';operatorTimer=setTimeout(()=>lockOperator('Session expired. Sign in again.'),Math.max(0,operatorExpiry-Date.now()));if(dashboardGateway){refreshHistory(false);void loadModelInfo();void checkDashboardEnrollment()}renderService(await operatorCommand({action:'status'}));renderNotifications(await operatorCommand({action:'notifications-status',offset:0}));renderBackupSchedule(await operatorCommand({action:'backup-schedule-status',offset:0}))}catch(error){lockOperator(error.message)}finally{operatorBusy=false}
}
el('operator-unlock').addEventListener('submit',async event=>{event.preventDefault();if(operatorBusy)return;const token=el('operator-token').value.trim();lockOperator();await activateOperator(token,Date.now()+15*60*1000)});
el('admin-login').addEventListener('submit',async event=>{event.preventDefault();if(operatorBusy)return;const password=el('admin-password').value;lockOperator();const generation=operatorLoginGeneration;operatorBusy=true;try{const response=await operatorSessionRequest('admin-login',undefined,{password,remember:true});const result=await response.json();if(generation!==operatorLoginGeneration)return;if(!response.ok)throw Error(result.error?.message||'Sign-in failed.');await activateOperator(dashboardOperatorMarker,Date.parse(result.expiresAt))}catch(error){if(generation===operatorLoginGeneration)lockOperator(error.message)}finally{operatorBusy=false}});
el('admin-save').addEventListener('click',async()=>{if(operatorBusy)return;const password=el('admin-new-password').value;if(password.length<12||password!==el('admin-confirm-password').value){el('operator-message').textContent='Enter matching passwords of at least 12 characters.';return}operatorBusy=true;try{await operatorCommand({action:'admin-password',password});lockOperator('Password saved. All administrator sessions were revoked. Sign in with your new password.')}catch(error){el('operator-message').textContent=error.message}finally{el('admin-new-password').value='';el('admin-confirm-password').value='';operatorBusy=false}});
el('admin-revoke').addEventListener('click',async()=>{if(operatorBusy||!el('admin-revoke-confirm').checked)return;operatorBusy=true;try{await operatorCommand({action:'admin-revoke'});lockOperator('All administrator sessions revoked. Sign in again.')}catch(error){el('operator-message').textContent=error.message}finally{operatorBusy=false}});
el('operator-lock').addEventListener('click',async()=>{
  const token=operatorToken.startsWith('m365_admin_')?operatorToken:dashboardOperatorMarker;
  lockOperator();
  const generation=operatorLoginGeneration;
  try{
    const response=await operatorSessionRequest('admin-logout',token,{},true);
    if(!response.ok&&response.status!==403)throw Error();
  }catch{
    if(generation===operatorLoginGeneration)el('operator-message').textContent='Sign-out could not be confirmed. Check your connection and application key, then try again.';
  }
});el('created-key-dismiss').addEventListener('click',dismissCreatedKey);
el('key-create').addEventListener('click',()=>managementAction({action:'key-create',label:el('key-label').value}));
el('key-allow-keyless').addEventListener('click',()=>managementAction({action:'key-mode',required:false}));
el('key-require').addEventListener('click',()=>managementAction({action:'key-mode',required:true}));
el('key-rename').addEventListener('click',()=>managementAction({action:'key-rename',id:el('managed-key').value,label:el('key-new-label').value}));
el('key-revoke').addEventListener('click',()=>{if(!el('key-revoke-confirm').checked){el('key-action-status').textContent='Read and check the revocation acknowledgement first.';return}managementAction({action:'key-revoke',id:el('managed-key').value})});
for(const [id,action] of [['service-status','status'],['startup-enable','startup-enable'],['startup-disable','startup-disable'],['service-restart','restart']])el(id).addEventListener('click',()=>managementAction({action}));
`;
