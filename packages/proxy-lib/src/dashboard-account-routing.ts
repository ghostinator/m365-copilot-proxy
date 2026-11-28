import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { getAvailableModels } from "@m365-copilot/core";
import { z } from "zod/v4";
import type { AccountGateway } from "./account-gateway.js";
import { onboardingRouting } from "./account-routing-onboarding.js";
import { permittedAccounts, type RoutingPolicy } from "./account-routing-policy.js";
import { accountIdSchema, type ActivityQuery } from "./activity-schema.js";
import type { HttpActivity } from "./http-activity.js";
import { operatorAccess } from "./operator-access.js";
import { gatewayObservationKey } from "./usage-observations.js";

export type DashboardScope =
  | { role: "operator" }
  | { role: "application"; keyId: string; label: string }
  | { role: "viewer" }
  | { role: "aggregate" };

const KEY_READS = new Set(["/v1/proxy/status", "/v1/proxy/model-info"]);
const OPERATOR_READS = new Set([...KEY_READS, "/v1/proxy/metrics", "/v1/proxy/checks", "/v1/proxy/storage-history"]);

export function gatewayDashboardScope(req: Request, gateway: AccountGateway, peerScope?: "viewer" | "aggregate"): DashboardScope | Response {
  const url = new URL(req.url);
  const origin = req.headers.get("origin");
  const read = req.method === "GET" && OPERATOR_READS.has(url.pathname);
  const check = req.method === "POST" && url.pathname === "/v1/proxy/model-check";
  if ((read || check) && req.headers.has("x-m365-operator")) {
    // Same-origin GETs omit Origin, and HTTP may omit Fetch Metadata.
    // A cross-origin browser must preflight the custom grant header, which CORS excludes.
    const site = req.headers.get("sec-fetch-site");
    const localGet = read && origin === null && (site === null || site === "same-origin");
    const signed = localGet
      ? new Request(req.url, { headers: new Headers(req.headers) })
      : req;
    if (localGet) signed.headers.set("origin", url.origin);
    if (operatorAccess.allows(signed)) return { role: "operator" };
    return Response.json({ error: { type: "permission_error", message: "Operator access is locked." } }, { status: 403, headers: { "Cache-Control": "no-store" } });
  }

  const access = gateway.authorize(req.headers);
  if (access instanceof Response) {
    const anonymous = !req.headers.has("authorization") && !req.headers.has("x-api-key") && !req.headers.has("x-m365-operator");
    if (access.status === 401 && peerScope && anonymous && req.method === "GET" && KEY_READS.has(url.pathname)) {
      return { role: peerScope };
    }
    return access;
  }
  if (req.method === "GET" && KEY_READS.has(url.pathname)) {
    return peerScope === "viewer" ? { role: "viewer" } : { role: "application", keyId: access.id, label: access.label };
  }
  return Response.json({ error: { type: "permission_error", message: "This endpoint requires same-origin operator access." } }, { status: 403, headers: { "Cache-Control": "no-store" } });
}

export function gatewayModelCheckUnavailable(): Response {
  return Response.json({ error: { type: "model_check_unavailable", message: "In account gateway mode, use Accounts → Verify a model and select an application and account." } }, { status: 409, headers: { "Cache-Control": "no-store" } });
}

export function accountDashboardSources(activity: HttpActivity, query: Partial<ActivityQuery>, scope: DashboardScope) {
  if (scope.role === "operator") return activity.sources.snapshot(query);
  const sources = activity.sources.scopedSnapshot(query, scope.role === "application" ? { keyId: scope.keyId } : { aggregate: true });
  return {
    ...sources, keyActivity: [], errors: [], errorGroups: [], errorHistory: { total: 0, limit: query.errorLimit ?? 20, offset: 0 },
    systems: [], labels: {}, modelActivity: [], modelChecks: [], legacyUndated: 0,
    storage: { engine: "SQLite", storedRecords: scope.role === "application" ? sources.history.total : 0, totalBytes: 0, averageBytesPerRecord: null },
  };
}

