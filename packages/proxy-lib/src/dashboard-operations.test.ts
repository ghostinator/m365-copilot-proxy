import { createContext, runInContext } from "node:vm";
import { expect, it } from "vitest";
import { dashboardResponse } from "./dashboard.js";
async function dashboard() {
  const elements = new Map<string, any>(), blobs: Blob[] = [];
  const node = () => ({ textContent: "", type: "", checked: false, value: "", hidden: false, disabled: false, children: [] as any[], dataset: {}, style: {}, listeners: {} as Record<string, Function>, attributes: {} as Record<string,string>, setAttribute(name: string,value: string) {this.attributes[name]=value}, querySelectorAll(selector: string) {return selector === "input:checked" ? this.children.flatMap(child => child.children ?? []).filter(child => child.type === "checkbox" && child.checked) : []}, addEventListener(event: string, callback: Function) { this.listeners[event] = callback; }, replaceChildren(...children: any[]) { this.children = children; }, append(...children: any[]) { this.children.push(...children); }, click() {}, focus() {} });
  const el = (id: string) => { if (!elements.has(id)) elements.set(id, node()); return elements.get(id); };
  const pending: { resolve: (value: any) => void; url: string; headers?: HeadersInit; body?: BodyInit | null }[] = [];
  const context = createContext({ Option: class { constructor(public text: string, public value: string) {} }, document: { getElementById: el, createElement: node }, fetch: (url: string, init?: RequestInit) => new Promise(resolve => pending.push({ resolve, url, headers: init?.headers, body: init?.body })), AbortController, AbortSignal, URLSearchParams, Blob, URL: { createObjectURL(blob: Blob) { blobs.push(blob); return "blob:synthetic"; }, revokeObjectURL() {} }, setInterval: () => 0, clearTimeout: () => {}, setTimeout: () => 0 });
  runInContext(await dashboardResponse("/dashboard-script")!.text(), context);
  return { el, context, pending, blobs };
}
it("exports only saved-page metadata and redacts diagnostics without leaking operator/application credentials", async () => {
  const { context } = await dashboard();
  const record = { id: "example", address: "192.0.2.1", endpoint: "/v1/chat/completions", diagnostic: { message: "Bearer private-token m365_operator_abcdefghijklmnopqrstuvwxyz0123456789 password=secret" }, headers: { authorization: "private-header" }, prompt: "private-prompt", apiKey: "private-key" };
  runInContext(`sourceRecords=${JSON.stringify([record])}`, context);
  const text = runInContext("JSON.stringify(exportRequestPage())", context);
  expect(text).toContain("192.0.2.1"); expect(text).toContain("[redacted");
  expect(text).not.toMatch(/private-token|abcdefghijklmnopqrstuvwxyz|password=secret|private-header|private-prompt|private-key/);
  expect(JSON.parse(text).records).toHaveLength(1);
});
it("ignores a newly created token arriving after the operator locks the dashboard", async () => {
  const { el, context, pending } = await dashboard();
  runInContext("operatorToken='grant';operatorExpiry=Date.now()+60000;managementAction({action:'key-create',label:'Example'})", context);
  expect(pending[1].url).toBe("/v1/proxy/operator");
  runInContext("lockOperator()", context);
  pending[1].resolve({ ok: true, json: async () => ({ token: "must-not-display" }) });
  await new Promise(resolve => setImmediate(resolve));
  expect(el("created-key-token").value).toBe(""); expect(el("created-key").hidden).toBe(true);
  expect(el("key-management").disabled).toBe(true);
});

