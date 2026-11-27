import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { z } from "zod/v4";
import type { ChatCompletionRequest } from "./schemas.js";
import { messageDigest, toolScope } from "./session-pool.js";

type Body = z.infer<typeof ChatCompletionRequest>;
const IDLE_MS = 30 * 24 * 60 * 60 * 1000;

export interface AffinityInput {
  keyId: string;
  transcript: readonly string[];
  toolFingerprint: string;
  explicitId?: string;
  fresh: boolean;
  hasPriorTurns: boolean;
}

export function makeAffinityInput(
  keyId: string, body: Pick<Body, "messages" | "tools" | "tool_choice">,
  conversationId?: string, fresh = false,
): AffinityInput {
  return {
    keyId,
    transcript: body.messages.map(messageDigest),
    toolFingerprint: toolScope(body.tools, JSON.stringify(body.tool_choice ?? "auto")),
    explicitId: conversationId,
    fresh,
    hasPriorTurns: body.messages.some(m => m.role === "assistant" || m.role === "tool"),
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
      ? "Conversation affinity is ambiguous or the fresh conversation ID is missing or already used."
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
  private closed = false;

  constructor(directory: string, options: { now?: () => number; maxAssignments?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.maxAssignments = options.maxAssignments ?? 50_000;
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
          touched INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS assignments_explicit ON assignments(key_id, explicit_id);
        CREATE INDEX IF NOT EXISTS assignments_touched ON assignments(touched);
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

  reserve(input: AffinityInput, accountId: string, options: { allowUnboundContinuation?: boolean } = {}): Assignment {
    const fingerprints = this.fingerprints(input);
    return this.transaction(() => {
      const now = this.now();
      this.expire(now);
      const match = this.match(input, fingerprints, now);
      if (match.kind === "ambiguous" || (match.kind === "unbound-continuation" && !options.allowUnboundContinuation)) {
        throw new AffinityConflict(match.kind);
      }
      const assignment = match.kind === "pinned" ? match.assignment
        : { id: randomUUID(), accountId, requestFingerprint: fingerprints.request };
      if (match.kind === "pinned") {
        this.db.prepare("UPDATE assignments SET touched = ? WHERE id = ?").run(now, assignment.id);
      } else {
        this.db.prepare("INSERT INTO assignments (id, key_id, account_id, explicit_id, touched) VALUES (?, ?, ?, ?, ?)")
          .run(assignment.id, input.keyId, accountId, fingerprints.explicitId, now);
        this.db.prepare(`
          DELETE FROM assignments WHERE id IN (
            SELECT id FROM assignments ORDER BY touched DESC, rowid DESC LIMIT -1 OFFSET ?
          )
        `).run(this.maxAssignments);
      }
      this.db.prepare("INSERT OR IGNORE INTO anchors (assignment_id, scope, request) VALUES (?, ?, ?)")
        .run(assignment.id, fingerprints.scope, fingerprints.request);
      return assignment;
    });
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
    if (input.fresh && explicitId === null) return { kind: "ambiguous" };
    const matches = explicitId !== null
      ? this.db.prepare(`
          SELECT id, account_id AS accountId FROM assignments
          WHERE key_id = ? AND explicit_id = ? AND touched >= ? LIMIT 2
        `).all(input.keyId, explicitId, cutoff)
      : this.db.prepare(`
          SELECT id, account_id AS accountId FROM assignments
          WHERE touched >= ? AND id IN (
            SELECT assignment_id FROM anchors WHERE scope = ? AND request = ?
            UNION
            SELECT assignment_id FROM anchors WHERE scope = ?
              AND request IN (SELECT value FROM json_each(?)) AND acknowledged = ''
            UNION
            SELECT assignment_id FROM anchors WHERE scope = ?
              AND acknowledged IN (SELECT value FROM json_each(?) UNION ALL SELECT ?)
          ) LIMIT 2
        `).all(cutoff, scope, request, scope, prefixes, scope, prefixes, request);
    if (matches.length > 1 || (input.fresh && matches.length > 0)) return { kind: "ambiguous" };
    const row = matches[0];
    if (row) return { kind: "pinned", assignment: { id: String(row.id), accountId: String(row.accountId), requestFingerprint: request } };
    if (input.hasPriorTurns && !input.fresh) return { kind: "unbound-continuation" };
    return { kind: "new" };
  }

  private fingerprints(input: AffinityInput) {
    const explicitId = input.explicitId ? this.digest(["id", input.keyId, input.explicitId]) : null;
    const scope = this.digest(["scope", input.keyId, explicitId, input.toolFingerprint]);
    let request = scope;
    const prefixes: string[] = [];
    for (const message of input.transcript) {
      prefixes.push(request);
      request = this.extend(request, message);
    }
    return { explicitId, scope, request, prefixes: JSON.stringify(prefixes) };
  }

  private digest(data: (string | null)[]) {
    return createHmac("sha256", this.key).update(JSON.stringify(data)).digest("hex");
  }

  private extend(prefix: string, message: string) {
    return this.digest(["message", prefix, message]);
  }

  private expire(now: number): void {
    this.db.prepare("DELETE FROM assignments WHERE touched < ?").run(now - IDLE_MS);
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
