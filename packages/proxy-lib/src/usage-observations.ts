import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod/v4";
import { CONFIG_DIR, atomicWritePrivate, authenticationAccountKey, getAvailableModels, METERED_BUDGETS, meteredBudgetOf, createLogger, type MeteredBudget } from "@m365-copilot/core";

const observation = z.object({ at: z.number().finite(), daily: z.number().finite().nonnegative().optional(), weekly: z.number().finite().nonnegative().optional() });
const route = z.object({ at: z.number().finite(), requested: z.string().max(100), served: z.string().max(100) });
const budgetNames = z.enum(Object.keys(METERED_BUDGETS) as MeteredBudget[]);
const budgetsSchema = z.partialRecord(budgetNames, observation);
const increase = z.object({ from: z.number().finite().nonnegative(), to: z.number().finite().nonnegative(), fromAt: z.number().finite(), toAt: z.number().finite() });
const increasesSchema = z.partialRecord(budgetNames, z.object({ daily: increase.optional(), weekly: increase.optional() }));
const schema = z.object({ version: z.literal(1), budgets: budgetsSchema, increases: increasesSchema.optional(), exhaustion: z.partialRecord(budgetNames, z.number().finite()).optional(), route: route.optional() });
type State = z.infer<typeof schema>;
// A count stays true until its budget resets: the daily one at UTC midnight, the weekly one on Monday 00:00 UTC.
// The route is only a "last seen" record, so it ages out after a week.
const notFuture = (at: number, now: number) => at <= now + 30_000;
const sameDay = (at: number, now: number) => new Date(at).toISOString().slice(0, 10) === new Date(now).toISOString().slice(0, 10);
const weekStart = (ms: number) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - (d.getUTCDay() + 6) % 7); };
const sameWeek = (at: number, now: number) => weekStart(at) === weekStart(now);
const freshRoute = (at: number, now: number) => notFuture(at, now) && at > now - 7 * 24 * 60 * 60_000;
const log = createLogger("observations");

/** No tokens, prompts, tool data or raw upstream messages are accepted here. */
export class UsageObservations {
  private account: string | null = null;
  private state: State = { version: 1, budgets: {} };
  constructor(private directory = CONFIG_DIR) {}
  private select(account: string | null) {
    if (account !== null && !/^[a-f0-9]{64}$/.test(account)) throw new Error("Invalid observation account key");
    if (this.account === account) return;
    this.account = account;
    this.state = { version: 1, budgets: {} };
    if (!account) return;
    const path = join(this.directory, `quota-observations-${account}.json`);
    try {
      if (statSync(path).size > 16_384) return;
      this.state = schema.parse(JSON.parse(readFileSync(path, "utf8")));
    } catch { /* Absent/corrupt observations are unknown, never an auth/chat failure. */ }
  }
  snapshot(account: string | null, now = Date.now()) {
    this.select(account);
    const budgets: Partial<Record<MeteredBudget, z.infer<typeof observation>>> = {};
    for (const key of Object.keys(METERED_BUDGETS) as MeteredBudget[]) {
      const value = this.state.budgets[key];
      if (!value || !notFuture(value.at, now)) continue;
      const daily = sameDay(value.at, now) ? value.daily : undefined;
      const weekly = sameWeek(value.at, now) ? value.weekly : undefined;
      if (daily !== undefined || weekly !== undefined) budgets[key] = { at: value.at, ...(daily !== undefined ? { daily } : {}), ...(weekly !== undefined ? { weekly } : {}) };
    }
    const exhaustion = Object.fromEntries(Object.entries(this.state.exhaustion ?? {}).filter(([, until]) => until > now)) as Partial<Record<MeteredBudget, number>>;
    const known = getAvailableModels();
    const route = this.state.route;
    return { budgets, route: route && freshRoute(route.at, now) && known.includes(route.requested) && known.includes(route.served) ? { ...route, fallbackUsed: route.requested !== route.served } : null,
      ...(this.state.increases ? { increases: this.state.increases } : {}), ...(Object.keys(exhaustion).length ? { exhaustion } : {}) };
  }
  record(account: string | null, requested: string, served: string, metering?: Record<string, number> | null, now = Date.now(), exhaustedUntil?: number) {
    this.select(account);
    if (!account) return;
    // Keep the raw previous observation after its dashboard window expires. A
    // fresh upstream reading is required to observe an increase across a boundary.
    delete this.state.route;
    const known = getAvailableModels();
    if (known.includes(requested) && known.includes(served)) this.state.route = { at: now, requested, served };
    const valid = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
    for (const key of Object.keys(METERED_BUDGETS) as MeteredBudget[]) {
      const definition = METERED_BUDGETS[key];
      const daily = metering?.[definition.daily];
      const weekly = metering?.[definition.weekly];
      if (!valid(daily) && !valid(weekly)) continue;
      const previous = this.state.budgets[key];
      if (previous && previous.at > now) continue;
      const next = { at: now, ...(valid(daily) ? { daily } : {}), ...(valid(weekly) ? { weekly } : {}) };
      for (const window of ["daily", "weekly"] as const) {
        const from = previous?.[window], to = next[window];
        if (previous && previous.at < now && from !== undefined && to !== undefined && to > from) {
          const increases = this.state.increases ??= {};
          (increases[key] ??= {})[window] = { from, to, fromAt: previous.at, toAt: now };
        }
      }
      this.state.budgets[key] = next;
    }
    const budget = meteredBudgetOf(served);
    if (budget && typeof exhaustedUntil === "number" && Number.isFinite(exhaustedUntil) && exhaustedUntil > now) {
      (this.state.exhaustion ??= {})[budget] = exhaustedUntil;
    }
    try { atomicWritePrivate(join(this.directory, `quota-observations-${account}.json`), JSON.stringify(this.state) + "\n"); }
    catch { log.error("Could not save quota observations; chat delivery is unaffected. Check data-directory permissions and disk space."); }
  }
}

export const usageObservations = new UsageObservations();
export const gatewayObservationKey = (accountId: string) =>
  createHash("sha256").update("m365-gateway-quota-v1\0").update(accountId).digest("hex");
export function recordUsageObservation(requested: string, served: string, metering?: Record<string, number> | null) {
  usageObservations.record(authenticationAccountKey(), requested, served, metering);
}
