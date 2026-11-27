import type { AccountGateway } from "./account-gateway.js";
import { accountDashboardSources, type DashboardScope } from "./dashboard-account-routing.js";
import { serviceState } from "./service-control.js";
import { metricsEnabled } from "./metrics.js";
import { proxyApiKeys } from "./api-keys.js";
import { html, script } from "./dashboard-ui.js";
import { authenticationStatus, authenticationAccountKey, getAvailableModels, METERED_BUDGETS, activePriorityAccessExhaustion, priorityAccessFallbackModel, recentOperationalErrors, type MeteredBudget } from "@m365-copilot/core";
import { usageObservations } from "./usage-observations.js";
import { httpActivity, type HttpActivity } from "./http-activity.js";
import type { SessionPool } from "./session-pool.js";
import type { ActivityQuery } from "./request-sources.js";
import { modelCheckState } from "./model-checks.js";

/** Local observations only: no login, token refresh, chat or quota probe. */
export function operatorStatus(pool: SessionPool, activity: HttpActivity = httpActivity, query: Partial<ActivityQuery> = {}, gateway?: AccountGateway, scope?: DashboardScope) {
  const accounts = gateway?.routingSnapshot().policy.accounts.map(({ id, label, enabled }) => ({
    id, label, enabled, state: enabled ? gateway.accountStatus(id).state : "disabled",
  }));
  if (gateway && scope?.role !== "operator") {
    if (!scope) throw new Error("Dashboard credentials required.");
    const instance = { id: activity.instance.id };
    if (scope.role === "viewer") {
      const names = new Map(accounts!.map(account => [account.id, account.label]));
      const labelFor = (id?: string | null) => id ? names.get(id) ?? id : "Legacy / unassigned";
      const saved = activity.sources.snapshot(query);
      const { summary, history, from, recent, keyActivity, systems, labels, modelActivity, error } = saved;
      const reliability = "reliability" in saved ? saved.reliability : undefined;
      const performance = "performance" in saved ? saved.performance : undefined;
      return { scope: scope.role, instance, accounts, models: getAvailableModels(), ready: gateway.aggregateReady(),
        live: activity.snapshot().live.map(({ diagnostic, accountId, ...row }) => ({
          ...row, ...(accountId ? { accountLabel: labelFor(accountId) } : {}),
        })),
        sources: { summary, history, from, keyActivity, systems, labels, modelActivity, reliability, performance, error,
          recent: recent.map(({ diagnostic, accountId, ...row }) => ({ ...row, accountLabel: labelFor(accountId) })),
        },
      };
    }
    return { scope: scope.role, instance, ...(scope.role === "application" ? { applicationLabel: scope.label } : {}),
      models: scope.role === "application" ? gateway.availableModels(scope.keyId) : [],
      sources: accountDashboardSources(activity, query, scope) };
  }
  const labels = gateway ? new Map(gateway.routingSnapshot().policy.accounts.map(account => [account.id, account.label])) : undefined;
  const label = (accountId?: string | null) => accountId ? labels?.get(accountId) ?? accountId : "Legacy / unassigned";
  const live = activity.snapshot();
  const observed = gateway ? undefined : usageObservations.snapshot(authenticationAccountKey());
  return {
    ...(gateway ? { scope: "operator", accountGateway: true, accounts } : {}),
    apiKeys: gateway ? { ...(gateway.applicationKeys() ?? { keys: [], legacyConfigured: false }), required: true } : proxyApiKeys.status(),
    metrics: { enabled: metricsEnabled(), path: "/v1/proxy/metrics" },
    service: serviceState(),
    authentication: gateway ? { status: "gateway", expiresAt: null } : authenticationStatus(),
    uptimeSeconds: Math.floor(process.uptime()),
    requests: pool.status,
    instance: { ...activity.instance, host: process.env.NITRO_HOST || process.env.HOST || "127.0.0.1", port: Number(process.env.NITRO_PORT || process.env.PORT || 4141) },
    activity: labels ? { ...live, live: live.live.map(row => ({ ...row, accountLabel: row.accountId ? label(row.accountId) : undefined })) } : live,
    sources: (() => {
      const sources = activity.sources.snapshot(query);
      if (!gateway) return sources;
      return { ...sources, recent: sources.recent.map(({ accountId, ...row }) => ({
        ...row, accountLabel: label(accountId),
      })) };
    })(),
    alerts: activity.sources.alerts.snapshot(),
    notifications: activity.sources.alerts.notifications.summary(),
    storageHistory: activity.sources.storageHistory.summary(),
    backupSchedule: activity.sources.backups.summary(),
    modelCheck: modelCheckState(),
    models: getAvailableModels(),
    lastRoute: observed?.route ?? null,
    recentErrors: recentOperationalErrors(),
    budgets: gateway ? [] : Object.entries(METERED_BUDGETS).map(([key, value]) => {
      const exhausted = activePriorityAccessExhaustion(key);
      const allowance = observed?.budgets[key as MeteredBudget];
      return { id: key, label: value.label, allowance: allowance ? { daily: allowance.daily ?? null, weekly: allowance.weekly ?? null } : null, observedAt: allowance ? new Date(allowance.at).toISOString() : null, observation: allowance ? "last_observed" : "unknown", exhausted: !!exhausted, window: exhausted?.window ?? null, resetsAt: exhausted?.resetsAt.toISOString() ?? null, fallbackModel: priorityAccessFallbackModel(key as MeteredBudget) };
    }),
  };
}

export function dashboardResponse(path: string): Response | null {
  if (!["/dashboard", "/dashboard-script"].includes(path)) return null;
  return new Response(path === "/dashboard" ? html : script, { headers: {
    "Content-Type": path === "/dashboard" ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8",
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  } });
}
