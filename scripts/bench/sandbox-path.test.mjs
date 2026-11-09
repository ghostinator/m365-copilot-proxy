import { test, expect } from "vitest";
import { mkdtempSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxPath } from "./sandbox-path.mjs";

test("sandboxPath allows nested paths and rejects traversal, prefix siblings and symlinks", () => {
  const base = mkdtempSync(join(tmpdir(), "sbx-")), box = join(base, "box"), outside = join(base, "box-evil");
  mkdirSync(box); mkdirSync(outside);
  expect(sandboxPath(box, "a/b.txt").endsWith("b.txt")).toBe(true);
  expect(() => sandboxPath(box, "../box-evil/x")).toThrow(/escapes/);
  expect(() => sandboxPath(box, "../../etc/passwd")).toThrow(/escapes/);
  try { symlinkSync(outside, join(box, "link"), "junction"); } catch { return; }
  expect(() => sandboxPath(box, "link/secret")).toThrow(/escapes/);
});
