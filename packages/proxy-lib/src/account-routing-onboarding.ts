import { legacyAccountFor, permittedAccounts, type RoutingPolicy } from "./account-routing-policy.js";

/** Match each model's inherited fallback order using one explicit key order. */
function inheritedOrder(defaults: string[], orders: string[][]): string[] {
  const predecessors = new Map(defaults.map(id => [id, new Set<string>()]));
  for (const order of orders) {
    for (let index = 1; index < order.length; index++) {
      predecessors.get(order[index])!.add(order[index - 1]);
    }
  }
  const result: string[] = [];
  while (predecessors.size) {
    const ready = [...predecessors].find(([, dependencies]) => dependencies.size === 0)?.[0];
    if (!ready) throw new Error("This key's configured models have conflicting fallback orders. Use the manual routing editor.");
    result.push(ready);
    predecessors.delete(ready);
    for (const dependencies of predecessors.values()) dependencies.delete(ready);
  }
  return result;
}

export function onboardingRouting(policy: RoutingPolicy, keyId: string, account: RoutingPolicy["accounts"][number]) {
  if (policy.accounts.some(existing => existing.id.toLowerCase() === account.id.toLowerCase() || existing.identityRef === account.identityRef)) {
    throw new Error("Select a freshly enrolled account that has no routing policy binding.");
  }
  const key = policy.keys.find(rule => rule.keyId === keyId);
  const configuredOrder = key?.accounts === "default" ? policy.defaultAccountOrder : key?.accounts;
  const fallbackOrder = Object.fromEntries(policy.models.flatMap(({ modelId }) => {
    const accounts = permittedAccounts(policy, keyId, modelId);
    return accounts.length ? [[modelId, accounts] as const] : [];
  }));
  const models = Object.keys(fallbackOrder);
  if (!key || !Array.isArray(configuredOrder) || !models.length) {
    throw new Error("The selected application key has no configured routes to extend.");
  }

  const previousOrder = key.accounts === "default" ? inheritedOrder(configuredOrder, Object.values(fallbackOrder)) : configuredOrder;
  const enabled: RoutingPolicy = {
    ...policy,
    accounts: [...policy.accounts, account],
    keys: policy.keys.map(rule => rule === key ? { ...rule, accounts: [account.id, ...previousOrder] } : rule),
    models: policy.models.map(rule =>
      Object.hasOwn(fallbackOrder, rule.modelId) && Array.isArray(rule.accounts)
        ? { ...rule, accounts: [account.id, ...rule.accounts] } : rule),
  };
  return { policy: enabled, models, fallbackOrder, losesLegacyFallback: legacyAccountFor(policy, keyId) !== undefined };
}
