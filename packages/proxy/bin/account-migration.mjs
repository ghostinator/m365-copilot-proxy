import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

export const migrationLock = "account-migration.lock";
const original = "original";
const backupName = "account-migration-backup";
const files = ["server.json", "msal-cache.json", "proxy-api-keys.json", "client-profiles.json", "model-routes.json"];
const rollback = "Pause automatic restart, stop the service and wait for exit, run accounts migrate --rollback, then start the legacy service and check /health/ready.";
const digest = (content) => createHash("sha256").update(content).digest("hex");
const entry = (path) => lstatSync(path, { throwIfNoEntry: false });

function readOptional(path) {
  const stat = entry(path);
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("Migration state must use ordinary private files.");
  return readFileSync(path, "utf8");
}

function ensureOffline(directory) {
  const excluded = ["instance.json", "history-maintenance.lock", "history-backups.lock",
    "updates/operation.lock", "updates/activation.pending", "account-routing.json.lock",
    "proxy-api-keys.json.lock", "client-profiles.json.lock", "browser-profile.login-lock"];
  if (excluded.some(path => entry(join(directory, path)))) {
    throw new Error("Proxy state is active or ambiguous. Stop and wait for the proxy and background operations before migrating.");
  }
}

async function holdPort({ host, port }) {
  const socket = createServer(connection => connection.destroy());
  await new Promise((accept, reject) => {
    socket.once("error", () => reject(new Error("The configured listener is active or cannot be verified. Stop the proxy and check its bind address.")));
    socket.listen({ host, port, exclusive: true }, accept);
  });
  return () => new Promise(accept => socket.close(accept));
}

async function verifyBackup(directory, history) {
  const stat = entry(directory);
  if (!stat?.isDirectory() || stat.isSymbolicLink() || (process.platform !== "win32" && (stat.mode & 0o077))) {
    throw new Error("Verified migration backup unavailable.");
  }
  const manifest = JSON.parse(readOptional(join(directory, "manifest.json")));
  if (manifest?.version !== 1 || files.some(name => {
    const contents = readOptional(join(directory, name));
    return manifest.files?.[name] !== (contents === null ? null : digest(contents));
  }) || !manifest.files?.["msal-cache.json"]) throw new Error("Migration backup failed checksum verification.");
  if (manifest.historyId !== null) await history.verify(manifest.historyId);
  return manifest;
}

function accountEntries(directory) {
  const path = join(directory, "accounts");
  const stat = entry(path);
  if (stat && !stat.isDirectory()) throw new Error("Migration requires an ordinary accounts directory.");
  return stat ? readdirSync(path) : [];
}

