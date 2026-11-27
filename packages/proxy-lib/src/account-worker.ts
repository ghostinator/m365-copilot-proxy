/// <reference lib="es2024.promise" />
import { fork, type ChildProcess, type ForkOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { atomicWritePrivate, getAvailableModels, getScenarioForModel, getToneForModel, meteredAllowance, meteredBudgetOf, requestUsesAgent, withLoginLock } from "@m365-copilot/core";
import type { z } from "zod/v4";
import { modelCapabilities } from "./http-policy.js";
import type { WorkerAvailability } from "./account-routing-policy.js";
import { ChatCompletionRequest } from "./schemas.js";

const VERSION = 1;
const CHUNK_BYTES = 64 * 1024;
const START_TIMEOUT = 45_000;
const CLOSE_TIMEOUT = 5_000;
const SAFE_HEADERS = new Set(["content-type", "cache-control", "retry-after"]);

export interface WorkerRequest {
  requestId: string;
  keyId: string;
  assignmentId: string;
  verification?: boolean;
  body: z.input<typeof ChatCompletionRequest>;
}

export interface WorkerCompletion {
  status: number;
  model: string;
  upstreamAttempts: number;
  upstreamFailures: number;
  assistantFingerprint?: string;
  quota?: { exhaustedUntil?: number | null; metering?: Record<string, number> };
}

/** Terminal quota evidence can survive a cancelled client response. */
export function workerQuotaReset(completion: WorkerCompletion): number | null | undefined {
  const reset = completion.quota?.exhaustedUntil;
  if (reset === null) return null;
  if (typeof reset === "number" && Number.isSafeInteger(reset) && reset > Date.now() && reset <= 8_640_000_000_000_000) return reset;
  return undefined;
}

export interface WorkerReply {
  status: number;
  headers: Headers;
  body: ReadableStream<Uint8Array>;
  completion: Promise<WorkerCompletion>;
}

export function accountModelFingerprint(): string {
  const routes = [...getAvailableModels()].sort().map(id => [
    id, getToneForModel(id), getScenarioForModel(id), requestUsesAgent(id, true), modelCapabilities(id),
  ]);
  return createHash("sha256").update(JSON.stringify(routes)).digest("hex");
}

function checkedDirectory(path: string, create: boolean): string {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const entry = lstatSync(path);
  if (!entry.isDirectory() || entry.isSymbolicLink() || realpathSync.native(path) !== path
    || (process.platform !== "win32" && (entry.mode & 0o077) !== 0)) {
    throw new Error("Invalid private account state directory");
  }
  return path;
}

export function accountDataRoot(dataDir: string, accountId: string, create = false): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(accountId) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(accountId)) {
    throw new Error("Invalid account ID");
  }
  const selected = resolve(dataDir);
  if (lstatSync(selected).isSymbolicLink()) throw new Error("Invalid private account state directory");
  const base = realpathSync.native(selected);
  const accounts = checkedDirectory(join(base, "accounts"), create);
  const root = checkedDirectory(join(accounts, accountId), create);
  for (const name of readdirSync(root)) {
    const entry = lstatSync(join(root, name));
    if (entry.isSymbolicLink() || (entry.isFile() && entry.nlink !== 1) || !(entry.isFile() || entry.isDirectory())) {
      throw new Error("Invalid private account state entry");
    }
  }
  return root;
}

export function readAccountBinding(root: string): string {
  const value = JSON.parse(readFileSync(join(root, "identity.json"), "utf8"));
  if (value?.version !== 1 || typeof value.accountKey !== "string" || !/^[0-9a-f]{64}$/.test(value.accountKey)) {
    throw new Error("Invalid Microsoft account binding");
  }
  return value.accountKey;
}

