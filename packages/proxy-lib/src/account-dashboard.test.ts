import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpActivity } from "./http-activity.js";
import { accountDashboardSources, type DashboardScope } from "./dashboard-account-routing.js";

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { AccountGateway } from "./account-gateway.js";
import { AffinityStore } from "./account-affinity.js";
import { AccountRoutingStore } from "./account-routing-policy.js";
import { ApiKeyStore } from "./api-keys.js";
import { dashboardResponse } from "./dashboard.js";
import { accountRoutingScript } from "./dashboard-account-routing-ui.js";
import { createApp } from "./index.js";
import { operatorAccess } from "./operator-access.js";
import { gatewayObservationKey, UsageObservations } from "./usage-observations.js";

describe("account gateway dashboard reads", () => {
  it("filters saved rows by the authenticated stable key and ignores a forged filters key", () => {
    const activity = new HttpActivity();
    try {
      const a = { id: randomUUID(), label: "First app" };
      const b = { id: randomUUID(), label: "Other app" };
      for (const key of [a, b]) {
        const trace = activity.begin("GET", "/v1/models")!;
        trace.applicationKey(key);
        trace(200);
      }
      const scope: DashboardScope = { role: "application", keyId: a.id, label: a.label };
      const own = accountDashboardSources(activity, { requestKey: b.id }, scope);
      expect(own.history.total).toBe(1);
      expect(own.recent[0].apiKeyLabel).toBe(a.label);
      expect(JSON.stringify(own)).not.toContain(b.label);
      const aggregate = accountDashboardSources(activity, {}, { role: "aggregate" });
      expect(aggregate.recent).toEqual([]);
      expect(aggregate.summary.total).toBe(2);
    } finally { activity.sources.close(); }
  });
});
const model = "claude-opus";
const bindings = new Map([["alpha", "a".repeat(64)], ["beta", "b".repeat(64)], ["gamma", "c".repeat(64)]]);
const dispose: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of dispose.splice(0)) await cleanup();
  vi.unstubAllEnvs();
});

function gatewayFixture() {
  const directory = mkdtempSync(join(tmpdir(), "m365-account-dashboard-"));
  const keys = new ApiKeyStore(directory);
  const first = keys.create("First fixture app");
  const second = keys.create("Second fixture app");
  const routing = new AccountRoutingStore(directory);
  routing.save("missing", {
    version: 1, defaultAccountOrder: "deny",
    accounts: [{ id: "alpha", label: "Private Alpha", enabled: true, identityRef: bindings.get("alpha")! },
      { id: "beta", label: "Private Beta", enabled: true, identityRef: bindings.get("beta")! }],
    keys: [{ keyId: first.id, models: [model], accounts: ["alpha"] }, { keyId: second.id, models: ["gpt-5.5"], accounts: ["beta"] }],
    models: [{ modelId: model, accounts: ["alpha"] }, { modelId: "gpt-5.5", accounts: ["beta"] }],
  });
  const done = Promise.withResolvers<{ model: string; status: number; upstreamAttempts: number; upstreamFailures: number; quota?: { metering?: Record<string, number>; exhaustedUntil?: number } }>();
  const enrollment = new Map(bindings);
  const workers = {
    enrolledIds: () => [...enrollment.keys()], enrolledBinding: (id: string) => enrollment.get(id), status: () => ({ state: "ready" as const }),
    start: async () => ({ state: "ready" as const }), close: async () => {},
    run: vi.fn(async () => ({ status: 200, headers: new Headers({ "content-type": "text/event-stream" }),
      body: new ReadableStream<Uint8Array>({ pull(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"id":"chat-test","model":"claude-opus","choices":[{"delta":{"role":"assistant"}}]}\n\n'));
      } }, { highWaterMark: 0 }), completion: done.promise })),
  };
  const gateway = new AccountGateway({ keys, routing, affinity: new AffinityStore(directory), workers });
  const app = createApp({}, gateway);
  const grant = "m365_admin_fixture";
  const allows = vi.spyOn(operatorAccess, "allows").mockImplementation(req =>
    req.headers.get("origin") === new URL(req.url).origin && req.headers.get("x-m365-operator") === grant);
  dispose.push(async () => { allows.mockRestore(); await app.close(); rmSync(directory, { recursive: true, force: true }); });
  function get(path: string, headers: HeadersInit = {}, remoteAddress?: string) {
    return app.fetch(new Request("http://localhost" + path, { headers }), { remoteAddress });
  }
  function post(path: string, body: object, headers: HeadersInit = {}, remoteAddress?: string) {
    return app.fetch(new Request("http://localhost" + path, { method: "POST", headers: new Headers({ "Content-Type": "application/json", ...headers }), body: JSON.stringify(body) }), { remoteAddress });
  }
  const signed = { "x-m365-operator": grant, origin: "http://localhost" };
  return { gateway, get, post, workers, done, routing, directory, first, second, signed, enrollment,
    auth: (key: { token: string }) => ({ Authorization: "Bearer " + key.token }),
    command: (body: object, headers = signed) => post("/v1/proxy/operator", body, headers) };
}

