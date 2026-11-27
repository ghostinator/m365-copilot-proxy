export const conversationRecordingHtml = `<section aria-labelledby="conversation-recording-heading">
<h2 id="conversation-recording-heading">Conversation recording</h2>
<p class="warning" id="conversation-recording-scope">Record one conversation on this proxy for troubleshooting. A recording can include private prompts, replies, tool calls and tool results. The first captured turn replaces any previous recording.</p>
<fieldset id="conversation-recording-controls" aria-describedby="conversation-recording-scope" disabled><legend>Record the next conversation</legend><div class="filter-controls">
<label for="conversation-recording-model">Requested model (optional)</label><input id="conversation-recording-model" list="alerts-model-options" placeholder="Any model" maxlength="96" autocomplete="off" spellcheck="false">
<button id="conversation-recording-arm" type="button" disabled>Record next conversation</button><button id="conversation-recording-stop" type="button" disabled>Stop recording</button><button id="conversation-recording-view" type="button" aria-controls="conversation-recording-transcript-result" aria-expanded="false" disabled>View transcript</button><button id="conversation-recording-replay" type="button" disabled>Replay tool parser</button><button id="conversation-recording-export" type="button" disabled>Download recording · JSON</button>
</div></fieldset>
<p id="conversation-recording-status" role="status">Unlock operator access in <a href="#settings">Settings</a> to use conversation recording.</p>
<p id="conversation-recording-message" class="warning" role="status"></p>
<small>The next matching chat turn selects the conversation to record. Enter a registered model ID or leave it blank to match any model. Capture is limited to 10 minutes, 12 turns and 1 MiB. Recordings expire after 24 hours. Review downloads before sharing.</small>
<div id="conversation-recording-transcript-result" hidden>
<h3>Recorded transcript</h3><button id="conversation-recording-hide-transcript" type="button">Hide transcript</button>
<div id="conversation-recording-transcript-turns"></div>
</div>
<div id="conversation-recording-replay-result" hidden>
<h3>Tool parser replay</h3><p id="conversation-recording-replay-summary" role="status"></p>
<div class="request-box"><table><thead><tr><th>Turn</th><th>Model</th><th>Attempt</th><th>Result</th><th>Details</th></tr></thead><tbody id="conversation-recording-replay-rows"></tbody></table></div>
</div>
</section>`;

