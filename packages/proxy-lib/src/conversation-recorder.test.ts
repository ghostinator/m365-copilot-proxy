import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ConversationRecorder } from "./conversation-recorder.js";

const folders: string[] = [];
function directory() {
  const path = mkdtempSync(join(tmpdir(), "m365-record-"));
  folders.push(path);
  return path;
}
afterEach(() => {
  vi.useRealTimers();
  for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true });
});

function request(conversation: object, model = "default", input: unknown = {}, requestId = "turn") {
  return { conversation, model, requestId, input };
}

it("captures only an explicitly armed conversation by identity and filters only its first turn", async () => {
  const recorder = new ConversationRecorder();
  const conversation = { key: "same-looking" };
  expect(recorder.begin(request(conversation))).toBeNull();
  expect(recorder.arm("wanted")).toMatchObject({ state: "armed", model: "wanted", turns: 0 });
  expect(() => recorder.arm("other")).toThrow("already active");
  expect(recorder.begin(request(conversation))).toBeNull();
  const first = recorder.begin(request(conversation, "wanted", {
    messages: ["prompt", { image_url: "data:image/png;base64,SensitiveImage" }], api_key: "secret value",
  }))!;
  expect(() => recorder.arm()).toThrow("already active");
  expect(recorder.begin(request({ ...conversation }, "wanted"))).toBeNull();
  const response = first.wrap(Response.json({ password: "another secret", text: "answer" }), () => "route");
  expect(await response.json()).toEqual({ password: "another secret", text: "answer" });
  recorder.begin(request(conversation, "switched"))!.fail(502);
  expect(recorder.stop()).toMatchObject({ state: "complete", turns: 2, model: "wanted", hasRecording: true });
  const data = recorder.exportData();
  expect(data).toMatchObject({
    version: 1,
    turns: [
      { model: "wanted", route: "route", status: 200, input: {
        messages: ["prompt", { image_url: "[redacted data URL]" }], api_key: "[redacted]",
      } },
      { model: "switched", status: 502 },
    ],
  });
  expect(JSON.stringify(data)).not.toMatch(/same-looking|secret value|another secret|SensitiveImage/);
});

it("preserves stream bytes and lets cancellation travel upstream without draining the body", async () => {
  const recorder = new ConversationRecorder();
  const first = new TextEncoder().encode('data: {"text":"é","authorization":"private value"}\n\n');
  const chunks = [first.slice(0, 16), first.slice(16)];
  const cancel = vi.fn();
  const source = new ReadableStream({
    pull(controller) { controller.enqueue(chunks.shift() ?? new Uint8Array([1])); },
    cancel,
  }, { highWaterMark: 0 });
  recorder.arm();
  const turn = recorder.begin(request({}))!;
  const response = turn.wrap(new Response(source, { headers: {
    "content-type": "text/event-stream",
    "x-private": "header-secret",
  } }), () => null);
  const reader = response.body!.getReader();
  expect(chunks).toHaveLength(2);
  const received = [...(await reader.read()).value!, ...(await reader.read()).value!];
  expect(received).toEqual([...first]);
  await reader.cancel("client stopped");
  expect(cancel).toHaveBeenCalledWith("client stopped");
  expect(response.headers.get("x-private")).toBe("header-secret");
  const stored = JSON.stringify(recorder.exportData());
  expect(stored).toContain("é");
  expect(stored).not.toMatch(/private value|header-secret/);
});

it("stops binding after the time or turn limit and bounds retained input and output", async () => {
  vi.useFakeTimers();
  const recorder = new ConversationRecorder();
  const conversation = {};
  const oversized = '\\\"'.repeat(600_000);
  recorder.arm();
  for (let i = 0; i < 12; i++) {
    const turn = recorder.begin(request(conversation, "model", oversized))!;
    await turn.wrap(new Response(oversized), () => null).text();
  }
  expect(recorder.begin(request(conversation))).toBeNull();
  expect(recorder.status()).toMatchObject({ state: "complete", turns: 12 });
  expect(Buffer.byteLength(JSON.stringify(recorder.exportData()))).toBeLessThanOrEqual(1024 * 1024);
  recorder.arm();
  vi.advanceTimersByTime(10 * 60 * 1000);
  expect(recorder.begin(request(conversation))).toBeNull();
});

it("persists partial captures, recovers on restart, and expires the file", async () => {
  vi.useFakeTimers();
  const path = directory();
  const recorder = new ConversationRecorder(path);
  recorder.arm();
  recorder.begin(request({}, "model", { prompt: "saved" }))!;
  await vi.advanceTimersByTimeAsync(1);
  const restored = new ConversationRecorder(path);
  expect(restored.status()).toMatchObject({ state: "complete", hasRecording: true });
  expect(restored.exportData()).toMatchObject({ turns: [{ input: { prompt: "saved" } }] });
  vi.advanceTimersByTime(24 * 60 * 60 * 1000);
  expect(existsSync(join(path, "conversation-recording.json"))).toBe(false);
  expect(new ConversationRecorder(path).exportData()).toBeNull();
});

it("flushes a stopped capture on close without changing its export across restart", async () => {
  const path = directory();
  const recorder = new ConversationRecorder(path);
  recorder.arm();
  const turn = recorder.begin(request({}))!;
  const response = turn.wrap(new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("partial reply")); },
  })), () => null);
  const reader = response.body!.getReader();
  await reader.read();
  recorder.close();
  const capture = recorder.exportData();
  expect(capture).toMatchObject({ reason: "stopped", turns: [{ responseBody: "partial reply", outcome: "partial" }] });
  expect(new ConversationRecorder(path).exportData()).toEqual(capture);
  await reader.cancel();
});

it("preserves a newer disk capture when an older reader reaches its retention limit", async () => {
  vi.useFakeTimers();
  const path = directory();
  const writer = new ConversationRecorder(path);
  writer.arm();
  writer.begin(request({}, "model", { prompt: "old" }));
  writer.stop();
  await vi.advanceTimersByTimeAsync(1);
  const reader = new ConversationRecorder(path);

  await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
  writer.arm();
  writer.begin(request({}, "model", { prompt: "new" }));
  writer.stop();
  await vi.advanceTimersByTimeAsync(1);
  await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000);

  expect(reader.exportData()).toBeNull();
  expect(new ConversationRecorder(path).exportData()).toMatchObject({ turns: [{ input: { prompt: "new" } }] });
});

it("preserves responses despite a persistence failure and reports a safe error", async () => {
  vi.useFakeTimers();
  const path = join(directory(), "blocked");
  writeFileSync(path, "");
  const recorder = new ConversationRecorder(path);
  recorder.arm();
  const turn = recorder.begin(request({}))!;
  expect(await turn.wrap(new Response("okay"), () => null).text()).toBe("okay");
  await vi.advanceTimersByTimeAsync(1);
  expect(recorder.status().error).toEqual(expect.any(String));
  expect(recorder.status().error).not.toContain(path);
  expect(recorder.exportData()).toBeTruthy();
});
