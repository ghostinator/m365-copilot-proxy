import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { UsageObservations } from "./usage-observations.js";

const accountA = "a".repeat(64), accountB = "b".repeat(64);
const at = Date.parse("2026-10-24T12:00:00Z");
const metering = { ClaudeOpusQueryDaily: 39, ClaudeOpusQuery75: 74 };

it("persists GPT Sol allowances reported in the final item across restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "m365-quota-sol-"));
  new UsageObservations(dir).record(accountA, "gpt-6.2-sol", "gpt-6.2-sol", {
    GPT61SolQueryDaily: 40, GPT61SolQueryWeekly: 75,
    GPT62SolQueryDaily: 39, GPT62SolQueryWeekly: 68,
  }, at);
  const observation = new UsageObservations(dir).snapshot(accountA, at);
  expect(observation.budgets["gpt-6.2-sol"]).toEqual({ at, daily: 39, weekly: 68 });
  expect(observation.budgets["gpt-6.1-sol"]).toEqual({ at, daily: 40, weekly: 75 });
});

it("keeps observed allowance increases across a UTC boundary and a process restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "m365-quota-increase-"));
  const before = Date.parse("2026-11-26T23:59:00Z"), after = before + 120_000;
  const store = new UsageObservations(dir);
  store.record(accountA, "gpt-6.2-sol", "gpt-6.2-sol", { GPT62SolQueryDaily: 3, GPT62SolQueryWeekly: 12 }, before);
  store.record(accountA, "gpt-6.1-sol", "gpt-6.1-sol", null, after);
  expect(store.snapshot(accountA, after).budgets["gpt-6.2-sol"]).toEqual({ at: before, weekly: 12 });
  const restarted = new UsageObservations(dir);
  restarted.record(accountA, "gpt-6.2-sol", "gpt-6.2-sol", { GPT62SolQueryDaily: 39, GPT62SolQueryWeekly: 11 }, after + 1);
  expect(new UsageObservations(dir).snapshot(accountA, after + 1).increases?.["gpt-6.2-sol"]).toEqual({
    daily: { from: 3, to: 39, fromAt: before, toAt: after + 1 },
  });
  expect(restarted.snapshot(accountB, after + 1).increases).toBeUndefined();
});

it("persists only allowlisted observations and keeps accounts isolated across restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "m365-quota-"));
  const store = new UsageObservations(dir);
  store.record(accountA, "claude-opus", "claude-opus-4.5", { ...metering, privatePrompt: 123 }, at);
  const restarted = new UsageObservations(dir);
  expect(restarted.snapshot(accountA, at).budgets.opus).toEqual({ at, daily: 39, weekly: 74 });
  expect(restarted.snapshot(accountA, at).route).toMatchObject({ requested: "claude-opus", served: "claude-opus-4.5", fallbackUsed: true });
  expect(restarted.snapshot(accountB, at)).toEqual({ budgets: {}, route: null });
  expect(restarted.snapshot(accountA, at).budgets.opus?.daily).toBe(39);
  expect(restarted.snapshot(null, at)).toEqual({ budgets: {}, route: null });
  expect(readFileSync(join(dir, `quota-observations-${accountA}.json`), "utf8")).not.toContain("privatePrompt");
});

it("does not present expired/future observations as balances and drops unsupported model text", () => {
  const dir = mkdtempSync(join(tmpdir(), "m365-quota-stale-"));
  const store = new UsageObservations(dir);
  store.record(accountA, "secret-in-model-id", "unknown", metering, at);
  expect(store.snapshot(accountA, at).route).toBeNull();
  expect(readFileSync(join(dir, `quota-observations-${accountA}.json`), "utf8")).not.toContain("secret-in-model-id");
  expect(store.snapshot(accountA, at + 6 * 60 * 60_000)).toEqual({ budgets: { opus: { at, daily: 39, weekly: 74 } }, route: null });
  expect(store.snapshot(accountA, at - 60_000)).toEqual({ budgets: {}, route: null });
  store.record(accountA, "claude-opus", "claude-opus", metering, Date.parse("2026-10-24T23:59:00Z"));
  // Sat 23:59 -> Sun 00:00: the daily count is gone, the weekly one lasts until Monday 00:00 UTC.
  const sat = Date.parse("2026-10-24T23:59:00Z"), route = { at: sat, requested: "claude-opus", served: "claude-opus", fallbackUsed: false };
  expect(store.snapshot(accountA, Date.parse("2026-10-25T00:00:00Z"))).toEqual({ budgets: { opus: { at: sat, weekly: 74 } }, route });
  expect(store.snapshot(accountA, Date.parse("2026-10-25T23:59:59Z")).budgets.opus?.weekly).toBe(74);
  expect(store.snapshot(accountA, Date.parse("2026-10-26T00:00:00Z"))).toEqual({ budgets: {}, route });
  expect(store.snapshot(accountA, sat + 8 * 24 * 60 * 60_000).route).toBeNull();
});

it("treats malformed files as unknown and never carries counts over from a different window", () => {
  const dir = mkdtempSync(join(tmpdir(), "m365-quota-corrupt-"));
  writeFileSync(join(dir, `quota-observations-${accountA}.json`), '{broken');
  const store = new UsageObservations(dir);
  expect(store.snapshot(accountA, at)).toEqual({ budgets: {}, route: null });
  store.record(accountA, "claude-opus", "claude-opus", metering, at);
  store.record(accountA, "claude-opus", "claude-opus", { ClaudeOpusQueryDaily: 38 }, at + 1000);
  expect(store.snapshot(accountA, at + 1000).budgets.opus).toEqual({ at: at + 1000, daily: 38 });
  expect(() => store.snapshot("../outside", at)).toThrow();
});