it("keeps operator, two applications, and allowlisted aggregate views isolated", async () => {
  const f = gatewayFixture();
  vi.stubEnv("M365_DASHBOARD_READ_IPS", "192.0.2.10");
  const empty = await (await f.get("/v1/proxy/status", f.auth(f.first))).json();
  expect(empty).toMatchObject({ scope: "application", applicationLabel: "First fixture app", sources: { recent: [] } });
  for (const key of [f.first, f.second]) { const response = await f.get("/v1/models", f.auth(key)); expect(response.status).toBe(200); await response.json(); }
  const operator = await (await f.get("/v1/proxy/status", { "x-m365-operator": f.signed["x-m365-operator"], "sec-fetch-site": "same-origin" })).json();
  expect(operator.scope).toBe("operator");
  expect(operator.apiKeys.keys).toHaveLength(2);
  expect(operator.sources.recent).toEqual(expect.arrayContaining([expect.objectContaining({ accountLabel: "Legacy / unassigned" })]));
  const routing = await (await f.command({ action: "account-routing-status" })).text();
  expect(routing).toContain("Private Alpha");
  expect(routing).not.toContain(bindings.get("alpha"));
  for (const [own, other] of [[f.first, f.second], [f.second, f.first], [f.first, f.second]]) {
    const status = await (await f.get("/v1/proxy/status?requestKey=" + other.id, f.auth(own))).json();
    expect(status.scope).toBe("application");
    expect(status.sources.recent).toHaveLength(1);
    expect(status.sources.recent[0].apiKeyId).toBe(own.id);
    expect(JSON.stringify(status)).not.toMatch(new RegExp(other.id + "|Private Alpha|accountId|diagnostic|allowance|backup"));
    expect((await f.get("/v1/proxy/checks", f.auth(own))).status).toBe(403);
    expect((await f.get("/v1/proxy/storage-history", f.auth(own))).status).toBe(403);
    expect((await f.get("/v1/proxy/metrics", f.auth(own))).status).toBe(403);
  }
  const aggregate = await (await f.get("/v1/proxy/status", {}, "192.0.2.10")).json();
  expect(aggregate).toMatchObject({ scope: "aggregate", sources: { recent: [], summary: { total: 2 } } });
  expect(JSON.stringify(aggregate)).not.toMatch(/fixture app|Private Alpha|allowance/);
  expect((await f.get("/v1/proxy/status", { authorization: "Bearer invalid" }, "192.0.2.10")).status).toBe(401);
  expect((await f.post("/v1/proxy/operator", { action: "backup-list" }, { ...f.auth(f.first), origin: "http://localhost" })).status).toBe(403);
  expect((await f.post("/v1/proxy/operator", { action: "export-create", query: {}, format: "json" }, { ...f.auth(f.first), origin: "http://localhost" })).status).toBe(403);

  const models = await (await f.get("/v1/proxy/model-info", f.auth(f.first))).json();
  expect(models.catalog.map((item: { id: string }) => item.id)).toEqual([model]);
  expect(JSON.stringify(models)).not.toMatch(/allowance|budget|Private Alpha/);
  const check = await f.post("/v1/proxy/model-check", { model }, f.signed);
  expect(check.status).toBe(409);
  expect((await check.json()).error.type).toBe("model_check_unavailable");
  expect(f.workers.run).toHaveBeenCalledTimes(0);
});