it("renders alert evidence as text, preserves draft settings, and locks acknowledgement controls", async () => {
  const { el, context } = await dashboard();
  const alerts = { settings: { enabled: true, failures: true, throttling: true, authentication: true, storage: true,
    windowMinutes: 5, minRequests: 10, minFailures: 5, failurePercent: 50, sustainSeconds: 60, minFreeMiB: 0 },
    active: [{ id: "incident", rule: "failures", opened_ms: 1000, last_seen_ms: 2000, acknowledged_ms: null, evidence: "<img src=x>" }],
    events: [{ seq: 1, rule: "failures", event: "opened", at_ms: 1000, evidence: "<script>private text</script>" }],
    total: 1, offset: 0, limit: 20, checkedAt: 2000, running: true, error: null };
  runInContext("operatorToken='grant';renderAlerts("+JSON.stringify(alerts)+")", context);
  expect(el("alert-incidents").children[0].children[0].textContent).toContain("<img src=x>");
  expect(el("alert-events").children[0].textContent).toContain("<script>private text</script>");
  expect(el("alert-incidents").children[0].children[1].disabled).toBe(false);
  el("alerts-minRequests").value = "25"; el("alerts-minRequests").listeners.input();
  runInContext("renderAlerts("+JSON.stringify(alerts)+")", context);
  expect(el("alerts-minRequests").value).toBe("25");
  runInContext("lockOperator()", context);
  expect(el("alert-settings").disabled).toBe(true);
  expect(el("alert-incidents").children[0].children[1].disabled).toBe(true);
  runInContext("clearStatus('Disconnected')", context);
  expect(el("alert-incidents").children).toHaveLength(0);
  expect(el("alert-events").children).toHaveLength(0);
});

it("clears notification credentials and ignores late configuration responses after locking", async () => {
  const { el, context, pending } = await dashboard();
  el("notification-url").value = "https://example.invalid/private-hook"; el("notification-password").value = "private-password";
  runInContext("operatorToken='grant';operatorExpiry=Date.now()+60000;notificationAction({action:'notifications-status',offset:0})", context);
  runInContext("lockOperator()", context);
  pending[1].resolve({ ok: true, json: async () => ({ destinations: [{ id: "late", label: "must-not-restore" }], deliveries: [], total: 0, offset: 0 }) });
  await new Promise(resolve => setImmediate(resolve));
  expect(el("notification-url").value).toBe(""); expect(el("notification-password").value).toBe("");
  expect(el("notification-choice").children).toHaveLength(0); expect(el("notification-controls").disabled).toBe(true);
  const before = pending.length; el("notification-test").listeners.click(); expect(pending.length).toBe(before);
  expect(el("notification-message").textContent).toContain("Preview this destination");
});

it("explains disabled destinations, enables testing only after activation, and selects a saved destination", async () => {
  const { el, context, pending } = await dashboard();
  const destination = { id: "teams", label: "Teams", type: "webhook", format: "teams", enabled: false, revision: 1 };
  const state = { destinations: [destination], deliveries: [], total: 0, offset: 0 };
  runInContext("operatorToken='grant';operatorExpiry=Date.now()+60000;renderNotifications(" + JSON.stringify(state) + ")", context);
  expect(el("notification-choice").value).toBe("teams");
  expect(el("notification-selected-status").textContent).toContain("DISABLED: nothing will be sent");
  expect(el("notification-enable").disabled).toBe(false); expect(el("notification-test").disabled).toBe(true);
  runInContext("renderNotifications(" + JSON.stringify({ ...state, destinations: [{ ...destination, enabled: true }] }) + ")", context);
  expect(el("notification-test").disabled).toBe(false); expect(el("notification-enable").disabled).toBe(true);
  runInContext("notificationAction({action:'notifications-save'})", context);
  pending[1].resolve({ ok: true, json: async () => ({ ...state, destinations: [destination, { ...destination, id: "new", label: "New" }] }) });
  await new Promise(resolve => setImmediate(resolve));
  expect(el("notification-choice").value).toBe("new");
  expect(el("notification-selected-status").textContent).toContain("New · DISABLED");
  runInContext("lockOperator()", context);
  expect(el("notification-selected-status").textContent).not.toContain("New");
});

