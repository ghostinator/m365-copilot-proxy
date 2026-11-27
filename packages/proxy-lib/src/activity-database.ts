import { requestSelection, requestColumns, withRequestDetails, decodeRequest, errorTypeSql, errorCodeSql, errorCategorySql } from "./activity-records.js";
import { activityInsights, modelCheckHistory } from "./activity-insights.js";
import { modelUsage } from "./model-usage.js";
import { modelReliability } from "./model-reliability.js";
import { StorageFootprint } from "./storage-footprint.js";
import { storageGrowth } from "./storage-growth.js";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { networkInterfaces } from "node:os";
import { activityQuery, entry, legacySchema, sourceAddress, CHAT_ENDPOINTS, CHAT_ENDPOINT_SQL_IDS, type SavedRequest, type ActivityQuery } from "./activity-schema.js";

const activityRangeOnly = (query: ActivityQuery) => activityQuery.parse({ range: query.range });
const hour = 3_600_000;
const windows = { "24h": 24 * hour, "7d": 7 * 24 * hour, "30d": 30 * 24 * hour, "90d": 90 * 24 * hour, "365d": 365 * 24 * hour };
const methods = entry.shape.method.options, endpoints = entry.shape.endpoint.options;
const outcomes = ["success", "error", "cancelled"] as const;
const counters = ["total", "applicationRequests", "selfChecks", "chats", "models", "health", "other", "failed", "cancelled", "responseBytes", "durationSum", "durationSamples"] as const;
const fields = [...counters, "firstSeen", "lastSeen"];
const uuidBytes = (id: string) => Buffer.from(id.replaceAll("-", ""), "hex");
const uuidText = (id: Uint8Array) => Buffer.from(id).toString("hex").replace(/^(\w{8})(\w{4})(\w{4})(\w{4})(\w{12})$/, "$1-$2-$3-$4-$5");
type Bind = string | number | Uint8Array | null;
const empty = () => Object.fromEntries(fields.map(field => [field, 0])) as Record<string, number>;
function metrics(request: SavedRequest) {
  const value = empty(), at = Date.parse(request.receivedAt);
  value.total = 1; value.applicationRequests = Number(request.source === "application"); value.selfChecks = Number(request.source === "self-check");
  const kind = (CHAT_ENDPOINTS.some(path => request.endpoint === path) || request.endpoint === "/v1/proxy/model-check") ? "chats" : request.endpoint === "/v1/models" ? "models" : request.endpoint.startsWith("/health") ? "health" : "other";
  value[kind] = 1; value.failed = Number(request.outcome === "error"); value.cancelled = Number(request.outcome === "cancelled");
  value.responseBytes = request.responseBytes; value.durationSum = request.durationMs; value.durationSamples = 1;
  value.firstSeen = at; value.lastSeen = at;
  return value;
}