it("allows trusted dashboard peers to read all accounts without authorizing changes", async () => {
  const f = gatewayFixture();
  const peer = "192.0.2.10";
  vi.stubEnv("M365_DASHBOARD_FULL_READ_IPS", peer);
  for (const key of [f.first, f.second]) await (await f.get("/v1/models", f.auth(key))).json();
  const path = "/v1/proxy/status";
  const response = await f.get(path, {}, peer);
  expect(response.status).toBe(200);
  const viewer = await response.json();
  expect(viewer).toMatchObject({ scope: "viewer", accounts: [{ id:"alpha", label:"Private Alpha" }, { id:"beta", label:"Private Beta" }] });
  expect(viewer.sources.recent.map((row: { apiKeyLabel: string }) => row.apiKeyLabel)).toEqual(expect.arrayContaining(["First fixture app","Second fixture app"]));
  expect(JSON.stringify(viewer)).not.toMatch(/identityRef|diagnostic|apiKeys|notifications|backup|password/);
  expect((await (await f.get(path, f.auth(f.first), peer)).json()).scope).toBe("viewer");
  expect((await f.get(path, {Authorization:"Bearer bogus"}, peer)).status).toBe(401);
  expect((await f.get(path, {"x-forwarded-for":peer}, "192.0.2.11")).status).toBe(401);
  expect((await f.get("/v1/models", {}, peer)).status).toBe(401);
  expect((await f.get("/v1/proxy/metrics", {}, peer)).status).toBe(401);
  expect((await f.get("/v1/proxy/model-info?account=alpha&range=archive", {}, peer)).status).toBe(200);
  expect((await f.post("/v1/proxy/operator", {action:"unlock"}, f.signed, peer)).status).toBe(401);
  expect((await f.post("/v1/proxy/operator", {action:"unlock"}, { ...f.auth(f.first), origin:"http://localhost" }, peer)).status).toBe(403);
  expect((await (await f.get(path, f.signed, peer)).json()).scope).toBe("operator");
});

it("requires an application key alongside the operator grant for an allowlisted peer", async () => {
  const f = gatewayFixture();
  const peer = "192.0.2.10";
  vi.stubEnv("M365_DASHBOARD_READ_IPS", peer);
  const route = "/v1/proxy/operator";
  const command = { action: "account-routing-status" };
  expect((await f.post(route, command, f.signed, peer)).status).toBe(401);
  expect((await f.post(route, command, { ...f.signed, Authorization: "Bearer invalid" }, peer)).status).toBe(401);
  expect((await f.post(route, command, { ...f.auth(f.first), origin: "http://localhost" }, peer)).status).toBe(403);
  expect((await f.post(route, command, { ...f.signed, ...f.auth(f.first) }, peer)).status).toBe(200);
  expect((await f.post(route, command, f.signed, "127.0.0.1")).status).toBe(200);
});

it("rejects changes to legacy application profiles in account gateway mode", async () => {
  const f = gatewayFixture();
  for (const command of [
    { action: "profile-set", keyId: f.first.id, model },
    { action: "profile-remove", keyId: f.first.id },
  ]) {
    const response = await f.command(command);
    expect(response.status).toBe(409);
    expect((await response.json()).error.message).toContain("Account routing");
  }
});