it("shows removal acknowledgement and busy feedback, sends the selected ID, and confirms removal", async () => {
  const { el, context, pending } = await dashboard();
  const state = { destinations: [{ id: "teams12", label: "teams12", enabled: false, revision: 1, type: "webhook" }], deliveries: [], total: 0, offset: 0 };
  runInContext("operatorToken='grant';operatorExpiry=Date.now()+60000;renderNotifications(" + JSON.stringify(state) + ")", context);
  el("notification-remove").listeners.click();
  expect(el("notification-message").textContent).toContain("removal acknowledgement");
  expect(pending).toHaveLength(1);
  el("notification-remove-confirm").checked = true;
  runInContext("operatorBusy=true", context); el("notification-remove").listeners.click();
  expect(el("notification-message").textContent).toContain("Another management operation");
  runInContext("operatorBusy=false", context); el("notification-remove").listeners.click();
  expect(pending).toHaveLength(2);
  pending[1].resolve({ ok: true, json: async () => ({ ...state, destinations: [] }) });
  await new Promise(resolve => setImmediate(resolve));
  expect(el("notification-message").textContent).toContain("Destination removed");
  expect(el("notification-remove-confirm").checked).toBe(false); expect(el("notification-remove").disabled).toBe(true);
});

it("selects API email fields and clears provider credentials on lock", async () => {
  const { el, context } = await dashboard();
  runInContext("notificationAction=command=>globalThis.capturedNotification=command", context);
  for (const type of ["postal", "sendgrid"]) {
    el("notification-type").value = type; el("notification-type").listeners.change();
    expect(el("notification-email-api").hidden).toBe(false);
    expect(el("notification-"+type).hidden).toBe(false);
    expect(el("notification-webhook").hidden).toBe(true); expect(el("notification-smtp").hidden).toBe(true);
    el("notification-api-key").value = "private-provider-key"; el("notification-api-from").value = "private@example.com";
    el("notification-api-to").value = "recipient@example.com"; el("notification-postal-url").value = "https://private.example.com";
    el("notification-rules").value = "failures, storage"; el("notification-events").value = "opened";
    el("notification-region").value = "eu"; el("notification-postal-http").checked = false;
    el("notification-save").listeners.click();
    const command = runInContext("capturedNotification", context);
    expect(command.action).toBe("notifications-save");
    expect(command.destination.config).toMatchObject({ type, apiKey: "private-provider-key", from: "private@example.com", to: ["recipient@example.com"] });
    expect(command.destination.config).not.toHaveProperty("password");
    expect(type === "postal" ? command.destination.config.url : command.destination.config.region).toBe(type === "postal" ? "https://private.example.com" : "eu");
    runInContext("lockOperator()", context);
    for (const id of ["api-key", "api-from", "api-to", "postal-url"]) expect(el("notification-"+id).value).toBe("");
  }
});

it("saves ntfy fields separately from email/webhook settings and clears private topic/token on lock", async () => {
  const { el, context } = await dashboard(); runInContext("notificationAction=command=>globalThis.capturedNotification=command", context);
  el("notification-type").value = "ntfy"; el("notification-type").listeners.change();
  expect(el("notification-ntfy").hidden).toBe(false); expect(el("notification-email-api").hidden).toBe(true); expect(el("notification-webhook").hidden).toBe(true);
  el("notification-ntfy-url").value = "https://push.example.invalid"; el("notification-topic").value = "private-topic"; el("notification-ntfy-token").value = "private-token"; el("notification-ntfy-http").checked = false;
  el("notification-rules").value = "storage"; el("notification-events").value = "opened"; el("notification-save").listeners.click();
  expect(runInContext("capturedNotification.destination.config", context)).toMatchObject({ type: "ntfy", url: "https://push.example.invalid", topic: "private-topic", bearer: "private-token", allowHttp: false });
  runInContext("lockOperator()", context);
  for (const id of ["ntfy-url", "topic", "ntfy-token"]) expect(el("notification-"+id).value).toBe("");
});

