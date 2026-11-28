import { HANDOFF_TEXT_LIMIT } from "./account-handoff.js";

export const accountHandoffHtml = `<section id="account-handoff" hidden>
<h2>Continue on another account</h2>
<p>Prepare a new chat with an account in the same Microsoft tenant. Use the proxy key for the selected application.</p>
<form id="handoff-form" autocomplete="off">
<label for="handoff-app">Application</label><select id="handoff-app" required></select>
<p id="handoff-route-help" role="status"></p><button type="button" id="handoff-connect" hidden>Set up a shared route</button>
<label for="handoff-model">Model</label><select id="handoff-model" required></select>
<label for="handoff-source">Original account</label><select id="handoff-source" required></select>
<label for="handoff-destination">Destination account</label><select id="handoff-destination" required></select>
<label for="handoff-id">Original conversation ID (if your client set one)</label><input id="handoff-id" maxlength="256">
<label for="handoff-file">Load a plain-text recap or export</label><input id="handoff-file" type="file" accept=".txt,.md,text/plain,text/markdown">
<label for="handoff-context">Reviewed context</label><textarea id="handoff-context" rows="7" maxlength="${HANDOFF_TEXT_LIMIT}" required></textarea>
<small>Keep the context needed for the next turn. Remove credentials, attachments and raw tool calls or payloads.</small>
<div><button type="submit">Preview handoff</button><button id="handoff-finish" type="button" disabled>Prepare continuation</button><button id="handoff-clear" type="button">Clear</button></div>
</form>
<p id="handoff-status" role="status"></p>
<div id="handoff-package" hidden>
<p>Use the selected model and add the header below in your client. Send the continuation text as the first user message. Retain the header on subsequent turns.</p>
<label for="handoff-header">Conversation header</label><input id="handoff-header" readonly>
<label for="handoff-text">Continuation text</label><textarea id="handoff-text" rows="7" readonly></textarea>
</div>
</section>`;

