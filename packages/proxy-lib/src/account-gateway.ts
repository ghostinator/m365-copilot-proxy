import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { boundedBytes, getAvailableModels, meteredBudgetOf } from "@m365-copilot/core";
import { AffinityConflict, makeAffinityInput, type AffinityStore } from "./account-affinity.js";
import { AccountHandoff, HANDOFF_TEXT_LIMIT, HandoffError, type HandoffInput } from "./account-handoff.js";
import { AccountRotation, chooseAccount, legacyAccountFor, permittedAccounts, type AccountRoutingStore, type RoutingPolicy } from "./account-routing-policy.js";
import { gatewayObservationKey, UsageObservations } from "./usage-observations.js";
import { workerQuotaReset, type AccountWorkerClient, type WorkerCompletion } from "./account-worker.js";
import type { ApiKeyStore, ApplicationKey } from "./api-keys.js";
import type { ClientAdapterRequest } from "./client-adapter-types.js";
import type { HttpActivity, RequestTrace } from "./http-activity.js";
import { SessionPool } from "./session-pool.js";
import { drainingResponse } from "./service-control.js";

type EnrollmentStatus = {
  state: "unavailable" | "idle" | "queued" | "signing-in" | "complete" | "failed";
  accountId?: string;
  message?: string;
};
type GatewayOptions = {
  enrollment?: {
    status(): Promise<EnrollmentStatus>;
    start(accountId: string): Promise<EnrollmentStatus>;
  };
  keys: Pick<ApiKeyStore, "authorize"> & Partial<Pick<ApiKeyStore, "status">>;
  routing: Pick<AccountRoutingStore, "read"> & Partial<Pick<AccountRoutingStore, "path" | "preview" | "save">>;
  affinity: Pick<AffinityStore, "lookup" | "reserve" | "acknowledge" | "close"> & Partial<Pick<AffinityStore, "accountForConversation">>;
  workers: Pick<AccountWorkerClient, "start" | "status" | "run" | "close"> & Partial<Pick<AccountWorkerClient, "enrolledIds" | "enrolledBinding" | "sameTenant" | "localStatus">>;
};
type ModelVerification = { keyId: string; model: string; accountId?: string };
type ModelCheck = Required<ModelVerification> & {
  status: "verified" | "unavailable" | "throttled" | "failed";
  timestamp: string;
  message?: string;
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
  private readonly rotation = new AccountRotation();
  private readonly handoff = new AccountHandoff();
  private readonly modelChecks: ModelCheck[] = [];
  private readonly assignments: Array<{ accountId: string; timestamp: string }> = [];
  private verifying = false;
  private closing?: Promise<void>;

  readonly observations: UsageObservations;
  constructor(private readonly options: GatewayOptions) {
    this.observations = new UsageObservations(options.routing.path ? dirname(options.routing.path) : undefined);
  }

  enrollmentStatus(): Promise<EnrollmentStatus> {
    return this.options.enrollment?.status() ?? Promise.resolve({ state: "unavailable" });
  }

  startEnrollment(accountId: string): Promise<EnrollmentStatus> {
    return this.options.enrollment?.start(accountId) ?? Promise.resolve({ state: "unavailable" });
  }

  routingSnapshot() { return this.options.routing.read(); }
  applicationKeys() { return this.options.keys.status?.(); }
  accountStatus(id: string) {
    const worker = this.options.workers.status(id);
    if (!this.options.routing.path) return worker;
    const { exhaustion = {} } = this.observations.snapshot(gatewayObservationKey(id));
    const resets: Record<string, number | null> = {};
    const now = Date.now();
    for (const model of getAvailableModels()) {
      const budget = meteredBudgetOf(model);
      const persisted = budget ? exhaustion[budget] : undefined;
      const runtime = worker.exhaustedUntilByModel?.[model];
      if (runtime === null) resets[model] = persisted ?? null;
      else if (runtime !== undefined && runtime > now) resets[model] = Math.max(runtime, persisted ?? runtime);
      else if (persisted !== undefined) resets[model] = persisted;
    }
    return { ...worker, exhaustedUntilByModel: resets };
  }
  enrolledAccountIds() { return this.options.workers.enrolledIds?.() ?? []; }
  enrolledAccountBinding(id: string) { return this.options.workers.enrolledBinding?.(id); }
  accountWorkerLocalStatus(id: string) { return this.options.workers.localStatus?.(id) ?? { starting: false, registry: "unknown" as const }; }
  latestModelChecks() { return [...this.modelChecks]; }
  recentAccountAssignments() { return [...this.assignments]; }
  previewRouting(revision: string, policy: unknown) {
    if (!this.options.routing.preview) throw new Error("Routing changes are unavailable.");
    return this.options.routing.preview(revision, policy);
  }
  applyRouting(revision: string, policy: RoutingPolicy) {
    if (!this.options.routing.save) throw new Error("Routing changes are unavailable.");
    const applied = this.options.routing.save(revision, policy);
    this.rotation.reconcile(applied.policy);
    // Policy is already committed. Readiness can retry a worker that fails to start.
    try { this.warmWorkers(applied.policy); } catch { /* leave asynchronous startup to readiness */ }
    return applied;
  }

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

  aggregateReady(): boolean {
    return !this.closing && this.options.routing.read().policy.accounts.some(account => account.enabled && this.options.workers.status(account.id).state === "ready");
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
    const states = new Map(permittedAccounts(policy, keyId, model).map(id => [id, this.accountStatus(id)]));
    return chooseAccount(policy, { keyId, model, pinnedAccountId, rotation: this.rotation }, states);
  }

  private recordAssignment(accountId: string) {
    this.assignments.unshift({ accountId, timestamp: new Date().toISOString() });
    if (this.assignments.length > 100) this.assignments.pop();
  }

  private configuredKey(keyId: string): ApplicationKey | undefined {
    const keys = this.applicationKeys();
    if (keyId === "legacy" && keys?.legacyConfigured) return { id: keyId, label: "Legacy API key" };
    const key = keys?.keys.find(key => key.id === keyId && !key.revokedAt);
    return key && { id: key.id, label: key.label };
  }

  private verifyHandoffRoute(application: ApplicationKey, input: HandoffInput) {
    if (this.closing || !input.context.trim() || input.context.length > HANDOFF_TEXT_LIMIT
      || !getAvailableModels().includes(input.model) || application.id !== input.keyId || !this.configuredKey(input.keyId)) {
      throw new HandoffError("Enter reviewed context and the active application key for the selected model.");
    }
    const { policy } = this.options.routing.read();
    const allowed = permittedAccounts(policy, input.keyId, input.model);
    if (input.source === input.destination || !allowed.includes(input.source) || !allowed.includes(input.destination)) {
      throw new HandoffError("Choose two distinct accounts granted for this application and model.");
    }
    if (input.sourceConversationId && this.options.affinity.accountForConversation?.(input.keyId, input.sourceConversationId) !== input.source) {
      throw new HandoffError("The original conversation ID does not belong to the selected account and application.");
    }
    if (!this.options.workers.sameTenant?.(input.source, input.destination)) {
      throw new HandoffError("Both accounts need current, verified membership in the same Microsoft tenant.");
    }
    const destination = this.choose(policy, input.keyId, input.model, input.destination);
    if (!("accountId" in destination)) throw new HandoffError(destination.reason);
  }

  previewHandoff(application: ApplicationKey, input: HandoffInput) {
    this.verifyHandoffRoute(application, input);
    return this.handoff.preview(input);
  }

  finishHandoff(application: ApplicationKey, input: HandoffInput, token: string) {
    const conversationId = this.handoff.validate(input, token);
    this.verifyHandoffRoute(application, input);
    const text = this.handoff.text(input.context, conversationId);
    const body = { model: input.model, messages: [{ role: "user" as const, content: text }] };
    this.options.affinity.reserve(makeAffinityInput(input.keyId, body, conversationId, true), input.destination, {
      reviewedModel: input.model, onCreated: () => this.recordAssignment(input.destination),
    });
    return { conversationId, model: input.model, destination: input.destination, headers: { "X-Conversation-Id": conversationId }, text };
  }

  async verifyModel(request: Request, input: ModelVerification, activity?: HttpActivity) {
    const { keyId, model } = input;
    const policy = this.options.routing.read().policy;
    const candidates = permittedAccounts(policy, keyId, model).filter(id => policy.accounts.some(account => account.id === id && account.enabled));
    const selected = input.accountId ? candidates.filter(id => id === input.accountId) : candidates;
    if (this.verifying || !this.configuredKey(keyId) || !getAvailableModels().includes(model) || !selected.length) {
      throw new Error("Choose an active application and a model with an enabled account. Wait for any verification already in progress.");
    }
    const presenting = this.authorize(request.headers);
    if (presenting instanceof Response) throw new Error("Connect with a proxy application key to verify a model.");
    const signal = AbortSignal.any([request.signal, this.admission.shutdown.signal, AbortSignal.timeout(120_000)]);
    const results: ModelCheck[] = [];
    this.verifying = true;
    try {
      let nextCheckAt = 0;
      for (const accountId of selected) {
        if (signal.aborted) return { results, stopped: true };
        if (nextCheckAt > Date.now()) {
          await delay(nextCheckAt - Date.now(), undefined, { signal }).catch(() => {});
          if (signal.aborted) return { results, stopped: true };
        }
        const result = await this.verifyOne(request, presenting, { keyId, model, accountId }, signal, activity);
        results.push(result);
        this.modelChecks.unshift(result);
        if (this.modelChecks.length > 100) this.modelChecks.pop();
        if (result.status === "throttled" || signal.aborted) return { results, stopped: true };
        if (result.status !== "unavailable") nextCheckAt = Date.now() + 15_000;
      }
      return { results, stopped: false };
    } finally {
      this.verifying = false;
    }
  }

  private async verifyOne(request: Request, presenting: ApplicationKey, input: Required<ModelVerification>, parentSignal: AbortSignal, activity?: HttpActivity): Promise<ModelCheck> {
    const { keyId, model, accountId } = input;
    const result = (status: ModelCheck["status"], message?: string): ModelCheck =>
      ({ ...input, status, timestamp: new Date().toISOString(), ...(message ? { message } : {}) });
    const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(40_000)]);
    const trace = activity?.begin("POST", "/v1/proxy/model-check", true);
    const terminal = Promise.withResolvers<void>();
    let httpStatus = 503;
    let release: (() => void) | undefined;
    let observed = false;
    const observe = (info: WorkerCompletion) => {
      if (observed) return;
      observed = true;
      this.recordWorkerCompletion(trace ?? undefined, accountId, model, info);
    };
    try {
      trace?.phase("queued");
      release = await this.admission.acquire(signal, keyId);
      const authorization = this.authorize(request.headers);
      const application = this.configuredKey(keyId);
      if (authorization instanceof Response || authorization.id !== presenting.id || !application || drainingResponse(request)) {
        httpStatus = 409;
        trace?.result(409);
        return result("unavailable", "The application or proxy is unavailable.");
      }
      trace?.applicationKey(application);
      trace?.admitted();
      trace?.chat(model, false);
      const choice = this.choose(this.options.routing.read().policy, keyId, model, accountId);
      if (!("accountId" in choice)) {
        httpStatus = choice.status;
        trace?.result(choice.status);
        return result("unavailable", choice.reason);
      }
      signal.throwIfAborted();
      trace?.accountDispatch?.(accountId, terminal.promise);
      const reply = await this.options.workers.run(accountId, {
        requestId: trace?.id ?? randomUUID(), keyId, assignmentId: randomUUID(), verification: true,
        body: { model, max_tokens: 64, messages: [{ role: "user", content: "Reply with the single word OK to confirm this account's model route is responding." }] },
      }, signal, observe);
      const data = await boundedBytes(new Response(reply.body), 64 * 1024, signal).catch(() => null);
      const info = await reply.completion;
      observe(info);
      if (info.status === 429 || reply.status === 429) {
        httpStatus = 429;
        return result("throttled", "Account or model allowance is limited. Verification stopped.");
      }
      if (signal.aborted || info.status === 499) {
        httpStatus = 499;
        return result("failed", "Verification expired or was cancelled.");
      }
      const text = data && reply.status < 300 && JSON.parse(data.toString("utf8")).choices?.[0]?.message?.content;
      if (info.status < 300 && info.model === model && info.upstreamAttempts === 1 && typeof text === "string" && text.trim()) {
        httpStatus = 200;
        return result("verified");
      }
      httpStatus = Math.max(502, reply.status, info.status);
      return result("failed", "The selected model did not return a usable reply in one attempt.");
    } catch {
      httpStatus = signal.aborted ? 499 : 503;
      return result("failed", signal.aborted ? "Verification expired or was cancelled." : "Verification could not finish.");
    } finally {
      trace?.(httpStatus);
      terminal.resolve();
      release?.();
    }
  }

  private recordWorkerCompletion(trace: RequestTrace | undefined, accountId: string, model: string, info: WorkerCompletion) {
    trace?.result(info.status);
    if (info.model !== model) return;
    const reset = workerQuotaReset(info);
    trace?.accountAttempts?.(model, info.upstreamAttempts, info.upstreamFailures);
    if (this.options.routing.path && (info.quota?.metering || typeof reset === "number")) {
      this.observations.record(gatewayObservationKey(accountId), model, model, info.quota?.metering, Date.now(), reset ?? undefined);
    }
    return reset;
  }

  async complete(request: Request, parsed: ClientAdapterRequest, authorization: ApplicationKey, trace?: RequestTrace, modelOmitted = false): Promise<Response> {
    const freshHeader = request.headers.get("x-m365-new-conversation");
    const headerId = request.headers.get("x-conversation-id");
    const sessionAffinity = request.headers.get("x-m365-session-affinity");
    const clientSessionId = sessionAffinity === null ? undefined : request.headers.get("x-session-id")?.toLowerCase();
    const { conversation_id: bodyId, ...body } = parsed.body;
    const explicitId = headerId ?? bodyId;
    if ((headerId !== null && (!headerId.trim() || headerId.length > 256 || /[\x00-\x1f\x7f]/.test(headerId)))
      || (bodyId !== undefined && (!bodyId.trim() || /[\x00-\x1f\x7f]/.test(bodyId)))
      || (headerId !== null && bodyId !== undefined && headerId !== bodyId)
      || (freshHeader !== null && (freshHeader !== "1" || !explicitId))) {
      return parsed.adapt(gatewayError(400, "Starting fresh requires X-M365-New-Conversation: 1 and a valid, unambiguous conversation ID."));
    }

    if (sessionAffinity !== null && (sessionAffinity !== "1" || explicitId || freshHeader !== null
      || (clientSessionId !== undefined && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(clientSessionId)))) {
      return parsed.adapt(gatewayError(400, "Session affinity requires a UUID in X-Session-Id and no explicit conversation ID."));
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
    const terminal = Promise.withResolvers<void>();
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

      const input = makeAffinityInput(keyId, body, explicitId, freshHeader === "1", clientSessionId);
      const match = this.options.affinity.lookup(input);
      if (match.kind === "ambiguous") return adaptError(conflict(match.kind));
      const legacy = match.kind === "unbound-continuation" ? legacyAccountFor(policy, keyId) : undefined;
      if (match.kind === "unbound-continuation" && !legacy) return adaptError(conflict(match.kind));
      this.warmWorkers(policy);
      const choice = this.choose(policy, keyId, model, match.kind === "pinned" ? match.assignment.accountId : legacy);
      if (!("accountId" in choice)) return adaptError(gatewayError(choice.status, choice.reason, choice.retryAfterSeconds ?? (choice.status === 503 ? 5 : undefined)));

      const assignment = this.options.affinity.reserve(input, choice.accountId, {
        allowUnboundContinuation: legacy !== undefined,
        onCreated: () => {
          this.recordAssignment(choice.accountId);
          if (match.kind === "new") this.rotation.recordAssignment(policy, keyId, model, choice.accountId);
        },
      });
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
      trace?.accountDispatch?.(assignment.accountId, terminal.promise);
      let observed = false, allowanceExhausted = false;
      let workerCompletion: WorkerCompletion | undefined;
      const observe = (info: WorkerCompletion) => {
        if (observed) return;
        observed = true;
        workerCompletion = info;
        const reset = this.recordWorkerCompletion(trace, assignment.accountId, model, info);
        allowanceExhausted = info.status === 429 && reset !== undefined;
      };
      const reply = await this.options.workers.run(assignment.accountId, {
        requestId: trace?.id ?? randomUUID(), keyId, assignmentId: assignment.id, body,
      }, signal, observe);
      workerBody = reply.body;
      const finished = reply.completion.then(info => {
        observe(info);
        if (workerCompletion?.model === model && workerCompletion.status < 300 && workerCompletion.assistantFingerprint && !signal.aborted) {
          this.options.affinity.acknowledge(assignment.id, assignment.requestFingerprint, workerCompletion.assistantFingerprint);
        }
      }).catch(() => { trace?.result(signal.aborted ? 499 : 503); }).finally(() => { terminal.resolve(); release(); });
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
      if (!completionOwnsRelease) { terminal.resolve(); release(); }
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
