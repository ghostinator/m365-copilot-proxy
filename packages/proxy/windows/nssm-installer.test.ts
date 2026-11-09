import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");

// The installer itself needs admin rights and mutates services, so these guard its security properties statically.
it("NSSM installer keeps SYSTEM-executed files out of user-writable locations and avoids personal defaults", () => {
  const installer = read("./Install-NssmService.ps1");
  expect(installer).not.toMatch(/C:\\Users\\[A-Za-z]/);
  expect(installer).toContain("/inheritance:r");
  // Watchdog task must point at the protected copy, not the checkout.
  expect(installer).toMatch(/-File `"\$watchdog`"/);
  expect(installer).not.toMatch(/Watchdog\.ps1`"/);
  // No broad kill by command-line regex.
  expect(installer).not.toMatch(/opencode-m365\|/);
  expect(installer).toContain("-ServiceCredential");
});

it("Watchdog does not restart a service that stopped for an authentication failure", () => {
  const watchdog = read("./Watchdog.ps1");
  expect(watchdog).toContain("needs-login");
  expect(watchdog.indexOf("needs-login")).toBeLessThan(watchdog.indexOf("Start-Service"));
});
