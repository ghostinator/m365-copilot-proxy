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

it("pins exact retries and refuses unacknowledged assistant history after abort", () => {
  const store = open();
  const original = store.reserve(input(), "account-a");
  store.close();
  const reopened = open();
  expect(reopened.reserve(input(), "account-b")).toEqual(original);
  expect(reopened.lookup(input(next)).kind).toBe("unbound-continuation");
  expect(() => reopened.reserve(input(next), "account-b")).toThrow();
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
  expect(store.lookup(input([...branch, reply, followup])).kind).toBe("unbound-continuation");
  expect(store.reserve(input(branch), "account-b")).toMatchObject({ id: first.id, accountId: "account-a" });
});

it("fails closed on competing persisted anchors", () => {
  const store = open();
  const first = store.reserve(input(), "account-a");
  const db = database();
  try {
    db.prepare("INSERT INTO assignments (id, key_id, account_id, explicit_id, initial_request, touched, shared_initial) SELECT 'competing-id', key_id, 'account-b', explicit_id, initial_request, touched, shared_initial FROM assignments WHERE id = ?").run(first.id);
    db.prepare("INSERT INTO anchors SELECT 'competing-id', scope, request, acknowledged FROM anchors WHERE assignment_id = ?").run(first.id);
  } finally {
    db.close();
  }
  expect(store.lookup(input()).kind).toBe("ambiguous");
  expect(() => store.reserve(input(), "account-b")).toThrow();
});

it("scopes explicit IDs by key and requires an unused ID for fresh history", () => {
  const store = open();
  const first = store.reserve(input([opener], "private-id", true), "account-a");
  store.acknowledge(first.id, first.requestFingerprint, messageDigest(reply));
  expect(store.reserve(input([opener], "private-id", true, "key-2"), "account-b")).toMatchObject({ accountId: "account-b" });
  expect(store.lookup(input(next, "private-id", true)).kind).toBe("ambiguous");
  expect(store.lookup(input(next, undefined, true)).kind).toBe("ambiguous");
  expect(store.lookup(input(next, "private-id"))).toMatchObject({ kind: "pinned", assignment: { accountId: "account-a" } });
  expect(store.lookup(input(next, "new-id", true)).kind).toBe("ambiguous");
  const clean = [{ ...opener, content: "clean start" }];
  expect(store.reserve(input(clean, "new-id", true), "account-b")).toMatchObject({ accountId: "account-b" });
});

it("keeps route affinity when tool definitions or tool choice change", () => {
  const store = open();
  const tools = ["x", "y"].map(name => ({ type: "function" as const, function: { name, description: "private description", parameters: { type: "object" } } }));
  const first = store.reserve(makeAffinityInput("key-1", { messages: [opener], tools }), "account-a");
  store.acknowledge(first.id, first.requestFingerprint, messageDigest(reply));
  expect(store.lookup(makeAffinityInput("key-1", { messages: next, tools: [...tools].reverse() })).kind).toBe("pinned");
  expect(store.lookup(makeAffinityInput("key-1", { messages: next, tools, tool_choice: "none" })).kind).toBe("pinned");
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
  const first = store.reserve(input([opener], "private-id", true), "account-a");
  store.acknowledge(first.id, first.requestFingerprint, messageDigest(reply));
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
  expect(store.lookup(later).kind).toBe("unbound-continuation");
  store.acknowledge(retry.id, retry.requestFingerprint, messageDigest(secondReply));
  expect(store.lookup(later)).toMatchObject({ kind: "pinned", assignment: { accountId: "account-a" } });
  expect(store.lookup(input(next))).toMatchObject({ kind: "pinned", assignment: { accountId: "account-a" } });
  expect(store.lookup(input([opener, reply])).kind).toBe("pinned");
});

