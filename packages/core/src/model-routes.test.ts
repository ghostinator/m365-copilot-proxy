import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const verifiedRoute = { id: "operator-chat", tone: "Gpt_5_5_Chat", scenario: "paid" };
let dataDir: string;

function writeCatalog(routes: unknown[]) {
  writeFileSync(join(dataDir, "model-routes.json"), JSON.stringify({ version: 1, routes }));
}

beforeEach(() => {
  vi.resetModules();
  dataDir = mkdtempSync(join(tmpdir(), "m365-model-routes-"));
  vi.stubEnv("M365_DATA_DIR", dataDir);
  vi.stubEnv("M365_SCENARIO", undefined);
  vi.stubEnv("M365_LICENSE_TYPE", undefined);
  vi.stubEnv("M365_FORCE_AGENT", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("operator model routes", () => {
  it("registers exact routes from the startup catalog and honors the explicit overrides", async () => {
    writeCatalog([
      verifiedRoute,
      { id: "operator-included", tone: "Claude_Opus", scenario: "included" },
      { id: "operator-exact", tone: "Fixture_New_Reasoning", scenario: "paid" },
    ]);
    const { getAvailableModels, getToneForModel, getScenarioForModel, requestUsesAgent } = await import("./copilot.js");
    expect(getAvailableModels()).toEqual(expect.arrayContaining(["gpt-5.5", "operator-chat", "operator-included"]));
    expect(getToneForModel("operator-chat")).toBe("Gpt_5_5_Chat");
    expect(getToneForModel("operator-exact")).toBe("Fixture_New_Reasoning");
    expect(getScenarioForModel("operator-chat")).toEqual({ scenario: "OfficeWebPaidCopilot", licenseType: "Premium" });
    expect(getScenarioForModel("operator-included")).toEqual({ scenario: "OfficeWebIncludedCopilot", licenseType: "Starter" });
    expect(requestUsesAgent("operator-chat", true)).toBe(false);
    expect(requestUsesAgent("gpt-5.5", true)).toBe(true);
    vi.stubEnv("M365_FORCE_AGENT", "1");
    vi.stubEnv("M365_SCENARIO", "operator-override");
    vi.stubEnv("M365_LICENSE_TYPE", "operator-license");
    expect(requestUsesAgent("operator-chat", true)).toBe(true);
    expect(requestUsesAgent("operator-chat", false)).toBe(false);
    expect(getScenarioForModel("operator-chat")).toEqual({ scenario: "operator-override", licenseType: "operator-license" });
  });

  it("keeps the startup snapshot when another copy of core initializes", async () => {
    writeFileSync(join(dataDir, "model-routes.json"), `\uFEFF${JSON.stringify({ version: 1, routes: [verifiedRoute] })}`);
    const first = await import("./copilot.js");
    expect(first.getAvailableModels()).toContain("operator-chat");
    writeCatalog([]);
    vi.resetModules();
    const second = await import("./copilot.js");
    expect(second.getAvailableModels()).toContain("operator-chat");
  });

  it("previews and atomically reloads a validated catalog across copies of core", async () => {
    writeCatalog([verifiedRoute, { ...verifiedRoute, id: "remove-me" }]);
    const first = await import("./copilot.js");
    vi.resetModules();
    const second = await import("./copilot.js");
    writeCatalog([{ ...verifiedRoute, scenario: "included" }, { ...verifiedRoute, id: "new-model" }]);
    const preview = first.modelRouteChanges();
    expect(preview).toMatchObject({ added: ["new-model"], changed: ["operator-chat"], removed: ["remove-me"] });
    expect(first.getAvailableModels()).toContain("remove-me");
    expect(second.getAvailableModels()).not.toContain("new-model");

    writeCatalog([verifiedRoute, { ...verifiedRoute, id: "another-model" }]);
    expect(() => first.modelRouteChanges(preview.revision)).toThrow(/preview/i);
    expect(second.getAvailableModels()).not.toContain("another-model");

    const next = first.modelRouteChanges();
    first.modelRouteChanges(next.revision);
    expect(second.getAvailableModels()).toContain("another-model");
    expect(second.getAvailableModels()).not.toContain("remove-me");

    writeCatalog([{ ...verifiedRoute, tone: "Gpt_Quick" }]);
    expect(() => first.modelRouteChanges()).toThrow(/model-routes.json/);
    rmSync(join(dataDir, "model-routes.json"));
    expect(() => first.modelRouteChanges()).toThrow(/missing/i);
    expect(second.getAvailableModels()).toContain("another-model");

    writeCatalog([]);
    first.modelRouteChanges(first.modelRouteChanges().revision);
    expect(second.getAvailableModels()).not.toContain("another-model");
    expect(second.getAvailableModels()).toContain("gpt-5.5");
  });

  it.each([
    { ...verifiedRoute, id: "gpt-5.5" },
    { ...verifiedRoute, id: "default" },
    { ...verifiedRoute, id: "constructor" },
    { ...verifiedRoute, id: "__proto__" },
    { ...verifiedRoute, id: "operator-other", tone: "Gpt_5_4_Quick" },
    { ...verifiedRoute, id: "operator-other", tone: "Gpt_Reasoning" },
    { ...verifiedRoute, id: "operator-other", scenario: "unknown" },
    { ...verifiedRoute, id: "operator-other", password: "internal-fixture-value" },
    verifiedRoute,
  ])("rejects the entire catalog containing $id ($tone, $scenario)", async invalidRoute => {
    writeCatalog([verifiedRoute, invalidRoute]);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const { getAvailableModels, getToneForModel } = await import("./copilot.js");
    expect(getAvailableModels()).not.toContain("operator-chat");
    expect(getToneForModel("gpt-5.5")).toBe("Gpt_5_5_Chat");
    const logs = stderr.mock.calls.map(([line]) => line).join("");
    expect(logs).toContain("model-routes.json");
    expect(logs).not.toContain("internal-fixture-value");
  });

  it.each([
    ["an unsupported version", JSON.stringify({ version: 2, routes: [verifiedRoute] })],
    ["more than 64 KiB", JSON.stringify({ version: 1, routes: [verifiedRoute] }).padEnd(64 * 1024 + 1, " ")],
    ["more than 100 routes", JSON.stringify({ version: 1, routes: Array.from({ length: 101 }, (_, i) => ({ ...verifiedRoute, id: `operator-${i}` })) })],
  ])("rejects a catalog with %s", async (_reason, contents) => {
    writeFileSync(join(dataDir, "model-routes.json"), contents);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const { getAvailableModels } = await import("./copilot.js");
    expect(getAvailableModels().some(id => id.startsWith("operator-"))).toBe(false);
    expect(stderr).toHaveBeenCalled();
  });
});
