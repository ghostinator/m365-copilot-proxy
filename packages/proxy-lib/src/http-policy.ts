import { gatewayDashboardScope } from "./dashboard-account-routing.js";
import { accountGateway, gatewayError, type AccountGateway } from "./account-gateway.js";
import { clientAuthorization, proxyApiKeys, type ApiKeyStore } from "./api-keys.js";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { authenticationStatus, boundedBytes, requestSignal, getToneForModel, positiveInt } from "@m365-copilot/core";

export async function readJsonBody(body: ReadableStream<Uint8Array> | null, length?: string | null, signal?: AbortSignal): Promise<unknown> {
  const headers = length ? { "content-length": length } : undefined;
  const bytes = await boundedBytes(new Response(body, { headers }), positiveInt(process.env.M365_MAX_REQUEST_BYTES, 32 * 1024 * 1024), requestSignal(signal, 30_000));
  return JSON.parse(bytes.toString("utf8"));
}

export function modelCapabilities(id: string) {
  const tone = getToneForModel(id);
  return { reasoning: /Reasoning/i.test(tone), input: ["text", "image"], contextWindow: positiveInt(process.env.M365_CONTEXT_WINDOW, 1_000_000), maxTokens: positiveInt(process.env.M365_MAX_OUTPUT_TOKENS, 1_000_000) };
}

export function readinessResponse(gateway = accountGateway()): Response {
  if (gateway) return gateway.readiness();
  const state = authenticationStatus();
  return Response.json(state, { status: state.status === "ready" ? 200 : 503, headers: { "Cache-Control": "no-store" } });
}

export function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin");
  if (!origin) return {};
  const allowed = (process.env.M365_ALLOWED_ORIGINS ?? "").split(",").map(s => s.trim()).filter(Boolean);
  if (origin !== new URL(req.url).origin && !allowed.includes(origin)) return {};
  return { "Access-Control-Allow-Origin": origin, "Vary": "Origin", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Conversation-Id, X-M365-New-Conversation, X-M365-Session-Affinity, X-Session-Id, X-Api-Key, Anthropic-Version, Anthropic-Beta" };
}

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[?::1\]?)$/i;
export const isLoopbackHost = (host: string) => LOOPBACK.test(host);
const IP_LITERAL = /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:.]+\])$/i;

