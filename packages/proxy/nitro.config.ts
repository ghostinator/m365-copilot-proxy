// Nitro server config for the M365 Copilot proxy.
// Routes live under routes/, the startup auth lives in plugins/, CORS in middleware/.
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = fileURLToPath(new URL(".", import.meta.url));
const stage = process.env.M365_BUILD_OUTPUT_DIR;
const stagedOutputDir = stage && resolve(packageDir, stage);

function canonicalPath(path: string): string {
  if (existsSync(path)) return realpathSync.native(path);
  const parent = dirname(path);
  if (parent === path) throw new Error("M365_BUILD_OUTPUT_DIR is on an unavailable volume");
  return resolve(canonicalPath(parent), basename(path));
}

if (stagedOutputDir) {
  // Nitro recursively clears its output directory before building.
  const [live, staged] = [resolve(packageDir, ".output"), stagedOutputDir].map(canonicalPath).map((path) => {
    const prefix = path.endsWith(sep) ? path : path + sep;
    return process.platform === "win32" ? prefix.toLowerCase() : prefix;
  });
  if (live.startsWith(staged) || staged.startsWith(live)) {
    throw new Error("M365_BUILD_OUTPUT_DIR must be separate from packages/proxy/.output");
  }
}

export default defineNitroConfig({
  compatibilityDate: "2025-01-01",
  preset: "node-server",
  ...(stagedOutputDir && { output: { dir: stagedOutputDir } }),
  externals: {
    // pnpm2nix serves node_modules from the read-only Nix store. Nitro's
    // node-externals plugin copyFile's each external into
    // .output/server/node_modules/<pkg>/ preserving the source mode
    // (read-only), then overwrites its package.json with a stripped version —
    // which fails with EACCES on the read-only copy. chmod:true tells Nitro to
    // chmod each copy to 0o644 right after copyFile, so the rewrite succeeds.
    // No-op for a normal (writable) `pnpm build`.
    chmod: true,
  },
});
