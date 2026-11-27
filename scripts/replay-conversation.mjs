import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const [file] = process.argv.slice(2);
if (process.argv.length !== 3 || !file) {
  console.error("Usage: node scripts/replay-conversation.mjs <recording.json>");
  process.exitCode = 2;
} else {
  const tempDir = resolve(tmpdir());
  const maxExportBytes = 2 * 1024 * 1024;
  let scratch;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > maxExportBytes) throw new Error("Invalid recording file");
    const data = readFileSync(file);
    if (data.byteLength > maxExportBytes) throw new Error("Invalid recording file");
    const recording = JSON.parse(data.toString("utf8"));
    // Core diagnostics can log locally. Keep replay diagnostics away from the running proxy's state.
    scratch = mkdtempSync(join(tempDir, "m365-replay-"));
    process.env.M365_DATA_DIR = scratch;
    process.env.M365_LOG_FILE = "debug.log";
    for (const key of ["M365_DEBUG", "M365_TRACE", "M365_LOG_STDOUT"]) delete process.env[key];
    const { replayRecording } = await import("../packages/proxy-lib/dist/index.mjs");
    process.stdout.write(JSON.stringify(replayRecording(recording), null, 2) + "\n");
  } catch {
    console.error("Could not replay the recording. Use a valid export under 2 MiB and build the proxy library first.");
    process.exitCode = 1;
  } finally {
    if (scratch && dirname(resolve(scratch)) === tempDir) rmSync(scratch, { recursive: true, force: true });
  }
}
