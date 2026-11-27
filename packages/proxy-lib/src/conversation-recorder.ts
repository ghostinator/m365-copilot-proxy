import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { atomicWritePrivate } from "@m365-copilot/core";
import { z } from "zod";
import { diagnosticText } from "./error-diagnostics.js";

const captureMs = 10 * 60 * 1000;
const retentionMs = 24 * 60 * 60 * 1000;
const maxTurns = 12;
const maxBytes = 1024 * 1024;
const fieldBytes = 32 * 1024;
const parserFieldBytes = 4 * 1024;
const maxParserInputs = 3;
const limits = { captureMs, retentionMs, maxTurns, maxBytes, fieldBytes } as const;
const redacted = "[redacted]";
const truncated = "[truncated]";
const secretField = /^(?:(?:x|m365)?apikey|(?:azure|openai|anthropic)apikey|(?:proxy)?authorization|auth|authentication|headers?|(?:set)?cookies?|credentials?|(?:access|refresh|id|bearer|auth|session)?tokens?|(?:client|mfa)?secret|(?:client)?password|privatekey)$/;

const parserSample = z.union([
  z.strictObject({ text: z.string().max(parserFieldBytes) }),
  z.strictObject({ omitted: z.enum(["redacted", "oversized", "invalid"]) }),
]);

const turnSchema = z.strictObject({
  requestId: z.string(),
  model: z.string(),
  input: z.json(),
  inputTruncated: z.boolean(),
  route: z.string().nullable(),
  status: z.number().int().nullable(),
  responseFormat: z.enum(["json", "sse", "text"]).nullable(),
  responseBody: z.string().nullable(),
  responseTruncated: z.boolean(),
  outcome: z.enum(["pending", "partial", "complete", "cancelled", "error"]),
  parser: z.strictObject({ context: parserSample, inputs: z.array(parserSample).max(maxParserInputs), more: z.boolean() }).optional(),
});
export const conversationRecordingSchema = z.strictObject({
  version: z.literal(1),
  limits: z.strictObject({
    captureMs: z.literal(captureMs),
    retentionMs: z.literal(retentionMs),
    maxTurns: z.literal(maxTurns),
    maxBytes: z.literal(maxBytes),
    fieldBytes: z.literal(fieldBytes),
  }),
  startedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  reason: z.enum(["stopped", "time-limit", "turn-limit", "interrupted"]).nullable(),
  turns: z.array(turnSchema).min(1).max(maxTurns),
});
type Turn = z.infer<typeof turnSchema>;
type Capture = z.infer<typeof conversationRecordingSchema>;
type State = "idle" | "armed" | "recording" | "complete";
type CaptureRequest = { conversation: object; requestId: string; model: string; input: unknown };
type ReadBody = { buffer: Buffer; bytes: number };

function readCapture(path: string): Capture | null {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > maxBytes) return null;
  const result = conversationRecordingSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
  return result.success ? result.data : null;
}

