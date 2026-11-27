import { join } from "node:path";
import { rmSync, writeFileSync } from "node:fs";
import { getToken, createLogger, startAuthenticationMaintenance, enablePriorityAccessPersistence, CONFIG_DIR } from "@m365-copilot/core";
import { pool } from "../server-pool";
import { accountGateway, validateBind, httpActivity, proxyApiKeys } from "@m365-copilot/proxy-lib";

/**
 * Authenticate against M365 once, at server startup. A failure here throws and
 * aborts boot — the equivalent of the old binary's `process.exit(1)` on auth
 * failure, so the server never comes up half-broken.
 */
export default defineNitroPlugin((app) => {
  process.env.HOST ??= "127.0.0.1";
  process.env.NITRO_HOST ??= process.env.HOST;
  validateBind(process.env.NITRO_HOST);
  const gateway = accountGateway();
  if (gateway) {
    gateway.readiness();
    httpActivity.sources.alerts.start();
    httpActivity.sources.backups.start();
    httpActivity.sources.storageHistory.start();
    app.hooks.hook("close", async () => {
      await gateway.close();
      httpActivity.sources.storageHistory.close();
      await httpActivity.sources.backups.close();
      httpActivity.sources.alerts.close();
      pool.close();
      httpActivity.sources.flush();
    });
    process.once("exit", () => httpActivity.sources.close());
    return;
  }
  if (process.env.M365_ACCOUNT_GATEWAY === "1") throw new Error("Account gateway mode requires the standalone launcher.");
  createLogger("startup").info(`Listening on ${process.env.NITRO_HOST}; API key ${proxyApiKeys.status().required ? "required" : "NOT required (loopback/explicitly allowed only)"}`);
  enablePriorityAccessPersistence(join(CONFIG_DIR, "priority-access.json"));
  httpActivity.sources.alerts.start();
  // Nitro 2 does not await async plugins. Own the rejection and fail the process;
  // readiness remains 503 until getToken has completed successfully.
  void getToken().then(() => { rmSync(join(CONFIG_DIR, "needs-login"), { force: true }); httpActivity.sources.backups.start(); httpActivity.sources.storageHistory.start(); }).catch((err: Error) => {
    createLogger("startup").error(`Authentication failed: ${err.message}. Run m365-proxy login, then restart.`);
    pool.close();
    try { writeFileSync(join(CONFIG_DIR, "needs-login"), new Date().toISOString()); } catch { /* best effort: only the Windows watchdog reads it */ }
    process.exit(78); // configuration/auth recovery needs a human, not rapid retries
  });
  // Keep readiness valid across idle token expiry, without generating chat turns
  // or repeatedly launching a browser when a tenant requires human reapproval.
  const stopMaintenance = startAuthenticationMaintenance();
  app.hooks.hook("close", async () => { httpActivity.sources.storageHistory.close(); await httpActivity.sources.backups.close(); stopMaintenance(); httpActivity.sources.alerts.close(); pool.close(); httpActivity.sources.flush(); });
  // Late HTTP finish/close events can still arrive while Nitro drains sockets.
  // Keep collecting until the process exits, then synchronously flush and close.
  process.once("exit", () => httpActivity.sources.close());
});
