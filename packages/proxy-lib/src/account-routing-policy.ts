import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, atomicWritePrivate, getAvailableModels } from "@m365-copilot/core";
import { z } from "zod/v4";
import { ApiKeyStore } from "./api-keys.js";

import { accountIdSchema as accountId } from "./activity-schema.js";
const keyId = z.union([z.uuid(), z.literal("legacy")]);
const safeText = z.string().trim().min(1).max(100).refine(value => !/[\x00-\x1f\x7f]/.test(value));
const modelId = z.string().trim().min(1).max(100);
const accountBinding = z.string().regex(/^[a-f0-9]{64}$/);

function unique<T>(values: T[]): boolean {
  return new Set(values).size === values.length;
}

const accountList = z.array(accountId).min(1).refine(unique);
const modelList = z.array(modelId).min(1).refine(unique);
const policySchema = z.strictObject({
  version: z.literal(1),
  accounts: z.array(z.strictObject({ id: accountId, label: safeText, enabled: z.boolean(), identityRef: accountBinding })),
  defaultAccountOrder: z.union([accountList, z.literal("deny")]),
  keys: z.array(z.strictObject({
    keyId,
    models: z.union([modelList, z.literal("deny")]),
    accounts: z.union([accountList, z.literal("default"), z.literal("deny")]),
    defaultModel: modelId.optional(),
    strategy: z.enum(["priority", "rotate"]).optional(),
  })),
  models: z.array(z.strictObject({ modelId, accounts: z.union([accountList, z.literal("deny")]) })),
  migration: z.strictObject({ originalAccountId: accountId, keyIds: z.array(keyId).refine(unique) }).optional(),
});
const storedSchema = policySchema.extend({ revision: z.uuid() });

export type RoutingPolicy = z.infer<typeof policySchema>;
type RoutingSnapshot = { revision: string; policy: RoutingPolicy };
type RoutingRequest = { keyId: string; model: string; pinnedAccountId?: string; rotation?: AccountRotation };

export type WorkerAvailability = {
  state: "ready" | "unavailable" | "sign-in-required" | "disabled";
  /** Epoch milliseconds, or null for a known quota wall with no known reset time. */
  exhaustedUntilByModel?: Readonly<Record<string, number | null>>;
};
export type RoutingDecision =
  | { accountId: string }
  | { status: 403 | 409 | 429 | 503; reason: string; retryAfterSeconds?: number };

/** Ordered intersection of granted accounts, independent of account and worker health. */
export function permittedAccounts(policy: RoutingPolicy, keyId: string, model: string): string[] {
  const key = policy.keys.find(rule => rule.keyId === keyId);
  const eligible = policy.models.find(rule => rule.modelId === model)?.accounts;
  if (!Array.isArray(key?.models) || !key.models.includes(model) || !Array.isArray(eligible)) return [];
  if (Array.isArray(key.accounts)) return key.accounts.filter(id => eligible.includes(id));
  const defaults = policy.defaultAccountOrder;
  return key.accounts === "default" && Array.isArray(defaults) ? eligible.filter(id => defaults.includes(id)) : [];
}

function rotates(policy: RoutingPolicy, keyId: string): boolean {
  return policy.keys.find(rule => rule.keyId === keyId)?.strategy === "rotate";
}

/** Process-local cursor over the grant order, independent of worker health and quota. */
export class AccountRotation {
  private readonly cursors = new Map<string, { keyId: string; model: string; signature: string; next: number }>();

  order(policy: RoutingPolicy, keyId: string, model: string): string[] {
    const accounts = permittedAccounts(policy, keyId, model);
    const route = JSON.stringify([keyId, model]);
    const cursor = this.cursors.get(route);
    if (!cursor) return accounts;
    if (!rotates(policy, keyId) || cursor.signature !== JSON.stringify(accounts)) {
      this.cursors.delete(route);
      return accounts;
    }
    return [...accounts.slice(cursor.next), ...accounts.slice(0, cursor.next)];
  }

  /** Call after creating a durable assignment. Pinned requests never advance the cursor. */
  recordAssignment(policy: RoutingPolicy, keyId: string, model: string, accountId: string): void {
    if (!rotates(policy, keyId)) return;
    const accounts = permittedAccounts(policy, keyId, model);
    const index = accounts.indexOf(accountId);
    if (index < 0) return;
    this.cursors.set(JSON.stringify([keyId, model]), {
      keyId, model, signature: JSON.stringify(accounts), next: (index + 1) % accounts.length,
    });
  }