function cleanText(text: string, limit: number) {
  return diagnosticText(text.slice(0, limit * 2).replace(/\bdata:[^\s"'<>]+/gi, "[redacted data URL]"), limit);
}

function exactParserSample(text: string): z.infer<typeof parserSample> {
  if (text.length > parserFieldBytes || Buffer.byteLength(JSON.stringify(text)) > parserFieldBytes) return { omitted: "oversized" };
  return cleanText(text, parserFieldBytes) === text ? { text } : { omitted: "redacted" };
}

function parserContext(input: unknown): z.infer<typeof parserSample> {
  if (!input || typeof input !== "object") return { omitted: "invalid" };
  try {
    const { tools, tool_choice } = input as { tools?: unknown; tool_choice?: unknown };
    let sensitive = false;
    const text = JSON.stringify({ tools, tool_choice }, (key, value: unknown) => {
      if (!secretField.test(key.replace(/[\W_]/g, "").toLowerCase())) return value;
      // A schema can name a credential-shaped argument without providing its value.
      if (value && typeof value === "object" && !Array.isArray(value) &&
          Object.keys(value).every(field => field === "type" || field === "description" || field === "title")) return value;
      sensitive = true;
      return redacted;
    });
    return sensitive ? { omitted: "redacted" } : exactParserSample(text);
  } catch { return { omitted: "invalid" }; }
}

function cleanJson(value: unknown): { value: Turn["input"]; truncated: boolean } {
  let characters = fieldBytes;
  let nodes = 512;
  let clipped = false;
  function clean(value: unknown, depth = 0): Turn["input"] {
    if (characters <= 0 || --nodes <= 0 || depth > 16) {
      clipped = true;
      return truncated;
    }
    if (typeof value === "string") {
      clipped ||= value.length > characters;
      const safe = cleanText(value, characters);
      characters -= Math.min(value.length, characters);
      return safe;
    }
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "boolean") return value;
    if (!value || typeof value !== "object") return null;
    if (Array.isArray(value)) {
      const safe: Turn["input"][] = [];
      for (const item of value) {
        if (nodes <= 0 || characters <= 0) { clipped = true; break; }
        safe.push(clean(item, depth + 1));
      }
      return safe;
    }
    const safe: Record<string, Turn["input"]> = Object.create(null);
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      if (nodes <= 0 || characters <= 0) { clipped = true; break; }
      --nodes;
      const name = cleanText(key, Math.min(characters, 256));
      characters -= Math.min(key.length, characters);
      clipped ||= key.length > 256;
      safe[name] = secretField.test(key.slice(0, 256).replace(/[\W_]/g, "").toLowerCase())
        ? redacted : clean((value as Record<string, unknown>)[key], depth + 1);
    }
    return safe;
  }
  const safe = clean(value);
  return Buffer.byteLength(JSON.stringify(safe)) <= fieldBytes
    ? { value: safe, truncated: clipped } : { value: truncated, truncated: true };
}

function cleanJsonText(text: string) {
  try {
    const safe = cleanJson(JSON.parse(text));
    return { text: JSON.stringify(safe.value), truncated: safe.truncated };
  } catch {
    return { text: "[incomplete or invalid JSON omitted]", truncated: true };
  }
}

function cleanSse(text: string) {
  let clipped = false;
  const lines = text.split(/\r?\n/);
  // The proxy writes one JSON payload per SSE data line. Partial data lines can contain raw secrets.
  if (lines.pop()) clipped = true;
  const safe = lines.map(line => {
    const match = /^data: ?(.*)$/.exec(line);
    if (!match) return cleanText(line, fieldBytes) + "\n";
    if (match[1] === "[DONE]") return "data: [DONE]\n";
    const data = cleanJsonText(match[1]!);
    clipped ||= data.truncated;
    return "data: " + data.text + "\n";
  }).join("");
  return { text: safe, truncated: clipped };
}

function bodyPreview(body: ReadBody, turn: Turn) {
  if (!body.bytes) return;
  const text = body.buffer.toString("utf8", 0, body.bytes);
  const preview = turn.responseFormat === "sse" ? cleanSse(text)
    : turn.responseFormat === "json" ? cleanJsonText(text)
      : { text: cleanText(text, fieldBytes), truncated: false };
  // Count escaping overhead as well as UTF-8 so all turns fit the total export budget.
  const fits = Buffer.byteLength(JSON.stringify(preview.text)) <= fieldBytes;
  turn.responseBody = fits ? preview.text : truncated;
  turn.responseTruncated ||= !fits || preview.truncated;
}

export class ConversationRecorder {
  private readonly path: string | undefined;
  private capture: Capture | null = null;
  private armUntil: number | null = null;
  private filter: string | null = null;
  private conversation: object | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private retentionTimer: ReturnType<typeof setTimeout> | undefined;
  private save: ReturnType<typeof setImmediate> | undefined;
  private error: string | null = null;
  private readonly bodies = new Map<Turn, ReadBody>();

  constructor(directory?: string) {
    this.path = directory === undefined ? undefined : join(directory, "conversation-recording.json");
    if (!this.path) return;
    try {
      this.capture = readCapture(this.path);
      if (this.capture) {
        this.capture.reason ??= "interrupted";
        for (const turn of this.capture.turns) if (turn.outcome === "pending") turn.outcome = "partial";
        this.sweep();
        this.scheduleRetention();
      }
    } catch { /* A failed recovery must leave chat available. */ }
  }

  status() {
    this.sweep();
    const state: State = this.conversation ? "recording" : this.armUntil ? "armed" : this.capture ? "complete" : "idle";
    return {
      state,
      model: state === "armed" ? this.filter : this.capture?.turns[0]?.model ?? null,
      turns: state === "armed" ? 0 : this.capture?.turns.length ?? 0,
      expiresAt: this.armUntil === null ? null : new Date(this.armUntil).toISOString(),
      hasRecording: this.capture !== null,
      recordingStartedAt: this.capture?.startedAt ?? null,
      error: this.error,
    };
  }

  arm(model?: string) {
    this.sweep();
    if (this.armUntil !== null) throw new Error("A conversation recording is already active.");
    this.filter = model ?? null;
    this.armUntil = Date.now() + captureMs;
    this.timer = setTimeout(() => this.sweep(), captureMs);
    this.timer.unref();
    return this.status();
  }

  stop() {
    this.sweep();
    this.finishCapture("stopped");
    return this.status();
  }

  close() {
    this.stop();
    clearTimeout(this.retentionTimer);
    if (!this.save) return;
    clearImmediate(this.save);
    this.save = undefined;
    this.writeCapture();
  }

  exportData(): Capture | null {
    this.sweep();
    if (!this.capture) return null;
    const copy = structuredClone(this.capture);
    this.capture.turns.forEach((turn, index) => {
      const body = this.bodies.get(turn);
      if (body) bodyPreview(body, copy.turns[index]!);
    });
    return copy;
  }

  begin(request: CaptureRequest) {
    this.sweep();
    if (this.armUntil === null) return null;
    if (this.conversation === null) {
      if (this.filter !== null && request.model !== this.filter) return null;
      this.conversation = request.conversation;
      const now = Date.now();
      this.capture = {
        version: 1, limits, startedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + retentionMs).toISOString(), reason: null, turns: [],
      };
      this.scheduleRetention();
    }
    const capture = this.capture!;
    if (request.conversation !== this.conversation || capture.turns.length >= maxTurns) return null;
    let input: ReturnType<typeof cleanJson>;
    try { input = cleanJson(request.input); }
    catch { input = { value: "[input unavailable]", truncated: true }; }
    const turn: Turn = {
      requestId: cleanText(request.requestId, 128), model: cleanText(request.model, 128),
      input: input.value, inputTruncated: input.truncated, route: null, status: null, responseFormat: null,
      responseBody: null, responseTruncated: false, outcome: "pending",
    };
    capture.turns.push(turn);
    this.persist();

    const active = () => this.capture === capture && turn.outcome === "pending";
    const finish = (outcome: Turn["outcome"], route: string | null, status: number | null) => {
      this.sweep();
      if (!active()) return;
      turn.outcome = outcome;
      turn.route = route === null ? null : cleanText(route, 128);
      turn.status = status;
      this.flushBody(turn);
      if (capture.turns.length === maxTurns && capture.turns.every(turn => turn.outcome !== "pending")) {
        this.finishCapture("turn-limit");
      }
      this.persist();
    };
    return {
      fail: (status: number) => finish("error", null, status),
      parserInput: (text: string) => {
        this.sweep();
        if (!active()) return;
        const parser = turn.parser ??= { context: parserContext(request.input), inputs: [], more: false };
        if (parser.inputs.length < maxParserInputs) parser.inputs.push(exactParserSample(text));
        else parser.more = true;
        this.persist();
      },
      wrap: (response: Response, getRoute: () => string | null) => {
        this.sweep();
        if (!active()) return response;
        const finishResponse = (outcome: Turn["outcome"]) => {
          let route: string | null = null;
          try { route = getRoute(); } catch { /* Route metadata is optional. */ }
          finish(outcome, route, response.status);
        };
        if (!response.body) {
          finishResponse("complete");
          return response;
        }
        turn.status = response.status;
        const mime = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
        turn.responseFormat = mime === "text/event-stream" ? "sse"
          : mime === "application/json" || mime?.endsWith("+json") ? "json" : "text";
        const reader = response.body.getReader();
        this.bodies.set(turn, { buffer: Buffer.alloc(fieldBytes), bytes: 0 });
        const stream = new ReadableStream<Uint8Array>({
          pull: async controller => {
            let part: ReadableStreamReadResult<Uint8Array>;
            try { part = await reader.read(); }
            catch (error) {
              finishResponse("error");
              controller.error(error);
              return;
            }
            if (part.done) {
              finishResponse("complete");
              controller.close();
              return;
            }
            const body = this.bodies.get(turn);
            if (body) {
              const count = Math.min(part.value.byteLength, fieldBytes - body.bytes);
              if (count) body.buffer.set(part.value.subarray(0, count), body.bytes);
              body.bytes += count;
              turn.responseTruncated ||= count < part.value.byteLength;
            }
            controller.enqueue(part.value);
          },
          cancel: reason => {
            finishResponse("cancelled");
            return reader.cancel(reason);
          },
        }, { highWaterMark: 0 });
        return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
      },
    };
  }

  private flushBody(turn: Turn) {
    const body = this.bodies.get(turn);
    if (!body) return;
    this.bodies.delete(turn);
    bodyPreview(body, turn);
  }

  private finishCapture(reason: NonNullable<Capture["reason"]>) {
    if (this.conversation && this.capture) {
      this.capture.reason = reason;
      for (const turn of this.capture.turns) if (turn.outcome === "pending") {
        turn.outcome = "partial";
        this.flushBody(turn);
      }
      this.persist();
    }
    clearTimeout(this.timer);
    this.conversation = null;
    this.armUntil = null;
    this.filter = null;
  }

  private sweep() {
    const now = Date.now();
    if (this.armUntil !== null && now >= this.armUntil) this.finishCapture("time-limit");
    if (this.capture && now >= Date.parse(this.capture.expiresAt)) {
      this.capture = null;
      clearTimeout(this.retentionTimer);
      try {
        // A CLI or an older runtime may have read the previous capture. Only
        // expire the file if the capture currently stored there has expired.
        const saved = this.path ? readCapture(this.path) : null;
        if (this.path && saved && now >= Date.parse(saved.expiresAt)) rmSync(this.path, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.error = "Could not remove the expired conversation recording.";
      }
    }
  }

  private scheduleRetention() {
    clearTimeout(this.retentionTimer);
    if (!this.capture) return;
    const delay = Math.min(retentionMs, Date.parse(this.capture.expiresAt) - Date.now());
    this.retentionTimer = setTimeout(() => {
      this.sweep();
      this.scheduleRetention();
    }, delay);
    this.retentionTimer.unref();
  }

  private persist() {
    if (!this.path || this.save) return;
    this.save = setImmediate(() => {
      this.save = undefined;
      this.writeCapture();
    });
  }

  private writeCapture() {
    try {
      const capture = this.exportData();
      if (!this.path || !capture) return;
      const json = JSON.stringify(capture);
      if (Buffer.byteLength(json) > maxBytes) throw new RangeError("Conversation recording exceeds its byte limit");
      atomicWritePrivate(this.path, json);
      this.error = null;
    } catch { this.error = "Could not save the conversation recording."; }
  }
}
