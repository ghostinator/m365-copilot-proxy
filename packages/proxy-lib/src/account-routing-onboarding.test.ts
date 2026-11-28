import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { AffinityStore } from "./account-affinity.js";
import { AccountGateway } from "./account-gateway.js";
import { AccountRoutingStore, chooseAccount, legacyAccountFor, permittedAccounts, type RoutingPolicy } from "./account-routing-policy.js";
import { ApiKeyStore } from "./api-keys.js";
import { accountRoutingCommands, dashboardRoutingCommand } from "./dashboard-account-routing.js";

const chat = "gpt-5.5";
const reasoning = "gpt-6-sol";
const denied = "gpt-6.1-sol";
const outside = "claude-opus";
const bindings = new Map([["alpha", "a".repeat(64)], ["beta", "b".repeat(64)], ["new", "c".repeat(64)]]);
const cleanup: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); });

function fixture(mode: "normal" | "migrated" | "conflict" = "normal") {
  const directory = mkdtempSync(join(tmpdir(), "m365-routing-onboarding-"));
  const keys = new ApiKeyStore(directory);
  const selected = keys.create("Selected application").id;
  const other = keys.create("Other application").id;
  const routing = new AccountRoutingStore(directory);
  const affinity = new AffinityStore(directory);
  cleanup.push(() => { affinity.close(); rmSync(directory, { recursive: true, force: true }); });
  const enrollment = new Map(bindings);
  const gateway = new AccountGateway({ keys, routing, affinity, workers: {
    enrolledBinding: id => enrollment.get(id),
    status: () => ({ state: "unavailable" }),
    start: async () => ({ state: "unavailable" }),
    run: async () => { throw new Error("Unexpected upstream request"); },
    close: async () => {},
  } });
  const policy: RoutingPolicy = {
    version: 1,
    accounts: ["alpha", "beta"].map(id => ({ id, label: id, enabled: true, identityRef: bindings.get(id)! })),
    defaultAccountOrder: ["alpha", "beta"],
    keys: [{ keyId: selected, models: [chat, reasoning, denied], accounts: "default", defaultModel: chat },
      { keyId: other, models: [chat, outside], accounts: "default" }],
    models: [
      { modelId: chat, accounts: mode === "migrated" ? ["alpha"] : ["beta", "alpha"] },
      { modelId: reasoning, accounts: mode === "conflict" ? ["alpha", "beta"] : ["alpha"] },
      { modelId: denied, accounts: "deny" },
      { modelId: outside, accounts: ["beta"] },
    ],
  };
  const initial = mode === "migrated"
    ? routing.initializeMigration({ ...policy, migration: { originalAccountId: "alpha", keyIds: [selected] } })
    : routing.save("missing", policy);
  const quickCommand = { action: "account-routing-quick-preview", revision: initial.revision, accountId: "new", keyId: selected };
  function command(input: object) {
    for (const schema of accountRoutingCommands) {
      const parsed = schema.safeParse(input);
      if (parsed.success) return dashboardRoutingCommand(gateway, parsed.data);
    }
    throw new Error("Unrecognized routing command");
  }
  function preview() {
    const response = command(quickCommand);
    if (!("previewDigest" in response) || !response.previewDigest) throw new Error("Expected a routing preview");
    return response;
  }
  return { routing, keys, selected, other, enrollment, initial, command, preview, quickCommand };
}

it("prepends the new account while preserving per-model fallbacks, denials and other keys", () => {
  const f = fixture();
  const preview = f.preview();
  expect(preview).toMatchObject({ models: [chat, reasoning], losesLegacyFallback: false,
    fallbackOrder: { [chat]: ["beta", "alpha"], [reasoning]: ["alpha"] } });
  expect(JSON.stringify(preview)).not.toContain(bindings.get("new"));
  expect(f.routing.read()).toEqual(f.initial);
  f.command({ action: "account-routing-quick-apply", revision: preview.revision, previewDigest: preview.previewDigest, policy: preview.policy });
  const { policy } = f.routing.read();
  expect(policy.defaultAccountOrder).toEqual(["alpha", "beta"]);
  expect(policy.keys.find(key => key.keyId === f.selected)?.defaultModel).toBe(chat);
  expect(permittedAccounts(policy, f.selected, chat)).toEqual(["new", "beta", "alpha"]);
  expect(permittedAccounts(policy, f.selected, reasoning)).toEqual(["new", "alpha"]);
  expect(permittedAccounts(policy, f.selected, denied)).toEqual([]);
  expect(permittedAccounts(policy, f.selected, outside)).toEqual([]);
  expect(permittedAccounts(policy, f.other, chat)).toEqual(["beta", "alpha"]);
  expect(permittedAccounts(policy, f.other, outside)).toEqual(["beta"]);

  const workers = new Map([
    ["new", { state: "unavailable" as const }], ["alpha", { state: "ready" as const }], ["beta", { state: "ready" as const }],
  ]);
  expect(chooseAccount(policy, { keyId: f.selected, model: chat }, workers)).toEqual({ accountId: "beta" });
  const ready = new Map([...workers, ["new", { state: "ready" as const }]]);
  expect(chooseAccount(policy, { keyId: f.selected, model: chat }, ready)).toEqual({ accountId: "new" });
  expect(chooseAccount(policy, { keyId: f.selected, model: chat, pinnedAccountId: "alpha" }, ready)).toEqual({ accountId: "alpha" });
});