it("ignores a password-login result arriving after Lock and clears password fields", async () => {
  const { el, context, pending } = await dashboard(); el("admin-password").value = "private administrator password";
  const submit = el("admin-login").listeners.submit({ preventDefault() {} });
  expect(el("admin-password").value).toBe(""); runInContext("lockOperator()", context);
  pending[1].resolve({ ok: true, json: async () => ({ token: "must-not-activate", expiresAt: new Date(Date.now()+60_000).toISOString() }) });
  await submit; expect(runInContext("operatorToken", context)).toBe(""); expect(el("admin-settings").disabled).toBe(true);
});

it("starts a clean destination draft without sending a request and requires sign-in before creation", async () => {
  const { el, context, pending } = await dashboard(); const requests = pending.length;
  el("notification-add").listeners.click(); expect(el("operator-message").textContent).toContain("Sign in");
  runInContext("operatorToken='grant'",context); el("notification-replace").checked=true; el("notification-url").value="private-draft";
  el("notification-add").listeners.click(); expect(el("notification-replace").checked).toBe(false); expect(el("notification-url").value).toBe("");
  expect(el("notification-type").value).toBe("webhook"); expect(pending.length).toBe(requests);
});

it("saves a restore-compatible manifest without internal fields and clears it on lock", async () => {
  const { el, context, blobs } = await dashboard(), id="12345678-1234-4234-8234-123456789abc";
  const backup={version:1,id,createdAt:"2026-10-25T00:00:00.000Z",bytes:4096,sha256:"a".repeat(64),schema:5,requests:2,modelReports:0,verified:true};
  el("backup-choice").value=id;
  await runInContext("operatorToken='grant';operatorCommand=async()=>("+JSON.stringify({url:"/v1/proxy/download/b_"+"a".repeat(43),backup})+");historyAction('download')",context);
  expect(el("backup-manifest").disabled).toBe(false); el("backup-manifest").listeners.click();
  const manifest=JSON.parse(await blobs[0].text()); expect(manifest.id).toBe(id); expect(manifest.sha256).toBe(backup.sha256); expect(manifest).not.toHaveProperty("verified");
  runInContext("lockOperator()",context); expect(el("backup-manifest").disabled).toBe(true); expect(runInContext("backupManifest",context)).toBeNull();
});

it("preserves schedule drafts during status refresh and locks scheduling controls",async()=>{
 const {el,context}=await dashboard();const state={available:true,settings:{enabled:false,intervalHours:24},nextAt:null,inProgress:false,lastRun:null,runs:[],total:0,offset:0,error:null};
 runInContext("operatorToken='grant';renderBackupSchedule("+JSON.stringify(state)+")",context);
 runInContext("renderBackupScheduleSummary("+JSON.stringify(state)+")",context);expect(el("backup-schedule-next").disabled).toBe(true);expect(el("backup-schedule-previous").disabled).toBe(true);
 el("backup-schedule-enabled").checked=true;el("backup-schedule-hours").value="6";el("backup-schedule-hours").listeners.change();
 runInContext("renderBackupSchedule("+JSON.stringify(state)+")",context);expect(el("backup-schedule-enabled").checked).toBe(true);expect(el("backup-schedule-hours").value).toBe("6");
 runInContext("lockOperator()",context);expect(el("backup-schedule-controls").disabled).toBe(true);expect(el("backup-schedule-runs").children).toHaveLength(0);
});


it("preserves a low-space threshold draft and renders partial storage measurements explicitly", async () => {
  const { el, context } = await dashboard();
  runInContext("operatorToken='grant';renderAlerts({settings:{minFreeMiB:0},active:[],events:[],total:0,offset:0})", context);
  el("alerts-minFreeMiB").value = "2048"; el("alerts-minFreeMiB").listeners.input();
  runInContext("renderAlerts({settings:{minFreeMiB:0},active:[],events:[],total:0,offset:0})", context);
  expect(el("alerts-minFreeMiB").value).toBe("2048");
  runInContext("renderStoragePlanning({growth:{freeBytes:null,logicalBytes:0,records:0,status:'insufficient-samples',recentRequests:0,observedMs:0},footprint:{persistent:true,complete:false,totalBytes:100,checkedAt:0,categories:{backups:{bytes:100,files:1}}}})", context);
  expect(el("storage-footprint").textContent).toContain("lower bound"); expect(el("storage-footprint").textContent).toContain("backups");
  runInContext("renderStoragePlanning(null)", context); expect(el("storage-footprint").textContent).toBe("");
});


