import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["runtime.ts"],
  outDir: resolve(fileURLToPath(new URL(".", import.meta.url)), process.env.M365_BUILD_OUTPUT_DIR || ".output", "server"),
  clean: false,
  format: "esm",
  deps: { alwaysBundle: [/^@m365-copilot\//], neverBundle: [/^(?!@m365-copilot\/)[@a-z]/] },
});
