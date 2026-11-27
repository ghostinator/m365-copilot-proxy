import assert from "node:assert/strict";
import { execFile as execCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";

const execFile = promisify(execCallback);
const source = fileURLToPath(new URL("../packages/proxy/", import.meta.url));
const core = new URL("../packages/core/dist/index.mjs", import.meta.url).href;
const proxyLib = new URL("../packages/proxy-lib/dist/index.mjs", import.meta.url).href;
const enrollment = await import("../packages/proxy/bin/account-enrollment.mjs");
const { createDashboardEnrollment, installDashboardEnrollment } = enrollment;

function fixture(t, scenario = {}) {
  const base = mkdtempSync(join(realpathSync.native(tmpdir()), "m365-enrollment-test-"));
  t.after(() => rmSync(base, { recursive: true }));
  const root = join(base, "release");
  const dataDir = join(base, "data");
  const modulePath = join(root, "bin", "account-enrollment.mjs");
  mkdirSync(join(root, "bin"), { recursive: true });
  mkdirSync(join(root, ".output", "server"), { recursive: true });
  mkdirSync(dataDir, { mode: 0o700 });
  cpSync(join(source, "bin", "account-enrollment.mjs"), modulePath);
  cpSync(join(source, "windows", "AccountEnrollment.ps1"), join(root, "windows", "AccountEnrollment.ps1"));
  writeFileSync(join(root, ".output", "server", "runtime.mjs"), `
    export { atomicWritePrivate, withLoginLock } from ${JSON.stringify(core)};
    export { accountDataRoot, accountProcessEnv, readAccountBinding } from ${JSON.stringify(proxyLib)};
  `);
  writeFileSync(join(root, "bin", "account-worker.mjs"), `
    import assert from "node:assert/strict";
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { setTimeout } from "node:timers/promises";
    const { delay, key = "b".repeat(64), error } = ${JSON.stringify(scenario)};
    assert.deepEqual(process.argv.slice(2), ["--enroll"]);
    assert.equal(process.env.M365_CACHE_FILE, undefined);
    assert.equal(process.env.M365_NO_INTERACTIVE, undefined);
    const directory = process.env.M365_DATA_DIR;
    writeFileSync(join(directory, "msal-cache.json"), "fixture-private-access-token", { mode: 0o600 });
    if (delay) await setTimeout(delay);
    if (error) throw new Error("fixture-private-sign-in-details");
    writeFileSync(join(directory, "identity.json"), JSON.stringify({ version: 1, accountKey: key }), { mode: 0o600 });
  `);
  const configuration = { root, dataDir, nodePath: process.execPath };
  const jobPath = join(dataDir, "dashboard-enrollment", "job.json");
  const account = id => join(dataDir, "accounts", id);
  const runWorker = jobId => execFile(process.execPath, [modulePath, dataDir, jobId], { timeout: 15_000, windowsHide: true });
  let jobId;
  const controller = createDashboardEnrollment({
    ...configuration,
    schedule: async (action, id) => {
      if (action === "start") jobId = id;
      return action === "probe" ? "ready" : "started";
    },
  });
  return { configuration, dataDir, account, controller, jobPath, runWorker, jobId: () => jobId };
}

async function observe(controller, expected) {
  for (let i = 0; i < 100; i++) {
    const status = await controller.status();
    if (status.state === expected) return status;
    await wait(100);
  }
  assert.fail(`Expected enrollment state ${expected}, got ${JSON.stringify(await controller.status())}`);
}

test("rejects invalid, existing and previously configured account IDs before starting a helper", async t => {
  const { dataDir, account, controller, jobId } = fixture(t);
  mkdirSync(account("Work"), { recursive: true, mode: 0o700 });
  writeFileSync(join(dataDir, "account-routing.json"), JSON.stringify({ accounts: [{ id: "Former", identityRef: "a".repeat(64) }] }));
  for (const id of ["../outside", "CON", "work", "FoRmEr"]) {
    assert.equal((await controller.start(id)).state, "failed", id);
    assert.equal(jobId(), undefined);
  }
  assert.equal((await controller.status()).state, "idle");
});

test("admits one job across two controllers and publishes a verified account in one rename", async t => {
  const { configuration, account, controller, jobId, runWorker } = fixture(t, { delay: 1000 });
  const second = createDashboardEnrollment({ ...configuration, schedule: async action => action === "probe" ? "ready" : "started" });
  assert.equal((await controller.start("Work")).state, "queued");
  assert.deepEqual(await second.start("Other"), await controller.status());
  const process = runWorker(jobId());
  assert.equal((await observe(controller, "signing-in")).accountId, "Work");
  assert.equal(existsSync(account("Work")), false);
  await process;
  const status = await observe(controller, "complete");
  assert.equal(status.accountId, "Work");
  assert.equal(readFileSync(join(account("Work"), "msal-cache.json"), "utf8"), "fixture-private-access-token");
  assert.match(readFileSync(join(account("Work"), "identity.json"), "utf8"), /"accountKey":"b{64}"/);
  assert.equal(existsSync(account("Other")), false);
  assert.deepEqual(Object.keys(status).sort(), ["accountId", "message", "state"]);
});

test("only one request reaches Task Scheduler when two controllers start together", async t => {
  const { configuration } = fixture(t);
  let launches = 0;
  const schedule = async action => {
    if (action === "probe") return "ready";
    launches++;
    return "started";
  };
  const first = createDashboardEnrollment({ ...configuration, schedule });
  const second = createDashboardEnrollment({ ...configuration, schedule });
  const jobs = await Promise.all([first.start("Work"), second.start("Other")]);
  assert.equal(jobs[0].state, "queued");
  assert.deepEqual(jobs[0], jobs[1]);
  assert.equal(launches, 1);
});

test("a helper can only claim its original unexpired request", async t => {
  const { account, controller, jobPath, jobId, runWorker } = fixture(t);
  assert.equal((await controller.start("Expired")).state, "queued");
  const job = JSON.parse(readFileSync(jobPath));
  writeFileSync(jobPath, JSON.stringify({ ...job, expiresAt: Date.now() - 1 }));
  const expired = jobId();
  assert.equal((await controller.status()).state, "failed");
  assert.equal((await controller.start("Fresh")).state, "queued");
  await runWorker(expired);
  assert.equal((await controller.status()).state, "queued");
  assert.equal(existsSync(account("Expired")), false);
  await runWorker(jobId());
  assert.equal((await controller.status()).state, "complete");
});

test("host maintenance cannot start while a dashboard enrollment is reserved", async t => {
  const { configuration, controller } = fixture(t);
  let calls = 0;
  const maintenance = () => ++calls;
  await enrollment.withIdleDashboardEnrollment(configuration, maintenance);
  await controller.start("Work");
  await assert.rejects(() => enrollment.withIdleDashboardEnrollment(configuration, maintenance), /enrollment is in progress/i);
  assert.equal(calls, 1);
});

test("reports missing task and unavailable desktop with actionable status and permits a retry", async t => {
  const { configuration, account } = fixture(t);
  let missing = true;
  const controller = createDashboardEnrollment({
    ...configuration,
    schedule: async action => action === "probe" ? (missing ? "missing" : "ready") : "unavailable",
  });
  assert.match((await controller.status()).message, /install-enrollment/);
  assert.equal((await controller.start("Work")).state, "unavailable");
  missing = false;
  for (const id of ["Work", "Other"]) {
    const result = await controller.start(id);
    assert.equal(result.state, "failed");
    assert.match(result.message, /sign in.*Windows/i);
  }
  assert.equal(existsSync(account("Work")), false);
  assert.match((await controller.status()).message, /sign in.*Windows/i);
});

test("rejects a Microsoft principal already bound on disk or preserved in routing", async t => {
  for (const persisted of ["directory", "routing"]) {
    await t.test(persisted, async t => {
      const { account, dataDir, controller, jobId, runWorker } = fixture(t, { key: "a".repeat(64) });
      const binding = { version: 1, accountKey: "a".repeat(64) };
      if (persisted === "directory") {
        mkdirSync(account("Old"), { recursive: true, mode: 0o700 });
        writeFileSync(join(account("Old"), "identity.json"), JSON.stringify(binding));
      } else {
        writeFileSync(join(dataDir, "account-routing.json"), JSON.stringify({ accounts: [{ id: "Old", identityRef: binding.accountKey }] }));
      }
      await controller.start("New");
      await runWorker(jobId());
      assert.match((await observe(controller, "failed")).message, /already.*account/i);
      assert.equal(existsSync(account("New")), false);
      if (persisted === "directory") assert.deepEqual(JSON.parse(readFileSync(join(account("Old"), "identity.json"))), binding);
    });
  }
});

test("ignores malformed binding or canceled sign-in and discards staged credentials", async t => {
  for (const scenario of [{ key: "invalid" }, { error: true }]) {
    await t.test(JSON.stringify(scenario), async t => {
      const { account, dataDir, controller, jobId, runWorker } = fixture(t, scenario);
      await controller.start("New");
      const child = await runWorker(jobId());
      const status = await observe(controller, "failed");
      assert.doesNotMatch(JSON.stringify(status) + child.stdout + child.stderr, /fixture-private|invalid/);
      assert.equal(existsSync(account("New")), false);
      assert.equal(readdirSync(join(dataDir, "dashboard-enrollment")).some(name => name.startsWith("stage-")), false);
    });
  }
});

test("launches the fixed Windows task in an isolated desktop fixture", { skip: !process.argv.includes("--scheduled-task") && process.env.TEST_M365_ENROLLMENT_TASK !== "1" }, async t => {
  assert.equal(process.platform, "win32");
  const { configuration, dataDir, account } = fixture(t);
  const suffix = createHash("sha256").update(dataDir.toLowerCase()).digest("hex").slice(0, 16);
  const taskName = "M365CopilotProxy-AccountEnrollment-" + suffix;
  const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    const uninstalled = createDashboardEnrollment(configuration);
    assert.match((await uninstalled.status()).message, /install-enrollment/);
    await installDashboardEnrollment(configuration);
    const controller = createDashboardEnrollment(configuration);
    const started = await controller.start("NativeFixture");
    if (!["queued", "signing-in", "complete"].includes(started.state)) {
      const diagnostics = await execFile(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-File", join(configuration.root, "windows", "AccountEnrollment.ps1"), "-Verbose", "-Action", "probe",
        "-NodePath", configuration.nodePath, "-DataDir", dataDir], { windowsHide: true });
      assert.fail(JSON.stringify({ started, diagnostics: diagnostics.stdout.trim() }));
    }
    await observe(controller, "complete");
    assert.equal(existsSync(join(account("NativeFixture"), "identity.json")), true);
  } finally {
    await execFile(powershell, ["-NoProfile", "-NonInteractive", "-Command",
      `$task = Get-ScheduledTask -TaskName '${taskName}' -TaskPath '\\' -ErrorAction SilentlyContinue; if ($task) { $task | Unregister-ScheduledTask -Confirm:$false -ErrorAction Stop }; exit 0`],
    { windowsHide: true });
  }
});
