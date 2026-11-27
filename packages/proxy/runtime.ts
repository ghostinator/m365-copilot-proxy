export { getToken, authenticationStatus, statePaths, atomicWritePrivate, withLoginLock, getAvailableModels, modelRouteSnapshot } from "@m365-copilot/core";
export { validateBind } from "@m365-copilot/proxy-lib";
export { setupPiClient, setupOpenClawClient } from "@m365-copilot/proxy-lib";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
export function browserExecutable() { return process.env.CHROMIUM_PATH || chromium.executablePath(); }

export { proxyApiKeys, clientProfiles } from "@m365-copilot/proxy-lib";

export { operatorAccess, registerServiceController, AccountGateway, AccountRoutingStore, AffinityStore, registerAccountGateway } from "@m365-copilot/proxy-lib";

export { historyBackups } from "@m365-copilot/proxy-lib";

export { authenticationAccountKey, authenticationTenantEvidence, cachedMigrationAccount, BoundAccountError, enrollAuthenticationAccount } from "@m365-copilot/core";
export { AccountWorkerClient, accountDataRoot, accountModelFingerprint, accountProcessEnv, readAccountBinding, runAccountWorker, SessionPool, handleChatCompletion, withAccountEnrollment } from "@m365-copilot/proxy-lib";
