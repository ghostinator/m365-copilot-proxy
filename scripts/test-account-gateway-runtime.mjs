import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const temp = mkdtempSync(join(tmpdir(), "m365-account-migration-"));
let data = join(temp, "state");
const service = join(temp, "service");
const source = resolve(process.argv[2] ?? join(import.meta.dirname, "../packages/proxy"));
const bundledNode = join(source, process.platform === "win32" ? "node.exe" : "node");
const executable = existsSync(bundledNode) ? bundledNode : process.execPath;
const launcher = join(service, "bin/m365-proxy.mjs");
const hook = pathToFileURL(join(import.meta.dirname, "fixtures/chat-loader.mjs")).href;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^M365_|^NITRO_|^(?:HOST|PORT|NODE_OPTIONS)$/i.test(key)));
Object.assign(env, { M365_DATA_DIR: data, M365_SERVICE_RESTARTS: "0", M365_TEST_MIGRATION: "1", M365_TEST_ROUTE_TRACE: join(temp, "routes.jsonl") });
const write = (path, value) => writeFileSync(join(data, path), JSON.stringify(value));
const read = (path) => JSON.parse(readFileSync(join(data, path), "utf8"));
const binding = (user) => createHash("sha256").update(JSON.stringify(["offline-tenant", user])).digest("hex");
const cache = (user) => ({
  IdToken: {}, AccessToken: {}, AppMetadata: {},
  Account: { [user + ".offline-tenant-login.microsoftonline.com-offline-tenant"]: { home_account_id: user + ".offline-tenant", environment: "login.microsoftonline.com", realm: "offline-tenant", local_account_id: user, authority_type: "MSSTS", username: user } },
  RefreshToken: { synthetic: { home_account_id: user + ".offline-tenant", environment: "login.microsoftonline.com", credential_type: "RefreshToken", client_id: "c0ab8ce9-e9a0-42e7-b064-33d422df41f1", secret: "test-only" } },
});
const cli = async (...args) => (await promisify(execFile)(executable, [launcher, ...args], { env, timeout: 30_000, windowsHide: true })).stdout;
let child, base;
async function start() {
  child = spawn(executable, [join(service, "bin/supervise.mjs"), launcher], {
    env: { ...env, NODE_OPTIONS: "--import=" + hook }, windowsHide: true, stdio: "ignore",
  });
}
async function status() {
  try { return await fetch(base + "/health/ready", { signal: AbortSignal.timeout(500) }); } catch { return null; }
}
async function waitFor(test, label) {
  for (let i = 0; i < 200; i++) {
    const value = await test();
    if (value) return value;
    await delay(100);
  }
  throw new Error("Timed out waiting for " + label);
}
const ready = () => waitFor(async () => (await status())?.status === 200, "service readiness");
async function stop() {
  if (child.exitCode === null && child.signalCode === null) {
    await cli("stop");
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, "supervisor exit");
  }
  assert(!existsSync(join(data, "instance.json")));
  assert.equal(await status(), null);
  child = undefined;
}
const headers = (token) => ({ authorization: "Bearer " + token, "content-type": "application/json" });
async function chat(token, messages, wanted = 200) {
  const response = await fetch(base + "/v1/chat/completions", {
    method: "POST", headers: headers(token), body: JSON.stringify({ messages }), signal: AbortSignal.timeout(10_000),
  });
  const body = await response.json();
  assert.equal(response.status, wanted, JSON.stringify(body));
  return body;
}
const opener = { role: "user", content: "Remember this offline continuity fixture." };
const model = "fixture-imported";
const legacy = "offline-legacy-key";

