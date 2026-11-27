import { expect, it } from "vitest";
import { getAvailableModels } from "@m365-copilot/core";
import type { AccountGateway } from "./account-gateway.js";
import { accountChecks, parseWindowsListeners, parseLinuxListeners } from "./operator-checks.js";
it("distinguishes separate loopback/Tailnet processes without exposing process arguments", () => {
  const listeners = parseWindowsListeners(JSON.stringify([{ LocalAddress: "127.0.0.1", LocalPort: 4141, OwningProcess: 10 }, { LocalAddress: "100.64.0.2", LocalPort: 4141, OwningProcess: 20, CommandLine: "private arguments" }]), 10);
  expect(listeners).toEqual([{ host: "127.0.0.1", port: 4141, pid: 10, thisInstance: true }, { host: "100.64.0.2", port: 4141, pid: 20, thisInstance: false }]);
});
it("parses Linux listener identity while leaving unavailable process ownership unknown", () => {
  expect(parseLinuxListeners('LISTEN 0 511 127.0.0.1:4141 0.0.0.0:* users:(("node",pid=10,fd=20))\nLISTEN 0 511 [::]:4141 [::]:*', 10)).toEqual([{ host: "127.0.0.1", port: 4141, pid: 10, thisInstance: true }, { host: "::", port: 4141, pid: null, thisInstance: false }]);
});

it("reports enabled account readiness and route coverage independently from aggregate readiness", () => {
  const binding = "a".repeat(64);
  const account = (id: string, enabled = true) => ({ id, label: id, enabled, identityRef: binding });
  const model = getAvailableModels()[0];
  const gateway = {
    aggregateReady: () => true,
    enrolledAccountIds: () => ["primary", "secondary", "starting", "unrouted", "disabled"],
    enrolledAccountBinding: () => binding,
    applicationKeys: () => ({ legacyConfigured: true, keys: [{ id: "revoked", revokedAt: 1 }] }),
    routingSnapshot: () => ({ policy: {
      accounts: [account("primary"), account("secondary"), account("starting"), account("unrouted"), account("disabled", false)],
      keys: [
        { keyId: "legacy", models: [model], accounts: ["primary", "secondary", "disabled"] },
        { keyId: "revoked", models: [model], accounts: ["unrouted"] },
      ],
      models: [{ modelId: model, accounts: ["primary", "secondary", "unrouted", "disabled"] }],
    } }),
    accountStatus: (id: string) => ({ state: id === "secondary" ? "sign-in-required" : id === "starting" ? "unavailable" : "ready" }),
    accountWorkerLocalStatus: (id: string) => ({ starting: id === "starting", registry: id === "primary" || id === "unrouted" ? "match" : "unknown" }),
    latestModelChecks: () => [],
    recentAccountAssignments: () => [],
  } as unknown as AccountGateway;

  const result = accountChecks(gateway);
  expect(result.ready).toBe(true);
  expect(result.accounts).toMatchObject([
    { id: "primary", state: "ready", workerAuth: "ready", registry: "match", routeCount: 1 },
    { id: "secondary", state: "sign-in-required", workerAuth: "sign-in-required", registry: "unknown", routeCount: 1 },
    { id: "starting", state: "starting", workerAuth: "unknown", routeCount: 0 },
    { id: "unrouted", state: "ready-unrouted", workerAuth: "ready", routeCount: 0 },
    { id: "disabled", state: "disabled", enabled: false, enrolled: true, routeCount: 0 },
  ]);
  expect(result.accounts.every(row => row.timestamp === result.timestamp)).toBe(true);
  expect(JSON.stringify(result)).not.toContain(binding);
});