export function withAccountEnrollment<T>(directory: string, enroll: (profile: string) => Promise<T>): Promise<T> {
  if (lstatSync(directory).isSymbolicLink()) throw new Error("Invalid private account state directory");
  const root = checkedDirectory(realpathSync.native(directory), false);
  return withLoginLock(join(root, ".enrollment"), async () => {
    const profile = mkdtempSync(join(root, ".enrollment-profile-"));
    const created = lstatSync(profile);
    try {
      return await enroll(profile);
    } finally {
      const current = lstatSync(profile, { throwIfNoEntry: false });
      if (current?.isDirectory() && !current.isSymbolicLink() && current.dev === created.dev
        && current.ino === created.ino && realpathSync.native(profile) === profile) {
        rmSync(profile, { recursive: true, force: true });
      }
    }
  });
}

const PRIVATE_ENV = /^(?:M365_(?:DATA_DIR|BOUND_ACCOUNT_KEY|CACHE_FILE|SECRETS_FILE|BROWSER_PROFILE|LOG_FILE|FRAME_DIR|FRAMING_FILE|API_KEY(?:_.*)?|ENABLE_INTERACTIVE_APPROVAL|INTERACTIVE_TIMEOUT_MS|NO_INTERACTIVE|ALLOWED_.*|DASHBOARD_.*|ACCOUNT_GATEWAY|OPUS_FALLBACK_MODEL|SONNET_FALLBACK_MODEL|SUPERVISOR_PID)|NODE_OPTIONS)$/i;

export function accountProcessEnv(dataDir: string, accountKey?: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !PRIVATE_ENV.test(name)));
  env.M365_DATA_DIR = dataDir;
  if (accountKey !== undefined) {
    env.M365_BOUND_ACCOUNT_KEY = accountKey;
    env.M365_NO_INTERACTIVE = "1";
  }
  return env;
}

type Pending = {
  fail(error: Error): void;
  receive(frame: Frame): void;
};
type Worker = {
  availability: WorkerAvailability;
  registryMismatch?: boolean;
  tenantEvidence?: TenantEvidence & { binding: string };
  active?: Launch;
  attempts: number;
  retry?: ReturnType<typeof setTimeout>;
};
type TenantEvidence = { fingerprint: string; expiresAt: number };
type Launch = {
  child: ChildProcess;
  nonce: string;
  binding: string;
  fingerprint: string;
  ready: Promise<WorkerAvailability>;
  resolveReady(value: WorkerAvailability): void;
  pending: Map<string, Pending>;
  exited: Promise<void>;
  intentional: boolean;
  stale: boolean;
};
// IPC comes solely from the inherited process handle, and each frame must match its launch and request.
type Frame = { version: number; nonce: string; type: string; requestId?: string; [key: string]: any };

function safeHeaders(pairs: Iterable<[string, string]>): Headers {
  const headers = new Headers();
  for (const [name, value] of pairs) {
    if (SAFE_HEADERS.has(name.toLowerCase())) headers.set(name, value);
  }
  return headers;
}

function unavailable(): Error {
  return new Error("Account worker unavailable");
}

export class AccountWorkerClient {
  private readonly workers = new Map<string, Worker>();
  private closing?: Promise<void>;

  constructor(private readonly options: {
    dataDir: string;
    workerPath: string;
    accountBinding(id: string): string | undefined;
    modelFingerprint?: () => string;
    modelCatalog?: () => unknown;
  }) {}

  enrolledBinding(accountId: string): string | undefined {
    try { return readAccountBinding(accountDataRoot(this.options.dataDir, accountId)); }
    catch { return undefined; }
  }

  private matchesBinding(accountId: string, binding: string): boolean {
    try { return this.enrolledBinding(accountId) === binding && this.options.accountBinding(accountId) === binding; }
    catch { return false; }
  }

  enrolledIds(): string[] {
    try { return readdirSync(join(this.options.dataDir, "accounts")).filter(id => this.enrolledBinding(id)); }
    catch { return []; }
  }

