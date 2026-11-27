import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AffinityStore, makeAffinityInput } from "./account-affinity.js";
import { messageDigest } from "./session-pool.js";
import type { ChatCompletionRequest } from "./schemas.js";
import type { z } from "zod/v4";

const opener = { role: "user", content: "private opener" } as const;
const reply = { role: "assistant", content: "private assistant reply" } as const;
const followup = { role: "user", content: "continue" } as const;
const next = [opener, reply, followup];
let dir: string;
let stores: AffinityStore[];
const open = (options?: ConstructorParameters<typeof AffinityStore>[1]) => {
  const store = new AffinityStore(dir, options);
  stores.push(store);
  return store;
};
const input = (messages: z.infer<typeof ChatCompletionRequest>["messages"] = [opener], id?: string, fresh = false, key = "key-1") =>
  makeAffinityInput(key, { messages }, id, fresh);
const database = () => new DatabaseSync(join(dir, "account-affinity.sqlite"));

beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith("M365_")) vi.stubEnv(key, undefined);
  dir = mkdtempSync(join(tmpdir(), "m365-affinity-"));
  vi.stubEnv("M365_DATA_DIR", dir);
  stores = [];
});
afterEach(() => {
  for (const store of stores) store.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("reserves before dispatch and preserves ownership across connections and restart", () => {
  const store = open(), other = open();
  expect(store.lookup(input()).kind).toBe("new");
  const original = store.reserve(input(), "account-a");
  expect(other.reserve(input(), "account-b")).toEqual(original);
  store.close();
  expect(open().lookup(input())).toEqual({ kind: "pinned", assignment: original });
});

it("keeps exact pending retries and extended history on the dispatched account after abort", () => {
  const store = open();
  const original = store.reserve(input(), "account-a");
  store.close();
  const reopened = open();
  expect(reopened.reserve(input(), "account-b")).toEqual(original);
  expect(reopened.reserve(input(next), "account-b")).toMatchObject({ id: original.id, accountId: "account-a" });
});

it("requires the acknowledged assistant reply for a full-history continuation", () => {
  const store = open();
  const first = store.reserve(input(), "account-a");
  store.acknowledge(first.id, first.requestFingerprint, messageDigest(reply));
  store.close();
  const reopened = open();
  expect(reopened.lookup(input(next))).toMatchObject({ kind: "pinned", assignment: { id: first.id, accountId: "account-a" } });
  expect(reopened.lookup(input([opener, { ...reply, content: "different reply" }, followup])).kind).toBe("unbound-continuation");
});

it("keeps pending branch anchors after a different branch acknowledges", () => {
  const store = open();
  const first = store.reserve(input(), "account-a");
  store.acknowledge(first.id, first.requestFingerprint, messageDigest(reply));
  const branch = [opener, reply, { role: "user", content: "different request" } as const];
  store.reserve(input(branch), "account-a");
  const other = store.reserve(input(next), "account-a");
  store.acknowledge(other.id, other.requestFingerprint, messageDigest(reply));
  expect(store.lookup(input([...branch, reply, followup]))).toMatchObject({ kind: "pinned", assignment: { accountId: "account-a" } });
});

it("fails closed on competing persisted anchors", () => {
  const store = open();
  const first = store.reserve(input(), "account-a");
  const db = database();
  try {
    db.prepare("INSERT INTO assignments SELECT 'competing-id', key_id, 'account-b', explicit_id, touched FROM assignments WHERE id = ?").run(first.id);
    db.prepare("INSERT INTO anchors SELECT 'competing-id', scope, request, acknowledged FROM anchors WHERE assignment_id = ?").run(first.id);
  } finally {
    db.close();
  }
  expect(store.lookup(input(next)).kind).toBe("ambiguous");
  expect(() => store.reserve(input(next), "account-b")).toThrow();
});

it("scopes explicit IDs by key and requires an unused ID for fresh history", () => {
  const store = open();
  store.reserve(input([opener], "private-id"), "account-a");
  expect(store.reserve(input([opener], "private-id", false, "key-2"), "account-b")).toMatchObject({ accountId: "account-b" });
  expect(store.lookup(input(next, "private-id", true)).kind).toBe("ambiguous");
  expect(store.lookup(input(next, undefined, true)).kind).toBe("ambiguous");
  expect(store.reserve(input(next, "new-id", true), "account-b")).toMatchObject({ accountId: "account-b" });
  expect(store.lookup(input(next, "private-id"))).toMatchObject({ kind: "pinned", assignment: { accountId: "account-a" } });
});

it("reuses the session tool schema semantics and includes tool choice in implicit scope", () => {
  const store = open();
  const tools = ["x", "y"].map(name => ({ type: "function" as const, function: { name, description: "private description", parameters: { type: "object" } } }));
  const first = store.reserve(makeAffinityInput("key-1", { messages: [opener], tools }), "account-a");
  store.acknowledge(first.id, first.requestFingerprint, messageDigest(reply));
  expect(store.lookup(makeAffinityInput("key-1", { messages: next, tools: [...tools].reverse() })).kind).toBe("pinned");
  expect(store.lookup(makeAffinityInput("key-1", { messages: next, tools, tool_choice: "none" })).kind).toBe("unbound-continuation");
});

it("treats expired and evicted histories as unbound", () => {
  let now = 0;
  const store = open({ now: () => now, maxAssignments: 1 });
  store.reserve(input(), "account-a");
  now += 1;
  const secondOpener = { ...opener, content: "second opener" };
  store.reserve(input([secondOpener]), "account-b");
  expect(store.lookup(input(next)).kind).toBe("unbound-continuation");
  now += 31 * 24 * 60 * 60 * 1000;
  expect(store.lookup(input([secondOpener, reply, followup])).kind).toBe("unbound-continuation");
  expect(store.lookup(input([{ role: "tool", content: "result" }, followup])).kind).toBe("unbound-continuation");
});

it("keeps raw prompt, reply, explicit ID and HMAC key out of SQLite", () => {
  const store = open();
  const first = store.reserve(input([opener], "private-id"), "account-a");
  store.acknowledge(first.id, first.requestFingerprint, messageDigest(reply));
  store.close();
  const bytes = readFileSync(join(dir, "account-affinity.sqlite"));
  const keyPath = join(dir, "account-affinity.key");
  const key = readFileSync(keyPath);
  for (const value of [Buffer.from(opener.content), Buffer.from(reply.content), Buffer.from("private-id"), key, Buffer.from(messageDigest(opener))]) {
    expect(bytes.includes(value)).toBe(false);
  }
  if (process.platform !== "win32") expect(statSync(keyPath).mode & 0o777).toBe(0o600);
});

it("tracks a retried acknowledged request as pending and retains both valid replies", () => {
  const store = open();
  const first = store.reserve(input(), "account-a");
  store.acknowledge(first.id, first.requestFingerprint, messageDigest(reply));
  const retry = store.reserve(input(), "account-b");
  const secondReply = { ...reply, content: "different completion to an exact retry" };
  const later = input([opener, secondReply, followup]);
  expect(store.lookup(later)).toMatchObject({ kind: "pinned", assignment: { accountId: "account-a" } });
  store.acknowledge(retry.id, retry.requestFingerprint, messageDigest(secondReply));
  expect(store.lookup(later)).toMatchObject({ kind: "pinned", assignment: { accountId: "account-a" } });
  expect(store.lookup(input(next))).toMatchObject({ kind: "pinned", assignment: { accountId: "account-a" } });
  expect(store.lookup(input([opener, reply])).kind).toBe("pinned");
});
