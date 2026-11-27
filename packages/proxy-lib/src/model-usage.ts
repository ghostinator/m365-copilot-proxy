import type { DatabaseSync } from "node:sqlite";
import { CHAT_ENDPOINT_SQL_IDS, entry } from "./activity-schema.js";

const minute = 60_000;
const day = 1_440 * minute;
const modelCheck = entry.shape.endpoint.options.indexOf("/v1/proxy/model-check");
const units = { m: minute, h: 60 * minute, d: day } as const;

export function modelUsageBounds(range: string, now: number) {
  if (range === "all") return { from: null, to: now };
  if (range === "archive") return { from: null, to: now - 99 * day - 1 };
  const match = /^(5m|10m|15m|30m|45m|[1-9][0-9]?[hd])$/.exec(range);
  if (!match) throw new RangeError("Invalid model usage range");
  const unit = range.slice(-1) as keyof typeof units;
  return { from: now - Number(range.slice(0, -1)) * units[unit], to: now };
}

/** Attribute each request and its attempts to the originally requested model. */
export function modelUsage(db: DatabaseSync, range: string, now: number) {
  const { from, to } = modelUsageBounds(range, now);
  const rows = db.prepare(`SELECT r.model, SUM(r.self_check=0) AS requests,
    SUM(r.self_check=0 AND r.outcome=1) AS failed, SUM(r.self_check=0 AND r.outcome=2) AS cancelled,
    SUM(CASE WHEN r.self_check=0 THEN COALESCE(t.attempts,0) ELSE 0 END) AS attempts,
    SUM(r.self_check=0 AND r.servedModel<>'' AND r.servedModel<>r.model) AS fallbacks,
    SUM(r.self_check=1) AS checks,
    SUM(CASE WHEN r.self_check=1 THEN COALESCE(t.attempts,0) ELSE 0 END) AS checkAttempts,
    MAX(r.received_ms) AS lastSeen
    FROM requests r LEFT JOIN request_timings t USING(request_id)
    WHERE r.received_ms BETWEEN ? AND ? AND r.model<>''
    AND r.endpoint IN(${CHAT_ENDPOINT_SQL_IDS},${modelCheck})
    GROUP BY r.model ORDER BY requests DESC,r.model`).all(from ?? 0, to);
  const models = rows.map(row => ({ model: String(row.model), requests: Number(row.requests),
    failed: Number(row.failed), cancelled: Number(row.cancelled), attempts: Number(row.attempts),
    fallbacks: Number(row.fallbacks), checks: Number(row.checks), checkAttempts: Number(row.checkAttempts),
    lastSeen: new Date(Number(row.lastSeen)).toISOString() }));
  return { range, from: from === null ? null : new Date(from).toISOString(), to: new Date(to).toISOString(), models };
}