export const accountHandoffScript = `
let handoffRouting=null,handoffPreview=null,handoffGeneration=0;
function resetAccountHandoff(hide=false){
  handoffGeneration++;handoffPreview=null;
  el('handoff-finish').disabled=true;el('handoff-id').value='';el('handoff-context').value='';el('handoff-file').value='';
  el('handoff-package').hidden=true;el('handoff-header').value='';el('handoff-text').value='';el('handoff-status').textContent='';
  if(hide){
    handoffRouting=null;el('account-handoff').hidden=true;
    for(const id of ['handoff-app','handoff-model','handoff-source','handoff-destination'])el(id).replaceChildren();
  }
}
function setHandoffOptions(id,entries){
  const selected=el(id).value;
  routingOptions(id,[['','Select'],...entries],entries.some(([value])=>value===selected)?selected:entries.length===1?entries[0][0]:'');
  el(id).disabled=!entries.length;
}
function handoffChoices(){
  if(!handoffRouting)return;
  const {policy,keys}=handoffRouting;
  setHandoffOptions('handoff-app',keys.map(app=>[app.id,app.label]));
  const app=policy.keys.find(key=>key.keyId===el('handoff-app').value);
  const order=Array.isArray(app?.accounts)?app.accounts:app?.accounts==='default'&&Array.isArray(policy.defaultAccountOrder)?policy.defaultAccountOrder:[];
  const eligible=model=>Array.isArray(model.accounts)?order.filter(id=>model.accounts.includes(id)):[];
  const enabled=id=>policy.accounts.some(account=>account.id===id&&account.enabled);
  const models=policy.models.filter(model=>handoffRouting.models.includes(model.modelId)&&Array.isArray(app?.models)&&app.models.includes(model.modelId)
    &&eligible(model).length>1&&eligible(model).some(enabled));
  el('handoff-route-help').textContent=app&&!models.length?'This application has no model shared by two accounts. Connect another account to one of its models.':'';
  el('handoff-connect').hidden=!app||!!models.length||el('quick-routing').hidden;
  setHandoffOptions('handoff-model',models.map(model=>[model.modelId,model.modelId]));
  const model=models.find(model=>model.modelId===el('handoff-model').value);
  const accounts=model?eligible(model).map(id=>[id,policy.accounts.find(account=>account.id===id).label]):[];
  setHandoffOptions('handoff-source',accounts);
  setHandoffOptions('handoff-destination',accounts.filter(([id])=>enabled(id)&&id!==el('handoff-source').value));
}
function renderAccountHandoff(routing){
  handoffRouting=routing;el('account-handoff').hidden=!routing||!operatorToken;handoffChoices();
}
function requestHandoffSource(request){
  if(!operatorToken||!key||!handoffRouting||request.source==='self-check'||!request.model
    ||!handoffRouting.keys.some(app=>app.id===request.apiKeyId))return;
  const matches=handoffRouting.accounts.filter(account=>account.label===request.accountLabel);
  return matches.length===1?matches[0].id:undefined;
}
function openRequestHandoff(request){
  const source=requestHandoffSource(request);if(!source)return;
  resetAccountHandoff();
  selectTab('accounts');
  if(typeof location!=='undefined')location.hash='accounts';
  el('handoff-app').value=request.apiKeyId;handoffChoices();
  if([...el('handoff-model').options].some(option=>option.value===request.model)){
    el('handoff-model').value=request.model;handoffChoices();
    if([...el('handoff-source').options].some(option=>option.value===source)){
      el('handoff-source').value=source;handoffChoices();
    }
  }
  el('handoff-app').focus();
}
function invalidateAccountHandoff(){
  handoffGeneration++;handoffPreview=null;el('handoff-finish').disabled=true;el('handoff-status').textContent='';
}
for(const id of ['handoff-app','handoff-model','handoff-source','handoff-destination']){
  el(id).addEventListener('change',()=>{invalidateAccountHandoff();handoffChoices()});
}
for(const id of ['handoff-context','handoff-id'])el(id).addEventListener('input',invalidateAccountHandoff);
el('handoff-file').addEventListener('change',async()=>{
  invalidateAccountHandoff();
  const generation=handoffGeneration,file=el('handoff-file').files[0];
  if(!file)return;
  try{
    if(file.size>${HANDOFF_TEXT_LIMIT}*4)throw Error('The file is too large. Use a shorter recap.');
    const text=await file.text();
    if(generation!==handoffGeneration)return;
    if(text.length>${HANDOFF_TEXT_LIMIT}||text.includes(String.fromCharCode(0)))throw Error('Use a plain-text recap within ${HANDOFF_TEXT_LIMIT} characters.');
    el('handoff-context').value=text;el('handoff-status').textContent='Review and edit the loaded text before previewing.';
  }catch(error){if(generation===handoffGeneration)el('handoff-status').textContent=error.message}
});
function accountHandoffInput(){
  const sourceId=el('handoff-id').value.trim();
  return {keyId:el('handoff-app').value,model:el('handoff-model').value,source:el('handoff-source').value,
    destination:el('handoff-destination').value,context:el('handoff-context').value,...(sourceId?{sourceConversationId:sourceId}:{})};
}
el('handoff-form').addEventListener('submit',async event=>{
  event.preventDefault();invalidateAccountHandoff();
  const generation=handoffGeneration,input=accountHandoffInput();
  if(!key){el('handoff-status').textContent='Enter the selected application key in Settings first.';return}
  try{
    const preview=await operatorCommand({action:'account-handoff-preview',...input});
    if(generation!==handoffGeneration)return;
    handoffPreview=preview;el('handoff-finish').disabled=false;
    el('handoff-status').textContent='Review the context above. The continuation will use '+el('handoff-destination').selectedOptions[0].textContent
      +' with '+input.model+'. Your preview expires at '+new Date(preview.expiresAt).toLocaleTimeString()+'.';
  }catch(error){if(generation===handoffGeneration)el('handoff-status').textContent=error.message}
});
el('handoff-finish').addEventListener('click',async()=>{
  if(!handoffPreview)return;
  const generation=handoffGeneration,preview=handoffPreview;
  el('handoff-finish').disabled=true;
  try{
    const result=await operatorCommand({action:'account-handoff-finish',...accountHandoffInput(),token:preview.token,confirm:true});
    if(generation!==handoffGeneration)return;
    resetAccountHandoff();
    el('handoff-header').value='X-Conversation-Id: '+result.conversationId;
    el('handoff-text').value=result.text;el('handoff-package').hidden=false;
    el('handoff-status').textContent='Continuation reserved. No Microsoft chat has been sent.';
  }catch(error){if(generation===handoffGeneration){invalidateAccountHandoff();el('handoff-status').textContent=error.message}}
});
el('handoff-clear').addEventListener('click',()=>resetAccountHandoff());
el('handoff-connect').addEventListener('click',()=>{
  const appId=el('handoff-app').value,policy=handoffRouting.policy;
  const rule=policy.keys.find(row=>row.keyId===appId);
  const configured=Array.isArray(rule?.models)?rule.models:[];
  const alternative=handoffRouting.accounts.find(account=>account.state!=='sign-in-required'&&
    configured.some(model=>!appModelAccounts(policy,rule,model).includes(account.id)));
  openGuidedRouting(appId,alternative?.id);
});
`;
