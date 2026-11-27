import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("./operator-checks.js", () => ({ operatorChecks: async () => ({ upstream: "not_probed" }) }));

const directory = mkdtempSync(join(tmpdir(), "m365-dashboard-read-"));
const prior = Object.entries(process.env).filter(([name]) => /^M365_/i.test(name));
for (const [name] of prior) delete process.env[name];
process.env.M365_DATA_DIR = directory;
process.env.M365_DASHBOARD_READ_IPS = "192.0.2.10, 2001:db8::a";

const { createApp } = await import("./index.js");
const { operatorAccess } = await import("./operator-access.js");
const { proxyApiKeys } = await import("./api-keys.js");
const { validateBind } = await import("./http-policy.js");

let app: ReturnType<typeof createApp>;
beforeEach(() => { app = createApp(); });
afterEach(() => { app.close(); delete process.env.M365_API_KEY; });
afterAll(() => {
  for (const name of Object.keys(process.env)) if (/^M365_/i.test(name)) delete process.env[name];
  for (const [name, value] of prior) process.env[name] = value;
  if (resolve(directory).startsWith(join(resolve(tmpdir()), "m365-dashboard-read-"))) rmSync(directory, { recursive: true, force: true });
});

async function request(path: string, remoteAddress?: string, init?: RequestInit, host = "192.0.2.1") {
  const response = await app.fetch(new Request("http://" + host + "/v1/" + path, init), { remoteAddress });
  await response.clone().arrayBuffer();
  return response;
}

it("bypasses key authentication only for dashboard GETs from an exact socket IP", async () => {
  process.env.M365_API_KEY = "required-key";
  for (const path of ["status", "model-info", "storage-history", "checks"]) {
    expect((await request("proxy/" + path, "::ffff:192.0.2.10")).status).toBe(200);
  }
  expect((await request("proxy/status", "2001:0DB8:0:0:0:0:0:000A")).status).toBe(200);
  for (const path of ["models", "proxy/metrics", "proxy/whatever"]) {
    expect((await request(path, "192.0.2.10")).status).toBe(401);
  }
  expect((await request("proxy/status", "192.0.2.11", { headers: {
    forwarded: "for=192.0.2.10", "x-forwarded-for": "192.0.2.10", "x-real-ip": "192.0.2.10"
  } })).status).toBe(401);
  expect((await request("proxy/status")).status).toBe(401);
  expect((await request("proxy/status", "192.0.2.10", { headers: { origin: "https://example.test" } })).status).toBe(403);
  expect((await request("proxy/status", "192.0.2.10", undefined, "example.test")).status).toBe(421);
});

it("validates credentials explicitly presented by an allowlisted dashboard client", async () => {
  const peer = "192.0.2.10";
  const { id, token } = proxyApiKeys.create("Connection fixture");
  expect((await request("proxy/status", peer)).status).toBe(200);
  for (const headers of [
    new Headers({ authorization: "Bearer invalid" }),
    new Headers({ authorization: "" }),
    new Headers({ "x-api-key": "invalid" }),
  ]) {
    expect((await request("proxy/status", peer, { headers })).status).toBe(401);
  }
  const headers = { authorization: "Bearer " + token };
  expect((await request("proxy/status", peer, { headers })).status).toBe(200);
  proxyApiKeys.revoke(id);
  expect((await request("proxy/status", peer, { headers })).status).toBe(401);
});

it("requires a valid application key for writes and an operator grant for reload", async () => {
  const peer = "192.0.2.10";
  const { token } = proxyApiKeys.create("Dashboard fixture");
  const grant = operatorAccess.grant().token;
  const command = (action: string, options: { operator?: string; key?: string; revision?: string } = {}) =>
    request("proxy/operator", peer, {
      method: "POST",
      headers: {
        origin: "http://192.0.2.1",
        "content-type": "application/json",
        ...(options.operator ? { "x-m365-operator": options.operator } : {}),
        ...(options.key ? { authorization: "Bearer " + options.key } : {}),
      },
      body: JSON.stringify({ action, revision: options.revision }),
    });
  expect(proxyApiKeys.status().required).toBe(false);
  expect((await command("unlock", { operator: grant })).status).toBe(401);
  expect((await command("unlock", { operator: grant, key: "invalid" })).status).toBe(401);
  expect((await command("admin-login")).status).toBe(401);
  for (const path of ["proxy/model-check", "chat/completions", "responses", "messages", "proxy/status"]) {
    expect((await request(path, peer, { method: "POST", body: "{}" })).status).toBe(401);
  }
  expect((await request("proxy/model-check", "192.0.2.11", { method: "POST", body: "{}" })).status).toBe(400);
  const preview = await command("model-routes-preview", { key: token, operator: grant });
  expect(preview.status).toBe(200);
  const { revision } = await preview.json();
  expect((await command("model-routes-reload", { operator: grant, revision })).status).toBe(401);
  expect((await command("model-routes-reload", { key: token, revision })).status).toBe(403);
  expect((await command("model-routes-reload", { key: token, operator: grant, revision })).status).toBe(200);
});

it("rejects address ranges, wildcards, host names and scoped addresses", () => {
  const original = process.env.M365_DASHBOARD_READ_IPS;
  try {
    for (const value of ["192.0.2.0/24", "*", "localhost", "::1%eth0", "192.0.2.10,", "192.0.2.10:4141"]) {
      process.env.M365_DASHBOARD_READ_IPS = value;
      expect(() => validateBind("127.0.0.1")).toThrow(/M365_DASHBOARD_READ_IPS/);
    }
  } finally { process.env.M365_DASHBOARD_READ_IPS = original; }
});
