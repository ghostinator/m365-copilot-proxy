import { createContext, runInContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { clientConfigScript } from "./dashboard-client-config.js";

function editorFixture() {
  function element() {
    return {
      value: "", files: [] as Pick<File, "name" | "size" | "arrayBuffer">[], textContent: "",
      hidden: false, disabled: false, children: [] as unknown[], classList: { toggle: vi.fn() },
      events: new Map<string, () => void | Promise<void>>(),
      addEventListener(name: string, listener: () => void | Promise<void>) { this.events.set(name, listener); },
      replaceChildren(...contents: unknown[]) { this.children = contents; },
      click: vi.fn(), focus: vi.fn(),
    };
  }
  const elements = new Map<string, ReturnType<typeof element>>();
  function el(id: string) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id)!;
  }
  const createObjectURL = vi.fn((_blob: Blob) => "blob:fixture");
  const link = element();
  const fetch = vi.fn();
  const context = createContext({ el, TextEncoder, TextDecoder, Blob, fetch,
    document: { createElement: (name: string) => name === "a" ? link : element() },
    URL: { createObjectURL, revokeObjectURL: vi.fn() }, setTimeout: vi.fn(),
    window: { confirm: () => true },
  });
  runInContext(clientConfigScript, context);
  async function open(name: string, text: string) {
    el("client-config-file").files = [new File([text], name)];
    await el("client-config-file").events.get("change")!();
  }
  return { el, open, createObjectURL, link, fetch };
}

it("applies affinity to the chosen Pi provider and downloads the valid saved copy without a request", async () => {
  const { el, open, createObjectURL, link, fetch } = editorFixture();
  const original = { providers: {
    other: { api: "openai-completions", headers: { "X-Other": "keep" } },
    m365: { api: "openai-completions", apiKey: "fixture-secret", headers: { "x-m365-session-affinity": "0", "X-Other": "keep" },
      compat: { supportsUsageInStreaming: false }, models: [{ id: "auto", compat: { sendSessionAffinityHeaders: false } }] },
  } };
  await open("models.json", JSON.stringify(original));
  const textarea = el("client-config-text");
  el("client-config-affinity").events.get("click")!();
  expect(el("client-config-download").disabled).toBe(true);
  el("client-config-save").events.get("click")!();
  el("client-config-download").events.get("click")!();
  const blob = createObjectURL.mock.calls[0]?.[0] as Blob;
  const parsed = JSON.parse(await blob.text());
  expect(parsed.providers.other).toEqual(original.providers.other);
  expect(parsed.providers.m365).toMatchObject({ apiKey: "fixture-secret",
    headers: { "X-M365-Session-Affinity": "1", "X-Other": "keep" },
    compat: { supportsUsageInStreaming: false, sendSessionAffinityHeaders: true, sessionAffinityFormat: "openrouter" },
    models: [{ id: "auto", compat: { sendSessionAffinityHeaders: true } }],
  });
  expect(parsed.providers.m365.headers).not.toHaveProperty("x-m365-session-affinity");
  expect(link.click).toHaveBeenCalledOnce();
  textarea.value = "{ invalid";
  textarea.events.get("input")!();
  el("client-config-save").events.get("click")!();
  expect(el("client-config-status").textContent).toMatch(/Fix the JSON syntax/);
  expect(el("client-config-download").disabled).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps a manually edited non-JSON configuration in its original line ending format", async () => {
  const { el, open, createObjectURL } = editorFixture();
  await open("pueblo.toml", "enabled = false\r\n");
  expect(el("client-config-pi").hidden).toBe(true);
  const textarea = el("client-config-text");
  textarea.value = "enabled = true\n";
  textarea.events.get("input")!();
  el("client-config-save").events.get("click")!();
  el("client-config-download").events.get("click")!();
  const blob = createObjectURL.mock.calls[0]?.[0] as Blob;
  expect(await blob.text()).toBe("enabled = true\r\n");
});