  reconcile(policy: RoutingPolicy): void {
    for (const { keyId, model } of this.cursors.values()) this.order(policy, keyId, model);
  }
}

export function chooseAccount(
  policy: RoutingPolicy,
  { keyId, model, pinnedAccountId, rotation }: RoutingRequest,
  workers: ReadonlyMap<string, WorkerAvailability>,
  now = Date.now(),
): RoutingDecision {
  const permitted = pinnedAccountId === undefined && rotation
    ? rotation.order(policy, keyId, model)
    : permittedAccounts(policy, keyId, model);
  const enabled = permitted.filter(id => policy.accounts.some(account => account.id === id && account.enabled));
  if (pinnedAccountId !== undefined && !enabled.includes(pinnedAccountId)) {
    return { status: 409, reason: "The assigned route is no longer permitted for this conversation." };
  }
  if (!permitted.length) return { status: 403, reason: "The requested model is not permitted." };
  const candidates = pinnedAccountId === undefined ? enabled : [pinnedAccountId];
  let exhausted = 0;
  let firstReset = Infinity;
  for (const id of candidates) {
    const worker = workers.get(id);
    if (worker?.state !== "ready") continue;
    const reset = worker.exhaustedUntilByModel?.[model];
    if (reset === null) exhausted++;
    else if (reset !== undefined && Number.isFinite(reset) && reset > now) {
      exhausted++;
      firstReset = Math.min(firstReset, reset);
    } else return { accountId: id };
  }
  if (exhausted > 0 && exhausted === candidates.length) {
    const decision: RoutingDecision = { status: 429, reason: "The allowance for the requested model is exhausted." };
    if (Number.isFinite(firstReset)) decision.retryAfterSeconds = Math.ceil((firstReset - now) / 1000);
    return decision;
  }
  return { status: 503, reason: "The requested model is temporarily unavailable." };
}

function grantedAccounts(policy: RoutingPolicy, keyId: string): Set<string> {
  return new Set(policy.models.flatMap(({ modelId }) => permittedAccounts(policy, keyId, modelId)));
}

export function legacyAccountFor(policy: RoutingPolicy, keyId: string): string | undefined {
  const migration = policy.migration;
  if (!migration?.keyIds.includes(keyId)) return undefined;
  const accounts = grantedAccounts(policy, keyId);
  return accounts.size === 1 && accounts.has(migration.originalAccountId) ? migration.originalAccountId : undefined;
}

export function assertModelsRetained(policy: RoutingPolicy, modelIds: Iterable<string>): void {
  const available = new Set(modelIds);
  for (const { modelId } of policy.models) {
    if (!available.has(modelId)) throw new Error(`Model "${modelId}" is referenced by account routing.`);
  }
}

function validatePolicy(policy: RoutingPolicy): void {
  const accounts = new Set(policy.accounts.map(account => account.id.toLowerCase()));
  const keys = new Set(policy.keys.map(key => key.keyId));
  const models = new Set(policy.models.map(model => model.modelId));
  if (accounts.size !== policy.accounts.length || keys.size !== policy.keys.length || models.size !== policy.models.length) {
    throw new Error("Account routing contains duplicate IDs.");
  }
  const accountIds = new Set(policy.accounts.map(account => account.id));
  const orders = [policy.defaultAccountOrder, ...policy.keys.map(key => key.accounts), ...policy.models.map(model => model.accounts)];
  if (orders.some(order => Array.isArray(order) && order.some(id => !accountIds.has(id)))) {
    throw new Error("Account routing references an unknown account.");
  }
  for (const key of policy.keys) {
    if (Array.isArray(key.models) && key.models.some(model => !models.has(model))) {
      throw new Error("An application key references an unknown model routing rule.");
    }
    if (key.defaultModel !== undefined && !permittedAccounts(policy, key.keyId, key.defaultModel).length) {
      throw new Error("An application key's default model is outside its routing permissions.");
    }
  }
  if (policy.migration && (!accountIds.has(policy.migration.originalAccountId) || policy.migration.keyIds.some(id => !keys.has(id)))) {
    throw new Error("Account routing migration references an unknown account or application key rule.");
  }
}

type RoutingStoreOptions = {
  getModelIds?: () => Iterable<string>;
  getKeyIds?: () => Iterable<string>;
};

