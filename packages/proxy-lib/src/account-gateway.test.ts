import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { AccountGateway } from "./account-gateway.js";
import { AffinityStore } from "./account-affinity.js";
import { ApiKeyStore } from "./api-keys.js";
import { AccountRoutingStore, type RoutingPolicy, type WorkerAvailability } from "./account-routing-policy.js";
import { createApp } from "./index.js";
import { messageDigest } from "./session-pool.js";
import type { WorkerReply, WorkerRequest } from "./account-worker.js";

const MODEL = "gpt-5.5-think-deeper";
const assistant = { role: "assistant", content: "ok" } as const;
const deployments: Array<() => Promise<void>> = [];
afterEach(async () => { for (const dispose of deployments.splice(0)) await dispose(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "account-gateway-test-"));
  const keys = new ApiKeyStore(directory);
  const key = keys.create("Application");
  const routing = new AccountRoutingStore(directory, { getModelIds: () => [MODEL] });
  const policy: RoutingPolicy = {
    version: 1, defaultAccountOrder: "deny",
    accounts: ["a", "b"].map(id => ({ id, label: "Private " + id, identityRef: id.repeat(64), enabled: true })),
    keys: [{ keyId: key.id, models: [MODEL], accounts: ["a", "b"], defaultModel: MODEL }],
    models: [{ modelId: MODEL, accounts: ["a", "b"] }],
  };
  routing.save(routing.read().revision, policy);
  const states = new Map<string, WorkerAvailability>([["a", { state: "ready" }], ["b", { state: "ready" }]]);
  const run = vi.fn(async (_id: string, request: WorkerRequest, _signal?: AbortSignal): Promise<WorkerReply> => {
    const response = Response.json({ id: "chatcmpl-test", model: MODEL, choices: [{ message: assistant, finish_reason: "stop" }] });
    return {
      status: response.status, headers: response.headers, body: response.body!,
      completion: Promise.resolve({ status: 200, model: request.body.model!, upstreamAttempts: 1, upstreamFailures: 0, assistantFingerprint: messageDigest(assistant) }),
    };
  });
  const workers = { run, status: (id: string) => states.get(id)!, start: async (id: string) => states.get(id)!, close: vi.fn(async () => {}), sameTenant: vi.fn(() => true) };
  const affinity = new AffinityStore(directory);
  const gateway = new AccountGateway({ keys, routing, affinity, workers });
  const app = createApp({}, gateway);
  deployments.push(async () => { await app.close(); rmSync(directory, { force: true, recursive: true }); });
  function send(path: string, body?: object, headers: Record<string, string> = {}) {
    return app.fetch(new Request("http://localhost" + path, {
      method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: "Bearer " + key.token, "Content-Type": "application/json", ...headers },
    }));
  }
  const fetch: typeof globalThis.fetch = (input, init) => app.fetch(new Request(input, init));
  return { send, fetch, run, states, policy, routing, key, keys, workers, affinity, gateway };
}

const chat = "/v1/chat/completions";
const opener = { messages: [{ role: "user", content: "synthetic" }] };

const endpointCases = [
  [chat, opener, "chat.completion.chunk"],
  ["/v1/responses", { input: "synthetic" }, "response.completed"],
  ["/v1/messages", { ...opener, max_tokens: 200 }, "message_stop"],
] as const;

function streamReply(calls: { chunk: boolean; cancel: boolean }) {
  const finished = Promise.withResolvers<Awaited<WorkerReply["completion"]>>();
  const encoder = new TextEncoder();
  const chunk = (delta: object, finish_reason = null as string | null) =>
    "data: " + JSON.stringify({ id: "chatcmpl-test", model: MODEL, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
  const terminal = { status: 200, model: MODEL, upstreamAttempts: 1, upstreamFailures: 0, assistantFingerprint: messageDigest(assistant) };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(encoder.encode(chunk({ role: "assistant" })));
      if (calls.chunk) {
        controller.enqueue(encoder.encode(chunk({ content: assistant.content }) + chunk({}, "stop") + "data: [DONE]\n\n"));
        controller.close();
        finished.resolve(terminal);
      }
    },
    cancel() { calls.cancel = true; finished.resolve({ ...terminal, status: 499 }); },
  }, { highWaterMark: 0 });
  return { status: 200, headers: new Headers({ "Content-Type": "text/event-stream" }), body, completion: finished.promise };
}

