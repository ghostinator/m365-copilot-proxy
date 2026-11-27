import { createDashboardEnrollment, installDashboardEnrollment, withIdleDashboardEnrollment } from "./account-enrollment.mjs";
import { migrateAccounts, migrationLock } from "./account-migration.mjs";
import { Updates } from "./updates.mjs";
import { linuxService } from "./linux-service.mjs";
import { serviceController } from "./service-host.mjs";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { isIP } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = resolve(process.env.M365_DATA_DIR || join(homedir(), ".config", "opencode-m365"));
const configPath = join(dataDir, "server.json");
const runtimeUrl = pathToFileURL(join(root, ".output/server/runtime.mjs"));
const launcher = join(root, "bin/m365-proxy.mjs");

function settings() {
  let config = {};
  if (existsSync(configPath)) {
    try { config = JSON.parse(readFileSync(configPath, "utf8")); }
    catch { throw new Error(`Invalid ${configPath}; repair it before starting. It was not changed.`); }
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("server.json must be an object");
  }
  const port = Number(process.env.M365_PORT || process.env.NITRO_PORT || process.env.PORT || config.port || 4141);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Port must be an integer from 1 to 65535");
  const host = process.env.M365_HOST || process.env.NITRO_HOST || process.env.HOST || config.host || "127.0.0.1";
  if (typeof host !== "string" || !host || /[\s/'";]/.test(host)) throw new Error("Invalid bind host");
  if (config.apiKey !== undefined && (typeof config.apiKey !== "string" || !config.apiKey.trim())) throw new Error("server.json apiKey must be a nonempty string");
  if(config.fairQueue!==undefined&&typeof config.fairQueue!=="boolean")throw Error("server.json fairQueue must be a boolean");
  if(process.env.M365_FAIR_QUEUE===undefined&&config.fairQueue===true)process.env.M365_FAIR_QUEUE="1";
  if (config.metricsEnabled !== undefined && typeof config.metricsEnabled !== "boolean") throw new Error("server.json metricsEnabled must be a boolean");
  if (process.env.M365_METRICS === undefined && config.metricsEnabled === true) process.env.M365_METRICS = "1";
  if (config.allowedOrigins !== undefined && (!Array.isArray(config.allowedOrigins) || !config.allowedOrigins.every(v => typeof v === "string" && /^https?:\/\//.test(v)))) throw new Error("server.json allowedOrigins must be an array of HTTP(S) origins");
  for (const [field, variable] of [["dashboardReadIps", "M365_DASHBOARD_READ_IPS_FROM_CONFIG"],
    ["dashboardFullReadIps", "M365_DASHBOARD_FULL_READ_IPS_FROM_CONFIG"]]) {
    const addresses = config[field];
    if (addresses === undefined) {
      delete process.env[variable];
    } else {
      if (!Array.isArray(addresses) || !addresses.every(address => typeof address === "string" && isIP(address) && !address.includes("%"))) {
        throw new Error("server.json " + field + " must be an array of exact IP addresses");
      }
      process.env[variable] = addresses.join(",");
    }
  }
  if (config.apiKey && !process.env.M365_API_KEY) process.env.M365_API_KEY = config.apiKey;
  if (config.allowedOrigins && !process.env.M365_ALLOWED_ORIGINS) process.env.M365_ALLOWED_ORIGINS = config.allowedOrigins.join(",");
  if (config.accountGateway !== undefined && typeof config.accountGateway !== "boolean") throw new Error("server.json accountGateway must be a boolean");
  const gatewayOverride = process.env.M365_ACCOUNT_GATEWAY;
  if (gatewayOverride !== undefined && gatewayOverride !== "0" && gatewayOverride !== "1") throw new Error("M365_ACCOUNT_GATEWAY must be 0 or 1");
  const accountGateway = gatewayOverride === undefined ? config.accountGateway === true : gatewayOverride === "1";
  return { host, port, accountGateway };
}

function run(executable, args, options = {}) {
  const { allowFailure = false, ...spawnOptions } = options;
  const result = spawnSync(executable, args, { stdio: "inherit", windowsHide: true, timeout: 600_000, ...spawnOptions });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure) throw new Error(`${executable} exited with ${result.status}`);
  return result.status ?? 1;
}

function protectDataDir(directory = dataDir) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(directory, 0o700);
  if (process.platform === "win32") {
    const sid = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value"], { encoding: "utf8", windowsHide: true });
    if (sid.status !== 0 || !/^S-1-/.test(sid.stdout.trim())) throw new Error("Cannot determine the current Windows identity");
    run("icacls.exe", [directory, "/inheritance:r", "/grant:r", `*${sid.stdout.trim()}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F"], { stdio: "ignore" });
  }
}

export async function main(args) {
  if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("Node.js 24 or later is required");
  let command = args[0] || "serve";
  if (/^\d+$/.test(command)) { process.env.NITRO_PORT = process.env.PORT = command; command = "serve"; }
  if (["--help", "-h", "help"].includes(command)) {
    console.log("m365-proxy setup [--skip-browser]\nm365-proxy login\nm365-proxy accounts enroll <id>\nm365-proxy accounts install-enrollment\nm365-proxy accounts migrate --preview|--apply|--rollback\nm365-proxy doctor [--live]\nm365-proxy serve [port]\nm365-proxy stop\nm365-proxy operator authorize\nm365-proxy history backup|list|verify <id>|restore <id> [--apply --confirm <id>]\nm365-proxy service install|status|start|stop|disable|uninstall [Linux: render]\nm365-proxy diagnostics [output.json]\nm365-proxy update check|status|stage <tag>|stage-local <directory>|source <owner/repo>|apply|rollback|recover\nm365-proxy client setup pi|openclaw [--config path] [--base-url URL] [--api-key-env NAME] [--dry-run] [--replace]\nm365-proxy client info\nm365-proxy client profile list|set <key-id> <model>|remove <key-id>\nm365-proxy keys create <label>|list|revoke <id>|rename <id> <label>|mode optional|required\nDashboard: http://127.0.0.1:<port>/dashboard\n\nConfiguration: " + configPath);
    return;
  }
  if (command === "service") {
    if(process.platform === "linux"){console.log(JSON.stringify(await linuxService({dataDir,launcher}).command(args[1]),null,2));return;}
    if(process.platform !== "win32")throw Error("Service installation supports Windows and Linux.");
    const action = args[1];
    if (!["install", "status", "start", "stop", "disable", "uninstall"].includes(action)) throw new Error("Choose service install, status, start, stop or uninstall");
    process.exitCode = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(root, "windows/Service.ps1"), "-Action", action, "-Launcher", launcher, "-NodePath", process.execPath, "-DataDir", dataDir], { allowFailure: action === "status", timeout: 180_000 });
    return;
  }
  if (command === "stop") {
    const path = join(dataDir, "instance.json");
    if (!existsSync(path)) throw new Error("No running proxy is recorded for this data directory");
    const instance = JSON.parse(readFileSync(path, "utf8"));
    if (!/^[0-9a-f-]{36}$/.test(instance.nonce)) throw new Error("Invalid instance record; no process was stopped");
    writeFileSync(join(dataDir, `shutdown-${instance.nonce}`), "stop", { mode: 0o600 });
    for (let i = 0; i < 40; i++) {
      if (!existsSync(path)) { console.log("Proxy stopped"); return; }
      await new Promise(r => setTimeout(r, 500));
    }
    throw new Error("Proxy did not acknowledge shutdown; use service stop to verify and stop a supervised process");
  }
  if (command === "accounts") {
    if (args[1] === "migrate" && args.length === 3) {
      if (process.env.M365_ACCOUNT_GATEWAY !== undefined) throw new Error("Unset M365_ACCOUNT_GATEWAY in the CLI and service environment before migration.");
      if (args[2] !== "--rollback" && process.env.M365_CACHE_FILE) throw new Error("Migration requires the MSAL cache in the data directory. Clear M365_CACHE_FILE after verifying the legacy cache location.");
      if (!existsSync(dataDir)) throw new Error("The legacy data directory does not exist.");
      const config = settings();
      const runtime = await import(runtimeUrl.href);
      console.log(JSON.stringify(await migrateAccounts(args[2], { dataDir, config, runtime, protect: protectDataDir }), null, 2));
      return;
    }
    if (existsSync(join(dataDir, migrationLock))) throw new Error("Account migration is in progress.");
    if (args[1] === "install-enrollment" && args.length === 2) {
      if (!settings().accountGateway) throw new Error("Enable account gateway mode before installing dashboard enrollment.");
      protectDataDir();
      await installDashboardEnrollment({ root, dataDir, nodePath: process.execPath });
      console.log("Dashboard enrollment helper installed for the current Windows user.");
      return;
    }
    if (args[1] !== "enroll" || args.length !== 3) throw new Error("Use accounts enroll <id> or accounts install-enrollment.");
    if (existsSync(join(dataDir, "instance.json"))) throw new Error("Stop the proxy before enrolling a Microsoft account");
    const runtime = await import(runtimeUrl.href);
    protectDataDir();
    await withIdleDashboardEnrollment({ root, dataDir }, () => {
      if (existsSync(join(dataDir, "instance.json"))) throw new Error("Stop the proxy before enrolling a Microsoft account");
      const accountDir = runtime.accountDataRoot(dataDir, args[2], true);
      run(process.execPath, [join(root, "bin/account-worker.mjs"), "--enroll"], {
        env: runtime.accountProcessEnv(accountDir),
        windowsHide: false,
        timeout: 610_000,
      });
    });
    console.log("Microsoft account enrollment saved.");
    return;
  }
  if (!["serve", "setup", "login", "doctor", "diagnostics", "client", "keys", "operator", "history", "update"].includes(command)) throw new Error(`Unknown command: ${command}; use --help`);
  if (command === "serve" && args[1]) process.env.NITRO_PORT = process.env.PORT = args[1];
  if(command==="update"&&!['apply','rollback'].includes(args[1])){
    const own=JSON.parse(readFileSync(existsSync(join(root,'manifest.json'))?join(root,'manifest.json'):join(root,'package.json'),'utf8'));
    const updates=new Updates({root,dataDir,version:own.version}),action=args[1];
    if(action==='source'&&args.length===3){if(!/^[-a-zA-Z0-9_]+\/[-a-zA-Z0-9_.]+$/.test(args[2]))throw Error('Use owner/repo');await updates.locked(async()=>{updates.write('source',{repository:args[2]});updates.repository()});console.log(JSON.stringify(updates.status()));return}
    if(action==='stage-local'&&args.length===3){console.log(JSON.stringify(await updates.stageLocal(resolve(args[2]))));return}
    if(action==='recover'&&args.length===2){if(existsSync(join(dataDir,'instance.json')))throw Error('Stop the proxy before recovering an interrupted update');const p=join(updates.folder,'operation.lock');if(existsSync(p)){const owner=JSON.parse(readFileSync(p,'utf8'));if(!Number.isSafeInteger(owner.pid)||owner.pid<=0)throw Error('Invalid lock owner');try{process.kill(owner.pid,0);throw Error('Update owner is still running')}catch(e){if(e.code!=='ESRCH')throw e}rmSync(p)}const pending=join(updates.folder,'activation.pending');if(existsSync(pending))rmSync(pending);updates.write('state',{phase:'failed',message:'Interrupted update cleared by the host. Inspect selection before starting.'});console.log('Interrupted update cleared; account files preserved.');return}
    if(action==='check'&&args.length===2)console.log(JSON.stringify(await updates.check()));
    else if(action==='status'&&args.length===2)console.log(JSON.stringify(updates.status()));
    else if(action==='stage'&&args.length===3)console.log(JSON.stringify(await updates.stage(args[2])));
    else throw Error('Use update check|status|stage <tag>|stage-local <directory>|source <owner/repo>|apply|rollback|recover');return;
  }
  if (existsSync(join(dataDir, migrationLock)) && ["serve", "login", "setup", "keys", "client"].includes(command)) throw new Error("Account migration is in progress.");
  const config = settings();
  const runtime = await import(runtimeUrl.href);
  runtime.validateBind(config.host, runtime.proxyApiKeys, config.accountGateway);
  if(command==='update'){
    if(!['apply','rollback'].includes(args[1])||args.length!==2)throw Error('Use update apply or update rollback');
    if(config.accountGateway)throw Error("Managed release activation is unavailable in account gateway mode. Use the host rollout guide.");
    const host=['0.0.0.0','::'].includes(config.host)?'127.0.0.1':config.host,base='http://'+(host.includes(':')?'['+host+']':host)+':'+config.port;
    const grant=runtime.operatorAccess.grant();const result=await fetch(base+'/v1/proxy/operator',{method:'POST',headers:{origin:base,'content-type':'application/json','x-m365-operator':grant.token},body:JSON.stringify({action:'update-'+args[1]}),signal:AbortSignal.timeout(30000)});
    if(!result.ok)throw Error('Update was not accepted; check staged release and runtime status');console.log(JSON.stringify(await result.json()));return;
  }
  if (command === "history") {
    const action = args[1], store = runtime.historyBackups;
    if (action === "backup" && args.length === 2) { protectDataDir(); console.log(JSON.stringify(await store.create(), null, 2)); }
    else if (action === "list" && args.length === 2) console.log(JSON.stringify(store.list(), null, 2));
    else if (action === "verify" && args.length === 3) console.log(JSON.stringify(await store.verify(args[2]), null, 2));
    else if (action === "restore" && (args.length === 3 || args.length === 6 && args[3] === "--apply" && args[4] === "--confirm" && args[5] === args[2])) {
      if (args.length === 6) protectDataDir();
      console.log(JSON.stringify(await store.restore(args[2], args.length === 6), null, 2));
    } else throw new Error("Use history backup|list|verify <id>|restore <id> [--apply --confirm <same id>]");
    return;
  }
  if (command === "operator") {
    if (args[1] !== "authorize" || args.length !== 2) throw new Error("Use operator authorize");
    protectDataDir();
    console.log(JSON.stringify({ ...runtime.operatorAccess.grant(), notice: "Paste into Dashboard Settings / Operator access. Expires in 15 minutes; a new grant invalidates the previous one. Application API keys stay optional." }, null, 2));
    return;
  }
  if (command === "keys") {
    const action = args[1], store = runtime.proxyApiKeys;
    if (["create", "revoke", "rename", "mode"].includes(action)) protectDataDir();
    if (action === "list" && args.length === 2) console.log(JSON.stringify(store.status(), null, 2));
    else if (action === "create" && args.length === 3) console.log(JSON.stringify({ ...store.create(args[2]), notice: "Save this token now; it is shown only once. Creating a key does not enable required-key mode." }, null, 2));
    else if (action === "revoke" && args.length === 3) { store.revoke(args[2]); console.log("Key revoked. " + (store.status().required ? "New requests require a valid active key." : "Keyless access remains allowed.")); }
    else if (action === "rename" && args.length === 4) { store.rename(args[2], args[3]); console.log("Key label updated; earlier request labels remain historical."); }
    else if (action === "mode" && args.length === 3 && ["optional", "required"].includes(args[2])) { store.mode(args[2] === "required"); console.log(JSON.stringify(store.status(), null, 2)); }
    else throw new Error("Use keys create <label>, list, revoke <id>, rename <id> <label>, or mode optional|required");
    return;
  }
  runtime.proxyApiKeys.status();
  if (command === "client") {
    if(args[1]==='profile'){
      const action=args[2];if(action==='list'&&args.length===3)console.log(JSON.stringify(runtime.clientProfiles.snapshot()));
      else if(action==='set'&&args.length===5){protectDataDir();console.log(JSON.stringify(runtime.clientProfiles.set(args[3],args[4])))}
      else if(action==='remove'&&args.length===4){protectDataDir();console.log(JSON.stringify(runtime.clientProfiles.set(args[3],null)))}
      else throw Error('Use client profile list|set <key-id> <model>|remove <key-id>');return;
    }
    if (args[1] === "info") {
      if (args.length !== 2) throw new Error("Use client info without additional arguments");
      const host = ["0.0.0.0", "::"].includes(config.host) ? "127.0.0.1" : config.host;
      console.log(JSON.stringify({ api: "OpenAI chat completions", baseUrl: `http://${host.includes(":") ? `[${host}]` : host}:${config.port}/v1`, authorization: runtime.proxyApiKeys.status().required ? "Authorization: Bearer <proxy API key>" : "No proxy key required; use a named key for application attribution, or a placeholder if needed", recommendedModel: "claude-sonnet", models: runtime.getAvailableModels(), verification: "No upstream request was sent" }, null, 2));
      return;
    }
    if (args[1] !== "setup" || !["pi", "openclaw"].includes(args[2])) throw new Error("Use client setup pi|openclaw [--config path] [--base-url URL] [--api-key-env NAME] [--dry-run] [--replace]");
    const client = args[2];
    const options = {};
    for (let i = 3; i < args.length; i++) {
      const flag = args[i];
      if (["--dry-run", "--replace"].includes(flag)) options[flag] = true;
      else if (["--config", "--base-url", "--api-key-env"].includes(flag) && args[i + 1] && !args[i + 1].startsWith("--")) options[flag] = args[++i];
      else throw new Error(`Unknown or incomplete client option: ${flag}`);
    }
    const defaultPath = client === "pi" ? join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "models.json") : process.env.OPENCLAW_CONFIG_PATH || join(process.env.OPENCLAW_STATE_DIR || join(homedir(), ".openclaw"), "openclaw.json");
    const path = resolve(options["--config"] || defaultPath);
    const host = ["0.0.0.0", "::"].includes(config.host) ? "127.0.0.1" : config.host;
    const url = options["--base-url"] || `http://${host.includes(":") ? `[${host}]` : host}:${config.port}/v1`;
    const setup = client === "pi" ? runtime.setupPiClient : runtime.setupOpenClawClient;
    const keyVariable = options["--api-key-env"];
    if (keyVariable && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyVariable)) throw new Error("Use an environment variable name for --api-key-env");
    const applicationKey = keyVariable ? process.env[keyVariable] : process.env.M365_API_KEY;
    if (keyVariable && !applicationKey) throw new Error("The selected API-key environment variable is empty");
    if (runtime.proxyApiKeys.status().required && !applicationKey) throw new Error("A named key is required; set an environment variable and select it with --api-key-env NAME");
    const result = setup(path, url, applicationKey || "", !!options["--dry-run"], !!options["--replace"]);
    console.log(JSON.stringify(result, null, 2));
    console.log(client === "pi" ? "Connect with: pi --provider m365 --model claude-sonnet" : options["--dry-run"] ? "Dry run only; no OpenClaw configuration was changed." : "OpenClaw provider m365 is configured; select m365/claude-sonnet in your client.");
    return;
  }
  if (command === "setup") {
    protectDataDir();
    if (!existsSync(configPath)) runtime.atomicWritePrivate(configPath, JSON.stringify(config, null, 2) + "\n");
    // A write probe fails early without touching any credential/cache file.
    const probe = join(dataDir, `.${randomUUID()}.write-check`);
    runtime.atomicWritePrivate(probe, "ok"); rmSync(probe);
    if (!existsSync(runtime.browserExecutable()) && !args.includes("--skip-browser")) {
      const require = createRequire(runtimeUrl);
      const cli = join(dirname(require.resolve("playwright/package.json")), "cli.js");
      run(process.execPath, [cli, "install", "chromium"]);
    }
    console.log(`Setup complete. Data: ${dataDir}\nNext: m365-proxy login, then m365-proxy serve`);
    return;
  }
  if (command === "login") {
    protectDataDir();
    process.env.M365_NO_INTERACTIVE = "0";
    process.env.M365_ENABLE_INTERACTIVE_APPROVAL = "1";
    await runtime.getToken();
    console.log("Sign-in complete. You can now run m365-proxy service install and m365-proxy service start.");
    return;
  }
  if (command === "doctor" || command === "diagnostics") {
    // Deliberately exclude cache contents, browser state, env dumps, logs and prompts.
    const status = { node: process.version, platform: process.platform, dataDir, configured: existsSync(configPath), builtServer: existsSync(join(root, ".output/server/index.mjs")), browserAvailable: existsSync(runtime.browserExecutable()), port: config.port, host: config.host, proxyKeyConfigured: !!process.env.M365_API_KEY || runtime.proxyApiKeys.status().keys.some(key => !key.revokedAt), proxyKeyRequired: runtime.proxyApiKeys.status().required };
    if (command === "doctor" && args.includes("--live")) {
      await runtime.getToken();
      status.authentication = runtime.authenticationStatus().status;
    }
    if (command === "diagnostics") {
      const output = resolve(args[1] || "m365-diagnostics.json");
      runtime.atomicWritePrivate(output, JSON.stringify(status, null, 2) + "\n");
      console.log(`Credential-free diagnostics: ${output}`);
    } else console.log(JSON.stringify(status, null, 2));
    if (!status.builtServer || !status.browserAvailable) process.exitCode = 1;
    return;
  }
  process.env.PORT = process.env.NITRO_PORT = String(config.port);
  process.env.HOST = process.env.NITRO_HOST = config.host;
  process.env.M365_NO_INTERACTIVE ??= "1";
  // Foreground server with a private, nonce-protected local shutdown request.
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const instance = { host: config.host, port: config.port, version: JSON.parse(readFileSync(existsSync(join(root,'manifest.json'))?join(root,'manifest.json'):join(root,'package.json'),'utf8')).version, pid: process.pid, executable: process.execPath, launcher, nonce: randomUUID(), started: new Date(Date.now() - process.uptime() * 1000).toISOString() };
  const instancePath = join(dataDir, "instance.json");
  const stopPath = join(dataDir, `shutdown-${instance.nonce}`);
  const timer = setInterval(() => { if (existsSync(stopPath)) { rmSync(stopPath, { force: true }); process.emit("SIGTERM"); } }, 500);
  timer.unref();
  // Don't overwrite another instance's control record.
  if (existsSync(instancePath)) {
    const previous = JSON.parse(readFileSync(instancePath, "utf8"));
    let alive = false;
    try { process.kill(previous.pid, 0); alive = true; } catch (error) { if (error.code !== "ESRCH") alive = true; }
    if (alive) throw new Error("Another proxy instance is recorded in this data directory; stop it before starting another");
    rmSync(instancePath);
  }
  writeFileSync(instancePath, JSON.stringify(instance), { flag: "wx", mode: 0o600 });
  process.on("exit", () => {
    try { if (JSON.parse(readFileSync(instancePath, "utf8")).nonce === instance.nonce) rmSync(instancePath); } catch {}
    clearInterval(timer);
  });
  if (existsSync(join(dataDir, migrationLock)) || config.accountGateway !== settings().accountGateway) {
    throw new Error("Account migration changed or locked configuration during startup. Restart after maintenance.");
  }
  if (existsSync(join(dataDir, "history-maintenance.lock"))) throw new Error("History restore maintenance is in progress. Inspect the lock before starting.");
  runtime.registerServiceController(serviceController({ root, launcher, dataDir, instance }));
  let gateway;
  if (config.accountGateway) {
    const routing = new runtime.AccountRoutingStore(dataDir);
    routing.read();
    gateway = new runtime.AccountGateway({
      keys: runtime.proxyApiKeys, routing, affinity: new runtime.AffinityStore(dataDir),
      enrollment: createDashboardEnrollment({ root, dataDir, nodePath: process.execPath }),
      workers: new runtime.AccountWorkerClient({
        dataDir, workerPath: join(root, "bin/account-worker.mjs"), modelCatalog: runtime.modelRouteSnapshot,
        accountBinding: id => routing.read().policy.accounts.find(account => account.id === id)?.identityRef,
      }),
    });
    runtime.registerAccountGateway(gateway);
  }
  try { await import(pathToFileURL(join(root, ".output/server/index.mjs")).href); }
  catch (error) { await gateway?.close(); throw error; }
}
