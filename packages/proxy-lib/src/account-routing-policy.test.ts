import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AccountRotation, AccountRoutingStore, assertModelsRetained, chooseAccount, legacyAccountFor, type RoutingPolicy, type WorkerAvailability } from "./account-routing-policy.js";

const keyId = "legacy";
const model = "demo";
const request = { keyId, model };
const ready = { state: "ready" } as const;
const workers = new Map<string, WorkerAvailability>([["A", ready], ["B", ready]]);

function policy(): RoutingPolicy {
  return {
    version: 1,
    accounts: [
      { id: "A", label: "Alpha", enabled: true, identityRef: "a".repeat(64) },
      { id: "B", label: "Beta", enabled: true, identityRef: "b".repeat(64) },
    ],
    defaultAccountOrder: ["A", "B"],
    keys: [{ keyId, models: [model], accounts: ["A", "B"], defaultModel: model }],
    models: [{ modelId: model, accounts: ["B", "A"] }],
  };
}

function withStore(test: (store: AccountRoutingStore, directory: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), "m365-routing-"));
  try { test(new AccountRoutingStore(directory, { getModelIds: () => [model], getKeyIds: () => [keyId] }), directory); }
  finally { rmSync(directory, { recursive: true, force: true }); }
}

describe("account routing policy", () => {
  it("persists a reviewed opt-in strategy and rejects unknown strategies", () => {
    withStore((store, directory) => {
      const config = policy();
      const saved = store.save(store.read().revision, config);
      expect(saved.policy.keys[0]?.strategy).toBeUndefined();
      config.keys[0]!.strategy = "rotate";
      const preview = store.preview(saved.revision, config);
      const applied = store.save(saved.revision, preview);
      const restarted = new AccountRoutingStore(directory, { getModelIds: () => [model] });
      expect(restarted.read().policy.keys[0]?.strategy).toBe("rotate");
      expect(() => store.preview(applied.revision, {
        ...config, keys: [{ ...config.keys[0], strategy: "random" }],
      })).toThrow();
    });
  });

  it("rotates only after a new assignment and keeps pinned requests on their accounts", () => {
    const config = policy();
    const rotation = new AccountRotation();
    const rotatingRequest = { ...request, rotation };
    rotation.recordAssignment(config, keyId, model, "A");
    expect(chooseAccount(config, rotatingRequest, workers)).toEqual({ accountId: "A" });
    config.keys[0]!.strategy = "rotate";
    expect(chooseAccount(config, rotatingRequest, workers)).toEqual({ accountId: "A" });
    expect(chooseAccount(config, rotatingRequest, workers)).toEqual({ accountId: "A" });
    rotation.recordAssignment(config, keyId, model, "A");
    expect(chooseAccount(config, { ...rotatingRequest, pinnedAccountId: "A" }, workers)).toEqual({ accountId: "A" });
    expect(chooseAccount(config, rotatingRequest, workers)).toEqual({ accountId: "B" });
    rotation.recordAssignment(config, keyId, model, "B");
    expect(chooseAccount(config, rotatingRequest, workers)).toEqual({ accountId: "A" });
  });

  it("preserves configured position while workers start or allowances are exhausted", () => {
    const config = policy();
    config.keys[0]!.strategy = "rotate";
    config.accounts.push({ id: "C", label: "Gamma", enabled: true, identityRef: "c".repeat(64) });
    config.keys[0]!.accounts = ["A", "B", "C"];
    const rotation = new AccountRotation();
    const rotatingRequest = { ...request, rotation };
    const availability = new Map(workers);
    availability.set("C", ready);
    availability.set("A", { state: "unavailable" });
    availability.set("B", { state: "unavailable" });
    expect(chooseAccount(config, rotatingRequest, availability)).toMatchObject({ status: 503 });

    config.keys[0]!.accounts = ["A", "B"];
    config.models[0]!.accounts = ["A", "B", "C"];
    expect(chooseAccount(config, rotatingRequest, availability)).toMatchObject({ status: 503 });

    config.keys[0]!.accounts = ["A", "B", "C"];
    expect(chooseAccount(config, rotatingRequest, availability)).toEqual({ accountId: "C" });
    availability.set("A", ready);
    rotation.recordAssignment(config, keyId, model, "A");
    availability.set("B", { state: "unavailable" });
    availability.set("C", { state: "ready", exhaustedUntilByModel: { [model]: null } });
    expect(chooseAccount(config, rotatingRequest, availability)).toEqual({ accountId: "A" });
    availability.set("C", ready);
    expect(chooseAccount(config, rotatingRequest, availability)).toEqual({ accountId: "C" });
    rotation.recordAssignment(config, keyId, model, "C");
    availability.set("B", ready);
    expect(chooseAccount(config, rotatingRequest, availability)).toEqual({ accountId: "A" });

    rotation.recordAssignment(config, keyId, model, "A");
    config.accounts[1]!.enabled = false;
    expect(chooseAccount(config, rotatingRequest, availability)).toEqual({ accountId: "C" });
    config.accounts[1]!.enabled = true;
    expect(chooseAccount(config, rotatingRequest, availability)).toEqual({ accountId: "B" });
  });

  it("scopes cursors to the application and requested model and resets after order changes or restart", () => {
    const config = policy();
    config.keys[0]!.strategy = "rotate";
    config.keys[0]!.models = [model, "other-model"];
    const secondKey = "f6243bd7-4f8d-4646-8cab-255df06e52a6";
    config.keys.push({ ...config.keys[0]!, keyId: secondKey });
    config.models.push({ modelId: "other-model", accounts: ["A", "B"] });
    const rotation = new AccountRotation();
    rotation.recordAssignment(config, keyId, model, "A");
    expect(chooseAccount(config, { ...request, rotation }, workers)).toEqual({ accountId: "B" });
    expect(chooseAccount(config, { ...request, rotation, model: "other-model" }, workers)).toEqual({ accountId: "A" });
    expect(chooseAccount(config, { ...request, rotation, keyId: secondKey }, workers)).toEqual({ accountId: "A" });
    expect(chooseAccount(config, { ...request, rotation: new AccountRotation() }, workers)).toEqual({ accountId: "A" });

    config.keys[0]!.accounts = ["B", "A"];
    rotation.reconcile(config);
    config.keys[0]!.accounts = ["A", "B"];
    rotation.reconcile(config);
    expect(chooseAccount(config, { ...request, rotation }, workers)).toEqual({ accountId: "A" });
  });

  it("uses explicit key order first and model order for the inherited gateway account list", () => {
    const config = policy();
    expect(chooseAccount(config, request, workers)).toEqual({ accountId: "A" });
    config.keys[0]!.accounts = "default";
    expect(chooseAccount(config, request, workers)).toEqual({ accountId: "B" });
    config.defaultAccountOrder = ["A"];
    expect(chooseAccount(config, request, workers)).toEqual({ accountId: "A" });
  });

  it("requires application and model permissions even when a continuation names an account", () => {
    const config = policy();
    config.models[0]!.accounts = ["B"];
    expect(chooseAccount(config, request, workers)).toEqual({ accountId: "B" });
    expect(chooseAccount(config, { ...request, pinnedAccountId: "A" }, workers)).toMatchObject({ status: 409 });
    config.keys[0]!.accounts = ["A"];
    expect(chooseAccount(config, request, workers)).toMatchObject({ status: 403 });
    expect(chooseAccount(config, { ...request, model: "unknown" }, workers)).toMatchObject({ status: 403 });
  });

  it("skips a model-specific quota wall only before assignment", () => {
    const config = policy();
    const now = 10_000;
    const availability = new Map(workers);
    availability.set("A", { state: "ready", exhaustedUntilByModel: { [model]: now + 60_000 } });
    expect(chooseAccount(config, request, availability, now)).toEqual({ accountId: "B" });
    expect(chooseAccount(config, { ...request, pinnedAccountId: "A" }, availability, now)).toMatchObject({ status: 429, retryAfterSeconds: 60 });
    availability.set("B", { state: "ready", exhaustedUntilByModel: { [model]: now + 20_500 } });
    expect(chooseAccount(config, request, availability, now)).toMatchObject({ status: 429, retryAfterSeconds: 21 });
    availability.set("B", { state: "ready", exhaustedUntilByModel: { [model]: null } });
    expect(chooseAccount(config, request, availability, now)).toMatchObject({ status: 429, retryAfterSeconds: 60 });
    expect(chooseAccount(config, { ...request, pinnedAccountId: "B" }, availability, now)).not.toHaveProperty("retryAfterSeconds");
    availability.set("B", { state: "sign-in-required" });
    expect(chooseAccount(config, request, availability, now)).toMatchObject({ status: 503 });
    expect(chooseAccount(config, request, availability, now + 60_000)).toEqual({ accountId: "A" });
  });

  it("prevents dispatch to disabled accounts and routes with no defined permissions", () => {
    const config = policy();
    config.accounts[0]!.enabled = false;
    expect(chooseAccount(config, request, workers)).toEqual({ accountId: "B" });
    expect(chooseAccount(config, { ...request, pinnedAccountId: "A" }, workers)).toMatchObject({ status: 409 });
    config.keys = [];
    expect(chooseAccount(config, request, workers)).toMatchObject({ status: 403 });
  });

  it.each(["unavailable", "sign-in-required"] as const)("returns 503 when worker state is %s with cached quota exhaustion", state => {
    const config = policy();
    const now = 10_000;
    const availability = new Map<string, WorkerAvailability>([
      ["A", { state: "ready", exhaustedUntilByModel: { [model]: now + 60_000 } }],
      ["B", { state, exhaustedUntilByModel: { [model]: now + 20_000 } }],
    ]);
    expect(chooseAccount(config, request, availability, now)).toMatchObject({ status: 503 });
    expect(chooseAccount(config, { ...request, pinnedAccountId: "B" }, availability, now)).toMatchObject({ status: 503 });
  });

  it("checks the on-disk revision inside the write lock and rejects invalid policies without changing it", () => {
    withStore((store, directory) => {
      const second = new AccountRoutingStore(directory, { getModelIds: () => [model], getKeyIds: () => [keyId] });
      const empty = store.read();
      expect(chooseAccount(empty.policy, request, workers)).toMatchObject({ status: 403 });
      const saved = store.save(empty.revision, policy());
      const previous = readFileSync(store.path, "utf8");
      expect(() => second.save(empty.revision, policy())).toThrow(/revision/i);
      const lock = store.path + ".lock";
      writeFileSync(lock, "");
      expect(() => second.save(saved.revision, policy())).toThrow(/update/i);
      rmSync(lock);

      const config = policy();
      const invalid = [
        { ...config, unexpected: true },
        { ...config, defaultAccountOrder: [] },
        { ...config, defaultAccountOrder: ["A", "A"] },
        { ...config, defaultAccountOrder: ["unknown"] },
        { ...config, keys: [{ ...config.keys[0], keyId: "abc" }] },
        { ...config, keys: [{ ...config.keys[0], keyId: "e6243bd7-4f8d-4646-8cab-255df06e52a6" }] },
        { ...config, keys: [{ ...config.keys[0], accounts: "deny" }] },
        { ...config, models: [{ modelId: "unknown", accounts: ["A"] }] },
        { ...config, models: [{ modelId: model, accounts: ["unknown"] }] },
      ];
      for (const candidate of invalid) expect(() => store.save(saved.revision, candidate)).toThrow();
      expect(readFileSync(store.path, "utf8")).toBe(previous);
      expect(second.read()).toEqual(saved);
      expect(() => assertModelsRetained(config, [])).toThrow(/demo/);
      expect(() => assertModelsRetained(config, [model])).not.toThrow();
    });
  });

  it("retains an established account binding when a policy is edited", () => {
    withStore(store => {
      const established = policy();
      const saved = store.save(store.read().revision, established);
      const reassigned = structuredClone(established);
      reassigned.accounts[0]!.identityRef = "c".repeat(64);
      expect(() => store.save(saved.revision, reassigned)).toThrow(/binding/i);
      const removed = structuredClone(established);
      removed.accounts.shift();
      removed.defaultAccountOrder = ["B"];
      removed.keys[0]!.accounts = ["B"];
      removed.models[0]!.accounts = ["B"];
      expect(() => store.save(saved.revision, removed)).toThrow(/disable/i);
      established.accounts[0]!.enabled = false;
      expect(store.save(saved.revision, established).policy.accounts[0]?.enabled).toBe(false);
    });
  });

  it("keeps the active snapshot during corruption and blocks initialization and edits", () => {
    withStore((store, directory) => {
      const snapshot = store.save(store.read().revision, policy());
      snapshot.policy.keys.length = 0;
      expect(store.read().policy.keys).toHaveLength(1);
      const saved = readFileSync(store.path, "utf8");
      writeFileSync(store.path, "{");
      expect(store.read().policy.keys).toHaveLength(1);
      expect(() => store.preview(snapshot.revision, policy())).toThrow(/invalid/i);
      expect(() => store.save(snapshot.revision, policy())).toThrow(/invalid/i);
      expect(() => new AccountRoutingStore(directory).read()).toThrow(/invalid/i);
      writeFileSync(store.path, saved);
      expect(store.read().policy.keys).toHaveLength(1);
    });
  });

  it("permanently removes the migration exception when a model grants access to another account", () => {
    withStore((store, directory) => {
      const config = policy();
      config.keys[0]!.accounts = "default";
      config.models[0]!.accounts = ["A"];
      config.migration = { originalAccountId: "A", keyIds: [keyId] };
      const initial = store.initializeMigration(config);
      expect(legacyAccountFor(initial.policy, keyId)).toBe("A");
      config.models[0]!.accounts = ["B", "A"];
      config.accounts[1]!.enabled = false;
      const promoted = store.save(initial.revision, config);
      expect(legacyAccountFor(promoted.policy, keyId)).toBeUndefined();
      config.models[0]!.accounts = ["A"];
      const restarted = new AccountRoutingStore(directory, { getModelIds: () => [model], getKeyIds: () => [keyId] });
      expect(legacyAccountFor(restarted.save(promoted.revision, config).policy, keyId)).toBeUndefined();
      expect(() => restarted.initializeMigration(config)).toThrow(/revision/i);
    });
  });
});