const previewKey = randomBytes(32);
const revision = z.union([z.literal("missing"), z.uuid()]);
const keyId = z.union([z.uuid(), z.literal("legacy")]);
const previewDigest = z.string().regex(/^[0-9a-f]{64}$/);
const candidate = z.strictObject({
  version: z.literal(1),
  accounts: z.array(z.strictObject({ id: accountIdSchema, label: z.string(), enabled: z.boolean() })),
  defaultAccountOrder: z.unknown(),
  keys: z.array(z.unknown()),
  models: z.array(z.unknown()),
});
export const accountRoutingCommands = [
  z.strictObject({ action: z.literal("account-routing-status") }),
  z.strictObject({ action: z.literal("account-routing-preview"), revision, policy: candidate }),
  z.strictObject({ action: z.literal("account-routing-apply"), revision, previewDigest, policy: candidate }),
  z.strictObject({ action: z.literal("account-routing-quick-preview"), revision, accountId: accountIdSchema, keyId,
    strategy: z.enum(["priority", "rotate"]).optional(), modelIds: z.array(z.string().min(1).max(100)).min(1).max(512).optional() }),
  z.strictObject({ action: z.literal("account-routing-quick-apply"), revision, previewDigest, policy: candidate, keyId: keyId.optional() }),
] as const;
type RoutingCommand = z.infer<(typeof accountRoutingCommands)[number]>;
type PublicPolicy = z.infer<typeof candidate>;
function publicPolicy(policy: ReturnType<AccountGateway["routingSnapshot"]>["policy"]): PublicPolicy {
  return { version: policy.version, accounts: policy.accounts.map(({ id, label, enabled }) => ({ id, label, enabled })),
    defaultAccountOrder: policy.defaultAccountOrder, keys: policy.keys, models: policy.models };
}

function digestPolicy(revision: string, policy: RoutingPolicy, quick: boolean, selectedKey?: string) {
  const reviewed = quick ? [revision, policy, "quick", ...(selectedKey ? [selectedKey] : [])] : [revision, policy];
  return createHmac("sha256", previewKey).update(JSON.stringify(reviewed)).digest("hex");
}

function requireActiveKey(gateway: AccountGateway, keyId: string) {
  const keys = gateway.applicationKeys();
  if (!(keyId === "legacy" ? keys?.legacyConfigured : keys?.keys.some(key => key.id === keyId && !key.revokedAt))) {
    throw new Error("Select an active application key.");
  }
}

