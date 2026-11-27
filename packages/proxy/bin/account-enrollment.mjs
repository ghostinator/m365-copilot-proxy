import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const modulePath = fileURLToPath(import.meta.url);
const launchWindow = 25_000;
const signInWindow = 615_000;
const validId = id => typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id)
  && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id);
const bindingKey = key => typeof key === "string" && /^[0-9a-f]{64}$/.test(key);
const validJobId = id => typeof id === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);

const messages = {
  "unsupported": "Dashboard enrollment requires Windows.",
  "missing": "Run m365-proxy accounts install-enrollment as the Windows desktop user.",
  "desktop": "Sign in to Windows as the enrollment helper user, then retry from the dashboard.",
  "queued": "Waiting for the Windows enrollment helper to start.",
  "signing-in": "Complete Microsoft sign-in and MFA in the browser on the Windows desktop.",
  "complete": "Microsoft account enrolled. Enable it when you are ready to route traffic.",
  "expired": "The enrollment request expired. Open the Windows desktop and retry.",
  "canceled": "Microsoft sign-in did not complete. Retry from the dashboard.",
  "invalid": "Enter a valid account ID.",
  "existing": "This account ID is already in use. Choose a new account ID.",
  "duplicate": "This Microsoft identity is already bound to an account.",
  "state": "The private enrollment state is unavailable. Check the helper setup on Windows.",
  "worker-unavailable": "The enrollment worker could not start. Check the installed proxy on Windows.",
};
const phases = {
  queued: ["queued"], "signing-in": ["signing-in"], complete: ["complete"],
  failed: ["expired", "canceled", "existing", "duplicate", "state", "desktop", "worker-unavailable"], unavailable: ["missing"],
};
const result = (state, message, accountId) => ({
  state, ...(accountId ? { accountId } : {}), ...(message ? { message: messages[message] } : {}),
});
const entry = path => lstatSync(path, { throwIfNoEntry: false });
const samePath = (a, b) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

function privateDirectory(path, create = false) {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  const stat = entry(path);
  if (!stat?.isDirectory() || !samePath(realpathSync.native(path), path)
    || (process.platform !== "win32" && (stat.mode & 0o077))) throw new Error("Invalid private directory");
  return path;
}

function optionalJson(path, maxBytes) {
  const stat = entry(path);
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) throw new Error("Invalid private state file");
  return JSON.parse(readFileSync(path, "utf8"));
}

function locations(dataDir) {
  const base = privateDirectory(resolve(dataDir));
  const directory = join(realpathSync.native(base), "dashboard-enrollment");
  return { base, directory, path: join(directory, "job.json"), lock: join(directory, "transaction") };
}

function readJob({ directory, path }) {
  if (!entry(directory)) return null;
  privateDirectory(directory);
  const job = optionalJson(path, 4096);
  if (job === null) return null;
  if (job.version !== 1 || !validId(job.accountId) || !validJobId(job.id) || !Number.isSafeInteger(job.expiresAt)
    || !Object.hasOwn(phases, job.state) || !phases[job.state].includes(job.message)) throw new Error("Invalid enrollment job");
  return job;
}

function accountEntries(base) {
  const accounts = join(base, "accounts");
  if (!entry(accounts)) return [];
  privateDirectory(accounts);
  return readdirSync(accounts);
}

function policyBindings(base) {
  const policy = optionalJson(join(base, "account-routing.json"), 16 * 1024 * 1024);
  if (!policy) return [];
  if (!Array.isArray(policy.accounts) || !policy.accounts.every(({ id, identityRef }) => validId(id) && bindingKey(identityRef))) {
    throw new Error("Invalid account routing bindings");
  }
  return policy.accounts;
}

function existingAccount(base, id) {
  const folded = id.toLowerCase();
  return accountEntries(base).some(name => name.toLowerCase() === folded)
    || policyBindings(base).some(account => account.id.toLowerCase() === folded);
}

function duplicateIdentity(base, key) {
  if (policyBindings(base).some(account => account.identityRef === key)) return true;
  return accountEntries(base).some(name => {
    if (!validId(name)) return false;
    const directory = privateDirectory(join(base, "accounts", name));
    const binding = optionalJson(join(directory, "identity.json"), 4096);
    if (!binding) return false;
    if (binding.version !== 1 || !bindingKey(binding.accountKey)) throw new Error("Invalid existing account binding");
    return binding.accountKey === key;
  });
}

