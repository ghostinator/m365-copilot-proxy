import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { z } from "zod/v4";
import type { ChatCompletionRequest } from "./schemas.js";
import { messageDigest } from "./session-pool.js";

type Body = z.infer<typeof ChatCompletionRequest>;
const IDLE_MS = 30 * 24 * 60 * 60 * 1000;

export interface AffinityInput {
  keyId: string;
  transcript: readonly string[];
  explicitId?: string;
  clientSessionId?: string;
  fresh: boolean;
  hasPriorTurns: boolean;
  lastAssistantDepth: number;
  requestedModel?: string;
  reviewedText?: string;
}

function reviewedUserText(messages: Body["messages"]): string | undefined {
  const turns = messages.filter(message => message.role !== "system");
  if (turns.length !== 1 || turns[0].role !== "user") return;
  const content = turns[0].content;
  if (typeof content === "string") return content;
  if (Array.isArray(content) && content.every(part => part.type === "text")) return content.map(part => part.text).join("");
}

export function makeAffinityInput(
  keyId: string, body: Pick<Body, "messages" | "tools" | "tool_choice"> & { model?: string },
  conversationId?: string, fresh = false, clientSessionId?: string,
): AffinityInput {
  let lastAssistantDepth = 0;
  const transcript = body.messages.map((message, index) => {
    if (message.role === "assistant") lastAssistantDepth = index + 1;
    return messageDigest(message);
  });
  return {
    keyId,
    transcript,
    explicitId: conversationId,
    clientSessionId,
    fresh,
    hasPriorTurns: body.messages.some(m => m.role === "assistant" || m.role === "tool"),
    lastAssistantDepth,
    requestedModel: body.model,
    reviewedText: conversationId?.startsWith("handoff-") ? reviewedUserText(body.messages) : undefined,
  };
}

export interface Assignment {
  id: string;
  accountId: string;
  requestFingerprint: string;
}

export type AffinityMatch =
  | { kind: "new" }
  | { kind: "pinned"; assignment: Assignment }
  | { kind: "ambiguous" }
  | { kind: "unbound-continuation" };

export class AffinityConflict extends Error {
  constructor(readonly kind: "ambiguous" | "unbound-continuation") {
    super(kind === "ambiguous"
      ? "Conversation affinity is ambiguous. A fresh conversation requires an unused ID and clean history."
      : "Conversation history has no account assignment. Use a new conversation ID and explicitly start fresh.");
    this.name = "AffinityConflict";
  }
}

