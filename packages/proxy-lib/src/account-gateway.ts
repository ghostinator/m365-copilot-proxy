import { randomUUID } from "node:crypto";
import { boundedBytes, getAvailableModels } from "@m365-copilot/core";
import { AffinityConflict, makeAffinityInput, type AffinityStore } from "./account-affinity.js";
import { chooseAccount, legacyAccountFor, permittedAccounts, type AccountRoutingStore, type RoutingPolicy } from "./account-routing-policy.js";
import type { AccountWorkerClient } from "./account-worker.js";
import type { ApiKeyStore, ApplicationKey } from "./api-keys.js";
import type { ClientAdapterRequest } from "./client-adapter-types.js";
import type { RequestTrace } from "./http-activity.js";
import { SessionPool } from "./session-pool.js";
import { drainingResponse } from "./service-control.js";

type GatewayOptions = {
  keys: Pick<ApiKeyStore, "authorize">;
  routing: Pick<AccountRoutingStore, "read">;
  affinity: Pick<AffinityStore, "lookup" | "reserve" | "acknowledge" | "close">;
  workers: Pick<AccountWorkerClient, "start" | "status" | "run" | "close">;
};

const statusTypes: Record<number, string> = {
  400: "invalid_request_error", 401: "authentication_error", 403: "permission_error",
  409: "conversation_conflict", 429: "rate_limit_error", 499: "request_cancelled", 503: "service_unavailable",
};

export function gatewayError(status: number, message: string, retryAfter?: number): Response {
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (status === 401) headers.set("WWW-Authenticate", "Bearer");
  if (retryAfter !== undefined) headers.set("Retry-After", String(retryAfter));
  return Response.json({ error: { type: statusTypes[status], message } }, { status, headers });
}

const unavailable = () => gatewayError(503, "The requested model is temporarily unavailable.", 5);
const unauthenticated = () => gatewayError(401, "A valid proxy application key is required.");
const conflict = (kind: "ambiguous" | "unbound-continuation") => gatewayError(409, new AffinityConflict(kind).message);

export class AccountGateway {
  private readonly admission = new SessionPool();
  private closing?: Promise<void>;

  constructor(private readonly options: GatewayOptions) {}

  authorize(headers: Headers): ApplicationKey | Response {
    try { return this.options.keys.authorize(headers).application ?? unauthenticated(); }
    catch { return gatewayError(503, "Application key configuration is unavailable."); }
  }

  availableModels(keyId: string): string[] {
    const { policy } = this.options.routing.read();
    return getAvailableModels().filter(model => permittedAccounts(policy, keyId, model).length > 0);
  }

  private warmWorkers(policy: RoutingPolicy): void {
    if (this.closing) return;
    for (const account of policy.accounts) {
      if (!account.enabled || this.options.workers.status(account.id).state !== "unavailable") continue;
      void this.options.workers.start(account.id).catch(() => {});
    }
  }

  readiness(): Response {
    let status = "starting";
    try {
      if (!this.closing) {
        const { policy } = this.options.routing.read();
        this.warmWorkers(policy);
        const states = policy.accounts.filter(account => account.enabled).map(account => this.options.workers.status(account.id).state);
        if (states.includes("ready")) status = "ready";
        else if (states.includes("sign-in-required")) status = "auth_required";
      }
    } catch { /* Readiness exposes only aggregate health. */ }
    return Response.json({ status, expiresAt: null }, { status: status === "ready" ? 200 : 503, headers: { "Cache-Control": "no-store" } });
  }

  private choose(policy: RoutingPolicy, keyId: string, model: string, pinnedAccountId?: string) {
    const states = new Map(permittedAccounts(policy, keyId, model).map(id => [id, this.options.workers.status(id)]));
    return chooseAccount(policy, { keyId, model, pinnedAccountId }, states);
  }