it("edits per-model thresholds without polling overwrites and saves exact model rules", async () => {
 const {el,context}=await dashboard();
 const a={settings:{enabled:true,failures:false,throttling:false,authentication:true,storage:true,minFreeMiB:0,windowMinutes:5,minRequests:10,minFailures:5,failurePercent:50,sustainSeconds:60,models:[]},active:[],events:[],total:0,offset:0};
 runInContext("operatorToken='grant';renderAlerts("+JSON.stringify(a)+");alertAction=command=>globalThis.savedAlerts=command",context);
 el('alerts-model-add').listeners.click();
 runInContext("modelAlertRows[0].model.value='claude-sonnet';modelAlertRows[0].minRequests.value='20'",context);
 runInContext("renderAlerts("+JSON.stringify(a)+")",context);
 expect(runInContext('readModelAlertRules()[0].model',context)).toBe('claude-sonnet');
 el('alerts-save').listeners.click();const saved=JSON.parse(runInContext('JSON.stringify(savedAlerts)',context));
 expect(saved.settings.models).toEqual([{model:'claude-sonnet',failures:true,throttling:true,minRequests:20,minFailures:5,failurePercent:50}]);
 runInContext("modelAlertRows[0].remove.listeners.click()",context);expect(runInContext('readModelAlertRules().length',context)).toBe(0);
 runInContext("lockOperator()",context);el('alerts-model-add').listeners.click();expect(runInContext('readModelAlertRules().length',context)).toBe(0);
});


it("charts only complete storage points, breaks gaps, and shows signed measured change", async () => {
 const {el,context}=await dashboard();const h=3600000;
 const point=(hour: number,complete=true)=>({hour,at:hour*h,activityBytes:10,operationsBytes:20,backupsBytes:30,logsBytes:40,totalBytes:100,freeBytes:null,complete});
 const data={available:true,from:0,to:6*h,bucketHours:1,totalInRange:5,completeInRange:4,change:{bytes:-50,from:0,to:6*h},points:[point(0),point(1),point(2,false),point(3),point(6)]};
 runInContext('renderStorageTrend('+JSON.stringify(data)+')',context);
 const path=el('storage-line-totalBytes').attributes.d;expect(path.match(/M/g)).toHaveLength(3);expect(path.match(/L/g)).toHaveLength(1);
 expect(el('storage-history-change').textContent).toContain('−');expect(el('storage-history-rows').children).toHaveLength(5);
 expect(el('storage-history-rows').children[2].children.at(-1).textContent).toContain('Partial');
 runInContext('clearStorageTrend()',context);expect(el('storage-line-totalBytes').attributes.d).toBe('');expect(el('storage-history-rows').children).toHaveLength(0);
});

it("ignores late storage history responses after changing range or clearing authentication", async () => {
 const {el,context,pending}=await dashboard();el('storage-history-range').value='24h';runInContext('loadStorageTrend(true)',context);
 el('storage-history-range').value='7d';runInContext('loadStorageTrend(true)',context);
 pending[1].resolve({ok:true,json:async()=>({available:true,totalInRange:999,completeInRange:0,points:[],bucketHours:1})});await new Promise(r=>setImmediate(r));
 expect(el('storage-history-status').textContent).not.toContain('999');
 runInContext('clearStorageTrend()',context);pending[2].resolve({ok:true,json:async()=>({available:true,totalInRange:123,completeInRange:0,points:[],bucketHours:1})});await new Promise(r=>setImmediate(r));expect(el('storage-history-status').textContent).not.toContain('123');
});