/** Normalized append-only requests plus transactional hourly and all-time rollups. */
export class ActivityDatabase {
  readonly db: DatabaseSync;
  readonly path: string;
  migrationWarning: string | null = null;
  private footprint: StorageFootprint;
  private statements = new Map<string, StatementSync>();
  private labels = new Map<string, string>();
  private local = new Set(["127.0.0.1", "::1"]);
  constructor(private directory?: string) {
    this.footprint = new StorageFootprint(directory);
    this.path = directory ? join(directory, "activity.sqlite") : ":memory:";
    if (directory) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (!existsSync(this.path)) closeSync(openSync(this.path, "wx", 0o600));
      if (process.platform !== "win32") chmodSync(this.path, 0o600);
    }
    this.db = new DatabaseSync(this.path);
    try {
      this.db.exec("PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON;");
      const version = Number(this.statement("PRAGMA user_version").get()!.user_version);
      if (version > 5) throw new Error("Unsupported activity database version");
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=1000;
        CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS systems(id INTEGER PRIMARY KEY, address TEXT NOT NULL UNIQUE);
        CREATE TABLE IF NOT EXISTS requests(seq INTEGER PRIMARY KEY, request_id BLOB NOT NULL UNIQUE, received_ms INTEGER NOT NULL,
          system_id INTEGER NOT NULL REFERENCES systems(id), method INTEGER NOT NULL, endpoint INTEGER NOT NULL,
          self_check INTEGER NOT NULL, status INTEGER NOT NULL, outcome INTEGER NOT NULL, bytes INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
          model TEXT NOT NULL, servedModel TEXT NOT NULL, clientSoftware TEXT NOT NULL, streamed INTEGER, application_status INTEGER);
        CREATE TABLE IF NOT EXISTS request_accounts(
          request_id BLOB PRIMARY KEY REFERENCES requests(request_id) ON DELETE CASCADE, account_id TEXT NOT NULL) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS request_accounts_identity ON request_accounts(account_id,request_id);
        CREATE INDEX IF NOT EXISTS requests_time ON requests(received_ms DESC, seq DESC);
        CREATE INDEX IF NOT EXISTS requests_system_time ON requests(system_id, received_ms DESC, seq DESC);
        CREATE INDEX IF NOT EXISTS requests_model_time ON requests(model, received_ms DESC, seq DESC);
        ${["hourly", "system_totals", "legacy_totals"].map(table => `CREATE TABLE IF NOT EXISTS ${table}(
          ${table === "hourly" ? "hour_ms INTEGER NOT NULL," : ""} system_id INTEGER NOT NULL REFERENCES systems(id),
          model TEXT NOT NULL, servedModel TEXT NOT NULL, clientSoftware TEXT NOT NULL,
          ${fields.map(field => `${field} INTEGER NOT NULL`).join(",")}, PRIMARY KEY(${table === "hourly" ? "hour_ms," : ""}system_id,model,servedModel,clientSoftware)) WITHOUT ROWID;`).join("\n")}
        CREATE TABLE IF NOT EXISTS model_checks(seq INTEGER PRIMARY KEY, model TEXT NOT NULL, checked_ms INTEGER NOT NULL, status INTEGER NOT NULL, identity TEXT NOT NULL, duration_ms INTEGER NOT NULL, served_model TEXT);
        CREATE INDEX IF NOT EXISTS model_checks_latest ON model_checks(model,seq DESC);
        CREATE TABLE IF NOT EXISTS request_errors(request_id BLOB PRIMARY KEY REFERENCES requests(request_id), detail TEXT NOT NULL) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS requests_errors_time ON requests(received_ms DESC,seq DESC) WHERE outcome<>0;
        `);
      if (version < 3) this.db.exec("BEGIN IMMEDIATE; ALTER TABLE model_checks ADD COLUMN kind TEXT NOT NULL DEFAULT 'identity'; ALTER TABLE model_checks ADD COLUMN verdict TEXT NOT NULL DEFAULT 'unknown'; ALTER TABLE model_checks ADD COLUMN evidence TEXT NOT NULL DEFAULT ''; ALTER TABLE model_checks ADD COLUMN turns INTEGER NOT NULL DEFAULT 1; CREATE INDEX model_checks_kind_latest ON model_checks(model,kind,seq DESC); PRAGMA user_version=3; COMMIT;");
      if (version < 4) this.db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE request_timings(request_id BLOB PRIMARY KEY REFERENCES requests(request_id),
          first_byte_ms INTEGER,queue_ms INTEGER,attempts INTEGER NOT NULL,failures INTEGER NOT NULL,
          timeline TEXT NOT NULL,truncated INTEGER NOT NULL) WITHOUT ROWID;
        PRAGMA user_version=4; COMMIT;`);
      if (version < 5) this.db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE request_applications(id INTEGER PRIMARY KEY,key_id TEXT NOT NULL,label TEXT NOT NULL,UNIQUE(key_id,label));
        ALTER TABLE requests ADD COLUMN application_id INTEGER REFERENCES request_applications(id);
        CREATE INDEX requests_application_time ON requests(application_id,received_ms DESC,seq DESC);
        PRAGMA user_version=5; COMMIT;`);
      this.statement("INSERT OR IGNORE INTO metadata VALUES('startedAt',?)").run(new Date().toISOString());
      for (const interfaces of Object.values(networkInterfaces())) for (const iface of interfaces ?? []) this.local.add(sourceAddress(iface.address));
      if (directory) {
        try {
          const config = JSON.parse(readFileSync(join(directory, "server.json"), "utf8"));
          for (const [address, label] of Object.entries(config.sourceLabels ?? {})) {
            if (sourceAddress(address) === address && typeof label === "string" && label.length > 0 && label.length <= 100) this.labels.set(address, label);
          }
        } catch { /* Labels are optional; never interpret request headers as labels. */ }
        this.migrate();
      }
    } catch (error) { this.db.close(); throw error; }
  }
  private statement(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) { statement = this.db.prepare(sql); this.statements.set(sql, statement); }
    return statement;
  }
  private system(address: string) {
    this.statement("INSERT OR IGNORE INTO systems(address) VALUES(?)").run(address);
    return Number(this.statement("SELECT id FROM systems WHERE address=?").get(address)!.id);
  }
  private add(table: string, id: number, values: Record<string, number>, bucket?: number, request?: SavedRequest) {
    const keys = [...(bucket === undefined ? [] : ["hour_ms"]), "system_id", "model", "servedModel", "clientSoftware", ...fields];
    this.statement(`INSERT INTO ${table}(${keys.join(",")}) VALUES(${keys.map(() => "?").join(",")})
      ON CONFLICT(${bucket === undefined ? "" : "hour_ms,"}system_id,model,servedModel,clientSoftware) DO UPDATE SET
      ${counters.map(field => `${field}=${table}.${field}+excluded.${field}`).join(",")},
      firstSeen=MIN(${table}.firstSeen,excluded.firstSeen),lastSeen=MAX(${table}.lastSeen,excluded.lastSeen)`)
      .run(...(bucket === undefined ? [] : [bucket]), id, request?.model ?? "", request?.servedModel ?? "", request?.clientSoftware ?? "unknown", ...fields.map(field => values[field]));
  }
  private insert(request: SavedRequest) {
    const id = this.system(request.address), at = Date.parse(request.receivedAt);
    let applicationId: number | null = null;
    if (request.apiKeyId && request.apiKeyLabel) {
      this.statement("INSERT OR IGNORE INTO request_applications(key_id,label) VALUES(?,?)").run(request.apiKeyId, request.apiKeyLabel);
      applicationId = Number(this.statement("SELECT id FROM request_applications WHERE key_id=? AND label=?").get(request.apiKeyId, request.apiKeyLabel)!.id);
    }
    const result = this.statement("INSERT OR IGNORE INTO requests(request_id,received_ms,system_id,method,endpoint,self_check,status,outcome,bytes,duration_ms,model,servedModel,clientSoftware,streamed,application_status,application_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(uuidBytes(request.id), at, id, methods.indexOf(request.method), endpoints.indexOf(request.endpoint), Number(request.source === "self-check"), request.status, outcomes.indexOf(request.outcome), request.responseBytes, request.durationMs, request.model ?? "", request.servedModel ?? "", request.clientSoftware, request.streamed === null ? null : Number(request.streamed), request.applicationStatus, applicationId);
    if (!Number(result.changes)) return;
    if (request.accountId !== null) this.statement("INSERT INTO request_accounts VALUES(?,?)").run(uuidBytes(request.id), request.accountId);
    this.statement("INSERT INTO request_timings VALUES(?,?,?,?,?,?,?)").run(uuidBytes(request.id), request.firstByteMs, request.queueMs, request.upstreamAttempts, request.upstreamFailures, JSON.stringify(request.timeline), Number(request.timelineTruncated));
    if (request.outcome !== "success") this.statement("INSERT INTO request_errors(request_id,detail) VALUES(?,?)").run(uuidBytes(request.id), JSON.stringify({ diagnostic: request.diagnostic, firstByteMs: request.firstByteMs, queueMs: request.queueMs, upstreamAttempts: request.upstreamAttempts, upstreamFailures: request.upstreamFailures }));
    const value = metrics(request);
    this.add("hourly", id, value, Math.floor(at / hour) * hour, request); this.add("system_totals", id, value, undefined, request);
  }
  private lastPrune = 0;
  write(requests: SavedRequest[]) {
    this.db.exec("BEGIN IMMEDIATE");
    try { for (const request of requests) this.insert(request); this.db.exec("COMMIT"); }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
    this.pruneOld();
  }
  /** Opt-in (M365_REQUEST_RETENTION_DAYS): drop per-request rows past the window, at most hourly. Hourly and total counters are kept. */
  pruneOld(now = Date.now()) {
    const days = Number(process.env.M365_REQUEST_RETENTION_DAYS);
    if (!(days >= 1) || now - this.lastPrune < hour) return 0;
    this.lastPrune = now;
    const cutoff = now - Math.floor(days) * 24 * hour, old = "SELECT request_id FROM requests WHERE received_ms<?";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.statement(`DELETE FROM request_errors WHERE request_id IN(${old})`).run(cutoff);
      this.statement(`DELETE FROM request_timings WHERE request_id IN(${old})`).run(cutoff);
      const { changes } = this.statement("DELETE FROM requests WHERE received_ms<?").run(cutoff);
      this.db.exec("COMMIT"); return Number(changes);
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  private migrate() {
    if (this.statement("SELECT value FROM metadata WHERE key='legacyMigrated'").get()) return;
    const path = join(this.directory!, "request-sources.json");
    try {
      const legacy = existsSync(path) ? (() => {
        if (statSync(path).size > 2 * 1024 * 1024) throw new Error("Oversized legacy source history");
        return legacySchema.parse(JSON.parse(readFileSync(path, "utf8")));
      })() : null;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (legacy) {
          for (const request of legacy.recent) this.insert(request);
          for (const system of legacy.systems) {
            const value = empty();
            const included = legacy.recent.filter(request => request.address === system.address).map(metrics);
            for (const field of counters) value[field] = Math.max(0, Number(system[field as keyof typeof system] ?? 0) - included.reduce((sum, item) => sum + item[field], 0));
            value.durationSum = 0; value.durationSamples = 0;
            value.firstSeen = Date.parse(system.firstSeen); value.lastSeen = Date.parse(system.lastSeen);
            if (value.total) this.add("legacy_totals", this.system(system.address), value);
          }
          this.statement("UPDATE metadata SET value=? WHERE key='startedAt'").run(legacy.startedAt);
        }
        this.statement("INSERT INTO metadata VALUES('legacyMigrated','1')").run(); this.db.exec("COMMIT");
      } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    } catch { this.migrationWarning = "Legacy source history could not be migrated. The original JSON file is preserved."; }
  }
  private aggregate(query: ActivityQuery, now: number, byModel = false) {
    const sum = counters.map(field => `SUM(${field}) AS ${field}`).join(",");
    const dimensions = `system_id${byModel ? ",model,servedModel,clientSoftware" : ""}`;
    const conditions = [...(query.model ? ["model=?"] : []), ...(query.address ? ["system_id=(SELECT id FROM systems WHERE address=?)"] : [])];
    const filterBindings: Bind[] = [...(query.model ? [query.model] : []), ...(query.address ? [query.address] : [])];
    const grouped = `SELECT ${dimensions},${sum},MIN(firstSeen) AS firstSeen,MAX(lastSeen) AS lastSeen FROM parts${conditions.length ? " WHERE " + conditions.join(" AND ") : ""} GROUP BY ${dimensions}`;
    if (query.range === "all") return { sql: `WITH parts AS(SELECT * FROM system_totals UNION ALL SELECT * FROM legacy_totals), grouped AS(${grouped})`, bindings: filterBindings, since: null };
    const since = now - windows[query.range], low = Math.ceil(since / hour) * hour, high = Math.floor(now / hour) * hour;
    const raw = `SELECT system_id,model,servedModel,clientSoftware,COUNT(*) AS total,SUM(self_check=0) AS applicationRequests,SUM(self_check=1) AS selfChecks,
      SUM(endpoint IN(${CHAT_ENDPOINT_SQL_IDS},${endpoints.indexOf("/v1/proxy/model-check")})) AS chats,SUM(endpoint=${endpoints.indexOf("/v1/models")}) AS models,
      SUM(endpoint IN(${["/health", "/health/live", "/health/ready"].map(path => endpoints.indexOf(path as typeof endpoints[number])).join(",")})) AS health,
      SUM(endpoint IN(${["/messages", "(other endpoint)"].map(path => endpoints.indexOf(path as typeof endpoints[number])).join(",")})) AS other,
      SUM(outcome=1) AS failed,SUM(outcome=2) AS cancelled,SUM(bytes) AS responseBytes,SUM(duration_ms) AS durationSum,COUNT(*) AS durationSamples,
      MIN(received_ms) AS firstSeen,MAX(received_ms) AS lastSeen FROM requests WHERE (received_ms>=? AND received_ms<?) OR (received_ms>=? AND received_ms<=?) GROUP BY system_id,model,servedModel,clientSoftware`;
    return { sql: `WITH parts AS(SELECT system_id,model,servedModel,clientSoftware,${fields.join(",")} FROM hourly WHERE hour_ms>=? AND hour_ms<? UNION ALL ${raw}), grouped AS(${grouped})`, bindings: [low, high, since, low, high, now, ...filterBindings] as Bind[], since };
  }
  modelUsage(range: string, now = Date.now(), filter?: { keyId: string } | { accountId: string | null }) {
    return modelUsage(this.db, range, now, filter);
  }
  scopedSnapshot(query: ActivityQuery, scope: { keyId: string } | { aggregate: true }, now = Date.now()) {
    const keyId = "keyId" in scope ? scope.keyId : undefined;
    const aggregateQuery = keyId === undefined ? { ...activityRangeOnly(query) } : query;
    const selection = requestSelection(aggregateQuery, now, keyId);
    const { from, bindings } = selection;
    const raw = this.statement(`SELECT COUNT(*) AS total, COALESCE(SUM(r.self_check=0),0) AS applicationRequests,
      COALESCE(SUM(r.self_check=1),0) AS selfChecks, COALESCE(SUM(r.endpoint IN(${CHAT_ENDPOINT_SQL_IDS})),0) AS chats,
      COALESCE(SUM(r.outcome=1),0) AS failed, COALESCE(SUM(r.outcome=2),0) AS cancelled,
      COALESCE(SUM(r.bytes),0) AS responseBytes, COUNT(DISTINCT r.system_id) AS systems,
      AVG(r.duration_ms) AS averageDurationMs ${from}`).get(...bindings)!;
    const summary = { total: Number(raw.total), applicationRequests: Number(raw.applicationRequests),
      selfChecks: Number(raw.selfChecks), chats: Number(raw.chats), failed: Number(raw.failed),
      cancelled: Number(raw.cancelled), responseBytes: Number(raw.responseBytes), systems: Number(raw.systems),
      averageDurationMs: raw.averageDurationMs === null ? null : Number(raw.averageDurationMs) };
    const total = keyId === undefined ? 0 : summary.total;
    const offset = Math.min(query.offset, Math.max(0, Math.ceil(total / query.limit) - 1) * query.limit);
    const recent = keyId === undefined ? [] : this.statement(`SELECT ${requestColumns} ${withRequestDetails(from)} ORDER BY r.received_ms DESC,r.seq DESC LIMIT ? OFFSET ?`)
      .all(...bindings, query.limit, offset).map(row => {
        const { accountId, diagnostic, ...record } = decodeRequest(row);
        return record;
      });
    return { summary, recent, history: { total, offset, limit: query.limit },
      from: query.range === "all" ? null : new Date(now - windows[query.range]).toISOString() };
  }
  snapshot(query: ActivityQuery, now = Date.now()) {
    const aggregate = this.aggregate(query, now);
    const summary = this.statement(`${aggregate.sql} SELECT ${counters.map(field => `COALESCE(SUM(${field}),0) AS ${field}`).join(",")},COUNT(*) AS systems,MIN(firstSeen) AS firstSeen,MAX(lastSeen) AS lastSeen FROM grouped`).get(...aggregate.bindings)! as Record<typeof counters[number] | 'systems', number> & { firstSeen: number | null; lastSeen: number | null };
    const systems = this.statement(`${aggregate.sql} SELECT systems.address,grouped.* FROM grouped JOIN systems ON systems.id=grouped.system_id ORDER BY applicationRequests DESC,lastSeen DESC LIMIT 50`).all(...aggregate.bindings).map(row => ({ ...row, firstSeen: new Date(Number(row.firstSeen)).toISOString(), lastSeen: new Date(Number(row.lastSeen)).toISOString(), label: this.labels.get(String(row.address)) ?? null, isThisDevice: this.local.has(String(row.address)) }));
    const modelAggregate = this.aggregate(query, now, true);
    const modelActivity = this.statement(`${modelAggregate.sql} SELECT s.address,g.model,g.servedModel,g.clientSoftware,g.total,g.applicationRequests,g.chats,g.failed,g.cancelled,g.responseBytes,g.lastSeen FROM grouped g JOIN systems s ON s.id=g.system_id WHERE g.model<>'' ORDER BY g.applicationRequests DESC,g.lastSeen DESC LIMIT 50`).all(...modelAggregate.bindings);
    const filters: string[] = [], bindings: Bind[] = [];
    if (aggregate.since !== null) { filters.push("r.received_ms>=? AND r.received_ms<=?"); bindings.push(aggregate.since, now); }
    if (query.address) { filters.push("s.address=?"); bindings.push(query.address); }
    if (query.model) { filters.push("r.model=?"); bindings.push(query.model); }
    const from = `FROM requests r JOIN systems s ON r.system_id=s.id${filters.length ? " WHERE " + filters.join(" AND ") : ""}`;
    const legacyUndated = Number(this.statement("SELECT COALESCE(SUM(total),0) AS count FROM legacy_totals").get()!.count);
    const selection = requestSelection(query, now), requestFrom = selection.from, requestBindings = selection.bindings;
    const errorType = errorTypeSql, errorCode = errorCodeSql, category = errorCategorySql;
    const totalRecords = Number(this.statement(`SELECT COUNT(*) AS count ${requestFrom}`).get(...requestBindings)!.count);
    const offset = Math.min(query.offset, Math.max(0, Math.ceil(totalRecords / query.limit) - 1) * query.limit);
    const recent = this.statement(`SELECT ${requestColumns} ${withRequestDetails(requestFrom)} ORDER BY received_ms DESC,seq DESC LIMIT ? OFFSET ?`).all(...requestBindings, query.limit, offset).map(decodeRequest);
    const errorFrom = requestFrom + (selection.conditions.length ? " AND " : " WHERE ") + "r.outcome<>0";
    const errorGroups = this.statement(`SELECT ${category} AS category,${errorType} AS type,${errorCode} AS code,COUNT(*) AS total,COUNT(DISTINCT r.system_id) AS systems,COUNT(DISTINCT NULLIF(r.model,'')) AS models,MAX(r.received_ms) AS lastSeen ${errorFrom} GROUP BY category,type,code ORDER BY total DESC,lastSeen DESC LIMIT 50`).all(...requestBindings);
    const errorTotal = Number(this.statement(`SELECT COUNT(*) AS count ${errorFrom}`).get(...requestBindings)!.count);
    const errorOffset = Math.min(query.errorOffset, Math.max(0, Math.ceil(errorTotal / query.errorLimit) - 1) * query.errorLimit);
    const errors = this.statement(`SELECT r.*,s.address,a.key_id AS api_key_id,a.label AS api_key_label,d.detail ${errorFrom.replace("JOIN systems s ON r.system_id=s.id", "JOIN systems s ON r.system_id=s.id LEFT JOIN request_applications a ON a.id=r.application_id LEFT JOIN request_errors d ON d.request_id=r.request_id")} ORDER BY r.received_ms DESC,r.seq DESC LIMIT ? OFFSET ?`).all(...requestBindings,query.errorLimit,errorOffset).map(row => ({ id: uuidText(row.request_id as Uint8Array), address: String(row.address), receivedAt: new Date(Number(row.received_ms)).toISOString(), method: methods[Number(row.method)], endpoint: endpoints[Number(row.endpoint)], source: Number(row.self_check) ? "self-check" : "application", status: Number(row.status), apiKeyId: row.api_key_id ?? null, apiKeyLabel: row.api_key_label ?? null, applicationStatus: row.application_status, outcome: outcomes[Number(row.outcome)], model: row.model || null, servedModel: row.servedModel || null, clientSoftware: String(row.clientSoftware), streamed: row.streamed === null ? null : !!row.streamed, responseBytes: Number(row.bytes), durationMs: Number(row.duration_ms), ...(row.detail ? JSON.parse(String(row.detail)) : { diagnostic: null }) }));
    const keyActivity = this.statement(`SELECT a.key_id AS id,a.label,r.model,r.servedModel,COUNT(*) AS requests,
      SUM(r.outcome=1) AS failed,SUM(r.outcome=2) AS cancelled,COUNT(DISTINCT r.system_id) AS systems,MAX(r.received_ms) AS lastSeen
      ${from.replace("JOIN systems s ON r.system_id=s.id", "JOIN systems s ON r.system_id=s.id LEFT JOIN request_applications a ON a.id=r.application_id")}${filters.length ? " AND " : " WHERE "}r.self_check=0 GROUP BY a.key_id,a.label,r.model,r.servedModel
      ORDER BY requests DESC,lastSeen DESC LIMIT 50`).all(...bindings);
    const labels = Object.fromEntries(this.labels);
    for (const address of this.local) if (!labels[address]) labels[address] = "This device";
    return { errorGroups, keyActivity, reliability: modelReliability(this.db, query, now), performance: activityInsights(this.db, query, now), checkHistory: modelCheckHistory(this.db, query, now), errors, errorHistory: { total: errorTotal, offset: errorOffset, limit: query.errorLimit }, startedAt: String(this.statement("SELECT value FROM metadata WHERE key='startedAt'").get()!.value), systems, recent, labels, modelActivity, modelChecks: this.statement("SELECT model,kind,verdict,evidence,turns,checked_ms AS checkedAt,status,identity,served_model AS servedModel,duration_ms AS durationMs FROM model_checks WHERE seq IN(SELECT MAX(seq) FROM model_checks GROUP BY model,kind) ORDER BY checked_ms DESC").all(), range: query.range, from: aggregate.since === null ? null : new Date(aggregate.since).toISOString(), to: new Date(now).toISOString(), summary: { ...summary, averageDurationMs: Number(summary.durationSamples) ? Number(summary.durationSum) / Number(summary.durationSamples) : null }, history: { total: totalRecords, limit: query.limit, offset }, legacyUndated, storage: this.storage(now) };
  }
  saveModelCheck(model: string, status: number, identity: string, durationMs: number, servedModel: string | null = null, kind = "identity", verdict = "unknown", evidence = "", turns = 1) {
    this.statement("INSERT INTO model_checks(model,checked_ms,status,identity,duration_ms,served_model,kind,verdict,evidence,turns) VALUES(?,?,?,?,?,?,?,?,?,?)").run(model, Date.now(), status, identity.slice(0, 1000), durationMs, servedModel, kind, verdict, evidence.slice(0,2000), turns);
  }
  storage(now = Date.now()) {
    const storedRecords = Number(this.statement("SELECT COALESCE(SUM(total),0) AS count FROM system_totals").get()!.count);
    const bytes = (suffix: string) => { try { return statSync(this.path + suffix).size; } catch { return 0; } };
    const databaseBytes = this.directory ? bytes("") : 0, walBytes = this.directory ? bytes("-wal") : 0, sharedMemoryBytes = this.directory ? bytes("-shm") : 0;
    return { engine: "SQLite", retention: "unlimited", databaseBytes, walBytes, sharedMemoryBytes, totalBytes: databaseBytes + walBytes + sharedMemoryBytes,
      storedRecords, averageBytesPerRecord: storedRecords ? Math.round((databaseBytes + walBytes) / storedRecords) : null,
      footprint: this.footprint.snapshot(), growth: storageGrowth(this.db, this.directory, now) };
  }
  close() { this.db.close(); }
}