  status(accountId: string): WorkerAvailability {
    if (this.closing) return { state: "unavailable" };
    const worker = this.workers.get(accountId);
    const launch = worker?.active;
    if (!worker || !launch || worker.availability.state !== "ready") {
      return structuredClone(worker?.availability ?? { state: "unavailable" });
    }
    if (!this.matchesBinding(accountId, launch.binding)) {
      worker.tenantEvidence = undefined;
      worker.availability = { state: "sign-in-required" };
      launch.intentional = true;
      launch.child.kill();
    }
    if (worker.availability.state === "ready" && (this.options.modelFingerprint ?? accountModelFingerprint)() !== launch.fingerprint) {
      worker.availability = { state: "unavailable" };
      worker.registryMismatch = true;
      launch.stale = true;
      if (!launch.pending.size) launch.child.kill();
    }
    return structuredClone(worker.availability);
  }

  localStatus(accountId: string): { starting: boolean; registry: "match" | "mismatch" | "unknown" } {
    const worker = this.workers.get(accountId);
    const launch = worker?.active;
    if (this.closing || !worker) return { starting: false, registry: "unknown" };
    return {
      starting: !!launch && !launch.stale && !launch.intentional && worker.availability.state === "unavailable",
      registry: worker.availability.state === "ready" ? "match" : worker.registryMismatch ? "mismatch" : "unknown",
    };
  }

  sameTenant(source: string, destination: string): boolean {
    if (this.closing) return false;
    const worker = this.workers.get(source);
    const from = worker?.tenantEvidence;
    if (!worker || !from) return false;
    // A chat outage can leave the original account's verified tenant membership current.
    if (worker.availability.state === "sign-in-required" || !this.matchesBinding(source, from.binding)) {
      worker.tenantEvidence = undefined;
      return false;
    }
    if (this.status(destination).state !== "ready") return false;
    const to = this.workers.get(destination)?.tenantEvidence;
    const now = Date.now();
    return !!to && from.expiresAt > now && to.expiresAt > now && from.fingerprint === to.fingerprint;
  }