it('labels chart axes and exposes exact interval values on focus and tap',async()=>{
 const {el,context}=await dashboard();el('performance-metric').value='total';
 const data={total:3,succeeded:2,failed:1,cancelled:0,successRate:2/3,bucketMs:60000,buckets:[{at:100000,total:3,succeeded:2,failed:1,cancelled:0,durationMs:5000,firstByteMs:400,queueMs:100}]};
 runInContext('renderPerformance('+JSON.stringify(data)+')',context);
 expect(el('performance-y-label').textContent).toContain('Completed chat requests');expect(el('performance-y-ticks').children.map((n:{textContent:string})=>n.textContent)).toEqual(['4','3','2','1','0']);
 expect(el('performance-x-ticks').children).toHaveLength(3);const bar=el('performance-chart').children[0];bar.listeners.focus();expect(el('performance-point').textContent).toContain('3 requests');expect(bar.attributes['aria-label']).toContain('1 errors');
 el('performance-metric').value='durationMs';runInContext('renderPerformanceChart()',context);expect(el('performance-y-label').textContent).toContain('(ms)');el('performance-chart').children[0].listeners.click();expect(el('performance-point').textContent).toContain('5000 ms');
});


it('clears private maintenance/profile state on lock and ignores a late management response',async()=>{
 const {el,context,pending}=await dashboard();runInContext("operatorToken='grant';operatorExpiry=Date.now()+60000;maintenanceAccess(true);maintenanceAction({action:'profile-list'})",context);
 runInContext('lockOperator()',context);pending[1].resolve({ok:true,json:async()=>({profiles:[{label:'private app',defaultModel:'claude-sonnet',active:true}],keys:[]})});await new Promise(r=>setImmediate(r));
 expect(el('profile-controls').disabled).toBe(true);expect(el('update-controls').disabled).toBe(true);expect(el('profile-list').children).toHaveLength(0);expect(el('update-notes').textContent).toBe('');
});
it("attaches the connected application key to same-origin operator commands, sign-in and sign-out", async () => {
  const { el, context, pending } = await dashboard();
  const command = runInContext("key='application-credential';operatorToken='grant';operatorExpiry=Date.now()+60000;operatorCommand({action:'unlock'})", context);
  expect(pending[1]).toMatchObject({ url: "/v1/proxy/operator", headers: {
    Authorization: "Bearer application-credential", "X-M365-Operator": "grant",
  } });
  pending[1].resolve({ ok: true, json: async () => ({}) });

  await command;
  const login = el("admin-login").listeners.submit({ preventDefault() {} });
  expect(pending[2]).toMatchObject({ url: "/v1/proxy/operator", headers: { Authorization: "Bearer application-credential" } });
  pending[2].resolve({ ok: false, json: async () => ({ error: { message: "test sign-in result" } }) });
  await login;

  runInContext("operatorToken='m365_admin_test'", context);
  el("operator-lock").listeners.click();
  expect(pending[3]).toMatchObject({ url: "/v1/proxy/operator", headers: {
    Authorization: "Bearer application-credential", "X-M365-Operator": "m365_admin_test",
  } });
  pending[3].resolve({ ok: true });
});


it("identifies the connected key and links to operator sign-in from an empty application view", async () => {
  const { el, pending } = await dashboard();
  pending[0].resolve({ok:true,json:async()=>({
    scope:"application",applicationLabel:"Fixture app",instance:{id:"fixture"},models:[],
    sources:{summary:{applicationRequests:0,chats:0,failed:0,cancelled:0},recent:[],history:{total:0,offset:0,limit:20}},
  })});
  await new Promise(resolve => setImmediate(resolve));
  expect(el("message").textContent).toContain("Fixture app");
  expect(el("scope-actions").hidden).toBe(false);
  el("scope-operator").listeners.click();
  expect(el("panel-settings").hidden).toBe(false);
});

it("loads model usage when entering Models through a direct section link", async () => {
  const { context, pending } = await dashboard();
  runInContext("selectTab('models')",context);
  expect(pending.some(request => request.url.startsWith("/v1/proxy/model-info?"))).toBe(true);
});