function active(job) {
  return job && (job.state === "queued" || job.state === "signing-in") && job.expiresAt > Date.now();
}

function publicJob({ base }, job) {
  if (job.state === "signing-in") {
    // The directory rename commits enrollment even if the helper exits before it updates job.json.
    const destination = join(base, "accounts", job.accountId);
    if (entry(destination) && optionalJson(join(privateDirectory(destination), "identity.json"), 4096)?.enrollmentId === job.id) {
      return result("complete", "complete", job.accountId);
    }
  }
  if ((job.state === "queued" || job.state === "signing-in") && !active(job)) {
    return result("failed", job.state === "queued" ? "desktop" : "expired", job.accountId);
  }
  return result(job.state, job.message, job.accountId);
}

function platformSchedule({ root, dataDir, nodePath }) {
  return async (action, jobId) => {
    if (process.platform !== "win32") return "unsupported";
    const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const script = join(root, "windows", "AccountEnrollment.ps1");
    const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script,
      "-Action", action, "-DataDir", dataDir, "-NodePath", nodePath];
    if (jobId) args.push("-JobId", jobId);
    const response = await exec(powershell, args, { timeout: 20_000, windowsHide: true });
    return response.stdout.trim();
  };
}

export async function installDashboardEnrollment(configuration) {
  if (await platformSchedule(configuration)("install") !== "installed") throw new Error("Could not install the Windows enrollment helper.");
}

function loadRuntime(root) {
  return import(pathToFileURL(join(root, ".output", "server", "runtime.mjs")).href);
}

async function withJobLock(runtime, paths, operation) {
  for (let attempts = 0; ; attempts++) {
    try { return await runtime.withLoginLock(paths.lock, operation); }
    catch (error) {
      if (attempts === 9 || (!/^The M365 login lock is in use/.test(error.message) && error.code !== "EEXIST")) throw error;
      await wait(25);
    }
  }
}

export async function withIdleDashboardEnrollment({ root, dataDir }, operation) {
  const paths = locations(dataDir);
  const runtime = await loadRuntime(root);
  privateDirectory(paths.directory, true);
  return withJobLock(runtime, paths, () => {
    if (active(readJob(paths))) throw new Error("A dashboard enrollment is in progress. Wait for it to finish.");
    return operation();
  });
}

export function createDashboardEnrollment(configuration) {
  const { root, dataDir, schedule = platformSchedule(configuration) } = configuration;
  let lastProbe;

  function probe(fresh) {
    const now = Date.now();
    if (fresh || !lastProbe || lastProbe.until <= now) lastProbe = { until: now + 5_000, response: schedule("probe") };
    return lastProbe.response;
  }

  async function status() {
    if (process.platform !== "win32" && !configuration.schedule) return result("unavailable", "unsupported");
    try {
      const paths = locations(dataDir);
      const job = readJob(paths);
      const current = job ? publicJob(paths, job) : null;
      if (current && current.state !== "unavailable") return current;
      const readiness = await probe(false);
      if (readiness === "ready") return result("idle");
      if (readiness === "busy") return result("unavailable", "desktop");
      return result("unavailable", "missing");
    } catch { return result("unavailable", "state"); }
  }

  async function start(accountId) {
    if (!validId(accountId)) return result("failed", "invalid");
    if (process.platform !== "win32" && !configuration.schedule) return result("unavailable", "unsupported");
    try {
      const paths = locations(dataDir);
      const previous = readJob(paths);
      if (active(previous)) return publicJob(paths, previous);
      if (existingAccount(paths.base, accountId)) return result("failed", "existing", accountId);
      const readiness = await probe(true);
      if (readiness !== "ready") {
        const job = readJob(paths);
        if (active(job)) return publicJob(paths, job);
        return readiness === "busy" ? result("failed", "desktop", accountId) : result("unavailable", "missing", accountId);
      }
      const runtime = await loadRuntime(root);
      privateDirectory(paths.directory, true);
      const job = await withJobLock(runtime, paths, () => {
        const current = readJob(paths);
        if (active(current)) return publicJob(paths, current);
        if (existingAccount(paths.base, accountId)) return result("failed", "existing", accountId);
        const next = { version: 1, id: randomUUID(), accountId, state: "queued", message: "queued", expiresAt: Date.now() + launchWindow };
        runtime.atomicWritePrivate(paths.path, JSON.stringify(next));
        return next;
      });
      if (!job.id) return job;

      let started;
      try { started = await schedule("start", job.id); }
      catch { started = "unavailable"; }
      return await withJobLock(runtime, paths, () => {
        const current = readJob(paths);
        if (current?.id !== job.id) return result("failed", "expired", accountId);
        if (current.state !== "queued" || started === "started") return publicJob(paths, current);
        const unavailable = started === "missing"
          ? { ...current, state: "unavailable", message: "missing" }
          : { ...current, state: "failed", message: "desktop" };
        runtime.atomicWritePrivate(paths.path, JSON.stringify(unavailable));
        return publicJob(paths, unavailable);
      });
    } catch {
      try {
        const paths = locations(dataDir);
        const current = readJob(paths);
        if (active(current)) return publicJob(paths, current);
      } catch { /* A damaged reservation cannot be used. */ }
      return result("unavailable", "state", accountId);
    }
  }
  return { status, start };
}