  async start(accountId: string): Promise<WorkerAvailability> {
    if (this.closing) return { state: "unavailable" };
    let worker = this.workers.get(accountId);
    if (!worker) {
      worker = { availability: { state: "unavailable" }, attempts: 0 };
      this.workers.set(accountId, worker);
    }
    if (worker.retry || worker.availability.state === "sign-in-required") return this.status(accountId);
    if (worker.active) {
      if (worker.active.stale || worker.availability.state === "ready") return this.status(accountId);
      return worker.active.ready;
    }
    let directory: string;
    let binding: string;
    try {
      directory = accountDataRoot(this.options.dataDir, accountId);
      binding = readAccountBinding(directory);
      if (binding !== this.options.accountBinding(accountId)) throw unavailable();
    } catch {
      worker.tenantEvidence = undefined;
      return worker.availability = { state: "sign-in-required" };
    }
    if ([...this.workers.values()].some(other => other.active?.binding === binding)) {
      worker.tenantEvidence = undefined;
      return worker.availability = { state: "sign-in-required" };
    }
    const fingerprint = (this.options.modelFingerprint ?? accountModelFingerprint)();
    if (this.options.modelCatalog) {
      atomicWritePrivate(join(directory, "model-routes.json"), JSON.stringify(this.options.modelCatalog()) + "\n");
    }
    const forkOptions: ForkOptions & { windowsHide: boolean } = {
      serialization: "advanced", execArgv: [], windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: accountProcessEnv(directory, binding),
    };
    const child = fork(this.options.workerPath, [], forkOptions);
    const { promise: ready, resolve: resolveReady } = Promise.withResolvers<WorkerAvailability>();
    const { promise: exited, resolve: resolveExit } = Promise.withResolvers<void>();
    const launch: Launch = { child, nonce: randomUUID(), binding, fingerprint, ready, resolveReady, exited, pending: new Map(), intentional: false, stale: false };
    worker.active = launch;
    const runtime = worker;
    const startup = setTimeout(() => child.kill(), START_TIMEOUT);
    startup.unref();
    const error = unavailable();
    const failure = () => {
      clearTimeout(startup);
      resolveExit();
      if (runtime.active !== launch) return;
      runtime.active = undefined;
      for (const request of launch.pending.values()) request.fail(error);
      launch.pending.clear();
      if (runtime.availability.state !== "sign-in-required") runtime.availability = { state: "unavailable" };
      resolveReady(runtime.availability);
      if (this.closing || launch.intentional) return;
      const backoff = Math.min(30_000, 250 * 2 ** Math.min(runtime.attempts++, 7));
      runtime.retry = setTimeout(() => {
        runtime.retry = undefined;
        void this.start(accountId).catch(() => {});
      }, backoff);
      runtime.retry.unref();
    };
    child.once("close", failure);
    child.on("error", () => child.kill());
    child.on("message", (frame: Frame) => {
      if (runtime.active !== launch || frame?.version !== VERSION || frame.nonce !== launch.nonce) return;
      if (frame.type === "sign-in-required" || (frame.type === "ready" &&
        (frame.accountKey !== binding || !this.matchesBinding(accountId, binding)))) {
        runtime.tenantEvidence = undefined;
        runtime.availability = { state: "sign-in-required" };
        launch.intentional = true;
        resolveReady(runtime.availability);
        child.kill();
        return;
      }
      if (launch.intentional) return;
      if (frame.type === "ready" || (frame.type === "identity" && (runtime.availability.state === "ready" || launch.stale))) {
        const evidence = frame.tenantEvidence;
        runtime.tenantEvidence = frame.accountKey === binding && evidence
          && typeof evidence.fingerprint === "string" && /^[0-9a-f]{64}$/.test(evidence.fingerprint)
          && Number.isSafeInteger(evidence.expiresAt) && evidence.expiresAt <= 8_640_000_000_000_000
          ? { binding, fingerprint: evidence.fingerprint, expiresAt: evidence.expiresAt } : undefined;
      }
      if (frame.type === "ready" && runtime.availability.state !== "ready") {
        if (frame.modelFingerprint !== fingerprint) {
          runtime.registryMismatch = true;
          launch.stale = true;
          child.kill();
          return;
        }
        clearTimeout(startup);
        runtime.registryMismatch = false;
        runtime.availability = { state: "ready" };
        resolveReady(runtime.availability);
      } else if (frame.requestId) {
        launch.pending.get(frame.requestId)?.receive(frame);
      }
    });
    this.send(launch, { type: "init" });
    return ready;
  }

  private send(launch: Launch, message: { type: string; [key: string]: unknown }): void {
    try {
      launch.child.send({ ...message, version: VERSION, nonce: launch.nonce }, error => {
        if (error) launch.child.kill();
      });
    } catch { launch.child.kill(); }
  }

  async run(accountId: string, request: WorkerRequest, signal?: AbortSignal, onTerminal?: (info: WorkerCompletion) => void): Promise<WorkerReply> {
    signal?.throwIfAborted();
    if (this.closing) throw unavailable();
    const worker = this.workers.get(accountId);
    const launch = worker?.active;
    if (!worker || !launch || this.status(accountId).state !== "ready") throw unavailable();
    const { requestId, keyId, assignmentId, body } = request;
    if (!requestId || launch.pending.has(requestId)) throw new Error("Invalid or active worker request ID");
    const { promise: reply, resolve, reject } = Promise.withResolvers<WorkerReply>();
    const { promise: completion, resolve: finish, reject: failCompletion } = Promise.withResolvers<WorkerCompletion>();
    void completion.catch(() => {});
    let controller: ReadableStreamDefaultController<Uint8Array>;
    let acknowledged = 0;
    let sequence = 0;
    let sentHeaders = false;
    let cancelled = false;
    let streamFailed = false;
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;

    const clean = () => {
      clearTimeout(cancelTimer);
      launch.pending.delete(requestId);
      signal?.removeEventListener("abort", cancel);
    };
    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      const reason = signal?.reason ?? new DOMException("Worker request cancelled", "AbortError");
      controller.error(reason);
      this.send(launch, { type: "cancel", requestId });
      cancelTimer = setTimeout(() => launch.child.kill(), CLOSE_TIMEOUT);
      cancelTimer.unref();
    };
    const stream = new ReadableStream<Uint8Array>({
      start(value) { controller = value; },
      pull: () => {
        if (sequence <= acknowledged || cancelled) return;
        acknowledged = sequence;
        this.send(launch, { type: "ack", requestId, sequence: sequence - 1 });
      },
      cancel() { cancel(); return completion.then(() => {}, () => {}); },
    }, { highWaterMark: 0 });