it("previews and removes a migrated key's unassigned legacy fallback", () => {
  const f = fixture("migrated");
  expect(legacyAccountFor(f.initial.policy, f.selected)).toBe("alpha");
  const preview = f.preview();
  expect(preview).toMatchObject({ losesLegacyFallback: true });
  f.command({ action: "account-routing-quick-apply", revision: preview.revision, previewDigest: preview.previewDigest, policy: preview.policy });
  expect(legacyAccountFor(f.routing.read().policy, f.selected)).toBeUndefined();
});

it("connects an existing account to a selected model and previews effects on other applications", () => {
  const f = fixture();
  const fixturePolicy = structuredClone(f.initial.policy);
  fixturePolicy.keys.find(key => key.keyId === f.other)!.models = [chat, outside, reasoning];
  const { revision } = f.routing.save(f.initial.revision, fixturePolicy);
  const request = { action: "account-routing-quick-preview", revision,
    accountId: "alpha", keyId: f.selected, strategy: "rotate", modelIds: [outside] };
  expect(() => f.command(request)).toThrow();
  const preview = f.command({ ...request, accountId: "beta", modelIds: [reasoning] });
  expect(preview).toMatchObject({ accountOrder: { [reasoning]: ["alpha", "beta"] }, additionalModels: [],
    affectedApplications: [{ label: "Other application", models: [reasoning] }] });
  if (!("previewDigest" in preview)) throw new Error("Expected a routing preview");
  const apply = { action: "account-routing-quick-apply", revision: preview.revision, previewDigest: preview.previewDigest, policy: preview.policy };
  expect(() => f.command({ ...apply, keyId: f.other })).toThrow();
  expect(() => f.command(apply)).toThrow();
  f.command({ ...apply, keyId: f.selected });
  const policy = f.routing.read().policy;
  expect(policy.keys.find(key => key.keyId === f.selected)?.strategy).toBe("rotate");
  expect(permittedAccounts(policy, f.selected, reasoning)).toEqual(["alpha", "beta"]);
  expect(permittedAccounts(policy, f.other, outside)).toEqual(["beta"]);
});

it("rejects conflicting inherited fallback orders without changing routing", () => {
  const f = fixture("conflict");
  expect(() => f.preview()).toThrow(/fallback order/i);
  expect(f.routing.read()).toEqual(f.initial);
});

it("requires a fresh enrolled account and an active key with configured routes", () => {
  const f = fixture();
  const unrouted = f.keys.create("No configured routes");
  expect(() => f.command({ ...f.quickCommand, accountId: "missing" })).toThrow(/enrolled/i);
  expect(() => f.command({ ...f.quickCommand, accountId: "alpha" })).toThrow(/fresh/i);
  expect(() => f.command({ ...f.quickCommand, keyId: unrouted.id })).toThrow(/configured routes/i);
  f.keys.revoke(f.selected);
  expect(() => f.preview()).toThrow(/active application key/i);
  expect(f.routing.read()).toEqual(f.initial);
});

it("rechecks the signed policy, enrolled binding, active key and revision on apply", () => {
  const f = fixture();
  const preview = f.preview();
  const apply = { action: "account-routing-quick-apply", revision: preview.revision, previewDigest: preview.previewDigest, policy: preview.policy };
  const tampered = structuredClone(apply);
  tampered.policy.accounts[0].label = "Changed";
  expect(() => f.command(tampered)).toThrow(/differs from the preview/i);
  expect(() => f.command({ ...apply, action: "account-routing-apply" })).toThrow(/differs from the preview/i);
  f.enrollment.set("new", "d".repeat(64));
  expect(() => f.command(apply)).toThrow(/differs from the preview/i);
  f.enrollment.set("new", bindings.get("new")!);
  f.keys.revoke(f.selected);
  expect(() => f.command(apply)).toThrow(/active application key/i);
  expect(f.routing.read()).toEqual(f.initial);
  f.routing.save(f.initial.revision, f.initial.policy);
  expect(() => f.command(apply)).toThrow(/revision has changed/i);
});