async function runDashboardEnrollment(root, nodePath, dataDir, jobId) {
  if (!validJobId(jobId)) return;
  const paths = locations(dataDir);
  const runtime = await loadRuntime(root);
  const worker = join(root, "bin", "account-worker.mjs");
  const lock = operation => withJobLock(runtime, paths, operation);
  const save = job => runtime.atomicWritePrivate(paths.path, JSON.stringify(job));
  const job = await lock(() => {
    const current = readJob(paths);
    if (current?.id !== jobId || current.state !== "queued" || !active(current)) return null;
    const claimed = { ...current, state: "signing-in", message: "signing-in", expiresAt: Date.now() + signInWindow };
    save(claimed);
    return claimed;
  });
  if (!job) return;

  let stage;
  let failure = "canceled";
  try {
    for (const name of readdirSync(paths.directory)) {
      // Task Scheduler allows one helper process, so stages from earlier interrupted runs can be discarded.
      const orphan = join(paths.directory, name);
      if (/^stage-[a-zA-Z0-9]{6}$/.test(name) && entry(orphan)?.isDirectory()) {
        rmSync(privateDirectory(orphan), { recursive: true, force: true });
      }
    }
    if (existingAccount(paths.base, job.accountId)) { failure = "existing"; return; }
    stage = mkdtempSync(join(paths.directory, "stage-"));
    const child = spawnSync(nodePath, [worker, "--enroll"], {
      env: runtime.accountProcessEnv(stage), stdio: "ignore", windowsHide: true, timeout: signInWindow - 5_000,
    });
    if (child.error && child.error.code !== "ETIMEDOUT") { failure = "worker-unavailable"; return; }
    if (child.status !== 0 || !entry(join(stage, "msal-cache.json"))?.isFile()) return;
    privateDirectory(stage);
    for (const name of readdirSync(stage)) {
      const stat = entry(join(stage, name));
      if (!stat?.isFile() || stat.nlink !== 1) return;
    }
    const identity = runtime.readAccountBinding(stage);
    await lock(() => {
      const current = readJob(paths);
      if (current?.id !== jobId || current.state !== "signing-in" || !active(current)) { failure = "expired"; return; }
      if (existingAccount(paths.base, job.accountId)) { failure = "existing"; return; }
      if (duplicateIdentity(paths.base, identity)) { failure = "duplicate"; return; }
      const final = join(privateDirectory(join(paths.base, "accounts"), true), job.accountId);
      runtime.atomicWritePrivate(join(stage, "identity.json"), JSON.stringify({ version: 1, accountKey: identity, enrollmentId: jobId }));
      renameSync(stage, final);
      stage = undefined;
      save({ ...job, state: "complete", message: "complete" });
    });
  } catch {
    // Dashboard responses use fixed messages and the private staging area is discarded.
  } finally {
    if (stage && entry(stage)?.isDirectory()) {
      try { rmSync(privateDirectory(stage), { recursive: true, force: true }); }
      catch { failure = "state"; }
    }
    await lock(() => {
      const current = readJob(paths);
      if (current?.id === jobId && publicJob(paths, current).state === "signing-in") save({ ...job, state: "failed", message: failure });
    });
  }
}

if (process.argv[1] && samePath(resolve(process.argv[1]), modulePath)) {
  const [dataDir, jobId] = process.argv.slice(2);
  if (process.argv.length !== 4) process.exitCode = 1;
  else {
    try { await runDashboardEnrollment(resolve(dirname(modulePath), ".."), process.execPath, dataDir, jobId); }
    catch { process.exitCode = 1; }
  }
}