it("shows all-account request data and the account picker without unlocking controls", async () => {
  const { el, pending } = await dashboard();
  pending[0].resolve({ok:true,json:async()=>({
    scope:"viewer",ready:true,instance:{id:"fixture"},accounts:[{id:"original",label:"Original account"}],
    models:["gpt-6.1-sol"],live:[],
    sources:{summary:{applicationRequests:4,chats:4,total:4,selfChecks:0,failed:0,cancelled:0,systems:1,responseBytes:0,averageDurationMs:null},
      recent:[],history:{total:4,offset:0,limit:20},systems:[],labels:{},modelActivity:[],keyActivity:[]},
  })});
  await new Promise(resolve => setImmediate(resolve));
  expect(el("message").textContent).toContain("All accounts");
  expect(el("chat-count").textContent).toBe("4 saved chat requests");
  expect(el("model-account-label").hidden).toBe(false);
  expect(el("model-account").children.map((option: { value: string }) => option.value)).toContain("original");
  expect(el("request-export").disabled).toBe(true);
});


it("lists enrolled accounts on Accounts without starting Microsoft sign-in", async () => {
  const { el, context, pending } = await dashboard();
  const html = await dashboardResponse("/dashboard")!.text();
  expect(html).toContain('id="tab-accounts"');
  pending[0].resolve({ok:true,json:async()=>({
    scope:"viewer",ready:true,instance:{id:"fixture"},accounts:[{id:"original",label:"Original account",enabled:true,state:"ready"}],
    models:[],live:[],
    sources:{summary:{applicationRequests:0,chats:0,total:0,selfChecks:0,failed:0,cancelled:0,systems:0,responseBytes:0,averageDurationMs:null},
      recent:[],history:{total:0,offset:0,limit:20},systems:[],labels:{},modelActivity:[],keyActivity:[]},
  })});
  await new Promise(resolve => setImmediate(resolve));
  runInContext("selectTab('accounts')",context);
  expect(el("accounts-list").children[0].textContent).toContain("Original account");
  expect(el("enrollment-controls").disabled).toBe(true);
  expect(pending.some(request => request.url === "/v1/proxy/operator")).toBe(false);
});


it("previews one selected application and applies only the signed quick routing proposal", async () => {
  const { el, context, pending } = await dashboard();
  const config = {
    revision: "routing-fixture", keys: [{ id: "client", label: "App" }],
    accounts: [{ id: "original", label: "Original", state: "ready" }, { id: "second", label: "Second", state: "disabled" }],
    policy: { accounts: [{ id: "original", enabled: true }], keys: [{ keyId: "client", accounts: ["original"], models: ["gpt-6.1-sol"] }],
      models: [{ modelId: "gpt-6.1-sol", accounts: ["original"] }] },
  };
  runInContext(`key='app-credential';operatorToken='grant';operatorExpiry=Date.now()+60000;
    renderEnrollmentRouting(${JSON.stringify(config)});
    el('quick-account').value='second';el('quick-key').value='client';el('quick-strategy').value='rotate';selectQuickModels();el('quick-strategy').listeners.change()`,context);
  const request = pending[1];
  expect(JSON.parse(String(request.body))).toEqual({action:"account-routing-quick-preview",revision:"routing-fixture",accountId:"second",keyId:"client",strategy:"rotate",modelIds:["gpt-6.1-sol"]});
  const proposal = {revision:"routing-fixture",previewDigest:"signed",policy:{accounts:[]},models:["gpt-6.1-sol"],accountOrder:{"gpt-6.1-sol":["original","second"]},losesLegacyFallback:true};
  request.resolve({ok:true,json:async()=>proposal});
  await new Promise(resolve=>setImmediate(resolve));
  expect(el("quick-routing-status").textContent).toContain("Older chats");
  expect(el("quick-routing-models").children[0].textContent).toBe("gpt-6.1-sol · Original, Second");
  expect(el("quick-apply").disabled).toBe(false);
  runInContext("quickRoute(true)",context);
  expect(JSON.parse(String(pending[2].body))).toEqual({action:"account-routing-quick-apply",revision:"routing-fixture",previewDigest:"signed",policy:{accounts:[]},keyId:"client"});
});