function privateKey(directory: string, databasePath: string): Buffer {
  const path = join(directory, "account-affinity.key");
  if (!existsSync(path)) {
    if (existsSync(databasePath) && !existsSync(path)) throw new Error("Account affinity database exists without its HMAC key.");
    const temporary = path + "." + randomUUID();
    try {
      writeFileSync(temporary, randomBytes(32), { mode: 0o600, flag: "wx", flush: true });
      // Publish a complete key without replacing one created by another gateway.
      linkSync(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  if (process.platform !== "win32") chmodSync(path, 0o600);
  const key = readFileSync(path);
  if (key.length !== 32) throw new Error("Account affinity HMAC key is invalid.");
  return key;
}

export class AffinityStore {
  private readonly key: Buffer;
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly maxAssignments: number;
  private readonly maxAnchors: number;
  private closed = false;

  constructor(directory: string, options: { now?: () => number; maxAssignments?: number; maxAnchors?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.maxAssignments = options.maxAssignments ?? 50_000;
    this.maxAnchors = options.maxAnchors ?? 128;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, "account-affinity.sqlite");
    this.key = privateKey(directory, path);
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    try {
      if (process.platform !== "win32") chmodSync(path, 0o600);
      this.db.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS assignments (
          id TEXT PRIMARY KEY,
          key_id TEXT NOT NULL,
          account_id TEXT NOT NULL,
          explicit_id TEXT,
          initial_request TEXT NOT NULL,
          shared_initial INTEGER NOT NULL DEFAULT 0,
          touched INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS assignments_explicit ON assignments(key_id, explicit_id);
        CREATE TABLE IF NOT EXISTS reviewed_openers (
          assignment_id TEXT PRIMARY KEY REFERENCES assignments(id) ON DELETE CASCADE,
          model TEXT NOT NULL,
          text_digest TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS assignments_touched ON assignments(touched);
        CREATE INDEX IF NOT EXISTS assignments_initial ON assignments(key_id, initial_request);
        CREATE TABLE IF NOT EXISTS retired_ids (
          key_id TEXT NOT NULL,
          explicit_id TEXT NOT NULL,
          touched INTEGER NOT NULL,
          PRIMARY KEY (key_id, explicit_id)
        );
        CREATE INDEX IF NOT EXISTS retired_ids_touched ON retired_ids(touched);
        CREATE TRIGGER IF NOT EXISTS retire_explicit_id BEFORE DELETE ON assignments
          WHEN OLD.explicit_id IS NOT NULL BEGIN
            INSERT INTO retired_ids VALUES (OLD.key_id, OLD.explicit_id, OLD.touched)
            ON CONFLICT (key_id, explicit_id) DO UPDATE SET touched = MAX(touched, excluded.touched);
          END;
        CREATE TABLE IF NOT EXISTS retired_openers (
          key_id TEXT NOT NULL,
          initial_request TEXT NOT NULL,
          account_id TEXT NOT NULL,
          touched INTEGER NOT NULL,
          PRIMARY KEY (key_id, initial_request, account_id)
        );
        CREATE INDEX IF NOT EXISTS retired_openers_touched ON retired_openers(touched);
        CREATE TRIGGER IF NOT EXISTS retire_initial_request BEFORE DELETE ON assignments BEGIN
          INSERT INTO retired_openers VALUES (OLD.key_id, OLD.initial_request, OLD.account_id, OLD.touched)
          ON CONFLICT (key_id, initial_request, account_id) DO UPDATE SET touched = MAX(touched, excluded.touched);
        END;
        CREATE TABLE IF NOT EXISTS anchors (
          assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
          scope TEXT NOT NULL,
          request TEXT NOT NULL,
          acknowledged TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (assignment_id, request, acknowledged)
        );
        CREATE INDEX IF NOT EXISTS anchors_request ON anchors(scope, request);
        CREATE INDEX IF NOT EXISTS anchors_acknowledged ON anchors(scope, acknowledged);
      `);
      this.expire(this.now());
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  lookup(input: AffinityInput): AffinityMatch {
    const now = this.now();
    this.expire(now);
    return this.match(input, this.fingerprints(input), now);
  }

  accountForConversation(keyId: string, conversationId: string): string | undefined {
    const rows = this.db.prepare("SELECT account_id FROM assignments WHERE key_id = ? AND explicit_id = ? AND touched >= ? LIMIT 2")
      .all(keyId, this.digest(["id", keyId, conversationId]), this.now() - IDLE_MS);
    return rows.length === 1 ? String(rows[0].account_id) : undefined;
  }

  reserve(input: AffinityInput, accountId: string, options: { allowUnboundContinuation?: boolean; reviewedModel?: string; onCreated?: () => void } = {}): Assignment {
    const fingerprints = this.fingerprints(input);
    let created = false;
    const reserved = this.transaction(() => {
      const now = this.now();
      this.expire(now);
      const match = this.match(input, fingerprints, now);
      if (match.kind === "ambiguous" || (match.kind === "unbound-continuation" && !options.allowUnboundContinuation)) {
        throw new AffinityConflict(match.kind);
      }
      const assignment = match.kind === "pinned" ? match.assignment
        : { id: randomUUID(), accountId, requestFingerprint: fingerprints.request };
      if (match.kind === "pinned") {
        this.db.prepare("UPDATE assignments SET touched = ?, explicit_id = COALESCE(explicit_id, ?) WHERE id = ?")
          .run(now, fingerprints.explicitId, assignment.id);
      } else {
        created = true;
        this.db.prepare(`
          INSERT INTO assignments (id, key_id, account_id, explicit_id, initial_request, touched, shared_initial)
          VALUES (?, ?, ?, ?, ?, ?, EXISTS (
            SELECT 1 FROM assignments WHERE key_id = ? AND initial_request = ?
              AND (account_id <> ? OR shared_initial = 1)
            UNION ALL
            SELECT 1 FROM retired_openers WHERE key_id = ? AND initial_request = ? AND account_id <> ?
          ))
        `).run(assignment.id, input.keyId, accountId, fingerprints.explicitId, fingerprints.request, now,
          input.keyId, fingerprints.request, accountId, input.keyId, fingerprints.request, accountId);
        if (options.reviewedModel && input.reviewedText !== undefined) {
          this.db.prepare("INSERT INTO reviewed_openers VALUES (?, ?, ?)")
            .run(assignment.id, options.reviewedModel, this.digest(["reviewed-opener", input.reviewedText]));
        }
        this.db.prepare(`
          UPDATE assignments SET shared_initial = 1
          WHERE key_id = ? AND initial_request = ? AND account_id <> ?
        `).run(input.keyId, fingerprints.request, accountId);
        const evicted = this.db.prepare(`
          DELETE FROM assignments WHERE id IN (
            SELECT id FROM assignments ORDER BY touched DESC, rowid DESC LIMIT -1 OFFSET ?
          )
        `).run(this.maxAssignments);
        if (evicted.changes) this.trimRetired();
      }
      this.db.prepare("INSERT OR IGNORE INTO anchors (assignment_id, scope, request) VALUES (?, ?, ?)")
        .run(assignment.id, fingerprints.scope, fingerprints.request);
      this.trimAnchors(assignment.id);
      return assignment;
    });
    if (created) options.onCreated?.();
    return reserved;
  }

  acknowledge(assignmentId: string, requestFingerprint: string, assistantFingerprint: string): void {
    this.transaction(() => {
      const now = this.now();
      this.expire(now);
      this.db.prepare(`
        INSERT OR IGNORE INTO anchors (assignment_id, scope, request, acknowledged)
        SELECT assignment_id, scope, request, ? FROM anchors
        WHERE assignment_id = ? AND request = ? AND acknowledged = ''
      `).run(this.extend(requestFingerprint, assistantFingerprint), assignmentId, requestFingerprint);
      const result = this.db.prepare(`
        DELETE FROM anchors WHERE assignment_id = ? AND request = ? AND acknowledged = ''
      `).run(assignmentId, requestFingerprint);
      if (result.changes) this.db.prepare("UPDATE assignments SET touched = ? WHERE id = ?").run(now, assignmentId);
    });
  }

  private match(input: AffinityInput, fingerprints: ReturnType<AffinityStore["fingerprints"]>, now: number): AffinityMatch {
    const { explicitId, request, scope, prefixes } = fingerprints;
    const cutoff = now - IDLE_MS;
    const explicit = explicitId === null ? [] : this.db.prepare(`
      SELECT id, account_id AS accountId, initial_request AS initialRequest,
        (SELECT model FROM reviewed_openers WHERE assignment_id = id) AS reviewedModel,
        (SELECT text_digest FROM reviewed_openers WHERE assignment_id = id) AS reviewedText
      FROM assignments
      WHERE key_id = ? AND explicit_id = ? AND touched >= ? LIMIT 2
    `).all(input.keyId, explicitId, cutoff);
    const retired = explicitId !== null && this.db.prepare(`
      SELECT 1 FROM retired_ids WHERE key_id = ? AND explicit_id = ?
    `).get(input.keyId, explicitId);
    if (retired || explicit.length > 1) return { kind: "ambiguous" };
    if (input.fresh && (explicitId === null || explicit.length || input.hasPriorTurns)) return { kind: "ambiguous" };
    if (explicit[0]?.reviewedModel && !input.hasPriorTurns &&
      (input.reviewedText === undefined || explicit[0].reviewedText !== this.digest(["reviewed-opener", input.reviewedText])
        || explicit[0].reviewedModel !== input.requestedModel)) return { kind: "ambiguous" };

    const byId = explicit[0];
    const startingSession = !!input.clientSessionId && !byId && !input.hasPriorTurns;
    const fresh = input.fresh || startingSession;
    // Pending prefixes prevent a fresh start from extending a dispatched request.
    // Transcript-only continuations must prove ownership through the latest assistant reply.
    const transcript = this.db.prepare(`
      WITH prefixes AS MATERIALIZED (SELECT key AS depth, value AS digest FROM json_each(?)),
      evidence AS (
        SELECT id AS assignment_id FROM assignments WHERE key_id = ? AND initial_request = ?
        UNION
        SELECT assignment_id FROM prefixes JOIN anchors ON request = digest
          WHERE scope = ? AND (request = ? OR (? = 1 AND acknowledged = ''))
        UNION
        SELECT assignment_id FROM prefixes JOIN anchors ON acknowledged = digest WHERE scope = ? AND depth >= ?
      )
      SELECT id, account_id AS accountId, explicit_id AS explicitId, initial_request AS initialRequest, shared_initial AS sharedInitial,
        (SELECT model FROM reviewed_openers WHERE assignment_id = id) AS reviewedModel
      FROM evidence JOIN assignments ON id = assignment_id WHERE touched >= ?
      ORDER BY (initial_request <> ?) DESC LIMIT 2
    `).all(prefixes, input.keyId, request, scope, request, Number(fresh), scope, input.lastAssistantDepth, cutoff, request);
    if (fresh) return transcript.some(row => row.initialRequest !== request)
      ? { kind: "ambiguous" } : { kind: "new" };
    const byHistory = transcript[0];
    // Remember shared clean starts after one branch's anchors or assignment disappear.
    if (!byId && byHistory?.sharedInitial) return { kind: "ambiguous" };
    const exactKnownStart = byId?.initialRequest === request && !input.hasPriorTurns
      && transcript.every(row => row.initialRequest === request);
    if (!exactKnownStart && (transcript.length > 1 || (byId && byHistory && byId.id !== byHistory.id))) {
      return { kind: "ambiguous" };
    }
    if (byId && !byHistory && input.hasPriorTurns && !input.clientSessionId) return { kind: "ambiguous" };
    if (input.clientSessionId && !byId && byHistory?.explicitId) return { kind: "ambiguous" };
    const row = byId ?? byHistory;
    if (row?.reviewedModel && !input.hasPriorTurns &&
      (byId?.id !== row.id || row.reviewedModel !== input.requestedModel)) return { kind: "ambiguous" };
    if (!input.hasPriorTurns && this.db.prepare(`
      SELECT 1 FROM json_each(?) JOIN anchors ON request = value
      JOIN assignments ON assignments.id = assignment_id
      WHERE scope = ? AND acknowledged = '' AND request <> ? AND touched >= ?
        AND (? IS NULL OR assignments.id <> ?) LIMIT 1
    `).get(prefixes, scope, request, cutoff, row?.id ?? null, row?.id ?? null)) {
      return { kind: "ambiguous" };
    }
    if (row) return { kind: "pinned", assignment: { id: String(row.id), accountId: String(row.accountId), requestFingerprint: request } };
    if (!input.hasPriorTurns && this.db.prepare(`
      SELECT 1 FROM retired_openers WHERE key_id = ? AND initial_request = ?
    `).get(input.keyId, request)) return { kind: "ambiguous" };
    return { kind: input.hasPriorTurns || explicitId !== null ? "unbound-continuation" : "new" };
  }

  private fingerprints(input: AffinityInput) {
    const explicitId = input.clientSessionId
      ? this.digest(["client-session", input.keyId, input.clientSessionId])
      : input.explicitId ? this.digest(["id", input.keyId, input.explicitId]) : null;
    const scope = this.digest(["scope", input.keyId]);
    let request = scope;
    const prefixes: string[] = [];
    for (const message of input.transcript) {
      prefixes.push(request);
      request = this.extend(request, message);
    }
    prefixes.push(request);
    return { explicitId, scope, request, prefixes: JSON.stringify(prefixes) };
  }

  private digest(data: string[]) {
    return createHmac("sha256", this.key).update(JSON.stringify(data)).digest("hex");
  }

  private extend(prefix: string, message: string) {
    return this.digest(["message", prefix, message]);
  }

  private expire(now: number): void {
    const expired = this.db.prepare("DELETE FROM assignments WHERE touched < ?").run(now - IDLE_MS);
    this.db.prepare("DELETE FROM retired_ids WHERE touched < ?").run(now - 2 * IDLE_MS);
    this.db.prepare("DELETE FROM retired_openers WHERE touched < ?").run(now - 2 * IDLE_MS);
    if (expired.changes) this.trimRetired();
  }

  private trimRetired(): void {
    this.db.prepare(`
      DELETE FROM retired_ids WHERE rowid IN (
        SELECT rowid FROM retired_ids ORDER BY touched DESC, rowid DESC LIMIT -1 OFFSET ?
      )
    `).run(this.maxAssignments);
    this.db.prepare(`
      DELETE FROM retired_openers WHERE rowid IN (
        SELECT rowid FROM retired_openers ORDER BY touched DESC, rowid DESC LIMIT -1 OFFSET ?
      )
    `).run(this.maxAssignments);
  }

  private trimAnchors(assignmentId: string): void {
    // Prefer pending turns. If all slots represent dispatched turns, refuse the next admission.
    const excess = this.db.prepare(`
      SELECT rowid, acknowledged FROM anchors WHERE assignment_id = ?
      ORDER BY (acknowledged = '') DESC, rowid DESC LIMIT -1 OFFSET ?
    `).all(assignmentId, this.maxAnchors);
    if (excess.some(anchor => anchor.acknowledged === "")) throw new AffinityConflict("ambiguous");
    const remove = this.db.prepare("DELETE FROM anchors WHERE rowid = ?");
    for (const anchor of excess) remove.run(anchor.rowid);
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
