import { conversationRecordingSchema } from "./conversation-recorder.js";
import { parseReply } from "./handler.js";
import { ChatCompletionRequest } from "./schemas.js";
import { compileToolContracts, ToolContractError } from "./tool-validation.js";
import { diagnosticText } from "./error-diagnostics.js";

const contextSchema = ChatCompletionRequest.pick({ tools: true, tool_choice: true }).strict();

/** Inspect parser and schema results. A replay never dispatches the resulting calls. */
export function replayRecording(value: unknown) {
  const recording = conversationRecordingSchema.safeParse(value);
  if (!recording.success) throw new Error("Invalid conversation recording");
  return {
    version: 1,
    turns: recording.data.turns.map(({ requestId, model, parser }) => {
      const turn = { requestId: diagnosticText(requestId, 128), model: diagnosticText(model, 128) };
      if (!parser) return { ...turn, outcome: "no-parser-input" as const };
      if ("omitted" in parser.context) return { ...turn, outcome: "context-unavailable" as const, reason: parser.context.omitted };
      let raw: unknown;
      try { raw = JSON.parse(parser.context.text); }
      catch { return { ...turn, outcome: "context-unavailable" as const, reason: "invalid" as const }; }
      const context = contextSchema.safeParse(raw);
      if (!context.success) return { ...turn, outcome: "context-unavailable" as const, reason: "invalid" as const };
      const { tools, tool_choice: choice } = context.data;
      const names = new Set(tools?.map(tool => tool.function.name));
      let contracts;
      try { contracts = compileToolContracts(tools, choice); }
      catch (error) {
        if (!(error instanceof ToolContractError)) throw error;
        return { ...turn, outcome: "context-unavailable" as const, reason: "invalid" as const };
      }
      return {
        ...turn, outcome: "inspected" as const, additionalInputsOmitted: parser.more,
        attempts: parser.inputs.map((input) => {
          if ("omitted" in input) return { outcome: "unavailable" as const, reason: input.omitted };
          const { parsed } = parseReply(input.text, tools, false);
          const calls = parsed.toolCalls.filter(call => call.function.name !== "reply");
          return {
            outcome: calls.length ? "tools" as const : "text" as const,
            toolCalls: calls.length,
            declaredTools: calls.filter(call => names.has(call.function.name)).map(call => diagnosticText(call.function.name, 100)),
            requiredToolMissing: !calls.length && (choice === "required" || typeof choice === "object"),
            issues: contracts.validate(calls).slice(0, 20).map(issue => ({
              path: diagnosticText(issue.path, 150), reason: diagnosticText(issue.reason, 200),
            })),
          };
        }),
      };
    }),
  };
}