const EMPTY_POLICY: RoutingPolicy = { version: 1, accounts: [], defaultAccountOrder: "deny", keys: [], models: [] };
const MISSING = "missing";

export class AccountRoutingStore {
  readonly path: string;
  private published?: { source: string; snapshot: RoutingSnapshot };

  constructor(private directory = CONFIG_DIR, private options: RoutingStoreOptions = {}) {
    this.path = join(directory, "account-routing.json");
  }

  private readDisk(): RoutingSnapshot {
    let source: string;
    try { source = readFileSync(this.path, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && !this.published) {
        return { revision: MISSING, policy: EMPTY_POLICY };
      }
      throw new Error("Cannot read the account routing configuration.", { cause: error });
    }
    if (source === this.published?.source) return this.published.snapshot;
    try {
      const { revision, ...policy } = storedSchema.parse(JSON.parse(source));
      validatePolicy(policy);
      assertModelsRetained(policy, (this.options.getModelIds ?? getAvailableModels)());
      const snapshot = { revision, policy };
      this.published = { source, snapshot };
      return snapshot;
    } catch (error) {
      throw new Error("The account routing configuration is invalid.", { cause: error });
    }
  }

  read(): RoutingSnapshot {
    try { return structuredClone(this.readDisk()); }
    catch (error) {
      if (!this.published) throw error;
      return structuredClone(this.published.snapshot);
    }
  }

  private prepare(expectedRevision: string, candidate: unknown, initializingMigration = false): RoutingPolicy {
    const previous = this.readDisk();
    if (expectedRevision !== previous.revision) throw new Error("The account routing revision has changed. Reload and retry.");
    const policy = policySchema.parse(candidate);
    if (!initializingMigration) delete policy.migration;
    if (initializingMigration && !policy.migration) throw new Error("The original account and migrated application keys are required.");
    validatePolicy(policy);
    const candidateBindings = new Map(policy.accounts.map(account => [account.id, account.identityRef]));
    for (const { id, identityRef } of previous.policy.accounts) {
      if (!candidateBindings.has(id)) throw new Error("Disable an existing account instead of removing its binding.");
      if (candidateBindings.get(id) !== identityRef) throw new Error("An existing account binding cannot be changed.");
    }
    assertModelsRetained(policy, (this.options.getModelIds ?? getAvailableModels)());
    const keyIds = new Set(this.options.getKeyIds?.() ?? this.configuredKeyIds());
    if (policy.keys.some(key => !keyIds.has(key.keyId))) throw new Error("Account routing references an unknown application key.");
    const migration = initializingMigration ? policy.migration : previous.policy.migration;
    if (migration) {
      const original = migration.originalAccountId;
      const keyIds = migration.keyIds.filter(id => policy.keys.some(key => key.keyId === id)
        && [...grantedAccounts(policy, id), ...grantedAccounts(previous.policy, id)].every(account => account === original));
      if (policy.accounts.some(account => account.id === original)) policy.migration = { originalAccountId: original, keyIds };
    }
    return policy;
  }

  private configuredKeyIds(): string[] {
    const state = new ApiKeyStore(this.directory).status();
    const ids = state.keys.map(key => key.id);
    if (state.legacyConfigured) ids.push("legacy");
    return ids;
  }

  preview(expectedRevision: string, candidate: unknown): RoutingPolicy {
    return this.prepare(expectedRevision, candidate);
  }

  save(expectedRevision: string, candidate: unknown): RoutingSnapshot {
    return this.write(expectedRevision, candidate, false);
  }

  initializeMigration(candidate: unknown): RoutingSnapshot {
    return this.write(MISSING, candidate, true);
  }

  private write(expectedRevision: string, candidate: unknown, initializingMigration: boolean): RoutingSnapshot {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const lock = this.path + ".lock";
    let fd: number;
    try { fd = openSync(lock, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new Error("Another account routing update is in progress. Reload and retry.", { cause: error });
    }
    try {
      const policy = this.prepare(expectedRevision, candidate, initializingMigration);
      const revision = randomUUID();
      const source = JSON.stringify({ ...policy, revision }, null, 2) + "\n";
      atomicWritePrivate(this.path, source);
      this.published = { source, snapshot: { revision, policy } };
      return { revision, policy: structuredClone(policy) };
    } finally {
      closeSync(fd);
      unlinkSync(lock);
    }
  }
}