it("rejects a known explicit ID that conflicts with transcript ownership, even after tool scope changes", () => {
  const store = open();
  const first = store.reserve(input([opener], "id-a", true), "account-a");
  store.acknowledge(first.id, first.requestFingerprint, messageDigest(reply));
  store.reserve(input([{ ...opener, content: "another project" }], "id-b", true), "account-b");
  expect(store.lookup(input(next, "id-b")).kind).toBe("ambiguous");
  const changedScope = makeAffinityInput("key-1", {
    messages: next, tool_choice: "none",
    tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
  }, "id-b");
  expect(store.lookup(changedScope).kind).toBe("ambiguous");
  expect(() => store.reserve(changedScope, "account-b")).toThrow();
  expect(store.lookup(input(next, "id-fresh", true)).kind).toBe("ambiguous");
});

it("preserves confirmed and pending ownership when a caller adds or removes an explicit ID", () => {
  const store = open();
  const first = store.reserve(input(), "account-a");
  store.acknowledge(first.id, first.requestFingerprint, messageDigest(reply));
  const introduced = store.reserve(input(next, "added-id"), "account-b");
  expect(introduced).toMatchObject({ id: first.id, accountId: "account-a" });
  expect(store.lookup(input([followup], "added-id"))).toMatchObject({ kind: "pinned", assignment: { id: first.id } });

  const pendingOpener = [{ ...opener, content: "pending conversation" }];
  const pending = store.reserve(input(pendingOpener, "pending-id", true), "account-b");
  expect(store.reserve(input(pendingOpener), "account-a")).toEqual(pending);
  expect(store.lookup(input([...pendingOpener, reply, followup])).kind).toBe("unbound-continuation");
});

it("requires fresh authorization for an unknown explicit ID and rejects a retained expired ID", () => {
  let now = 0;
  const store = open({ now: () => now });
  expect(store.lookup(input([opener], "new-id")).kind).toBe("unbound-continuation");
  expect(() => store.reserve(input([opener], "new-id"), "account-b")).toThrow();
  const first = store.reserve(input([opener], "expired-id", true), "account-a");
  store.acknowledge(first.id, first.requestFingerprint, messageDigest(reply));
  now += 31 * 24 * 60 * 60 * 1000;
  expect(store.lookup(input([followup], "expired-id")).kind).toBe("ambiguous");
  expect(store.lookup(input([followup], "expired-id", true)).kind).toBe("ambiguous");
  expect(() => store.reserve(input([followup], "expired-id"), "account-b", { allowUnboundContinuation: true })).toThrow();
  expect(store.reserve(input([followup], "replacement", true), "account-b")).toMatchObject({ accountId: "account-b" });
});

it("does not replace an existing named binding when recognized history arrives under a new ID", () => {
  const store = open();
  const first = store.reserve(input([opener], "original-id", true), "account-a");
  store.acknowledge(first.id, first.requestFingerprint, messageDigest(reply));
  expect(store.reserve(input(next, "unknown-id"), "account-b")).toMatchObject({ id: first.id });
  const delta = [{ ...followup, content: "delta only" }];
  expect(store.lookup(input(delta, "original-id"))).toMatchObject({ kind: "pinned", assignment: { id: first.id } });
  expect(store.lookup(input(delta, "unknown-id")).kind).toBe("unbound-continuation");
});

it("bounds stored anchors while protecting pending retries and rejecting unrecognized full history", () => {
  const store = open({ maxAnchors: 1 });
  const first = store.reserve(input([opener], "bounded-id", true), "account-a");
  store.acknowledge(first.id, first.requestFingerprint, messageDigest(reply));
  const second = store.reserve(input(next, "bounded-id"), "account-a");
  expect(store.lookup(input(next))).toMatchObject({ kind: "pinned", assignment: second });
  const oldBranch = [opener, reply, { ...followup, content: "old branch" }];
  expect(store.lookup(input(oldBranch, "bounded-id")).kind).toBe("ambiguous");
  expect(() => store.reserve(input([followup], "bounded-id"), "account-a")).toThrow();
  expect(store.reserve(input(next), "account-b")).toEqual(second);
  const db = database();
  try {
    expect(db.prepare("SELECT COUNT(*) AS count FROM anchors").get()?.count).toBe(1);
  } finally {
    db.close();
  }
});