export function dashboardRoutingCommand(gateway: AccountGateway | undefined, command: RoutingCommand) {
  if (!gateway) return { enabled: false };
  const snapshot = gateway.routingSnapshot();
  const enrolled = new Set(gateway.enrolledAccountIds());
  const existing = new Map(snapshot.policy.accounts.map(account => [account.id, account]));
  if (command.action === "account-routing-status") {
    const keys = gateway.applicationKeys();
    return { enabled: true, revision: snapshot.revision, policy: publicPolicy(snapshot.policy),
      keys: [...(keys?.keys.filter(key => !key.revokedAt).map(({ id, label }) => ({ id, label })) ?? []),
        ...(keys?.legacyConfigured ? [{ id: "legacy", label: "Legacy environment key" }] : [])],
      models: getAvailableModels(),
      accounts: [...new Set([...existing.keys(), ...enrolled])].map(id => {
        const configured = existing.get(id);
        const enabled = configured?.enabled ?? false;
        const availability = gateway.accountStatus(id);
        return { id, label: configured?.label ?? id, enabled, state: !enrolled.has(id) ? "sign-in-required" : enabled ? availability.state : "disabled" };
      }),
    };
  }

  if (command.action === "account-routing-quick-preview") {
    requireActiveKey(gateway, command.keyId);
    const identityRef = gateway.enrolledAccountBinding(command.accountId);
    if (!identityRef) throw new Error("Select an enrolled account.");
    const guided = command.strategy ? { strategy: command.strategy, modelIds: command.modelIds } : undefined;
    if (command.modelIds && (!guided || new Set(command.modelIds).size !== command.modelIds.length)) throw new Error("Select distinct configured models.");
    const { policy: proposal, ...summary } = onboardingRouting(snapshot.policy, command.keyId, {
      id: command.accountId, label: command.accountId, enabled: true, identityRef,
    }, guided);
    const policy = gateway.previewRouting(command.revision, proposal);
    const keys = gateway.applicationKeys();
    const others = [...(keys?.keys.filter(key => !key.revokedAt && key.id !== command.keyId) ?? []),
      ...(keys?.legacyConfigured && command.keyId !== "legacy" ? [{ id: "legacy", label: "Legacy environment key" }] : [])];
    const affectedApplications = others.flatMap(({ id, label }) => {
      const models = policy.models.flatMap(({ modelId }) => {
        const before = permittedAccounts(snapshot.policy, id, modelId).filter(account => existing.get(account)?.enabled);
        const after = permittedAccounts(policy, id, modelId).filter(account => policy.accounts.some(row => row.id === account && row.enabled));
        return JSON.stringify(before) !== JSON.stringify(after) ? [modelId] : [];
      });
      return models.length ? [{ label, models }] : [];
    });
    const selectedKey = guided ? command.keyId : undefined;
    const additionalModels = guided ? policy.models.flatMap(({ modelId }) =>
      !summary.models.includes(modelId) && permittedAccounts(policy, command.keyId, modelId).includes(command.accountId)
        && (!existing.get(command.accountId)?.enabled || !permittedAccounts(snapshot.policy, command.keyId, modelId).includes(command.accountId))
        ? [modelId] : []) : [];
    const accountOrder = Object.fromEntries(summary.models.map(model => [model, permittedAccounts(policy, command.keyId, model)]));
    return { ...summary, affectedApplications, additionalModels, accountOrder, revision: command.revision, previewDigest: digestPolicy(command.revision, policy, true, selectedKey), policy: publicPolicy(policy) };
  }

  const changed = command.policy.accounts.map(account => {
    const previous = existing.get(account.id);
    const enrolledBinding = gateway.enrolledAccountBinding(account.id);
    const identityRef = previous?.identityRef ?? enrolledBinding;
    if (!identityRef || (account.enabled && !previous?.enabled && enrolledBinding !== identityRef)) {
      throw new Error("Enable only accounts whose enrolled identity matches the host routing policy.");
    }
    return { ...account, identityRef };
  });
  const policy = gateway.previewRouting(command.revision, { ...command.policy, accounts: changed });
  const digest = digestPolicy(command.revision, policy, command.action === "account-routing-quick-apply", command.action === "account-routing-quick-apply" ? command.keyId : undefined);
  if (command.action === "account-routing-preview") return { revision: command.revision, previewDigest: digest, policy: publicPolicy(policy) };
  if (!timingSafeEqual(Buffer.from(command.previewDigest, "hex"), Buffer.from(digest, "hex"))) throw new Error("The account policy differs from the preview. Preview it again.");
  if (command.action === "account-routing-quick-apply" && command.keyId) requireActiveKey(gateway, command.keyId);
  else if (command.action === "account-routing-quick-apply") {
    // Only the selected key can reference the new account in a signed quick preview.
    const account = policy.accounts.find(account => !existing.has(account.id));
    const key = account && policy.keys.find(key => Array.isArray(key.accounts) && key.accounts[0] === account.id);
    if (!key) throw new Error("The quick routing preview is invalid.");
    requireActiveKey(gateway, key.keyId);
  }
  const applied = gateway.applyRouting(command.revision, policy);
  return { revision: applied.revision, policy: publicPolicy(applied.policy) };
}

export function accountAllowance(gateway: AccountGateway, accountId: string) {
  return gateway.observations.snapshot(gatewayObservationKey(accountId));
}
