import { authenticationAccountKey, getAvailableModels, getScenarioForModel, getToneForModel, meteredBudgetOf, requestUsesAgent } from "@m365-copilot/core";
import { modelCapabilities } from "./http-policy.js";
import type { HttpActivity } from "./http-activity.js";
import { modelUsageBounds } from "./model-usage.js";
import { usageObservations } from "./usage-observations.js";

export function modelInfoResponse(req: Request, activity: HttpActivity): Response {
  const params = new URL(req.url).searchParams;
  const range = params.get("range") ?? "24h";
  const headers = { "Cache-Control": "no-store" };
  try {
    if (params.size > Number(params.has("range"))) throw new RangeError();
    modelUsageBounds(range, Date.now());
  } catch {
    return Response.json({ error: { type: "invalid_model_usage_range", message: "Choose 5m, 10m, 15m, 30m, 45m, 1–99h, 1–99d, archive or all." } }, { status: 400, headers });
  }
  try {
    const { budgets, increases } = usageObservations.snapshot(authenticationAccountKey());
    const catalog = getAvailableModels().map(id => {
      const budget = meteredBudgetOf(id);
      return { id, tone: getToneForModel(id), ...getScenarioForModel(id), ...modelCapabilities(id),
        toolAgent: requestUsesAgent(id, true), budget, allowance: budget ? budgets[budget] ?? null : null,
        allowanceIncreases: budget ? increases?.[budget] ?? null : null };
    });
    return Response.json({ catalog, usage: activity.sources.modelUsage(range) }, { headers });
  } catch {
    return Response.json({ error: { type: "model_info_unavailable", message: "Saved model usage is unavailable." } }, { status: 503, headers });
  }
}