export const conversationRecordingScript = String.raw`
let conversationRecording=null, conversationRecordingRead=null, conversationRecordingBusy=false;
let conversationReplayStartedAt=null, conversationTranscriptStartedAt=null;
const replayOmissions={redacted:'Credential filtering omitted this sample.',oversized:'The sample exceeded the capture limit.',invalid:'The saved data could not be parsed.'};
function conversationRecordingAccess(){
  return !!operatorToken && Date.now()<operatorExpiry && !el('service-controls').disabled;
}
function updateConversationRecordingControls(){
  const active=conversationRecording?.state==='armed'||conversationRecording?.state==='recording';
  const disabled=!conversationRecordingAccess()||conversationRecordingBusy||!conversationRecording;
  el('conversation-recording-controls').disabled=disabled;
  el('conversation-recording-model').disabled=disabled||active;
  el('conversation-recording-arm').disabled=disabled||active;
  el('conversation-recording-stop').disabled=disabled||!active;
  el('conversation-recording-view').disabled=disabled||!conversationRecording?.hasRecording;
  el('conversation-recording-export').disabled=disabled||!conversationRecording?.hasRecording;
  el('conversation-recording-replay').disabled=disabled||!conversationRecording?.hasRecording;
}
function setConversationRecordingStatus(text){
  const status=el('conversation-recording-status');
  if(status.textContent!==text)status.textContent=text;
}
function resetConversationRecording(){
  conversationRecording=null;
  conversationRecordingRead=null;
  conversationRecordingBusy=false;
  el('conversation-recording-controls').disabled=true;
  for(const id of ['model','arm','stop','view','export','replay'])el('conversation-recording-'+id).disabled=true;
  el('conversation-recording-model').value='';
  el('conversation-recording-message').textContent='';
  clearConversationReplay();
  clearConversationTranscript();
  setConversationRecordingStatus('Unlock operator access in Settings to use conversation recording.');
}
function clearConversationTranscript(){
  if(conversationTranscriptStartedAt===null)return;
  conversationTranscriptStartedAt=null;
  el('conversation-recording-view').setAttribute('aria-expanded','false');
  el('conversation-recording-transcript-result').hidden=true;
  el('conversation-recording-transcript-turns').replaceChildren();
}
function transcriptReply(turn){
  if(!turn.responseBody)return '';
  if(turn.responseFormat==='json'){
    try{
      const content=JSON.parse(turn.responseBody)?.choices?.[0]?.message?.content;
      return typeof content==='string'?content:'';
    }catch{return ''}
  }
  if(turn.responseFormat!=='sse')return '';
  const chunks=[];
  for(const line of turn.responseBody.split('\n')){
    if(!line.startsWith('data:'))continue;
    const data=line.slice(5).trim();
    if(!data||data==='[DONE]')continue;
    try{
      const content=JSON.parse(data)?.choices?.[0]?.delta?.content;
      if(typeof content==='string')chunks.push(content);
    }catch{}
  }
  return chunks.join('');
}
function renderConversationTranscript(recording){
  function add(parent,tag,text){
    const node=document.createElement(tag);
    node.textContent=text;
    parent.append(node);
    return node;
  }
  const rows=recording.turns.map((turn,index)=>{
    const details=document.createElement('details');
    details.open=index===recording.turns.length-1;
    add(details,'summary','Turn '+(index+1)+' · '+turn.model+(turn.route&&turn.route!==turn.model?' → '+turn.route:''));
    add(details,'p',[(turn.status===null?'':'HTTP '+turn.status),turn.outcome,turn.requestId].filter(Boolean).join(' · '));
    const reply=transcriptReply(turn);
    if(reply){
      add(details,'h4','Assistant reply');
      add(details,'pre',reply);
    }
    if(turn.inputTruncated)add(details,'p','Captured request was truncated.');
    const request=document.createElement('details');
    add(request,'summary','Captured request');
    add(request,'pre',JSON.stringify(turn.input,null,2));
    details.append(request);
    if(turn.responseTruncated)add(details,'p','Captured response was truncated.');
    if(turn.responseBody!==null){
      const response=document.createElement('details');
      add(response,'summary','Captured response'+(turn.responseFormat?' · '+turn.responseFormat.toUpperCase():''));
      add(response,'pre',turn.responseBody);
      details.append(response);
    }else add(details,'p','No response body was captured.');
    return details;
  });
  conversationTranscriptStartedAt=recording.startedAt;
  el('conversation-recording-transcript-turns').replaceChildren(...rows);
  el('conversation-recording-view').setAttribute('aria-expanded','true');
  el('conversation-recording-transcript-result').hidden=false;
}
function clearConversationReplay(){
  if(conversationReplayStartedAt===null)return;
  conversationReplayStartedAt=null;
  el('conversation-recording-replay-result').hidden=true;
  el('conversation-recording-replay-summary').textContent='';
  el('conversation-recording-replay-rows').replaceChildren();
}
function renderConversationReplay(report,startedAt){
  const rows=[];
  function row(turn,model,attempt,result,details){
    const tr=document.createElement('tr');
    for(const value of [turn,model,attempt,result,details]){
      const cell=document.createElement('td');
      cell.textContent=String(value);
      cell.className='probe-result';
      tr.append(cell);
    }
    rows.push(tr);
  }
  for(const [index,turn] of report.turns.entries()){
    if(turn.outcome==='no-parser-input'){
      row(index+1,turn.model,'—','No parser input','This turn has no saved input for the tool parser.');
      continue;
    }
    if(turn.outcome==='context-unavailable'){
      row(index+1,turn.model,'—','Tool definitions unavailable',replayOmissions[turn.reason]||'');
      continue;
    }
    for(const [attemptIndex,attempt] of turn.attempts.entries()){
      if(attempt.outcome==='unavailable'){
        row(index+1,turn.model,attemptIndex+1,'Sample unavailable',replayOmissions[attempt.reason]||'');
        continue;
      }
      const details=[...attempt.declaredTools,...attempt.issues.map(issue=>issue.path+': '+issue.reason)];
      if(attempt.requiredToolMissing)details.push('A required tool call was missing.');
      row(index+1,turn.model,attemptIndex+1,attempt.toolCalls?attempt.toolCalls+' tool call'+(attempt.toolCalls===1?'':'s'):'Text reply',details.join('\n'));
    }
    if(turn.additionalInputsOmitted)row(index+1,turn.model,'—','Additional attempts omitted','The capture reached its per-turn sample limit.');
  }
  conversationReplayStartedAt=startedAt;
  const total=report.turns.length;
  el('conversation-recording-replay-summary').textContent=total+' recorded turn'+(total===1?'':'s')+' inspected locally.';
  el('conversation-recording-replay-rows').replaceChildren(...rows);
  el('conversation-recording-replay-result').hidden=false;
}
function renderConversationRecording(status){
  conversationRecording=status;
  if(!status.hasRecording||status.recordingStartedAt!==conversationReplayStartedAt)clearConversationReplay();
  if(!status.hasRecording||status.recordingStartedAt!==conversationTranscriptStartedAt)clearConversationTranscript();
  const detail=[{
    idle:'Recording is off.',
    armed:'Waiting for the next conversation.',
    recording:'Recording in progress.',
    complete:'Recording ended.'
  }[status.state]];
  if(status.model)detail.push('Requested model: '+exportRedact(status.model)+'.');
  else if(status.state==='armed')detail.push('Any model.');
  if(status.turns>0)detail.push(status.turns+' turn'+(status.turns===1?'':'s')+' captured.');
  if(status.expiresAt)detail.push('Capture window ends '+new Date(status.expiresAt).toLocaleString()+'.');
  if(status.hasRecording)detail.push(status.state==='armed'?'Previous recording available.':'Transcript available.');
  if(status.error)detail.push('The recorder reported a problem.');
  setConversationRecordingStatus(detail.join(' '));
  updateConversationRecordingControls();
}
async function refreshConversationRecording(){
  if(!conversationRecordingAccess()||operatorBusy||document.hidden||el('panel-requests').hidden||conversationRecordingBusy||conversationRecordingRead)return;
  const read={};
  conversationRecordingRead=read;
  try{
    const status=await operatorCommand({action:'conversation-recording-status'});
    if(conversationRecordingRead===read&&conversationRecordingAccess())renderConversationRecording(status);
  }catch{
    if(conversationRecordingRead!==read||!conversationRecordingAccess())return;
    conversationRecording=null;
    clearConversationReplay();
    clearConversationTranscript();
    setConversationRecordingStatus('Recording status is unavailable.');
    updateConversationRecordingControls();
  }finally{
    if(conversationRecordingRead===read)conversationRecordingRead=null;
  }
}
async function changeConversationRecording(action){
  if(!conversationRecordingAccess()||conversationRecordingBusy||el('conversation-recording-'+action).disabled)return;
  const model=el('conversation-recording-model').value.trim();
  const generation=operatorLoginGeneration;
  const message=el('conversation-recording-message');
  message.textContent='';
  conversationRecordingRead=null;
  conversationRecordingBusy=true;
  updateConversationRecordingControls();
  try{
    const result=await operatorCommand({action:'conversation-recording-'+(action==='view'?'export':action),...(action==='arm'&&model?{model}:{})});
    if(generation!==operatorLoginGeneration||!conversationRecordingAccess())return;
    if(action==='replay'){
      if(result.replay)renderConversationReplay(result.replay,result.recordingStartedAt);
      else{
        clearConversationReplay();
        renderConversationRecording({...conversationRecording,hasRecording:false});
        message.textContent='The recording is no longer available.';
      }
    }else if(action==='view'&&result.recording){
      renderConversationTranscript(result.recording);
    }else if(action!=='export'&&action!=='view'){
      renderConversationRecording(result);
    }else if(result.recording){
      const url=URL.createObjectURL(new Blob([JSON.stringify(result.recording,null,2)],{type:'application/json'}));
      const link=document.createElement('a');
      link.href=url;
      link.download='m365-conversation-recording.json';
      try{link.click()}finally{setTimeout(()=>URL.revokeObjectURL(url),1000)}
      message.textContent='Download started. Review the recording before sharing.';
    }else{
      renderConversationRecording({...conversationRecording,hasRecording:false});
      message.textContent='The recording is no longer available.';
    }
  }catch{
    if(generation===operatorLoginGeneration&&conversationRecordingAccess())message.textContent={
      arm:'Could not start recording. Check the model and current recording status.',
      stop:'Could not stop recording. Check the current recording status.',
      view:'Could not open the transcript. Check the recording status and try again.',
      replay:'Could not replay the recording. Check the recording status and try again.',
      export:'Could not download the recording. Try again after the status refreshes.'
    }[action];
  }finally{
    if(generation===operatorLoginGeneration){
      conversationRecordingBusy=false;
      updateConversationRecordingControls();
    }
  }
}
for(const action of ['arm','stop','view','replay','export'])el('conversation-recording-'+action).addEventListener('click',()=>changeConversationRecording(action));
el('conversation-recording-hide-transcript').addEventListener('click',()=>{
  clearConversationTranscript();
  el('conversation-recording-view').focus();
});
`;