try {
  mkdirSync(data, { mode: 0o700 });
  mkdirSync(service);
  cpSync(join(source, "bin"), join(service, "bin"), { recursive: true });
  cpSync(join(source, existsSync(join(source, "manifest.json")) ? "manifest.json" : "package.json"), join(service, "package.json"));
  const worker = join(service, "bin/account-worker.mjs");
  renameSync(worker, join(service, "bin/account-worker-under-test.mjs"));
  writeFileSync(worker, 'await import(' + JSON.stringify(hook) + ');\nawait import("./account-worker-under-test.mjs");\n');
  symlinkSync(join(source, ".output"), join(service, ".output"), "junction");

  const socket = createServer().listen(0, "127.0.0.1");
  await new Promise(resolve => socket.once("listening", resolve));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  base = "http://127.0.0.1:" + port;
  write("server.json", { host: "127.0.0.1", port, apiKey: legacy });
  write("msal-cache.json", cache("offline-a"));
  write("model-routes.json", { version: 1, routes: [{ id: model, scenario: "included", tone: "Gpt_5_5_Reasoning" }] });
  write("server.json", { host: "127.0.0.1", port });
  await assert.rejects(cli("accounts", "migrate", "--preview"), /requires an application key/);
  write("server.json", { host: "127.0.0.1", port, apiKey: legacy });
  const cacheA = cache("offline-a");
  write("msal-cache.json", { ...cacheA, RefreshToken: {} });
  await assert.rejects(cli("accounts", "migrate", "--preview"), /unambiguous Microsoft cache/);
  write("msal-cache.json", { ...cacheA, Account: { ...cacheA.Account, ...cache("offline-b").Account } });
  await assert.rejects(cli("accounts", "migrate", "--preview"), /unambiguous Microsoft cache/);
  write("msal-cache.json", { ...cacheA, RefreshToken: cache("offline-b").RefreshToken });
  await assert.rejects(cli("accounts", "migrate", "--preview"), /unambiguous Microsoft cache/);
  write("msal-cache.json", cacheA);
  env.M365_ACCOUNT_GATEWAY = "0";
  await assert.rejects(cli("accounts", "migrate", "--preview"), /Unset M365_ACCOUNT_GATEWAY/);
  delete env.M365_ACCOUNT_GATEWAY;
  const preview = JSON.parse(await cli("accounts", "migrate", "--preview"));
  assert.equal(preview.mode, "single-account");
  assert.equal(preview.originalAccountId, "original");
  assert(!JSON.stringify(preview).includes(legacy));
  assert(!existsSync(join(data, "accounts")));
  console.log("PASS: offline, credential-free migration preview");

  const accounts = (...args) => cli("accounts", "migrate", ...args);
  const named = JSON.parse(await cli("keys", "create", "Existing app"));
  await cli("client", "profile", "set", named.id, model);
  const plan = JSON.parse(await accounts("--preview"));
  assert.deepEqual(plan.originalBindings.find(row => row.keyId === named.id), { keyId: named.id, accounts: ["original"], defaultModel: model });
  assert(plan.originalBindings.some(row => row.keyId === "legacy"));
  const originalCache = readFileSync(join(data, "msal-cache.json"), "utf8");
  const originalConfig = readFileSync(join(data, "server.json"), "utf8");
  const originalKeys = readFileSync(join(data, "proxy-api-keys.json"), "utf8");
  const routeEvents = () => readFileSync(env.M365_TEST_ROUTE_TRACE, "utf8").trim().split("\n").map(line => JSON.parse(line));
  write("instance.json", { ambiguous: true });
  await assert.rejects(accounts("--apply"), /active or ambiguous/);
  rmSync(join(data, "instance.json"));
  const otherListener = createServer().listen(port, "127.0.0.1");
  await new Promise(resolve => otherListener.once("listening", resolve));
  try { await assert.rejects(accounts("--apply"), /listener is active/); }
  finally { await new Promise(resolve => otherListener.close(resolve)); }
  assert.equal(readFileSync(join(data, "server.json"), "utf8"), originalConfig);
  assert(!existsSync(join(data, "account-migration-backup")));

  await start();
  await ready();
  await assert.rejects(accounts("--apply"), /active or ambiguous/);
  const before = await chat(named.token, [opener]);
  assert.equal(before.model, model);
  const assistant = before.choices[0].message;
  assert.equal(routeEvents().at(-1).user, "offline-a");
  await stop();

  const applied = JSON.parse(await accounts("--apply"));
  assert.equal(applied.snapshotVerified, true);
  const saved = JSON.parse(await cli("history", "verify", applied.historyBackupId));
  assert(saved.verified && saved.requests > 0);
  assert.equal(saved.schema, 5);
  assert.deepEqual(read("server.json"), { ...JSON.parse(originalConfig), accountGateway: true });
  assert.deepEqual(read("accounts/original/identity.json"), { version: 1, accountKey: binding("offline-a") });
  assert.equal(readFileSync(join(data, "accounts/original/msal-cache.json"), "utf8"), originalCache);
  assert.equal(readFileSync(join(data, "msal-cache.json"), "utf8"), originalCache);
  assert.equal(readFileSync(join(data, "proxy-api-keys.json"), "utf8"), originalKeys);

  await start();
  await ready();
  const continued = await chat(named.token, [opener, assistant, { role: "user", content: "Continue the earlier conversation." }]);
  assert.equal(continued.model, model);
  assert.equal(routeEvents().at(-1).user, "offline-a");
  assert.equal((await fetch(base + "/v1/models", { headers: headers(legacy) })).status, 200);
  const savedForA = await (await fetch(base + "/v1/proxy/status", { headers: headers(named.token) })).json();
  assert(savedForA.sources.recent.some(row => row.apiKeyId === named.id && row.upstreamAttempts > 0), JSON.stringify(savedForA.sources.recent));
  assert(savedForA.sources.recent.some(row => row.model === model && row.apiKeyId === named.id), JSON.stringify(savedForA.sources.recent));
  await stop();
  console.log("PASS: supervised cutover preserved URL, keys, model preset, v5 history and full-history routing to A");

  const secondPhase = join(temp, "second-phase");
  cpSync(data, secondPhase, { recursive: true });
  if (process.platform !== "win32") {
    for (const path of ["accounts", "accounts/original", "account-migration-backup"]) chmodSync(join(secondPhase, path), 0o700);
  }
  write("accounts/original/identity.json", { version: 1, accountKey: "a".repeat(64) });
  await start();
  await waitFor(async () => (await (await status())?.json())?.status === "auth_required", "failed startup readiness");
  await assert.rejects(accounts("--rollback"), /active or ambiguous/);
  await stop();
  const backupCache = join(data, "account-migration-backup/msal-cache.json");
  writeFileSync(backupCache, "{}");
  await assert.rejects(accounts("--rollback"), /checksum/);
  assert.equal(read("server.json").accountGateway, true);
  writeFileSync(backupCache, originalCache);
  const gatewayConfig = read("server.json");
  const { apiKey, ...optional } = gatewayConfig;
  write("server.json", optional);
  await assert.rejects(accounts("--rollback"), /keys mode required/);
  write("server.json", gatewayConfig);
  const laterKey = JSON.parse(await cli("keys", "create", "Post-cutover app"));
  await assert.rejects(accounts("--rollback"), /would broaden/);
  assert.equal(read("server.json").accountGateway, true);
  await cli("keys", "revoke", laterKey.id);
  assert.equal(JSON.parse(await accounts("--rollback")).snapshotVerified, true);
  assert.deepEqual(read("server.json"), JSON.parse(originalConfig));
  assert.equal(readFileSync(join(data, "msal-cache.json"), "utf8"), originalCache);
  await start();
  await ready();
  assert.equal((await chat(named.token, [opener])).model, model);
  await chat(legacy, [{ role: "user", content: "Legacy key still works after rollback." }]);
  await chat(laterKey.token, [opener], 401);
  assert.equal(routeEvents().at(-1).user, "offline-a");
  await stop();
  console.log("PASS: failed A-only readiness, verified rollback, original-key recovery and denial of the retired later key");
  data = env.M365_DATA_DIR = secondPhase;
  const policyPath = join(data, "account-routing.json");
  const baselinePolicy = readFileSync(policyPath, "utf8");
  const second = JSON.parse(await cli("keys", "create", "Offline app B"));
  mkdirSync(join(data, "accounts/second"), { mode: 0o700 });
  write("accounts/second/msal-cache.json", cache("offline-b"));
  write("accounts/second/identity.json", { version: 1, accountKey: binding("offline-b") });
  await start();
  await ready();
  const grant = JSON.parse(await cli("operator", "authorize")).token;
  async function operator(action, extra = {}) {
    const response = await fetch(base + "/v1/proxy/operator", {
      method: "POST", headers: { origin: base, "x-m365-operator": grant, "content-type": "application/json" },
      body: JSON.stringify({ action, ...extra }),
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  }
  const { revision, policy } = await operator("account-routing-status");
  policy.accounts.push({ id: "second", label: "Offline B", enabled: true });
  policy.models.find(row => row.modelId === model).accounts.push("second");
  policy.keys.push({ keyId: second.id, models: [model], accounts: ["second"], defaultModel: model });
  const { previewDigest } = await operator("account-routing-preview", { revision, policy });
  await operator("account-routing-apply", { revision, previewDigest, policy });
  await waitFor(async () => {
    await (await status())?.text();
    return (await operator("account-routing-status")).accounts.some(row => row.id === "second" && row.state === "ready");
  }, "account B readiness");
  const secondStart = { role: "user", content: "Request for B only." };
  await chat(second.token, [secondStart]);
  const workerB = routeEvents().at(-1);
  assert.equal(workerB.user, "offline-b");
  await chat(named.token, [{ role: "user", content: "Request for A only." }]);
  const workerA = routeEvents().at(-1);
  assert.equal(workerA.user, "offline-a");
  assert.notEqual(workerA.pid, workerB.pid);
  const signed = { origin: base, "x-m365-operator": grant };
  const shared = await (await fetch(base + "/v1/proxy/status", { headers: signed })).json();
  for (const label of ["Original account", "Offline B", "Legacy / unassigned"]) {
    assert(shared.sources.recent.some(row => row.accountLabel === label), JSON.stringify(shared.sources.recent));
  }
  const recentB = await (await fetch(base + "/v1/proxy/status", { headers: headers(second.token) })).json();
  assert(recentB.sources.recent.length > 0 && recentB.sources.recent.every(row => row.apiKeyId === second.id));
  await stop();
  for (const { pid } of [workerA, workerB]) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  console.log("PASS: explicitly enrolled offline B kept dispatch, usage and worker lifecycle separate");

  write("accounts/second/identity.json", { version: 1, accountKey: "b".repeat(64) });
  await start();
  await ready();
  const beforeBadBinding = routeEvents().length;
  await chat(second.token, [secondStart], 503);
  assert.equal(routeEvents().length, beforeBadBinding);
  await chat(named.token, [opener]);
  assert.equal(routeEvents().at(-1).user, "offline-a");
  await stop();
  await cli("keys", "revoke", second.id);
  await assert.rejects(accounts("--rollback"), /cutover-only/);
  assert.equal(read("server.json").accountGateway, true);
  const multiAccountPolicy = readFileSync(policyPath, "utf8");
  const secondary = join(data, "accounts/second");
  const savedSecondary = join(temp, "saved-account-b");
  renameSync(secondary, savedSecondary);
  writeFileSync(policyPath, baselinePolicy);
  try { await assert.rejects(accounts("--rollback"), /cutover-only/); }
  finally {
    renameSync(savedSecondary, secondary);
    writeFileSync(policyPath, multiAccountPolicy);
  }
  assert.equal(read("server.json").accountGateway, true);
  console.log("PASS: rollback refused after B served activity, even with B's key retired and baseline routing files restored");
} finally {
  if (child) {
    try { await stop(); }
    catch { child.kill(); }
  }
  rmSync(temp, { recursive: true, force: true });
}
