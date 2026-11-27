import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AccountGateway } from "./account-gateway.js";
import type { DashboardScope } from "./dashboard-account-routing.js";
import { permittedAccounts } from "./account-routing-policy.js";
import { authenticationStatus, getAvailableModels } from "@m365-copilot/core";
import { httpActivity } from "./http-activity.js";

const execute = promisify(execFile);

export function accountChecks(gateway: AccountGateway) {
  const { policy } = gateway.routingSnapshot();
  const enrolled = new Set(gateway.enrolledAccountIds());
  const configured = new Map(policy.accounts.map(account => [account.id, account]));
  const keys = gateway.applicationKeys();
  const activeKeys = new Set(keys?.keys.filter(key => !key.revokedAt).map(key => key.id));
  if (keys?.legacyConfigured) activeKeys.add("legacy");

  const routesByAccount = new Map<string, Set<string>>();
  const registeredModels = new Set(getAvailableModels());
  for (const { modelId } of policy.models) {
    if (!registeredModels.has(modelId)) continue;
    for (const keyId of activeKeys) {
      for (const id of permittedAccounts(policy, keyId, modelId)) {
        let routes = routesByAccount.get(id);
        if (!routes) routesByAccount.set(id, routes = new Set());
        routes.add(modelId);
      }
    }
  }

  const timestamp = new Date().toISOString();
  const accounts = [...new Set([...enrolled, ...configured.keys()])].map(id => {
    const account = configured.get(id);
    const isEnrolled = enrolled.has(id);
    const enabled = account?.enabled ?? false;
    const bindingMatches = isEnrolled && account?.identityRef === gateway.enrolledAccountBinding(id);
    const routeCount = enabled && bindingMatches ? routesByAccount.get(id)?.size ?? 0 : 0;
    const worker = gateway.accountStatus(id);
    const { starting, registry } = gateway.accountWorkerLocalStatus(id);
    const workerAuth = worker.state === "ready" || worker.state === "sign-in-required" ? worker.state : "unknown";
    let state: string = worker.state;
    if (!isEnrolled) state = "sign-in-required";
    else if (!enabled) state = "disabled";
    else if (!bindingMatches) state = "sign-in-required";
    else if (starting) state = "starting";
    else if (worker.state === "ready" && routeCount === 0) state = "ready-unrouted";
    return { id, label: account?.label ?? id, enrolled: isEnrolled, enabled, state, workerAuth, registry, routeCount, timestamp };
  });

  return { accounts, ready: gateway.aggregateReady(), timestamp,
    modelChecks: gateway.latestModelChecks(), recentAssignments: gateway.recentAccountAssignments() };
}

export function accountChecksView(gateway: AccountGateway | undefined, scope: DashboardScope | undefined): Response {
  const headers = { "Cache-Control": "no-store" };
  if (!gateway || (scope?.role !== "operator" && scope?.role !== "viewer")) {
    return Response.json({ error: { message: "The all-account dashboard view is required." } }, { status: 403, headers });
  }
  const { modelChecks, ...local } = accountChecks(gateway);
  return Response.json(scope.role === "operator" ? { ...local, modelChecks } : local, { headers });
}

export interface Listener { host: string; port: number; pid: number | null; thisInstance: boolean }
export function parseWindowsListeners(text: string, ownPid = process.pid): Listener[] {
  const value = JSON.parse(text || "[]");
  return (Array.isArray(value) ? value : [value]).filter(item => item && typeof item.LocalAddress === "string" && /^[a-f0-9:.%]+$/i.test(item.LocalAddress) && Number.isInteger(item.LocalPort) && Number.isInteger(item.OwningProcess)).map(item => ({ host: item.LocalAddress, port: item.LocalPort, pid: item.OwningProcess, thisInstance: item.OwningProcess === ownPid }));
}
export function parseLinuxListeners(text: string, ownPid = process.pid): Listener[] {
  return text.trim().split("\n").filter(Boolean).flatMap(line => {
    const address = line.trim().split(/\s+/)[3];
    const match = address?.match(/^(.*):(\d+)$/);
    if (!match) return [];
    const host = match[1].replace(/^\[|\]$/g, "");
    if (!/^[a-f0-9:.%*]+$/i.test(host)) return [];
    const pidMatch = line.match(/pid=(\d+)/);
    const pid = pidMatch ? Number(pidMatch[1]) : null;
    return [{ host, port: Number(match[2]), pid, thisInstance: pid === ownPid }];
  });
}
export async function operatorChecks(gateway?: AccountGateway) {
  const port = Number(process.env.NITRO_PORT || process.env.PORT || 4141);
  let listeners: Listener[] = [];
  let listenerInspection: "available" | "unavailable" = "unavailable";
  if (Number.isInteger(port) && port > 0 && port <= 65535) {
    try {
      if (process.platform === "win32") {
        const { stdout } = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Json -Compress`], { windowsHide: true, timeout: 5000, maxBuffer: 64 * 1024 });
        listeners = parseWindowsListeners(stdout);
        listenerInspection = "available";
      } else if (process.platform === "linux") {
        const { stdout } = await execute("ss", ["-ltnpH", `sport = :${port}`], { timeout: 5000, maxBuffer: 64 * 1024 });
        listeners = parseLinuxListeners(stdout);
        listenerInspection = "available";
      }
    } catch { /* Do not turn unavailable OS inspection into a failed proxy. */ }
  }
  return { instance: httpActivity.instance, authentication: gateway ? { status: "gateway" } : authenticationStatus(), registeredModels: getAvailableModels().length, listenerInspection, listeners, upstream: "not_probed", note: "These checks never send a Microsoft chat. Listener identity describes local processes only." };
}
