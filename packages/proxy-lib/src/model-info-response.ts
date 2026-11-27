import { authenticationAccountKey, getAvailableModels, getScenarioForModel, getToneForModel, meteredBudgetOf, requestUsesAgent } from "@m365-copilot/core";
import { accountIdSchema } from "./activity-schema.js";
import type { AccountGateway } from "./account-gateway.js";
import { accountAllowance, type DashboardScope } from "./dashboard-account-routing.js";
import { modelCapabilities } from "./http-policy.js";
import type { HttpActivity } from "./http-activity.js";
import { modelUsageBounds } from "./model-usage.js";
import { usageObservations } from "./usage-observations.js";

export function modelInfoResponse(req: Request, activity: HttpActivity, gateway?: AccountGateway, scope?: DashboardScope): Response {
  const params = new URL(req.url).searchParams;
  const range = params.get("range") ?? "24h";
  const account = params.get("account");
  const headers = { "Cache-Control": "no-store" };
  const accountView = scope?.role === "operator" || scope?.role === "viewer";
  if (gateway && !accountView && (account !== null || range === "archive")) {
    return Response.json({ error: { type: "permission_error", message: "Account and archived model usage require all-account dashboard access." } }, { status: 403, headers });
  }
  try {
    if (params.size > Number(params.has("range")) + Number(params.has("account"))) throw new RangeError();
    if (account !== null && (!gateway || !accountView || (account !== "~legacy" && !accountIdSchema.safeParse(account).success))) throw new RangeError();
    modelUsageBounds(range, Date.now());
  } catch {
    return Response.json({ error: { type: "invalid_model_usage_range", message: "Choose 5m, 10m, 15m, 30m, 45m, 1–99h, 1–99d, archive or all." } }, { status: 400, headers });
  }
  try {
    if (gateway && !scope) return Response.json({ error: { type: "permission_error", message: "Dashboard credentials required." } }, { status: 403, headers });
    if (gateway && scope?.role === "aggregate") return Response.json({ catalog: [], usage: { range, models: [] } }, { headers });
    const selected = account === null || account === "~legacy" ? undefined : gateway?.routingSnapshot().policy.accounts.find(row => row.id === account);
    if (account !== null && account !== "~legacy" && !selected && !gateway?.enrolledAccountIds().includes(account)) {
      return Response.json({ error: { type: "invalid_account", message: "Choose a configured or enrolled account." } }, { status: 400, headers });
    }
    const observed = gateway ? account === null || account === "~legacy" ? undefined : accountAllowance(gateway, account) : usageObservations.snapshot(authenticationAccountKey());
    const ids = gateway && scope?.role === "application" ? gateway.availableModels(scope.keyId) : getAvailableModels();
    const exhaustion = gateway && account !== null && account !== "~legacy"
      ? gateway.accountStatus(account).exhaustedUntilByModel : undefined;
    const catalog = ids.map(id => {
      const budget = meteredBudgetOf(id);
      return { id, tone: getToneForModel(id), ...getScenarioForModel(id), ...modelCapabilities(id),
        toolAgent: requestUsesAgent(id, true), ...(gateway && !accountView ? {} : { budget, allowance: budget ? observed?.budgets[budget] ?? null : null,
          allowanceIncreases: budget ? observed?.increases?.[budget] ?? null : null,
          ...(gateway && account !== null && account !== "~legacy" ? { exhausted: exhaustion !== undefined && Object.hasOwn(exhaustion, id), exhaustedUntil: exhaustion?.[id] ?? null } : {}),
        }) };
    });
    const filter = scope?.role === "application" ? { keyId: scope.keyId } : account === null ? undefined : { accountId: account === "~legacy" ? null : account };
    const usage = activity.sources.modelUsage(range, filter);
    if (scope?.role === "application") {
      const allowed = new Set(ids);
      return Response.json({ catalog, usage: { range: usage.range, from: usage.from, to: usage.to, models: usage.models.filter(row => allowed.has(row.model)) } }, { headers });
    }
    return Response.json({ catalog, usage }, { headers });
  } catch {
    return Response.json({ error: { type: "model_info_unavailable", message: "Saved model usage is unavailable." } }, { status: 503, headers });
  }
}