    launch.pending.set(requestId, {
      fail(error) {
        clean();
        reject(error);
        controller.error(error);
        failCompletion(error);
      },
      receive: frame => {
        if (frame.type === "done") {
          const result = frame.completion as WorkerCompletion;
          if (!result || !Number.isInteger(result.status) || typeof result.model !== "string"
            || !Number.isSafeInteger(result.upstreamAttempts) || result.upstreamAttempts < 0 ||
            !Number.isSafeInteger(result.upstreamFailures) || result.upstreamFailures < 0 || result.upstreamFailures > result.upstreamAttempts) {
            launch.child.kill();
            return;
          }
          clean();
          if (result.model === body.model) {
            const budget = meteredBudgetOf(result.model);
            const allowance = budget ? meteredAllowance(result.quota?.metering, budget) : null;
            let reset = workerQuotaReset(result);
            if (reset === undefined && (allowance?.daily === 0 || allowance?.weekly === 0)) {
              const now = new Date();
              // Recheck at UTC rollover when the worker has no authoritative reset.
              reset = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
            }
            if (reset !== undefined) {
              const models = budget ? getAvailableModels().filter(model => meteredBudgetOf(model) === budget) : [result.model];
              worker.availability.exhaustedUntilByModel = {
                ...worker.availability.exhaustedUntilByModel, ...Object.fromEntries(models.map(model => [model, reset])),
              };
            }
          }
          if (!sentHeaders) reject(cancelled ? signal?.reason ?? new DOMException("Worker request cancelled", "AbortError") : unavailable());
          if (!cancelled && !streamFailed) controller.close();
          onTerminal?.(result);
          finish(result);
          if (launch.stale && !launch.pending.size && !this.closing) launch.child.kill();
        } else if (frame.type === "error" && !cancelled) {
          streamFailed = true;
          controller.error(unavailable());
        } else if (!cancelled && frame.type === "headers" && !sentHeaders) {
          if (!Number.isInteger(frame.status) || frame.status < 200 || frame.status > 599 || !Array.isArray(frame.headers)) {
            launch.child.kill();
            return;
          }
          try { resolve({ status: frame.status, headers: safeHeaders(frame.headers), body: stream, completion }); }
          catch { launch.child.kill(); return; }
          sentHeaders = true;
        } else if (!cancelled && frame.type === "chunk") {
          if (!sentHeaders || (frame.sequence !== sequence || sequence !== acknowledged) || !(frame.bytes instanceof Uint8Array) || frame.bytes.length > CHUNK_BYTES) {
            launch.child.kill();
            return;
          }
          // The child may send its initial (single) chunk before the first pull.
          // Enqueue at most that one chunk and defer its ACK to the next read if needed.
          controller.enqueue(frame.bytes);
          sequence++;
        }
      },
    });
    signal?.addEventListener("abort", cancel, { once: true });
    this.send(launch, { type: "run", requestId, keyId, assignmentId, body,
      ...(request.verification === true ? { verification: true } : {}),
    });
    return reply;
  }

  close(): Promise<void> {
    return this.closing ??= Promise.all([...this.workers.values()].map(async worker => {
      clearTimeout(worker.retry);
      const launch = worker.active;
      if (!launch) return;
      launch.intentional = true;
      this.send(launch, { type: "close" });
      const timeout = setTimeout(() => launch.child.kill(), CLOSE_TIMEOUT);
      timeout.unref();
      try { await launch.exited; } finally { clearTimeout(timeout); }
    })).then(() => {});
  }
}