it("rejects fresh requests containing assistant or tool history even with an unused ID", () => {
  const store = open();
  expect(store.lookup(input(next, "new-id", true)).kind).toBe("ambiguous");
  expect(store.lookup(input([{ role: "tool", content: "result" }, followup], "new-id", true)).kind).toBe("ambiguous");

  const existing = store.reserve(input(), "account-a");
  expect(store.lookup(input([opener, followup], "new-id", true)).kind).toBe("ambiguous");
  expect(store.lookup(input([opener, followup])).kind).toBe("ambiguous");
  expect(store.lookup(input())).toMatchObject({ kind: "pinned", assignment: existing });
});

it("never reassigns an unnamed retry after a same-text clean start gets a different account", () => {
  const store = open();
  const original = store.reserve(input(), "account-a");
  store.acknowledge(original.id, original.requestFingerprint, messageDigest(reply));
  const other = store.reserve(input([opener], "id-b", true), "account-b");
  expect(other.accountId).toBe("account-b");
  expect(store.lookup(input([opener], "id-b"))).toMatchObject({ kind: "pinned", assignment: other });
  const otherReply = { ...reply, content: "another route's reply" };
  store.acknowledge(other.id, other.requestFingerprint, messageDigest(otherReply));
  expect(store.lookup(input()).kind).toBe("ambiguous");
  expect(store.lookup(input(next)).kind).toBe("ambiguous");
  expect(store.lookup(input([opener, otherReply, followup], "id-b"))).toMatchObject({ kind: "pinned", assignment: { id: other.id } });
});

it("remembers that a clean opener was shared after the competing assignment is evicted", () => {
  let now = 0;
  const store = open({ now: () => now, maxAssignments: 2 });
  const original = store.reserve(input([opener], "id-a", true), "account-a");
  store.acknowledge(original.id, original.requestFingerprint, messageDigest(reply));
  now += 1;
  const other = store.reserve(input([opener], "id-b", true), "account-b");
  const otherReply = { ...reply, content: "different reply" };
  store.acknowledge(other.id, other.requestFingerprint, messageDigest(otherReply));
  now += 1;
  store.reserve(input(next, "id-a"), "account-a");
  now += 1;
  const clean = [{ ...opener, content: "different and entirely clean" }];
  store.reserve(input(clean, "id-c", true), "account-c");
  expect(store.lookup(input([followup], "id-b")).kind).toBe("ambiguous");
  expect(store.lookup(input()).kind).toBe("ambiguous");
  expect(store.lookup(input(next)).kind).toBe("ambiguous");
  expect(store.lookup(input(next, "id-a"))).toMatchObject({ kind: "pinned", assignment: { id: original.id } });
});

it("keeps unnamed retries ambiguous when the other same-text branch loses its receipt", () => {
  const store = open({ maxAnchors: 1 });
  const original = store.reserve(input(), "account-a");
  store.acknowledge(original.id, original.requestFingerprint, messageDigest(reply));
  const other = store.reserve(input([opener], "id-b", true), "account-b");
  const otherReply = { ...reply, content: "distinct receipt that will be pruned" };
  store.acknowledge(other.id, other.requestFingerprint, messageDigest(otherReply));
  store.reserve(input([opener, otherReply, followup], "id-b"), "account-b");
  expect(store.lookup(input(next)).kind).toBe("ambiguous");
  expect(store.lookup(input([opener, otherReply, { ...followup, content: "other branch" }], "id-b")).kind).toBe("ambiguous");
});

it("does not rebind evicted assistant history to a fresh account with the same pending opener", () => {
  const store = open({ maxAssignments: 1 });
  const original = store.reserve(input(), "account-a");
  store.acknowledge(original.id, original.requestFingerprint, messageDigest(reply));
  store.reserve(input([{ ...opener, content: "unrelated opener" }]), "account-c");
  const other = store.reserve(input([opener], "fresh-b", true), "account-b");
  expect(store.lookup(input(next)).kind).toBe("unbound-continuation");
  expect(() => store.reserve(input(next), "account-b")).toThrow();
  expect(store.lookup(input(next, "fresh-b")).kind).toBe("ambiguous");
  expect(store.reserve(input([opener], "fresh-b"), "account-a")).toEqual(other);
  store.acknowledge(other.id, other.requestFingerprint, messageDigest(reply));
  expect(store.lookup(input(next)).kind).toBe("ambiguous");
});
