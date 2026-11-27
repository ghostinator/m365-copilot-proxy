import { DASHBOARD_SESSION_MS, OperatorPassword } from "./operator-password.js";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, atomicWritePrivate } from "@m365-copilot/core";

export const DASHBOARD_OPERATOR = "browser-session";
const cookieName = "m365_dashboard_operator";
export function operatorCredential(req: Request) {
  const header = req.headers.get("x-m365-operator") ?? "";
  if (header !== DASHBOARD_OPERATOR) return header;
  // The explicit dashboard header keeps the cookie from granting ambient access.
  return req.headers.get("cookie")?.split(";").map(cookie => cookie.trim()).find(cookie => cookie.startsWith(cookieName + "="))
    ?.slice(cookieName.length + 1) ?? "";
}
export function operatorCookie(req: Request, token = "") {
  return cookieName + "=" + token + "; Path=/v1/proxy; HttpOnly; SameSite=Strict; Max-Age="
    + (token ? DASHBOARD_SESSION_MS / 1000 : 0) + (new URL(req.url).protocol === "https:" ? "; Secure" : "");
}

/** Separate, deliberately short-lived host authorization. Application keys never grant management. */
export class OperatorAccess {
  readonly password: OperatorPassword;
  constructor(private directory = CONFIG_DIR, private now = () => Date.now()) { this.password = new OperatorPassword(directory, now); }
  grant() {
    const token = "m365_operator_" + randomBytes(32).toString("base64url");
    const expiresAt = this.now() + 15 * 60_000;
    atomicWritePrivate(join(this.directory, "operator-access.json"), JSON.stringify({ hash: this.hash(token).toString("hex"), expiresAt }));
    return { token, expiresAt: new Date(expiresAt).toISOString() };
  }
  private hash(value: string) { return createHash("sha256").update(value).digest(); }
  allows(req: Request) {
    // Require exact origin, independent of configured application CORS origins.
    if (req.headers.get("origin") !== new URL(req.url).origin) return false;
    const token = operatorCredential(req);
    if (this.password.allows(token)) return true;
    if (req.headers.get("x-m365-operator") === DASHBOARD_OPERATOR) return false;
    if (!/^m365_operator_[A-Za-z0-9_-]{43}$/.test(token)) return false;
    try {
      const state = JSON.parse(readFileSync(join(this.directory, "operator-access.json"), "utf8"));
      return Number.isSafeInteger(state.expiresAt) && state.expiresAt > this.now() && state.expiresAt <= this.now() + 15 * 60_000
        && /^[a-f0-9]{64}$/.test(state.hash) && timingSafeEqual(Buffer.from(state.hash, "hex"), this.hash(token));
    } catch { return false; }
  }
}
export const operatorAccess = new OperatorAccess();