it("refuses managed release activation in account gateway mode", async () => {
  const f = gatewayFixture();
  for (const action of ["update-apply", "update-rollback"]) {
    const response = await f.command({ action });
    expect(response.status).toBe(409);
    expect((await response.json()).error.message).toContain("Managed release activation is unavailable");
  }
});

it("requires a same-origin, exact and current preview before writing enrolled routes", async () => {
  const f = gatewayFixture();
  const status = await (await f.command({ action: "account-routing-status" })).json();
  const body = { action: "account-routing-preview", revision: status.revision, policy: status.policy };
  body.policy.accounts[0].label = "Renamed local label";
  expect((await f.command(body, { ...f.signed, origin: "https://foreign.example" })).status).toBe(403);
  const preview = await (await f.command(body)).json();
  expect(preview.previewDigest).toMatch(/^[a-f0-9]{64}$/);
  const apply = { ...preview, action: "account-routing-apply" };
  const changed = structuredClone(apply);
  changed.policy.accounts[0].label = "Different";
  expect((await f.command(changed)).status).toBe(409);
  const unknown = structuredClone(body);
  unknown.policy.accounts.push({ id: "unknown", label: "Unknown", enabled: false });
  expect((await f.command(unknown)).status).toBe(409);
  expect((await f.command(apply)).status).toBe(200);
  expect((await f.command(apply)).status).toBe(409);
  expect(f.routing.read().policy.accounts[0]).toMatchObject({ label: "Renamed local label", identityRef: bindings.get("alpha")! });
});

it("binds a newly activated account privately to the principal from the exact preview", async () => {
  const f = gatewayFixture();
  const status = await (await f.command({ action: "account-routing-status" })).json();
  status.policy.accounts.push({ id: "gamma", label: "New account", enabled: true });
  const command = { action: "account-routing-preview", revision: status.revision, policy: status.policy };
  const preview = await (await f.command(command)).json();
  expect(JSON.stringify(preview)).not.toContain(bindings.get("gamma"));
  const apply = { ...preview, action: "account-routing-apply" };
  f.enrollment.set("gamma", "d".repeat(64));
  expect((await f.command(apply)).status).toBe(409);
  f.enrollment.set("gamma", bindings.get("gamma")!);
  expect((await f.command(apply)).status).toBe(200);
  expect(f.routing.read().policy.accounts.find(account => account.id === "gamma")?.identityRef).toBe(bindings.get("gamma"));
});

it("records one cancelled request with observed late attempts and scopes allowance reads", async () => {
  const f = gatewayFixture();
  const response = await f.post("/v1/chat/completions", { model, stream: true, messages: [{ role: "user", content: "test" }] }, f.auth(f.first));
  const reader = response.body!.getReader();
  await reader.read();
  await reader.cancel();
  const statusWhilePending = await (await f.get("/v1/proxy/status", f.auth(f.first))).json();
  expect(statusWhilePending.sources.recent).toHaveLength(0);
  f.done.resolve({ status: 499, model, upstreamAttempts: 2, upstreamFailures: 1, quota: { metering: { ClaudeOpusQueryDaily: 8 } } });
  await new Promise(resolve => setImmediate(resolve));
  const responseFor = async (account: string) => (await f.get("/v1/proxy/model-info?account=" + account, f.signed)).json();
  const alpha = await responseFor("alpha");
  expect(alpha.usage.models).toEqual([expect.objectContaining({ model, requests: 1, attempts: 2, cancelled: 1 })]);
  expect(alpha.catalog.find((item: { id: string }) => item.id === model).allowance).toMatchObject({ daily: 8 });
  const path = join(f.directory, "quota-observations-" + gatewayObservationKey("alpha") + ".json");
  const original = readFileSync(path, "utf8");
  const beta = await responseFor("beta");
  expect(beta.usage.models).toEqual([]);
  expect(beta.catalog.find((item: { id: string }) => item.id === model).allowance).toBeNull();
  expect(readFileSync(path, "utf8")).toBe(original);
  expect((await f.get("/v1/proxy/model-info?account=alpha", f.auth(f.first))).status).toBe(403);
});

