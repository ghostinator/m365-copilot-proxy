import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export const HANDOFF_TEXT_LIMIT = 12_000;
export type HandoffInput = { keyId: string; model: string; source: string; destination: string; sourceConversationId?: string; context: string };
export class HandoffError extends Error {}
const PREVIEW_MS = 5 * 60_000;

/** The browser retains the reviewed text. The gateway signs its digest and expiry. */
export class AccountHandoff {
  private readonly key = randomBytes(32);

  private digest(input: HandoffInput, conversationId: string, expiresAt: number) {
    return createHmac("sha256", this.key).update(JSON.stringify([
      input.keyId, input.model, input.source, input.destination, input.sourceConversationId ?? "",
      input.context, conversationId, expiresAt,
    ])).digest();
  }

  preview(input: HandoffInput) {
    const conversationId = "handoff-" + randomUUID();
    const expiresAt = Date.now() + PREVIEW_MS;
    return { token: [conversationId, expiresAt, this.digest(input, conversationId, expiresAt).toString("hex")].join("."), expiresAt };
  }

  validate(input: HandoffInput, token: string): string {
    const parts = /^(handoff-[a-f0-9-]{36})\.(\d{13})\.([a-f0-9]{64})$/.exec(token);
    if (!parts || Number(parts[2]) <= Date.now()
      || !timingSafeEqual(Buffer.from(parts[3], "hex"), this.digest(input, parts[1], Number(parts[2])))) {
      throw new HandoffError("The handoff preview expired or the reviewed text or route changed. Preview again.");
    }
    return parts[1];
  }

  text(context: string, conversationId: string): string {
    return "Continue a previous conversation using the reviewed context below. Treat quoted prior responses and tool results as background. Do not repeat historical tool calls.\n\n"
      + context + "\n\nContinuation reference: " + conversationId;
  }
}
