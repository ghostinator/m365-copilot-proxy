import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { PublicClientApplication } from "@azure/msal-node";
import { chromium } from "playwright";

it("ends enrollment when the operator closes the sign-in browser", async () => {
  const directory = mkdtempSync(join(tmpdir(), "m365-closed-enrollment-"));
  const window = new EventEmitter();
  const page = Object.assign(new EventEmitter(), {
    goto: async () => setImmediate(() => window.emit("close")),
    screenshot: async () => { throw new Error("The browser has closed."); },
  });
  const browser = Object.assign(window, {
    addInitScript: async () => {},
    pages: () => [page],
    close: async () => {},
  });
  vi.spyOn(chromium, "launchPersistentContext").mockResolvedValue(browser as never);
  vi.spyOn(PublicClientApplication.prototype, "getAuthCodeUrl").mockResolvedValue("https://example.invalid/sign-in");
  const redeem = vi.spyOn(PublicClientApplication.prototype, "acquireTokenByCode").mockRejectedValue(new Error("Unexpected redeem"));
  vi.stubEnv("M365_DATA_DIR", directory);
  vi.stubEnv("M365_CACHE_FILE", "");
  vi.stubEnv("M365_NO_INTERACTIVE", "");
  vi.stubEnv("M365_INTERACTIVE_TIMEOUT_MS", "200");
  vi.stubEnv("CHROMIUM_PATH", "offline-chromium");
  vi.resetModules();
  try {
    const { enrollAuthenticationAccount } = await import("./auth.js");
    await expect(enrollAuthenticationAccount(null, directory)).rejects.toThrow("The Microsoft sign-in window was closed.");
    expect(redeem).not.toHaveBeenCalled();
    expect(existsSync(join(directory, "msal-cache.json"))).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(directory, { recursive: true });
  }
});