async function verifyCutoverRollback(directory, manifest, runtime) {
  const cutoverOnly = "Rollback is cutover-only. The original routing policy and sole account must remain in place; recover the gateway on the host.";
  const routing = new runtime.AccountRoutingStore(directory);
  const source = readOptional(routing.path);
  const { revision, policy } = routing.read();
  const accounts = accountEntries(directory);
  if (!source || manifest.routingDigest !== digest(source) || revision !== manifest.routingRevision
    || accounts.length !== 1 || accounts[0] !== original) {
    throw new Error(cutoverOnly);
  }
  runtime.accountDataRoot(directory, original);

  const activity = join(directory, "activity.sqlite");
  const activityFile = entry(activity);
  if (activityFile && (!activityFile.isFile() || activityFile.nlink !== 1)) throw new Error(cutoverOnly);
  if (activityFile) {
    const { DatabaseSync } = await import("node:sqlite");
    const database = new DatabaseSync(activity, { readOnly: true });
    try {
      database.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000");
      const schema = database.prepare("PRAGMA user_version").get();
      const attributed = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='request_accounts'").get();
      if (schema.user_version !== 5 || attributed && database.prepare("SELECT 1 FROM request_accounts WHERE account_id <> ? LIMIT 1").get(original)) {
        throw new Error(cutoverOnly);
      }
    } finally { database.close(); }
  } else if (["-wal", "-shm"].some(suffix => entry(activity + suffix))) {
    throw new Error(cutoverOnly);
  }

  const keys = runtime.proxyApiKeys.status();
  if (!keys.required) throw new Error("Rollback would reopen keyless access. Run m365-proxy keys mode required before rolling back.");
  const activeIds = keys.keys.filter(key => !key.revokedAt).map(key => key.id);
  if (keys.legacyConfigured) activeIds.push("legacy");
  const models = runtime.getAvailableModels();
  const conflicting = activeIds.filter(id => {
    const rule = policy.keys.find(key => key.keyId === id);
    return !policy.migration?.keyIds.includes(id) || !Array.isArray(rule?.models)
      || models.some(model => !rule.models.includes(model));
  });
  if (conflicting.length) throw new Error("Rollback would broaden access. Retire the conflicting application keys before retrying. IDs " + conflicting.join(", "));
}
export async function migrateAccounts(action, { dataDir, config, runtime, protect }) {
  if (!["--preview", "--apply", "--rollback"].includes(action)) throw new Error("Use accounts migrate --preview, --apply, or --rollback.");
  const data = entry(dataDir);
  if (!data?.isDirectory() || data.isSymbolicLink()) throw new Error("Migration requires an ordinary data directory.");
  const snapshotDir = join(dataDir, backupName);
  const current = () => Object.fromEntries(files.map(name => [name, readOptional(join(dataDir, name))]));
  const { atomicWritePrivate: write, historyBackups: history } = runtime;
  const writeJson = (path, value) => write(path, JSON.stringify(value, null, 2) + "\n");

  async function plan(source) {
    if (config.accountGateway) throw new Error("The account gateway is already enabled. Check readiness or use --rollback after stopping it.");
    const status = runtime.proxyApiKeys.status();
    const keys = status.keys.filter(key => !key.revokedAt).map(key => key.id);
    if (status.legacyConfigured) keys.push("legacy");
    if (!keys.length) throw new Error("Gateway mode requires an application key. Run m365-proxy keys create <label> and configure clients before migration.");
    const accountKey = await runtime.cachedMigrationAccount(source["msal-cache.json"]);
    const models = runtime.getAvailableModels();
    const defaults = new Map(runtime.clientProfiles.snapshot().profiles.filter(profile => profile.active).map(profile => [profile.keyId, profile.defaultModel]));
    const policy = {
      version: 1,
      accounts: [{ id: original, label: "Original account", enabled: true, identityRef: accountKey }],
      defaultAccountOrder: [original],
      keys: keys.map(keyId => ({ keyId, models, accounts: [original], defaultModel: defaults.get(keyId) })),
      models: models.map(modelId => ({ modelId, accounts: [original] })),
      migration: { originalAccountId: original, keyIds: keys },
    };
    return { policy, accountKey, report: {
      mode: "single-account", host: config.host, port: config.port, existingKeyRequired: status.required,
      originalAccountId: original, proposed: { role: "gateway", originalWorker: original, applicationKeys: keys.length, modelRoutes: models.length },
      originalBindings: policy.keys.map(({ keyId, accounts, defaultModel }) => ({ keyId, accounts, defaultModel })),
      rollback,
    } };
  }

  if (action === "--preview") return (await plan(current())).report;
  ensureOffline(dataDir);
  const lock = join(dataDir, migrationLock);
  const fd = openSync(lock, "wx", 0o600);
  let releasePort;
  try {
    ensureOffline(dataDir);
    releasePort = await holdPort(config);
    const source = current();
    const oldConfig = JSON.parse(source["server.json"] ?? "{}");
    if (action === "--rollback") {
      const manifest = await verifyBackup(snapshotDir, history);
      if (oldConfig.accountGateway === true) await verifyCutoverRollback(dataDir, manifest, runtime);
      const previous = JSON.parse(readOptional(join(snapshotDir, "server.json")) ?? "{}");
      if (previous.accountGateway === undefined) delete oldConfig.accountGateway;
      else oldConfig.accountGateway = previous.accountGateway;
      ensureOffline(dataDir);
      if (Object.keys(oldConfig).length === 0 && manifest.files["server.json"] === null) rmSync(join(dataDir, "server.json"), { force: true });
      else writeJson(join(dataDir, "server.json"), oldConfig);
      return { mode: "single-account", snapshotVerified: true, historyBackupId: manifest.historyId, next: "Start the legacy service and check /health/ready." };
    }

    const { policy, accountKey, report } = await plan(source);
    const routing = new runtime.AccountRoutingStore(dataDir);
    if (entry(snapshotDir) || entry(routing.path) || accountEntries(dataDir).length) {
      throw new Error("Migration state already exists. Preserve it and inspect the previous migration before applying again.");
    }
    const stage = mkdtempSync(join(dataDir, ".account-migration-"));
    let manifest;
    try {
      protect(stage);
      const head = Object.fromEntries(files.map(name => {
        const content = source[name];
        if (content !== null) write(join(stage, name), content);
        return [name, content === null ? null : digest(content)];
      }));
      const activity = join(dataDir, "activity.sqlite");
      if (!entry(activity) && ["-wal", "-shm"].some(suffix => entry(activity + suffix))) {
        throw new Error("Activity sidecars exist without the database. Preserve and inspect them before migrating.");
      }
      const activityFile = entry(activity);
      const historyDir = entry(history.folder);
      if ((activityFile && (!activityFile.isFile() || activityFile.nlink !== 1))
        || (historyDir && (!historyDir.isDirectory() || historyDir.isSymbolicLink()))) {
        throw new Error("Activity history must use ordinary private files and directories.");
      }
      const historyId = activityFile ? (await history.create()).id : null;
      manifest = { version: 1, files: head, historyId };
      writeJson(join(stage, "manifest.json"), manifest);
      await verifyBackup(stage, history);
      renameSync(stage, snapshotDir);
    } finally { rmSync(stage, { recursive: true, force: true }); }

    ensureOffline(dataDir);
    if (JSON.stringify(current()) !== JSON.stringify(source)) throw new Error("Legacy state changed during backup. The gateway was left disabled.");
    const worker = runtime.accountDataRoot(dataDir, original, true);
    if (readdirSync(worker).length) throw new Error("Original worker directory is already populated.");
    protect(worker);
    write(join(worker, "msal-cache.json"), source["msal-cache.json"]);
    writeJson(join(worker, "identity.json"), { version: 1, accountKey });
    if (runtime.readAccountBinding(worker) !== accountKey || readOptional(join(worker, "msal-cache.json")) !== source["msal-cache.json"]) {
      throw new Error("The original worker binding or cache could not be verified.");
    }
    const baseline = routing.initializeMigration(policy);
    writeJson(join(snapshotDir, "manifest.json"), {
      ...manifest, routingRevision: baseline.revision, routingDigest: digest(readOptional(routing.path)),
    });
    ensureOffline(dataDir);
    writeJson(join(dataDir, "server.json"), { ...oldConfig, accountGateway: true });
    return { ...report, mode: "account-gateway", snapshotVerified: true, historyBackupId: manifest.historyId, next: "Start the service and check /health/ready before resuming automatic restart or enrolling another account." };
  } finally {
    if (releasePort) await releasePort();
    closeSync(fd);
    rmSync(lock);
  }
}
