import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const proxyPackage = fileURLToPath(new URL("../packages/proxy/", import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "m365-gateway-smoke-"));
let child;
try {
  const service = join(temp, "service");
  const data = join(temp, "state");
  const account = join(data, "accounts", "fixture");
  mkdirSync(account, { recursive: true, mode: 0o700 });
  mkdirSync(service);
  cpSync(join(proxyPackage, "bin"), join(service, "bin"), { recursive: true });
  cpSync(join(proxyPackage, "package.json"), join(service, "package.json"));
  symlinkSync(join(proxyPackage, ".output"), join(service, ".output"), "junction");

  const server = createServer().listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  writeFileSync(join(data, "server.json"), JSON.stringify({ host: "127.0.0.1", port, accountGateway: true, dashboardFullReadIps: ["127.0.0.2"], apiKey: "fixture-gateway-key" }));
  writeFileSync(join(account, "identity.json"), JSON.stringify({ version: 1, accountKey: "1".repeat(64) }));
  const model = "fixture-imported";
  writeFileSync(join(data, "model-routes.json"), JSON.stringify({ version: 1, routes: [{ id: model, scenario: "included", tone: "Gpt_5_5_Reasoning" }] }));
  const other = { id: "312fc782-4448-486c-9e77-3dc453bd4267", token: "fixture-other-key" };
  writeFileSync(join(data, "proxy-api-keys.json"), JSON.stringify({
    version: 1, required: true, keys: [{ id: other.id, label: "Other named app", hash: createHash("sha256").update(other.token).digest("hex"), createdAt: new Date().toISOString(), revokedAt: null }],
  }));
  writeFileSync(join(data, "account-routing.json"), JSON.stringify({
    version: 1, revision: "1b9a7928-fdb0-4422-830c-9f39f30c1576", defaultAccountOrder: "deny",
    accounts: [{ id: "fixture", enabled: true, label: "Local", identityRef: "1".repeat(64) }],
    models: [{ modelId: model, accounts: ["fixture"] }],
    keys: [{ keyId: "legacy", models: [model], accounts: ["fixture"], defaultModel: model },
      { keyId: other.id, models: [model], accounts: ["fixture"] }],
  }));
  writeFileSync(join(service, "bin", "account-worker.mjs"), `
    import { join } from "node:path";
    import { appendFileSync, writeFileSync } from "node:fs";
    import * as runtime from "../.output/server/runtime.mjs";
    runtime.runAccountWorker({
      authenticate: async () => { if (process.env.M365_API_KEY) throw Error("Gateway key leaked into worker"); },
      accountKey: () => process.env.M365_BOUND_ACCOUNT_KEY,
      authRequired: () => false,
      modelFingerprint: runtime.accountModelFingerprint,
      close() { writeFileSync(join(process.env.M365_DATA_DIR, "worker-closed"), "closed"); },
      async handle(body, request, signal, trace) {
        try {
          appendFileSync(join(process.env.M365_DATA_DIR, "dispatches"), "run\\n");
          trace.upstream(body.model);
          return Response.json({ id: "chatcmpl-fixture", model: body.model, choices: [{ message: { role: "assistant", content: "fixture reply" }, finish_reason: "stop" }] });
        } finally { trace.released(); }
      },
    });
  `);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^M365_|^NITRO_|^(?:HOST|PORT|NODE_OPTIONS)$/i.test(key)));
  child = spawn(process.execPath, [join(service, "bin", "m365-proxy.mjs"), "serve"], { env: { ...env, M365_DATA_DIR: data, M365_UPDATE_PENDING: "1" }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", bytes => { output += bytes.toString(); });
  child.stderr.on("data", bytes => { output += bytes.toString(); });
  const base = "http://127.0.0.1:" + port;
  let ready = false;
  for (let attempt = 0; attempt < 250 && child.exitCode === null; attempt++) {
    try {
      const response = await fetch(base + "/health/ready");
      ready = response.status === 200;
      await response.text();
      if (ready) break;
    } catch {}
    await delay(100);
  }
  assert.equal(ready, true, output);
  assert.equal((await fetch(base + "/v1/models")).status, 401);
  const headers = { Authorization: "Bearer fixture-gateway-key", "Content-Type": "application/json" };
  assert.deepEqual((await (await fetch(base + "/v1/models", { headers })).json()).data.map(item => item.id), [model]);
  const chat = await fetch(base + "/v1/chat/completions", {
    headers, method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "synthetic request" }] }),
  });
  assert.equal(chat.status, 200);
  assert.equal((await chat.json()).choices[0].message.content, "fixture reply");
  const unauthorized = await fetch(base + "/v1/messages/", { method: "POST" });
  assert.equal(unauthorized.status, 401);
  assert.equal((await unauthorized.json()).type, "error");
  const messages = await fetch(base + "/v1/messages/?fixture=1", {
    headers, method: "POST", body: JSON.stringify({ max_tokens: 40, messages: [{ role: "user", content: "messages fixture" }] }),
  });
  assert.equal(messages.status, 200);
  assert.equal((await messages.json()).type, "message");
  const responses = await fetch(base + "/v1/responses/", {
    headers, method: "POST", body: JSON.stringify({ input: "responses fixture" }),
  });
  assert.equal(responses.status, 200);
  assert.equal((await responses.json()).object, "response");
  const otherHeaders = { Authorization: "Bearer " + other.token };
  assert.equal((await (await fetch(base + "/v1/models", { headers: otherHeaders })).json()).data[0].id, model);
  const fromTrustedSocket = (path, options = {}) => new Promise((resolve, reject) => {
    const request = httpRequest(base + path, { localAddress: "127.0.0.2", ...options }, response => {
      let body = "";
      response.setEncoding("utf8").on("data", chunk => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(body) }));
      response.on("error", reject);
    });
    request.on("error", reject).end();
  });
  const sharedRead = await fromTrustedSocket("/v1/proxy/status");
  assert.equal(sharedRead.status, 200);
  assert.equal(sharedRead.body.scope, "viewer");
  assert.equal(sharedRead.body.sources.recent.filter(row => row.accountLabel === "Local").length, 3);
  assert.equal(sharedRead.body.sources.recent.some(row => row.apiKeyId === other.id), true);
  assert.equal((await fromTrustedSocket("/v1/proxy/model-info?account=fixture")).body.usage.models[0].requests, 3);
  assert.equal((await fromTrustedSocket("/v1/proxy/operator", { method: "POST" })).status, 401);
  assert.equal((await fetch(base + "/v1/proxy/status", { headers: { "X-Forwarded-For": "127.0.0.2" } })).status, 401);
  const scoped = await (await fetch(base + "/v1/proxy/status", { headers })).json();
  assert.equal(scoped.scope, "application");
  assert.equal(scoped.sources.recent.every(row => row.apiKeyId === "legacy" && !("accountId" in row)), true);
  assert.equal((await fetch(base + "/v1/proxy/checks", { headers })).status, 403);
  const hostGrant = "m365_operator_" + "a".repeat(43);
  writeFileSync(join(data, "operator-access.json"), JSON.stringify({
    hash: createHash("sha256").update(hostGrant).digest("hex"), expiresAt: Date.now() + 60000,
  }));
  const operatorHeaders = { ...headers, Origin: base, "X-M365-Operator": hostGrant };
  const signedStatus = await (await fetch(base + "/v1/proxy/status", { headers: operatorHeaders })).json();
  assert.equal(signedStatus.scope, "operator");
  assert.equal(signedStatus.sources.recent.filter(row => row.accountLabel === "Local").length, 3);
  const scopedAgain = await (await fetch(base + "/v1/proxy/status", { headers })).json();
  assert.equal(scopedAgain.scope, "application");
  assert.equal(scopedAgain.sources.recent.some(row => "accountLabel" in row), false);
  const otherScoped = await (await fetch(base + "/v1/proxy/status", { headers: otherHeaders })).json();
  assert.equal(otherScoped.scope, "application");
  assert.equal(otherScoped.sources.recent.length, 1);
  assert.equal(otherScoped.sources.recent[0].apiKeyId, other.id);
  assert.equal(scopedAgain.sources.recent.some(row => row.apiKeyId === other.id), false);
  const getRouting = async (value, selected = operatorHeaders) => fetch(base + "/v1/proxy/operator", { headers: selected, method: "POST", body: JSON.stringify(value) });
  const routing = await (await getRouting({ action: "account-routing-status" })).json();
  assert.equal(routing.accounts[0].state, "ready");
  assert.equal("identityRef" in routing.policy.accounts[0], false);
  routing.policy.accounts[0].label = "Fixture account";
  const edit = await (await getRouting({ action: "account-routing-preview", revision: routing.revision, policy: routing.policy })).json();
  assert.equal((await getRouting({ action: "account-routing-apply", ...edit })).status, 200);
  assert.equal((await getRouting({ action: "account-routing-apply", ...edit })).status, 409);
  assert.equal((await (await fetch(base + "/v1/proxy/status", { headers: operatorHeaders })).json()).sources.recent.filter(row => row.accountLabel === "Fixture account").length, 3);
  const usage = await (await fetch(base + "/v1/proxy/model-info?account=fixture", { headers: operatorHeaders })).json();
  assert.equal(usage.usage.models[0].requests, 3);
  assert.equal(usage.usage.models[0].attempts, 3);
  const check = await fetch(base + "/v1/proxy/model-check", { headers: operatorHeaders, method: "POST", body: "{}" });
  assert.equal(check.status, 409);
  const preview = await fetch(base + "/v1/proxy/operator", {
    headers: operatorHeaders, method: "POST", body: JSON.stringify({ action: "model-routes-preview" }),
  });
  assert.equal(preview.status, 200);
  const { revision } = await preview.json();
  const reload = await fetch(base + "/v1/proxy/operator", {
    headers: operatorHeaders, method: "POST", body: JSON.stringify({ action: "model-routes-reload", revision }),
  });
  assert.equal(reload.status, 409);
  assert.match((await reload.json()).error.message, /restart.*account gateway/i);
  const dispatchLog = join(account, "dispatches");
  assert.equal(readFileSync(dispatchLog, "utf8"), "run\n".repeat(3));
  mkdirSync(join(data, "updates"), { recursive: true });
  writeFileSync(join(data, "updates", "activation.pending"), "{}");
  const blocked = await fetch(base + "/v1/chat/completions/", {
    headers, method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "must not dispatch" }] }),
  });
  assert.equal(blocked.status, 503);
  assert.equal(blocked.headers.get("Retry-After"), "5");
  assert.equal(readFileSync(dispatchLog, "utf8"), "run\n".repeat(3));
  assert.deepEqual(JSON.parse(readFileSync(join(account, "model-routes.json"), "utf8")), JSON.parse(readFileSync(join(data, "model-routes.json"), "utf8")));
  const { nonce } = JSON.parse(readFileSync(join(data, "instance.json"), "utf8"));
  const exit = new Promise(resolve => child.once("exit", resolve));
  writeFileSync(join(data, "shutdown-" + nonce), "stop");
  assert.equal(await Promise.race([exit, delay(12000, "timeout", { ref: false })]), 0);
  assert.equal(existsSync(join(account, "worker-closed")), true);
  console.log("Gateway Nitro fixture passed through installed launcher, IPC, and graceful worker close.");
} finally {
  if (child && child.exitCode === null) {
    child.kill();
    await new Promise(resolve => child.once("exit", resolve));
  }
  rmSync(temp, { recursive: true, force: true });
}
