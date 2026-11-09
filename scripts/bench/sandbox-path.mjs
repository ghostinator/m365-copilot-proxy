import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";

/**
 * Resolve a model-supplied path inside `sandbox` for HOST-side file tools.
 * The model's `bash` runs in the container and can create symlinks in the bind mount,
 * so the real location of the deepest existing ancestor must still be inside the sandbox.
 */
export function sandboxPath(sandbox, p) {
  const root = realpathSync(sandbox);
  const full = resolve(root, p ?? "");
  let probe = full;
  while (!existsSync(probe)) probe = dirname(probe);
  const real = realpathSync(probe);
  if (real !== root && !real.startsWith(root + sep)) throw new Error("path escapes sandbox");
  if (full !== root && !full.startsWith(root + sep)) throw new Error("path escapes sandbox");
  return full;
}
