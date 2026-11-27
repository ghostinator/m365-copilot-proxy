import { describe, expect, it } from "vitest";
import { ConversationRecorder } from "./conversation-recorder.js";
import { replayRecording } from "./replay-recording.js";

const tools = [{ type: "function", function: { name: "proxy_probe", parameters: {
  type: "object", properties: { token: { type: "string" } }, required: ["token"], additionalProperties: false,
} } }];

describe("offline parser replay", () => {
  it("runs the same parser on the captured reply and preserves tool schema property names", () => {
    const recorder = new ConversationRecorder();
    recorder.arm();
    const request = recorder.begin({ conversation: {}, requestId: "fixture", model: "gpt-6.2-sol", input: { tools, tool_choice: "required" } })!;
    request.parserInput("```proxy_probe\nfixture-token\n```");
    request.parserInput("This is a text reply.");
    recorder.stop();
    const result = replayRecording(recorder.exportData());
    expect(result.turns[0]).toMatchObject({ attempts: [
      { outcome: "tools", toolCalls: 1, declaredTools: ["proxy_probe"], issues: [] },
      { outcome: "text", requiredToolMissing: true },
    ] });
    expect(JSON.stringify(result)).not.toContain("fixture-token");
  });

  it("skips sensitive or oversized samples and accepts existing exports", () => {
    const recorder = new ConversationRecorder();
    recorder.arm();
    const conversation = {};
    recorder.begin({ conversation, requestId: "old", model: "gpt-6.2-sol", input: { tools } })!.fail(502);
    const current = recorder.begin({ conversation, requestId: "new", model: "gpt-6.2-sol", input: { tools } })!;
    current.parserInput("Bearer abc.def-secret");
    current.parserInput("x".repeat(8_000));
    recorder.stop();
    const capture = recorder.exportData();
    expect(JSON.stringify(capture)).not.toContain("abc.def-secret");
    expect(replayRecording(capture).turns).toEqual([
      expect.objectContaining({ outcome: "no-parser-input" }),
      expect.objectContaining({ attempts: [
        expect.objectContaining({ outcome: "unavailable", reason: "redacted" }),
        expect.objectContaining({ outcome: "unavailable", reason: "oversized" }),
      ] }),
    ]);
  });

  it("omits replay context that contains a credential-shaped argument default", () => {
    const recorder = new ConversationRecorder();
    recorder.arm();
    const credentialTool = [{ type: "function", function: { name: "probe", parameters: {
      type: "object", properties: { password: { type: "string", default: "private-schema-default" } },
    } } }];
    const request = recorder.begin({ conversation: {}, requestId: "private", model: "fixture", input: { tools: credentialTool } })!;
    request.parserInput("```probe\nexample\n```");
    recorder.stop();
    const capture = recorder.exportData();
    expect(JSON.stringify(capture)).not.toContain("private-schema-default");
    expect(replayRecording(capture).turns).toEqual([expect.objectContaining({ outcome: "context-unavailable", reason: "redacted" })]);
  });

  it("reports argument schema violations without returning argument values", () => {
    const recorder = new ConversationRecorder();
    recorder.arm();
    const request = recorder.begin({ conversation: {}, requestId: "fixture", model: "fixture", input: { tools } })!;
    request.parserInput('{"tool":"proxy_probe","arguments":{"token":["private test value"]}}');
    recorder.stop();
    const result = replayRecording(recorder.exportData());
    expect(result.turns[0]).toMatchObject({ attempts: [{ outcome: "tools", issues: [
      { path: "/tool_calls/0/function/arguments/token", reason: "must be string" },
    ] }] });
    expect(JSON.stringify(result)).not.toContain("private test value");
  });
});