it("retains observed quota reset evidence for only the worker that reported it", async () => {
  const f = gatewayFixture();
  const response = await f.post("/v1/chat/completions", { model, stream: true, messages: [{ role: "user", content: "test" }] }, f.auth(f.first));
  const reader = response.body!.getReader();
  await reader.read();
  await reader.cancel();
  const exhaustedUntil = Date.now() + 60_000;
  f.done.resolve({ status: 499, model, upstreamAttempts: 1, upstreamFailures: 1, quota: { exhaustedUntil } });
  await new Promise(resolve => setImmediate(resolve));
  const observations = new UsageObservations(f.directory);
  expect(observations.snapshot(gatewayObservationKey("beta")).exhaustion).toBeUndefined();
  expect(observations.snapshot(gatewayObservationKey("alpha")).exhaustion).toEqual({ opus: exhaustedUntil });
  expect(f.gateway.accountStatus("alpha").exhaustedUntilByModel?.[model]).toBe(exhaustedUntil);
  expect(f.gateway.accountStatus("beta").exhaustedUntilByModel?.[model]).toBeUndefined();
  const status = await (await f.get("/v1/proxy/status", f.signed)).json();
  expect(status.sources.recent[0]).toMatchObject({ status: 499, applicationStatus: 499, outcome: "cancelled" });
  const denied = await f.post("/v1/chat/completions", { model, messages: [{ role: "user", content: "fresh conversation" }] }, f.auth(f.first));
  expect(denied.status).toBe(429);
  expect(f.workers.run).toHaveBeenCalledTimes(1);
});

it("retains assignment without inventing attempts when a worker disappears", async () => {
  const f = gatewayFixture();
  const response = await f.post("/v1/chat/completions", { model, stream: true, messages: [{ role: "user", content: "test" }] }, f.auth(f.first));
  const reader = response.body!.getReader();
  await reader.read();
  await reader.cancel();
  f.done.reject(new Error("offline worker fixture exit"));
  await new Promise(resolve => setImmediate(resolve));
  const status = await (await f.get("/v1/proxy/status", f.signed)).json();
  expect(status.sources.recent).toEqual([expect.objectContaining({ accountLabel: "Private Alpha", upstreamAttempts: 0, outcome: "cancelled" })]);
});

it("previews and applies an application's new-conversation rotation", async () => {
  const f = gatewayFixture();
  const elements = new Map<string, any>();
  const el = (id: string) => {
    if (!elements.has(id)) elements.set(id, {
      value: "", options: [], listeners: {} as Record<string, () => unknown>,
      replaceChildren(...children: any[]) { this.options = children; this.value = children[0]?.value ?? ""; },
      addEventListener(event: string, callback: () => unknown) { this.listeners[event] = callback; },
      querySelectorAll() { return this.options.map((label: any) => label.input).filter((input: any) => input.checked); },
    });
    return elements.get(id);
  };
  const context = createContext({
    el, operatorLoginGeneration: 0, dashboardGateway: true, structuredClone,
    operatorCommand: async (command: object) => {
      const response = await f.command(command);
      expect(response.status).toBe(200);
      return response.json();
    },
    Option: class { constructor(readonly text: string, readonly value: string) {} },
    document: { createElement: () => ({ addEventListener() {}, append(input: object) { Object.assign(this, { input }); } }) },
    renderEnrollmentRouting() {}, refreshHistory() {},
  });
  el("routing-kind").value = "keys";
  runInContext(accountRoutingScript, context);
  await el("routing-refresh").listeners.click();
  expect(el("routing-strategy").value).toBe("priority");
  el("routing-strategy").value = "rotate";
  el("routing-strategy").listeners.change();
  await el("routing-preview").listeners.click();
  expect(el("routing-diff").textContent).toContain("Rotate new conversations");
  expect(f.routing.read().policy.keys[0]?.strategy).toBeUndefined();
  await el("routing-apply").listeners.click();
  expect(f.routing.read().policy.keys[0]?.strategy).toBe("rotate");
  expect(f.routing.read().policy.keys[1]?.strategy).toBeUndefined();
  expect(el("routing-strategy").value).toBe("rotate");
  el("routing-kind").value = "models";
  el("routing-kind").listeners.change();
  expect(el("routing-strategy-label").hidden).toBe(true);
});