describe("account gateway", () => {

  it("keeps a Pi session on its assigned account through transcript rewrites", async () => {
    const { send, run, routing, policy } = fixture();
    const pi = { "X-M365-Session-Affinity": "1", "X-Session-Id": "24c6e6a3-4fb0-4182-ab5d-1354d1a8f428" };
    const otherPi = { ...pi, "X-Session-Id": "0ec7697a-ec32-4ebc-854a-015a606f3366" };
    const request = { ...opener, model: MODEL };
    const followup = { role: "user", content: "followup" };
    const compacted = { model: MODEL, messages: [{ role: "user", content: "Pi summary" }, assistant, followup] };

    expect((await send(chat, request, pi)).status).toBe(200);
    const assignmentId = run.mock.calls[0][1].assignmentId;
    routing.save(routing.read().revision, {
      ...policy, keys: [{ ...policy.keys[0], accounts: ["b", "a"] }],
    });
    expect((await send(chat, compacted)).status).toBe(409);
    expect((await send(chat, compacted, otherPi)).status).toBe(409);
    expect((await send(chat, compacted, pi)).status).toBe(200);
    expect(run.mock.calls[1][0]).toBe("a");
    expect(run.mock.calls[1][1]).toMatchObject({ assignmentId, body: compacted });

    const other = { model: MODEL, messages: [{ role: "user", content: "second session" }] };
    expect((await send(chat, other, otherPi)).status).toBe(200);
    expect(run.mock.calls[2][0]).toBe("b");
    const otherHistory = { ...other, messages: [...other.messages, assistant, followup] };
    expect((await send(chat, otherHistory, pi)).status).toBe(409);
    expect(run).toHaveBeenCalledTimes(3);

    routing.save(routing.read().revision, {
      ...policy, models: [{ modelId: MODEL, accounts: ["b"] }],
    });
    const revoked = await send(chat, compacted, pi);
    expect(revoked.status).toBe(409);
    expect((await revoked.json()).error.message).toMatch(/assigned route is no longer permitted/);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("binds a Pi session to provable existing history during adoption", async () => {
    const { send, run } = fixture();
    const pi = { "X-M365-Session-Affinity": "1", "X-Session-Id": "24c6e6a3-4fb0-4182-ab5d-1354d1a8f428" };
    expect((await send(chat, opener)).status).toBe(200);
    const followup = { role: "user", content: "followup" };
    expect((await send(chat, { messages: [...opener.messages, assistant, followup] }, pi)).status).toBe(200);
    expect((await send(chat, { messages: [{ role: "user", content: "rewritten opener" }, assistant, followup] }, pi)).status).toBe(200);
    expect(new Set(run.mock.calls.map(([, request]) => request.assignmentId)).size).toBe(1);
  });
  it("verifies a selected account and stops an ordered sweep at a credit wall", async () => {
    const { gateway, run, key } = fixture();
    const req = new Request("http://localhost/v1/proxy/operator", { headers: { Authorization: "Bearer " + key.token } });
    const first = await gateway.verifyModel(req, { keyId: key.id, model: MODEL, accountId: "b" });
    expect(first.results).toMatchObject([{ accountId: "b", status: "verified" }]);
    expect(run.mock.calls[0]?.[1]).toMatchObject({ keyId: key.id, verification: true });
    run.mockClear();
    run.mockResolvedValueOnce({
      status: 429, headers: new Headers(), body: new Response("{}").body!,
      completion: Promise.resolve({ status: 429, model: MODEL, upstreamAttempts: 1, upstreamFailures: 1 }),
    });
    const sweep = await gateway.verifyModel(req, { keyId: key.id, model: MODEL });
    expect(sweep).toMatchObject({ results: [{ accountId: "a", status: "throttled" }], stopped: true });
    expect(run.mock.calls.map(call => call[0])).toEqual(["a"]);
  });

  it.each(endpointCases)("preserves the source and continues reviewed text through %s", async (path) => {
    const { gateway, send, run, key } = fixture();
    const sourceHeaders = { "X-Conversation-Id": "source", "X-M365-New-Conversation": "1" };
    expect((await send(chat, opener, sourceHeaders)).status).toBe(200);
    const application = { id: key.id, label: key.label };
    const input = { keyId: key.id, model: MODEL, source: "a", destination: "b", sourceConversationId: "source", context: "Reviewed synthetic context." };
    const preview = gateway.previewHandoff(application, input);
    expect(run).toHaveBeenCalledTimes(1);
    expect(() => gateway.finishHandoff(application, { ...input, context: "changed" }, preview.token)).toThrow();
    const continuation = gateway.finishHandoff(application, input, preview.token);
    expect(() => gateway.finishHandoff(application, input, preview.token)).toThrow();
    const headers = continuation.headers;
    const body = path === "/v1/responses"
      ? { model: MODEL, instructions: "Client system instructions", input: [{ role: "user", content: [{ type: "input_text", text: continuation.text }] }] }
      : path === "/v1/messages" ? { model: MODEL, max_tokens: 200, system: "Client system instructions", messages: [{ role: "user", content: [{ type: "text", text: continuation.text }] }] }
      : { model: MODEL, messages: [{ role: "user", content: continuation.text }] };
    expect((await send(path, body, headers)).status).toBe(200);
    expect((await send(chat, opener, { "X-Conversation-Id": "source" })).status).toBe(200);
    expect(run.mock.calls.map(call => call[0])).toEqual(["a", "b", "a"]);
    const submitted = run.mock.calls[1]?.[1].body.messages;
    expect(submitted?.some(message => message.role === "tool" || message.role === "assistant")).toBe(false);
    expect(submitted?.find(message => message.role === "user")?.content)
      .toEqual(path === chat ? continuation.text : [{ type: "text", text: continuation.text }]);
  });

  it("rejects a changed tenant or unavailable destination between handoff preview and reservation", () => {
    const { gateway, key, workers, states, run } = fixture();
    const application = { id: key.id, label: key.label };
    const input = { keyId: key.id, model: MODEL, source: "a", destination: "b", context: "Reviewed synthetic context." };
    const preview = gateway.previewHandoff(application, input);
    workers.sameTenant.mockReturnValue(false);
    expect(() => gateway.finishHandoff(application, input, preview.token)).toThrow(/tenant/i);
    workers.sameTenant.mockReturnValue(true);
    states.set("b", { state: "ready", exhaustedUntilByModel: { [MODEL]: null } });
    expect(() => gateway.finishHandoff(application, input, preview.token)).toThrow(/exhausted/i);
    expect(run).not.toHaveBeenCalled();
  });

  it("rotates new conversations and leaves explicit retries on their original account", async () => {
    const { gateway, routing, policy, send, run } = fixture();
    policy.keys[0].strategy = "rotate";
    gateway.applyRouting(routing.read().revision, policy);
    const headers = { "X-Conversation-Id": "first" };
    expect((await send(chat, opener, { ...headers, "X-M365-New-Conversation": "1" })).status).toBe(200);
    expect((await send(chat, opener, headers)).status).toBe(200);
    expect((await send(chat, { messages: [{ role: "user", content: "second" }] })).status).toBe(200);
    expect((await send(chat, { messages: [{ role: "user", content: "third" }] })).status).toBe(200);
    expect(run.mock.calls.map(call => call[0])).toEqual(["a", "a", "b", "a"]);
    expect(gateway.recentAccountAssignments().map(row => row.accountId)).toEqual(["a", "b", "a"]);
  });

  it("starts the newly enabled account after policy apply without waiting for a chat", () => {
    const { gateway, policy, routing, states, workers, run } = fixture();
    policy.accounts[1].enabled = false;
    routing.save(routing.read().revision, policy);
    states.set("b", {state:"unavailable"});
    const start = vi.spyOn(workers,"start");
    policy.accounts[1].enabled = true;
    gateway.applyRouting(routing.read().revision, policy);
    expect(start).toHaveBeenCalledExactlyOnceWith("b");
    expect(run).not.toHaveBeenCalled();
  });

  it.each(endpointCases)("adapts streams for %s", async (path, body, event) => {
    const { send, run } = fixture();
    run.mockResolvedValueOnce(streamReply({ chunk: true, cancel: false }));
    const response = await send(path, { ...body, stream: true });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain(event);
    expect(text).toContain("ok");
  });

  it.each([false, true])("keeps Responses text history on its account after a native round-trip (stream=%s)", async stream => {
    const { fetch, key, routing, policy, run } = fixture();
    const client = new OpenAI({ baseURL: "http://localhost/v1", apiKey: key.token, fetch, maxRetries: 0 });
    const user = { role: "user", content: "synthetic" } as const;
    const initial = { model: MODEL, input: [user], store: false };
    if (stream) run.mockResolvedValueOnce(streamReply({ chunk: true, cancel: false }));
    const reply = stream ? await client.responses.stream(initial).finalResponse() : await client.responses.create(initial);
    expect(reply.output_text).toBe(assistant.content);
    const [replyMessage] = reply.output;
    if (replyMessage?.type !== "message") throw new Error("Missing Responses output message");

    policy.keys[0].accounts = ["b", "a"];
    routing.save(routing.read().revision, policy);
    const followup = { role: "user", content: "continue" } as const;
    const continuation = await client.responses.create({ ...initial, input: [user, replyMessage, followup] });
    expect(continuation.output_text).toBe(assistant.content);
    expect(run.mock.calls.map(([account]) => account)).toEqual(["a", "a"]);
  });

  it.each([false, true])("keeps Messages text history on its account after a native round-trip (stream=%s)", async stream => {
    const { fetch, key, routing, policy, run } = fixture();
    const client = new Anthropic({ baseURL: "http://localhost", apiKey: key.token, fetch, maxRetries: 0 });
    const user = { role: "user", content: "synthetic" } as const;
    const initial = { model: MODEL, messages: [user], max_tokens: 100 };
    if (stream) run.mockResolvedValueOnce(streamReply({ chunk: true, cancel: false }));
    const reply = stream ? await client.messages.stream(initial).finalMessage() : await client.messages.create(initial);
    expect(reply.content).toEqual([{ type: "text", text: assistant.content }]);

    policy.keys[0].accounts = ["b", "a"];
    routing.save(routing.read().revision, policy);
    const followup = { role: "user", content: "continue" } as const;
    const continuation = await client.messages.create({ ...initial, messages: [user, { role: "assistant", content: reply.content }, followup] });
    expect(continuation.content).toEqual([{ type: "text", text: assistant.content }]);
    await expect(client.messages.create({
      ...initial, messages: [user, { role: "assistant", content: [{ type: "text", text: "forged reply" }] }, followup],
    })).rejects.toMatchObject({ status: 409 });
    expect(run.mock.calls.map(([account]) => account)).toEqual(["a", "a"]);
  });

  it.each(["responses", "messages"])("keeps a native %s tool round trip on the same account", async protocol => {
    const { send, routing, policy, run } = fixture();
    const call = { id: "call_fixture", type: "function" as const,
      function: { name: "lookup", arguments: JSON.stringify({ query: "local", limit: 2 }) } };
    const reply = { role: "assistant" as const, content: null, tool_calls: [call] };
    const workerResponse = Response.json({
      id: "chatcmpl-tool", model: MODEL, choices: [{ message: reply, finish_reason: "tool_calls" }],
    });
    run.mockResolvedValueOnce({
      status: 200, body: workerResponse.body!, headers: workerResponse.headers,
      completion: Promise.resolve({
        status: 200, model: MODEL, upstreamAttempts: 1, upstreamFailures: 0, assistantFingerprint: messageDigest(reply),
      }),
    });
    const user = { role: "user", content: "Look up the local record." };
    const schema = { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } } };
    const isResponses = protocol === "responses";
    const path = "/v1/" + protocol;
    const body = isResponses
      ? { input: [user], tools: [{ type: "function", name: "lookup", parameters: schema }] }
      : { messages: [user], max_tokens: 100, tools: [{ name: "lookup", input_schema: schema }] };
    const first = await send(path, body);
    expect(first.status).toBe(200);
    const output = await first.json();

    policy.keys[0].accounts = ["b", "a"];
    routing.save(routing.read().revision, policy);
    const second = await send(path, isResponses
      ? { ...body, input: [user, ...output.output, { type: "function_call_output", call_id: call.id, output: "found" }] }
      : { ...body, messages: [user, { role: "assistant", content: output.content },
        { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "found" }] }] });
    expect(second.status).toBe(200);
    await second.json();
    expect(run.mock.calls.map(([account]) => account)).toEqual(["a", "a"]);
  });

  it.each(endpointCases)("propagates stream cancellation for %s", async (path, body) => {
    const { send, run } = fixture();
    const calls = { chunk: false, cancel: false };
    run.mockResolvedValueOnce(streamReply(calls));
    const response = await send(path, { ...body, stream: true });
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(calls.cancel).toBe(true);
  });

  it.each(endpointCases)("enforces authentication, origin and model permission for %s", async (path, body) => {
    const { send, run } = fixture();
    const denied = await send(path, { ...body, model: "unlisted" });
    expect(denied.status).toBe(403);
    expect((await denied.json()).error.type).toBe("permission_error");
    const auth = await send(path, body, { Authorization: "" });
    expect(auth.status).toBe(401);
    expect((await auth.json()).error.type).toBe("authentication_error");
    expect((await send(path, body, { Origin: "https://foreign.example" })).status).toBe(403);
    expect((await send(path, body, { "X-M365-New-Conversation": "1" })).status).toBe(400);
    const conflict = await send(path, body, { "X-Conversation-Id": "unknown" });
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).error.type).toBe(path === "/v1/messages" ? "invalid_request_error" : "conversation_conflict");
    expect(run).not.toHaveBeenCalled();
  });

  it.each(endpointCases)("reports exhaustion separately from outage for %s", async (path, body) => {
    const { send, states, run } = fixture();
    for (const name of ["a", "b"]) states.set(name, { state: "ready", exhaustedUntilByModel: { [MODEL]: null } });
    const limited = await send(path, body);
    expect(limited.status).toBe(429);
    expect(limited.headers.has("Retry-After")).toBe(false);
    expect((await limited.json()).error.type).toBe("rate_limit_error");
    states.set("b", { state: "unavailable" });
    const unavailable = await send(path, body);
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("Retry-After")).toBe("5");
    expect((await unavailable.json()).error.type).toBe(path === "/v1/messages" ? "api_error" : "service_unavailable");
    expect(run).not.toHaveBeenCalled();
  });

  it("distinguishes worker throttling from a verified allowance wall", async () => {
    const { send, run, states } = fixture();
    const privateError = Response.json({ error: { message: "Private account identifier" } }, { status: 429, headers: { "Retry-After": "7" } });
    run.mockResolvedValueOnce({
      status: 429, headers: privateError.headers, body: privateError.body!,
      completion: Promise.resolve({ status: 429, model: MODEL, upstreamAttempts: 1, upstreamFailures: 1 }),
    });
    const throttle = await send(chat, opener);
    expect(throttle.status).toBe(429);
    expect(throttle.headers.get("Retry-After")).toBe("7");
    expect((await throttle.json()).error.message).not.toMatch(/allowance|private account/i);
    for (const id of ["a", "b"]) states.set(id, { state: "ready", exhaustedUntilByModel: { [MODEL]: null } });
    const allowance = await send(chat, { messages: [{ role: "user", content: "another conversion" }] });
    expect(allowance.status).toBe(429);
    expect((await allowance.json()).error.message).toMatch(/allowance/i);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("rechecks the current policy after a queued turn is admitted", async () => {
    const { send, run, routing, policy } = fixture();
    const calls = { chunk: false, cancel: false };
    run.mockResolvedValueOnce(streamReply(calls));
    const first = await send(chat, { ...opener, stream: true });
    const queued = send(chat, { messages: [{ role: "user", content: "Queued request" }] });
    policy.keys[0].models = "deny";
    delete policy.keys[0].defaultModel;
    routing.save(routing.read().revision, policy);
    await first.body!.cancel();
    expect((await queued).status).toBe(403);
    expect(run.mock.calls.map(([id]) => id)).toEqual(["a"]);
  });

  it("rechecks the stable key ID immediately after the affinity transaction", async () => {
    const { send, run, affinity, keys, key } = fixture();
    const reserve = affinity.reserve.bind(affinity);
    vi.spyOn(affinity, "reserve").mockImplementation((...args) => {
      const binding = reserve(...args);
      keys.revoke(key.id);
      return binding;
    });
    expect((await send(chat, opener)).status).toBe(401);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    [chat, opener],
    ["/v1/responses", { input: "synthetic" }],
    ["/v1/messages", { ...opener, max_tokens: 200 }],
  ])("dispatches authenticated %s once through the allowed worker", async (path, body) => {
    const { send, run } = fixture();
    const response = await send(path, { ...body, accountId: "b" }, { "X-M365-Account": "b" });
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).toContain("ok");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toBe("a");
    expect(Object.keys(run.mock.calls[0][1]).sort()).toEqual(["assignmentId", "body", "keyId", "requestId"]);
  });

  it("uses the Messages protocol for trailing-slash requests in the framework-free app", async () => {
    const { send, run } = fixture();
    const unauthorized = await send("/v1/messages/", opener, { Authorization: "" });
    expect(unauthorized.status).toBe(401);
    expect((await unauthorized.json()).type).toBe("error");
    const reply = await send("/v1/messages/?ignored=1", { ...opener, max_tokens: 100 });
    expect(reply.status).toBe(200);
    expect((await reply.json()).type).toBe("message");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("filters model listings without disclosing worker health and blocks legacy model checks", async () => {
    const { send, states, run } = fixture();
    states.set("a", { state: "sign-in-required" });
    states.set("b", { state: "unavailable" });
    expect((await (await send("/v1/models")).json()).data.map((m: { id: string }) => m.id)).toEqual([MODEL]);
    expect((await send("/v1/models", undefined, { Authorization: "" })).status).toBe(401);
    expect((await send("/v1/proxy/model-check", { model: MODEL })).status).toBe(403);
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects unknown IDs and keeps an exact retry on its original account", async () => {
    const { send, states, run } = fixture();
    const id = { "X-Conversation-Id": "unused" };
    expect((await send(chat, opener, id)).status).toBe(409);
    run.mockRejectedValueOnce(new Error("worker disconnected"));
    expect((await send(chat, opener, { ...id, "X-M365-New-Conversation": "1" })).status).toBe(503);
    states.set("a", { state: "unavailable" });
    expect((await send(chat, opener, id)).status).toBe(503);
    expect(run.mock.calls.map(([account]) => account)).toEqual(["a"]);
    const fresh = await send(chat, opener, { "X-Conversation-Id": "new", "X-M365-New-Conversation": "1" });
    expect(fresh.status).toBe(200);
    await fresh.text();
    expect(run.mock.calls.map(([account]) => account)).toEqual(["a", "b"]);
  });
});
