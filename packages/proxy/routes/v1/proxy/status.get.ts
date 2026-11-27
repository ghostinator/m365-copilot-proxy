import { accountChecksView, accountGateway, operatorStatus, httpActivity, parseActivityQuery } from "@m365-copilot/proxy-lib";
import { pool } from "../../../server-pool";

// The status snapshot runs ~12 synchronous SQLite queries on the event loop that also streams chats.
// Every open dashboard tab polls it, so identical queries within 5 s share one result.
const cache = new Map<string, { at: number; value: ReturnType<typeof operatorStatus> }>();

export default defineEventHandler((event) => {
  setResponseHeader(event, "Cache-Control", "no-store");
  let query;
  const url = getRequestURL(event);
  const gateway = accountGateway();
  if (url.searchParams.get("view") === "account-checks") return accountChecksView(gateway, event.context.dashboardScope);
  try { query = parseActivityQuery(url.searchParams); }
  catch { throw createError({ statusCode: 400, statusMessage: "Invalid activity range or pagination" }); }
  // Scoped gateway reads bypass the legacy shared cache.
  if (gateway) return operatorStatus(pool, httpActivity, query, gateway, event.context.dashboardScope);
  const live = httpActivity.snapshot(), now = Date.now(), key = `${url.search}|${live.total}:${live.completed}:${live.failed}`; // any new/finished request invalidates, so reads after writes stay fresh
  const hit = cache.get(key);
  if (hit && now - hit.at < 5_000) return hit.value;
  for (const [k, v] of cache) if (now - v.at >= 5_000) cache.delete(k);
  if (cache.size >= 32) cache.clear();
  const value = operatorStatus(pool, httpActivity, query);
  cache.set(key, { at: now, value });
  return value;
});
