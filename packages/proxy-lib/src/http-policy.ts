import { clientAuthorization, proxyApiKeys, type ApiKeyStore } from "./api-keys.js";
import { createHash } from "node:crypto";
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

export function readinessResponse(): Response {
  const state = authenticationStatus();
  return Response.json(state, { status: state.status === "ready" ? 200 : 503, headers: { "Cache-Control": "no-store" } });
}

export function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin");
  if (!origin) return {};
  const allowed = (process.env.M365_ALLOWED_ORIGINS ?? "").split(",").map(s => s.trim()).filter(Boolean);
  if (origin !== new URL(req.url).origin && !allowed.includes(origin)) return {};
  return { "Access-Control-Allow-Origin": origin, "Vary": "Origin", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Conversation-Id, X-Api-Key, Anthropic-Version, Anthropic-Beta" };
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

export function requestGate(req: Request, keys: ApiKeyStore = proxyApiKeys): Response | null {
  if (!hostAllowed(new URL(req.url).hostname)) {
    let keyless = false;
    try { keyless = keys.authorize(new Headers()).allowed; } catch { /* key configuration errors are reported below */ }
    if (keyless) return Response.json({ error: { type: "misdirected_request", message: "Unrecognised Host header. Add this name to M365_ALLOWED_HOSTS, or require an API key." } }, { status: 421 });
  }
  if (req.headers.has("origin") && !corsHeaders(req)["Access-Control-Allow-Origin"]) return Response.json({ error: { type: "forbidden_origin", message: "This browser origin is not allowed" } }, { status: 403 });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
  if (!new URL(req.url).pathname.startsWith("/v1/")) return null;
  if (req.method === "GET" && /^\/v1\/proxy\/download\/[A-Za-z0-9_-]{43}$/.test(new URL(req.url).pathname)) return null; // One-use, expiring download capability is checked by its handler.
  if (new URL(req.url).pathname === "/v1/proxy/operator") return null; // Dedicated operator grant is checked by this route.
  try {
    if (!keys.authorize(req.headers).allowed) return Response.json({ error: { type: "authentication_error", message: "A valid proxy bearer token is required" } }, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  } catch { return Response.json({ error: { type: "key_configuration_error", message: "Application key configuration is unavailable" } }, { status: 503 }); }

  return null;
}

export function callerIdentity(headers: Headers): string {
  return createHash("sha256").update(clientAuthorization(headers) ?? "local").digest("hex");
}

export function validateBind(host: string, keys: ApiKeyStore = proxyApiKeys): void {
  if (!host || /[\s/'";]/.test(host)) throw new Error("Invalid bind host");
  if (!isLoopbackHost(host) && !keys.status().required && process.env.M365_ALLOW_KEYLESS_BIND !== "1")
    throw new Error(`Refusing to listen on ${host} without an API key: anyone who can reach it would spend your Copilot licence. Set M365_API_KEY (or require an application key), or set M365_ALLOW_KEYLESS_BIND=1 to accept the risk.`);
}
