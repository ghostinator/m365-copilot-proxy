import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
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
  cpSync(join(proxyPackage, "windows"), join(service, "windows"), { recursive: true });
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
      tenantEvidence: () => ({ fingerprint: "a".repeat(64), expiresAt: Date.now() + 600_000 }),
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
  writeFileSync(join(service, "bin", "account-enrollment.mjs"), `
    import { join } from "node:path";
    import { mkdirSync, writeFileSync } from "node:fs";
    export function createDashboardEnrollment({ dataDir }) {
      let state = { state: "idle" };
      return {
        async status() { return state; },
        async start(id) {
          if (id !== "second-fixture") throw Error("Unexpected offline enrollment name");
          const folder = join(dataDir, "accounts", id);
          mkdirSync(folder);
          writeFileSync(join(folder, "identity.json"), JSON.stringify({ version: 1, accountKey: "2".repeat(64) }));
          return state = { state: "complete", accountId: id };
        }
      };
    }
    export async function installDashboardEnrollment() { throw Error("This fixture never registers tasks"); }
    export async function withIdleDashboardEnrollment() { throw Error("This fixture never runs maintenance enrollment"); }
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
  const localChecks = await fromTrustedSocket("/v1/proxy/status?view=account-checks");
  assert.equal(localChecks.status, 200);
  assert.equal(localChecks.body.accounts[0].routeCount, 1);
  assert.equal(localChecks.body.accounts[0].registry, "match");
  assert.equal("modelChecks" in localChecks.body, false);
  assert.equal((await fetch(base + "/v1/proxy/status?view=account-checks", { headers })).status, 403);
  assert.equal((await fromTrustedSocket("/v1/proxy/operator", { method: "POST" })).status, 401);
  assert.equal((await fetch(base + "/v1/proxy/status", { headers: { "X-Forwarded-For": "127.0.0.2" } })).status, 401);
  const scoped = await (await fetch(base + "/v1/proxy/status", { headers })).json();
  assert.equal(scoped.scope, "application");
  assert.equal(scoped.sources.recent.every(row => row.apiKeyId === "legacy" && !("accountId" in row)), true);
  assert.equal((await fetch(base + "/v1/proxy/checks", { headers })).status, 403);
  const hostGrant = "m365_operator_" + "a".repeat(43);
  writeFileSync(join(data, "operator-access.json"), JSON.stringify({
    hash: createHash("sha256").update(hostGrant).digest("hex"), expiresAt: Date.now() + 180000,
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
  assert.equal((await getRouting({ action: "account-enrollment-start", accountId: "second-fixture" },
    { Origin: base, "Content-Type": "application/json", "X-M365-Operator": hostGrant })).status, 401);
  if (process.argv.includes("--browser")) {
    const password = "synthetic dashboard operator password";
    assert.equal((await getRouting({ action: "admin-password", password })).status, 200);
    const requireRuntime = createRequire(join(proxyPackage, ".output", "server", "runtime.mjs"));
    const { chromium } = requireRuntime("playwright");
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const browserErrors = [];
      page.on("pageerror", error => browserErrors.push(error.message));
      await page.goto(base + "/dashboard#settings");
      await page.locator("#key").fill("fixture-gateway-key");
      await page.locator("#key").press("Enter");
      await page.locator("#admin-password").fill(password);
      await page.locator("#admin-password").press("Enter");
      await page.locator("#admin-settings:not([disabled])").waitFor({ timeout: 15000 });
      const operatorCookie = (await page.context().cookies()).find(cookie => cookie.name === "m365_dashboard_operator");
      assert.equal(operatorCookie?.httpOnly, true);
      assert.equal(operatorCookie?.sameSite, "Strict");
      await page.reload();
      await page.locator("#admin-settings:not([disabled])").waitFor({ timeout: 15000 });
      assert.equal(await page.locator("#admin-password").inputValue(), "");
      assert.equal(await page.locator("#key").inputValue(), "");
      await page.getByRole("tab", { name: "Models" }).click();
      const usageRow = page.locator("#model-usage-rows tr").filter({ hasText: model });
      await usageRow.waitFor();
      assert.equal(await usageRow.locator("td").nth(1).textContent(), "3");
      await page.route("**/v1/proxy/model-info?*", async route => {
        const response = await route.fetch();
        const json = await response.json();
        json.usage.models.find(row => row.model === model).requests = 4;
        await route.fulfill({ response, json });
      });
      await usageRow.locator("td").nth(1).filter({ hasText: /^4$/ }).waitFor({ timeout: 15000 });
      await page.unroute("**/v1/proxy/model-info?*");
      await page.getByRole("tab", { name: "Accounts" }).click();
      await page.locator("#handoff-app").selectOption("legacy");
      await page.getByText("This application has no model shared by two accounts.", { exact: false }).waitFor();
      await page.getByRole("button", { name: "Set up a shared route" }).click();
      assert.equal(await page.locator("#quick-key").inputValue(), "legacy");
      await page.getByRole("button", { name: "Check all accounts" }).click();
      await page.getByRole("region", { name: "Local account checks" }).waitFor();
      assert.match(await page.locator("#account-checks-results").textContent(), /Fixture account/);
      await page.locator("#enrollment-controls:not([disabled])").waitFor({ timeout: 15000 });
      await page.locator("#enrollment-id").fill("second-fixture");
      await page.getByRole("button", { name: "Enroll account", exact: true }).click();
      await page.getByText(/Enrollment complete/).waitFor({ timeout: 15000 });
      await page.locator("#quick-account").selectOption("second-fixture");
      await page.locator("#quick-key").selectOption("legacy");
      await page.locator("#quick-strategy").selectOption("priority");
      await page.locator("#quick-preview").click();
      await page.getByText(/will prefer second-fixture/).waitFor({ timeout: 15000 });
      assert.match(await page.locator("#quick-routing-models").textContent(), /second-fixture → Fixture account/);
      await page.locator("#quick-apply").click();
      await page.getByText(/Routing enabled/).waitFor({ timeout: 15000 });
      for (let attempt = 0; attempt < 50; attempt++) {
        const local = await (await getRouting({ action: "account-checks" })).json();
        if (local.accounts.some(account => account.id === "second-fixture" && account.state === "ready")) break;
        await delay(100);
      }
      await page.getByRole("tab", { name: "Requests" }).click();
      const request = page.locator("#source-history details").filter({ hasText: /account Fixture account/ }).first();
      await request.locator("summary").click();
      await request.getByRole("button", { name: "Continue on another account" }).click();
      assert.equal(await page.locator("#handoff-app").inputValue(), "legacy");
      assert.equal(await page.locator("#handoff-model").inputValue(), model);
      assert.equal(await page.locator("#handoff-source").inputValue(), "fixture");
      assert.equal(await page.locator("#handoff-destination").inputValue(), "second-fixture");
      await page.locator("#handoff-context").fill("Synthetic recap reviewed in the dashboard.");
      await page.getByRole("button", { name: "Preview handoff", exact: true }).click();
      await page.getByRole("button", { name: "Prepare continuation", exact: true }).click();
      await page.locator("#handoff-package").waitFor();
      assert.match(await page.locator("#handoff-header").inputValue(), /^X-Conversation-Id: handoff-/);
      assert.match(await page.locator("#handoff-text").inputValue(), /Synthetic recap reviewed in the dashboard/);
      await page.getByRole("tab", { name: "Settings" }).click();
      await Promise.all([
        page.waitForResponse(response => response.request().postData()?.includes("admin-logout") && response.ok()),
        page.locator("#operator-lock").click(),
      ]);
      const [sessionAfterLogout] = await Promise.all([
        page.waitForResponse(response => response.request().postData()?.includes("admin-session") && response.ok()),
        page.reload(),
      ]);
      assert.deepEqual(await sessionAfterLogout.json(), { expiresAt: null });
      assert.equal(await page.locator("#admin-save").isDisabled(), true);
      assert.equal((await page.context().cookies()).some(cookie => cookie.name === "m365_dashboard_operator"), false);
      await page.locator("#forget").click();
      assert.equal(await page.evaluate(() => localStorage.getItem("m365-proxy.dashboard.application-key")), null);
      assert.deepEqual(browserErrors, []);
    } finally {
      await browser.close();
    }
  } else {
    const started = await getRouting({ action: "account-enrollment-start", accountId: "second-fixture" });
    assert.equal(started.status, 200);
    assert.deepEqual(await started.json(), { state: "complete", accountId: "second-fixture" });
    const current = await (await getRouting({ action: "account-routing-status" })).json();
    assert.equal(current.accounts.find(row => row.id === "second-fixture").enabled, false);
    const prepared = await getRouting({ action: "account-routing-quick-preview", revision: current.revision, accountId: "second-fixture", keyId: "legacy" });
    assert.equal(prepared.status, 200);
    const { revision: reviewed, previewDigest, policy, models, fallbackOrder } = await prepared.json();
    assert.deepEqual(models, [model]);
    assert.deepEqual(fallbackOrder[model], ["fixture"]);
    assert.equal((await getRouting({ action: "account-routing-quick-apply", revision: reviewed, previewDigest, policy })).status, 200);
  }
  let newWorkerReady = false;
  for (let attempt = 0; attempt < 100 && !newWorkerReady; attempt++) {
    const current = await (await getRouting({ action: "account-routing-status" })).json();
    newWorkerReady = current.accounts.find(row => row.id === "second-fixture")?.state === "ready";
    if (!newWorkerReady) await delay(100);
  }
  assert.equal(newWorkerReady, true);
  for (const [auth, prompt] of [[headers, "prefer the newly onboarded account"], [{...headers,...otherHeaders}, "unrelated account stays in place"]]) {
    const next = await fetch(base + "/v1/chat/completions", { headers: auth, method: "POST",
      body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }] }) });
    assert.equal(next.status, 200);
    await next.json();
  }
  assert.equal(readFileSync(join(data, "accounts", "second-fixture", "dispatches"), "utf8"), "run\n");
  const dispatchLog = join(account, "dispatches");
  assert.equal(readFileSync(dispatchLog, "utf8"), "run\n".repeat(4));
  const verify = { action: "account-model-verify", keyId: "legacy", model, accountId: "second-fixture", confirm: true };
  assert.equal((await getRouting({ ...verify, confirm: false })).status, 400);
  assert.equal((await getRouting(verify, { ...headers, Origin: base })).status, 403);
  const verified = await (await getRouting(verify)).json();
  assert.equal(verified.results?.[0]?.status, "verified");
  assert.equal(verified.results[0].accountId, "second-fixture");
  const probeId = (await (await fetch(base + "/v1/proxy/status?requestKind=checks", { headers: operatorHeaders })).json()).sources.recent
    .find(row => row.endpoint === "/v1/proxy/model-check" && row.accountLabel === "second-fixture" && row.upstreamAttempts === 1);
  assert.ok(probeId, "the simulated upstream attempt is saved against the selected account");
  const handoff = { keyId: "legacy", model, source: "fixture", destination: "second-fixture", context: "Approved synthetic recap" };
  assert.equal((await getRouting({ ...handoff, action: "account-handoff-preview" }, { ...operatorHeaders, ...otherHeaders })).status, 409);
  const proof = await (await getRouting({ ...handoff, action: "account-handoff-preview" })).json();
  assert.ok(proof.token);
  const finalize = { ...handoff, action: "account-handoff-finish", token: proof.token, confirm: true };
  assert.equal((await getRouting({ ...finalize, context: "edited after preview" })).status, 409);
  const prepared = await (await getRouting(finalize)).json();
  assert.match(prepared.headers?.["X-Conversation-Id"], /^handoff-/);
  assert.equal((await getRouting(finalize)).status, 409);
  const continued = await fetch(base + "/v1/chat/completions", {
    headers: { ...headers, ...prepared.headers }, method: "POST",
    body: JSON.stringify({ model, messages: [{ role: "user", content: prepared.text }] }),
  });
  assert.equal(continued.status, 200);
  await continued.json();
  assert.equal(readFileSync(join(data, "accounts", "second-fixture", "dispatches"), "utf8"), "run\n".repeat(3));
  mkdirSync(join(data, "updates"), { recursive: true });
  writeFileSync(join(data, "updates", "activation.pending"), "{}");
  const blocked = await fetch(base + "/v1/chat/completions/", {
    headers, method: "POST", body: JSON.stringify({ messages: [{ role: "user", content: "must not dispatch" }] }),
  });
  assert.equal(blocked.status, 503);
  assert.equal(blocked.headers.get("Retry-After"), "5");
  assert.equal(readFileSync(dispatchLog, "utf8"), "run\n".repeat(4));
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
