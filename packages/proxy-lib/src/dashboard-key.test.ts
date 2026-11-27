import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { dashboardKeyScript } from "./dashboard-key.js";

it("restores the application's saved key during the original 24-hour window", () => {
  let now = 1_000;
  const saved = new Map<string, string>();
  const browser = (action: string) => runInNewContext("let key='';\n" + dashboardKeyScript + "\n" + action, {
    Date: { now: () => now },
    localStorage: {
      getItem: (slot: string) => saved.get(slot),
      setItem: (slot: string, value: string) => saved.set(slot, value),
      removeItem: (slot: string) => saved.delete(slot),
    },
  });
  browser("storeDashboardKey('synthetic-application-key')");
  now += 86_399_999;
  expect(browser("restoreDashboardKey();key")).toBe("synthetic-application-key");
  now++;
  expect(browser("restoreDashboardKey();key")).toBe("");
  expect(saved.size).toBe(0);
});