export interface WorkerTrace {
  upstream(model: string): void;
  upstreamFailed(): void;
  result(status: number): void;
  assistant(fingerprint: string): void;
  metering(value: Record<string, number> | null | undefined): void;
  exhaustion(resetsAt: number): void;
  released(): void;
}

export function runAccountWorker(deps: {
  authenticate(): Promise<unknown>;
  accountKey(): string | null;
  tenantEvidence?(): TenantEvidence | null;
  authRequired(error?: unknown): boolean;
  modelFingerprint(): string;
  handle(body: z.output<typeof ChatCompletionRequest>, request: Pick<WorkerRequest, "keyId" | "assignmentId" | "verification">, signal: AbortSignal, trace: WorkerTrace): Promise<Response>;
  close(): void;
}): void {
  if (!process.connected || !process.send || !process.env.M365_BOUND_ACCOUNT_KEY) throw new Error("Account worker requires private IPC");
  const binding = process.env.M365_BOUND_ACCOUNT_KEY;
  let nonce: string | undefined;
  let modelFingerprint: string | undefined;
  let reportedTenant: TenantEvidence | null | undefined;
  let ready = false;
  let closing = false;
  const requests = new Map<string, { cancellation: AbortController; acknowledged?: (sequence: number) => void }>();
  const send = (message: object) => {
    if (!process.connected) return;
    process.send!({ ...message, version: VERSION, nonce }, error => { if (error) close(); });
  };
  const close = () => {
    if (!closing) {
      closing = true;
      for (const request of requests.values()) request.cancellation.abort();
      deps.close();
    }
    if (process.connected && requests.size === 0) process.disconnect();
  };

  async function dispatch(frame: Frame, requestId: string): Promise<void> {
    const cancellation = new AbortController();
    const { signal } = cancellation;
    const request: { cancellation: AbortController; acknowledged?: (sequence: number) => void } = { cancellation };
    requests.set(requestId, request);
    const completion: WorkerCompletion = { status: 500, model: "", upstreamAttempts: 0, upstreamFailures: 0 };
    const released = Promise.withResolvers<void>();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let invokedHandler = false;
    let sentHeaders = false;
    let traceStatus: number | undefined;
    const cancelRead = () => { void reader?.cancel().catch(() => {}); };

    try {
      const parsed = ChatCompletionRequest.safeParse(frame.body);
      let response: Response;
      if (deps.modelFingerprint() !== modelFingerprint) {
        response = Response.json({ error: { message: "Account model registry changed", type: "upstream_error" } }, { status: 503 });
      } else if (!parsed.success || !getAvailableModels().includes(parsed.data.model)) {
        response = Response.json({ error: { message: "Invalid account worker request", type: "invalid_request_error" } }, { status: 400 });
      } else if (deps.accountKey() !== binding) {
        response = Response.json({ error: { message: "Account sign-in required", type: "upstream_error" } }, { status: 503 });
      } else {
        completion.model = parsed.data.model;
        invokedHandler = true;
        response = await deps.handle(parsed.data, {
          keyId: frame.keyId, assignmentId: frame.assignmentId,
          ...(frame.verification === true ? { verification: true } : {}),
        }, signal, {
          upstream(model) { completion.model = model; completion.upstreamAttempts++; },
          upstreamFailed() { completion.upstreamFailures++; },
          result(status) { traceStatus = status; },
          assistant(fingerprint) { completion.assistantFingerprint = fingerprint; },
          metering(value) { if (value) completion.quota = { ...completion.quota, metering: value }; },
          exhaustion(exhaustedUntil) { completion.quota = { ...completion.quota, exhaustedUntil }; },
          released() { released.resolve(); },
        }).catch(error => {
          released.resolve();
          throw error;
        });
      }
      completion.status = response.status;
      reader = response.body?.getReader();
      signal.throwIfAborted();
      signal.addEventListener("abort", cancelRead, { once: true });
      send({ type: "headers", requestId, status: response.status, headers: [...safeHeaders(response.headers)] });
      sentHeaders = true;
      if (reader) {
        let sequence = 0;
        for (;;) {
          const chunk = await reader.read();
          signal.throwIfAborted();
          if (chunk.done) break;
          for (let offset = 0; offset < chunk.value.length; offset += CHUNK_BYTES) {
            const bytes = Buffer.from(chunk.value.subarray(offset, offset + CHUNK_BYTES));
            const acknowledgement = Promise.withResolvers<void>();
            const accept = sequence++;
            const abort = () => acknowledgement.reject(signal.reason);
            signal.throwIfAborted();
            signal.addEventListener("abort", abort, { once: true });
            request.acknowledged = received => { if (received === accept) acknowledgement.resolve(); };
            send({ type: "chunk", requestId, sequence: accept, bytes });
            try { await acknowledgement.promise; }
            finally { signal.removeEventListener("abort", abort); request.acknowledged = undefined; }
          }
        }
      }
    } catch {
      completion.status = signal.aborted ? 499 : 502;
      await reader?.cancel().catch(() => {});
      if (!signal.aborted) {
        if (!sentHeaders) send({ type: "headers", requestId, status: 502, headers: [] });
        else send({ type: "error", requestId });
      }
    } finally {
      signal.removeEventListener("abort", cancelRead);
      reader?.releaseLock();
      if (invokedHandler) await released.promise;
      if (signal.aborted) {
        completion.status = 499;
        delete completion.assistantFingerprint;
      } else if (traceStatus !== undefined) completion.status = traceStatus;
      requests.delete(requestId);
      const accountKey = deps.accountKey();
      const tenantEvidence = accountKey === binding ? deps.tenantEvidence?.() : null;
      if (tenantEvidence?.fingerprint !== reportedTenant?.fingerprint || tenantEvidence?.expiresAt !== reportedTenant?.expiresAt) {
        reportedTenant = tenantEvidence;
        send({ type: "identity", accountKey, tenantEvidence });
      }
      send({ type: "done", requestId, completion });
      if (deps.authRequired() && deps.accountKey() !== binding) send({ type: "sign-in-required" });
      if (closing) close();
    }
  }

  process.on("disconnect", close);
  process.on("message", async (frame: Frame) => {
    if (frame?.version !== VERSION || typeof frame.nonce !== "string" || closing) return;
    if (nonce === undefined && frame.type === "init") {
      nonce = frame.nonce;
      try { await deps.authenticate(); }
      catch (error) {
        if (deps.authRequired(error)) send({ type: "sign-in-required" });
        else close();
        return;
      }
      if (deps.accountKey() !== binding) { send({ type: "sign-in-required" }); return; }
      if (closing) return;
      modelFingerprint = deps.modelFingerprint();
      ready = true;
      reportedTenant = deps.tenantEvidence?.();
      send({ type: "ready", accountKey: binding, modelFingerprint, tenantEvidence: reportedTenant });
      return;
    }
    if (nonce !== frame.nonce) return;
    if (frame.type === "close") { close(); return; }
    if (!ready || !frame.requestId) return;
    if (frame.type === "run" && !requests.has(frame.requestId) && typeof frame.keyId === "string" && typeof frame.assignmentId === "string") {
      void dispatch(frame, frame.requestId).catch(close);
    } else if (frame.type === "ack") {
      requests.get(frame.requestId)?.acknowledged?.(frame.sequence);
    } else if (frame.type === "cancel") {
      requests.get(frame.requestId)?.cancellation.abort();
    }
  });
}