/** Keyless DNS-rebinding guard: a rebound page reaches us under an attacker-chosen *name*, so accept only loopback, IP literals and M365_ALLOWED_HOSTS. */
function hostAllowed(hostname: string): boolean {
  if (isLoopbackHost(hostname) || IP_LITERAL.test(hostname)) return true;
  const allowed = (process.env.M365_ALLOWED_HOSTS ?? "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
  return allowed.includes("*") || allowed.includes(hostname.toLowerCase()); // "*" disables the Host check (keyless LAN use)
}

const DASHBOARD_READ_PATHS = new Set([
  "/v1/proxy/status", "/v1/proxy/model-info", "/v1/proxy/storage-history", "/v1/proxy/checks",
]);
const OPERATOR_PATH = "/v1/proxy/operator";

function canonicalAddress(address: string): string | undefined {
  if (!isIP(address) || address.includes("%")) return undefined;
  const ipv6 = address.includes(":") ? address : "::ffff:" + address;
  return new URL(`http://[${ipv6}]`).hostname;
}

function dashboardReadIps(name = "M365_DASHBOARD_READ_IPS"): string[] {
  const value = (process.env[name] ?? process.env[name + "_FROM_CONFIG"])?.trim();
  if (!value) return [];
  return value.split(",").map(address => {
    const canonical = canonicalAddress(address.trim());
    if (!canonical) throw new Error(name + " must be a comma-separated list of exact IP addresses.");
    return canonical;
  });
}

export function dashboardPeerScope(remoteAddress?: string): "viewer" | "aggregate" | undefined {
  const full = dashboardReadIps("M365_DASHBOARD_FULL_READ_IPS");
  const aggregate = dashboardReadIps();
  const peer = remoteAddress && (full.length || aggregate.length) ? canonicalAddress(remoteAddress) : undefined;
  if (peer && full.includes(peer)) return "viewer";
  if (peer && aggregate.includes(peer)) return "aggregate";
}
export function dashboardReadAllowed(remoteAddress?: string): boolean {
  return !!dashboardPeerScope(remoteAddress);
}

export function requestGate(req: Request, keys: ApiKeyStore = proxyApiKeys, remoteAddress?: string, gateway: AccountGateway | undefined = accountGateway()): Response | null {
  const { hostname, pathname } = new URL(req.url);
  let peerScope: ReturnType<typeof dashboardPeerScope>;
  try {
    peerScope = dashboardPeerScope(remoteAddress);
  } catch {
    return Response.json({ error: { type: "configuration_error", message: "Dashboard IP allowlist configuration is invalid" } }, { status: 503 });
  }
  const allowlisted = !!peerScope;
  const dashboardRead = allowlisted && req.method === "GET" && DASHBOARD_READ_PATHS.has(pathname);
  if (!hostAllowed(hostname)) {
    let keyless = false;
    try { keyless = !gateway && keys.authorize(new Headers()).allowed; } catch { /* key configuration errors are reported below */ }
    if (keyless || dashboardRead) return Response.json({ error: { type: "misdirected_request", message: "Unrecognised Host header. Add this name to M365_ALLOWED_HOSTS, or require an API key." } }, { status: 421 });
  }
  if (req.headers.has("origin") && !corsHeaders(req)["Access-Control-Allow-Origin"]) return Response.json({ error: { type: "forbidden_origin", message: "This browser origin is not allowed" } }, { status: 403 });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
  if (!pathname.startsWith("/v1/")) return null;
  if (!gateway && process.env.M365_ACCOUNT_GATEWAY === "1") return gatewayError(503, "Account gateway mode requires the standalone launcher.");
  if (req.method === "GET" && /^\/v1\/proxy\/download\/(?:b_)?[A-Za-z0-9_-]{43}$/.test(pathname)) return null; // The handler checks the expiring one-use capability.
  if (gateway && allowlisted && req.method !== "GET" && req.method !== "HEAD") {
    const access = gateway.authorize(req.headers);
    if (access instanceof Response) return access;
  }
  if (gateway && pathname !== OPERATOR_PATH) {
    if (pathname.startsWith("/v1/proxy/")) {
      const scope = gatewayDashboardScope(req, gateway, peerScope);
      return scope instanceof Response ? scope : null;
    }
    const access = gateway.authorize(req.headers);
    return access instanceof Response ? access : null;
  }
  const requiresApplication = !gateway && allowlisted && (pathname === OPERATOR_PATH || (req.method !== "GET" && req.method !== "HEAD"));
  if (pathname === OPERATOR_PATH && !requiresApplication) return null; // Dedicated operator grant is checked by this route.
  try {
    const access = keys.authorize(req.headers);
    if (requiresApplication && !access.application) return Response.json({
      error: { type: "authentication_error", message: "This address requires a valid proxy API key for actions. In the dashboard, connect your key under Settings → Connection." },
    }, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
    const presentedInvalidDashboardKey = dashboardRead && clientAuthorization(req.headers) !== null && !access.application;
    if ((!dashboardRead && !access.allowed) || presentedInvalidDashboardKey) return Response.json({ error: { type: "authentication_error", message: "A valid proxy bearer token is required" } }, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  } catch { return Response.json({ error: { type: "key_configuration_error", message: "Application key configuration is unavailable" } }, { status: 503 }); }

  return null;
}

export function callerIdentity(headers: Headers): string {
  return createHash("sha256").update(clientAuthorization(headers) ?? "local").digest("hex");
}

export function validateBind(host: string, keys: ApiKeyStore = proxyApiKeys, gateway = !!accountGateway()): void {
  dashboardPeerScope();
  if (!host || /[\s/'";]/.test(host)) throw new Error("Invalid bind host");
  if (!isLoopbackHost(host) && !gateway && !keys.status().required && process.env.M365_ALLOW_KEYLESS_BIND !== "1")
    throw new Error(`Refusing to listen on ${host} without an API key: anyone who can reach it would spend your Copilot licence. Set M365_API_KEY (or require an application key), or set M365_ALLOW_KEYLESS_BIND=1 to accept the risk.`);
}