  async complete(request: Request, parsed: ClientAdapterRequest, authorization: ApplicationKey, trace?: RequestTrace, modelOmitted = false): Promise<Response> {
    const freshHeader = request.headers.get("x-m365-new-conversation");
    const headerId = request.headers.get("x-conversation-id");
    const { conversation_id: bodyId, ...body } = parsed.body;
    const explicitId = headerId ?? bodyId;
    if ((headerId !== null && (!headerId.trim() || headerId.length > 256 || /[\x00-\x1f\x7f]/.test(headerId)))
      || (bodyId !== undefined && (!bodyId.trim() || /[\x00-\x1f\x7f]/.test(bodyId)))
      || (headerId !== null && bodyId !== undefined && headerId !== bodyId)
      || (freshHeader !== null && (freshHeader !== "1" || !explicitId))) {
      return parsed.adapt(gatewayError(400, "Starting fresh requires X-M365-New-Conversation: 1 and a valid, unambiguous conversation ID."));
    }

    const workerAbort = new AbortController();
    const signal = AbortSignal.any([request.signal, this.admission.shutdown.signal, workerAbort.signal]);
    const adaptError = (response: Response) => { trace?.result(response.status); return parsed.adapt(response); };
    const interrupted = () => request.signal.aborted ? gatewayError(499, "The client cancelled this request.") : unavailable();
    trace?.phase("queued");
    let release: () => void;
    try { release = await this.admission.acquire(signal, authorization.id); }
    catch { return adaptError(interrupted()); }

    let completionOwnsRelease = false;
    let workerBody: ReadableStream<Uint8Array> | undefined;
    try {
      const currentAuthorization = this.authorize(request.headers);
      if (currentAuthorization instanceof Response) return adaptError(currentAuthorization);
      if (currentAuthorization.id !== authorization.id) return adaptError(unauthenticated());
      trace?.applicationKey(currentAuthorization);
      trace?.admitted();
      if (signal.aborted) return adaptError(interrupted());
      const draining = drainingResponse(request);
      if (draining) return adaptError(draining);
      const keyId = authorization.id;
      const { policy } = this.options.routing.read();
      const parsedDefault = body.model;
      const model = modelOmitted ? policy.keys.find(rule => rule.keyId === keyId)?.defaultModel ?? body.model : body.model;
      parsed.body.model = body.model = model;
      trace?.chat(model, body.stream);
      if (!getAvailableModels().includes(model)) return adaptError(gatewayError(403, "The requested model is not permitted."));

      const input = makeAffinityInput(keyId, body, explicitId, freshHeader === "1");
      const match = this.options.affinity.lookup(input);
      if (match.kind === "ambiguous") return adaptError(conflict(match.kind));
      const legacy = match.kind === "unbound-continuation" ? legacyAccountFor(policy, keyId) : undefined;
      if (match.kind === "unbound-continuation" && !legacy) return adaptError(conflict(match.kind));
      this.warmWorkers(policy);
      const choice = this.choose(policy, keyId, model, match.kind === "pinned" ? match.assignment.accountId : legacy);
      if (!("accountId" in choice)) return adaptError(gatewayError(choice.status, choice.reason, choice.retryAfterSeconds ?? (choice.status === 503 ? 5 : undefined)));

      const assignment = this.options.affinity.reserve(input, choice.accountId, { allowUnboundContinuation: legacy !== undefined });
      const finalAuthorization = this.authorize(request.headers);
      if (finalAuthorization instanceof Response) return adaptError(finalAuthorization);
      if (finalAuthorization.id !== keyId) return adaptError(unauthenticated());
      const latest = this.options.routing.read().policy;
      if (legacy && legacyAccountFor(latest, keyId) !== legacy) return adaptError(conflict("unbound-continuation"));
      if (!getAvailableModels().includes(model) || (modelOmitted && (latest.keys.find(rule => rule.keyId === keyId)?.defaultModel ?? parsedDefault) !== model)) {
        return adaptError(gatewayError(409, "The model policy changed while the request was admitted. Retry the request."));
      }
      const assigned = this.choose(latest, keyId, model, assignment.accountId);
      if (!("accountId" in assigned)) return adaptError(gatewayError(assigned.status, assigned.reason, assigned.retryAfterSeconds ?? (assigned.status === 503 ? 5 : undefined)));
      if (signal.aborted) return adaptError(interrupted());
      const reply = await this.options.workers.run(assignment.accountId, {
        requestId: trace?.id ?? randomUUID(), keyId, assignmentId: assignment.id, body,
      }, signal);
      workerBody = reply.body;
      let allowanceExhausted = false;
      const finished = reply.completion.then(info => {
        if (info.model === model) {
          allowanceExhausted = info.status === 429 && info.quota?.exhaustedUntil !== undefined;
          for (let i = 0; i < info.upstreamAttempts; i++) trace?.upstream(model);
          for (let i = 0; i < info.upstreamFailures; i++) trace?.upstreamFailed();
          if (info.status < 300 && info.assistantFingerprint && !signal.aborted) {
            this.options.affinity.acknowledge(assignment.id, assignment.requestFingerprint, info.assistantFingerprint);
          }
        }
        trace?.result(info.status);
      }).catch(() => { trace?.result(signal.aborted ? 499 : 503); }).finally(release);
      completionOwnsRelease = true;

      if (reply.status >= 400) {
        await boundedBytes(new Response(workerBody), 64 * 1024, signal).catch(() => {});
        await finished;
        const retryAfter = reply.headers.get("retry-after");
        if (reply.status === 429) {
          const message = allowanceExhausted ? "The allowance for the requested model is exhausted." : "The upstream service is rate limiting requests. Retry later.";
          return adaptError(gatewayError(429, message, /^\d{1,9}$/.test(retryAfter ?? "") ? Number(retryAfter) : undefined));
        }
        if (reply.status >= 500 || reply.status === 401 || reply.status === 403) return adaptError(unavailable());
        return adaptError(gatewayError(400, "The account worker rejected the request."));
      }
      return await parsed.adapt(new Response(workerBody, { status: reply.status, headers: reply.headers }));
    } catch (error) {
      if (workerBody) workerAbort.abort();
      return adaptError(error instanceof AffinityConflict ? conflict(error.kind) : interrupted());
    } finally {
      if (!completionOwnsRelease) release();
    }
  }

  close(): Promise<void> {
    return this.closing ??= (async () => {
      this.admission.close();
      try { await this.options.workers.close(); }
      finally { this.options.affinity.close(); }
    })();
  }
}

const slot = Symbol.for("m365.proxy.account-gateway.v1");
const globals = globalThis as typeof globalThis & { [slot]?: AccountGateway };
export function accountGateway(): AccountGateway | undefined { return globals[slot]; }
export function registerAccountGateway(gateway: AccountGateway): void {
  if (globals[slot]) throw new Error("The account gateway is already registered.");
  globals[slot] = gateway;
}