it("clears account labels, preview and selected quota view on lock and ignores late results", async () => {
  const elements = new Map<string, any>();
  const el = (id: string) => {
    if (!elements.has(id)) elements.set(id, {
      textContent: "", value: "", children: [], dataset: {}, options: [], style: {}, listeners: {} as Record<string, () => Promise<void>>,
      setAttribute() {}, addEventListener(event: string, callback: () => Promise<void>) { this.listeners[event] = callback; }, querySelectorAll() { return []; },
      replaceChildren(...children: unknown[]) { this.children = children; this.options = children; },
    });
    return elements.get(id);
  };
  const context = createContext({ document: { getElementById: el, createElement: () => ({ textContent: "" }) }, fetch: () => new Promise(() => {}),
    AbortController, AbortSignal, URLSearchParams, clearTimeout, setTimeout, setInterval: () => 0 });
  runInContext(await dashboardResponse("/dashboard-script")!.text(), context);
  el("routing-label").value = "Private Alpha";
  el("routing-diff").textContent = "Private Alpha";
  el("model-account").replaceChildren("Private Alpha");
  el("model-info-details").replaceChildren("Daily remaining: 8");
  const privateKeyId = "312fc782-4448-486c-9e77-3dc453bd4267";
  el("managed-key").replaceChildren({ value: privateKeyId, textContent: "Other private app" });
  el("managed-key").value = privateKeyId;
  el("activity-model").replaceChildren({ value: "private-operator-route", textContent: "private-operator-route" });
  el("activity-model").value = "private-operator-route";
  el("request-id").value = privateKeyId;
  el("export-status").textContent = "Exported 42 shared records";
  el("scope-warning").textContent = "Operator listener details";
  el("listeners").replaceChildren("Private listener");
  const late = Promise.withResolvers<object>();
  const lateChecks = Promise.withResolvers<Response>();
  const lateExport = Promise.withResolvers<object>();
  Object.assign(context, { late: late.promise, lateChecks: lateChecks.promise, lateExport: lateExport.promise });
  const reading = runInContext("dashboardGateway=true; operatorToken='fixture'; operatorCommand=command=>command.action==='export-create'?lateExport:late; loadAccountRouting()", context);
  const checking = runInContext("fetch=()=>lateChecks; runChecks(false)", context);
  runInContext("busy=false", context);
  const exporting = el("history-export").listeners.click();
  runInContext("fetch=()=>new Promise(()=>{}); lockOperator()", context);
  late.resolve({ enabled: true, revision: "late", accounts: [{ id: "alpha", label: "Private Alpha" }], policy: {} });
  lateChecks.resolve(Response.json({ listeners: [{ host: "late secret listener", port: 41, pid: 42 }] }));
  lateExport.reject(new Error("Late shared export metadata"));
  await Promise.all([reading, checking, exporting]);
  expect(el("managed-key").children).toEqual([]);
  expect(el("managed-key").value).toBe("");
  expect(el("activity-model").children).toEqual([]);
  expect(el("request-id").value).toBe("");
  expect(el("export-status").textContent).toBe("");
  expect(el("request-export").disabled).toBe(true);
  expect(el("scope-warning").textContent).toBe("");
  expect(el("listeners").children).toEqual([]);
  expect(el("routing-label").value).toBe("");
  expect(el("routing-diff").textContent).toBe("");
  expect(el("model-account").children).toEqual([]);
  expect(el("model-info-details").children).toEqual([]);
});