it("shows timestamped worker observations alongside aggregate readiness", async () => {
  const { el, context, pending } = await dashboard();
  runInContext("key='app-credential';operatorToken='grant';operatorExpiry=Date.now()+60000;renderEnrollmentRouting({keys:[],models:[],accounts:[],policy:{accounts:[]}})", context);
  const completion = el("check-all-accounts").listeners.click();
  expect(JSON.parse(String(pending[1].body))).toEqual({ action: "account-checks" });
  const timestamp = "2026-11-27T18:00:00.000Z";
  pending[1].resolve({ ok: true, json: async () => ({
    ready: true, timestamp, accounts: [
      { id: "primary", label: "Primary", state: "ready-unrouted", enrolled: true, enabled: true, workerAuth: "ready", registry: "match", routeCount: 0, timestamp },
      { id: "secondary", label: "Secondary", state: "sign-in-required", enrolled: true, enabled: true, workerAuth: "sign-in-required", registry: "unknown", routeCount: 2, timestamp },
    ], recentAssignments: [{ accountId: "secondary", timestamp }],
  }) });
  await completion;
  expect(el("account-checks-status").textContent).toContain("Service readiness: Ready");
  const values = el("account-checks-results").children.map((row: { children: { textContent: string }[] }) => row.children.map(cell => cell.textContent));
  const checked = new Date(timestamp).toLocaleString();
  expect(values).toEqual([
    ["Primary (primary)", "Ready with no traffic routes", "Yes", "Yes", "Authenticated", "Match", "0", checked],
    ["Secondary (secondary)", "Sign-in required", "Yes", "Yes", "Sign-in required", "Unknown", "2", checked],
  ]);
  expect(el("account-assignment-results").children[0].textContent).toBe("secondary · " + checked);
});

it("requires quota consent and verifies one configured model in the application's account order", async () => {
  const { el, context, pending } = await dashboard();
  const model = "fixture-model";
  const config = {
    revision: "routing-fixture", keys: [{ id: "client", label: "App" }], models: [model],
    accounts: [
      { id: "primary", label: "Primary", enabled: true, state: "ready" },
      { id: "secondary", label: "Secondary", enabled: true, state: "ready" },
      { id: "disabled", label: "Disabled", enabled: false, state: "disabled" },
    ],
    policy: {
      accounts: [{ id: "primary" }, { id: "secondary" }, { id: "disabled" }],
      keys: [{ keyId: "client", models: [model], accounts: ["secondary", "disabled", "primary"] }],
      models: [{ modelId: model, accounts: ["primary", "secondary", "disabled"] }],
    },
  };
  runInContext("key='app-credential';operatorToken='grant';operatorExpiry=Date.now()+60000;renderEnrollmentRouting(" + JSON.stringify(config) + ")", context);
  el("verify-account-app").value = "client";
  el("verify-account-app").listeners.change();
  el("verify-account-model").value = model;
  el("verify-account-model").listeners.change();
  const choices = el("verify-account-target").children.map((option: { value: string }) => option.value);
  expect(choices).toEqual(["", "*", "secondary", "primary"]);
  el("verify-account-target").value = "*";
  el("verify-account-target").listeners.change();
  await el("verify-account-form").listeners.submit({ preventDefault() {} });
  expect(pending).toHaveLength(1);
  el("verify-account-confirm").checked = true;
  const completion = el("verify-account-form").listeners.submit({ preventDefault() {} });
  expect(JSON.parse(String(pending[1].body))).toEqual({ action: "account-model-verify", keyId: "client", model, confirm: true });
  pending[1].resolve({ ok: true, json: async () => ({
    results: [{ status: "throttled", accountId: "secondary", model, timestamp: "2026-11-27T18:00:00.000Z" }], stopped: true,
  }) });
  await completion;
  expect(el("verify-account-status").textContent).toContain("stopped");
  expect(el("verify-account-results").children[0].textContent).toContain("Secondary (secondary) · fixture-model · Throttled");
  expect(el("verify-account-confirm").checked).toBe(false);
});
