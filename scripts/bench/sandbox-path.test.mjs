import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxPath } from "./sandbox-path.mjs";

test("sandboxPath allows nested paths and rejects traversal, prefix siblings and symlinks", (t) => {
  const base = mkdtempSync(join(tmpdir(), "sbx-")), box = join(base, "box"), outside = join(base, "box-evil");
  mkdirSync(box); mkdirSync(outside);
  assert.equal(sandboxPath(box, "a/b.txt").endsWith("b.txt"), true);
  assert.throws(() => sandboxPath(box, "../box-evil/x"), /escapes/);
  assert.throws(() => sandboxPath(box, "../../etc/passwd"), /escapes/);
  try { symlinkSync(outside, join(box, "link"), "junction"); } catch { return t.skip("symlinks unavailable"); }
  assert.throws(() => sandboxPath(box, "link/secret"), /escapes/);
});
