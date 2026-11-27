import { existsSync } from "node:fs";
import { join } from "node:path";
import * as runtime from "../.output/server/runtime.mjs";

if (process.argv.length === 3 && process.argv[2] === "--enroll" && !process.connected) {
  const directory = runtime.statePaths().dataDir;
  const binding = join(directory, "identity.json");
  await runtime.withAccountEnrollment(directory, async profile => {
    const expected = existsSync(binding) ? runtime.readAccountBinding(directory) : null;
    const accountKey = await runtime.enrollAuthenticationAccount(expected, profile);
    runtime.atomicWritePrivate(binding, JSON.stringify({ version: 1, accountKey }) + "\n");
  });
} else {
  if (!process.connected) throw new Error("Account worker requires private IPC");
  const pool = new runtime.SessionPool();
  runtime.runAccountWorker({
    authenticate: runtime.getToken,
    accountKey: runtime.authenticationAccountKey,
    tenantEvidence: runtime.authenticationTenantEvidence,
    authRequired: error => error === undefined
      ? runtime.authenticationStatus().status === "auth_required"
      : error instanceof runtime.BoundAccountError,
    modelFingerprint: runtime.accountModelFingerprint,
    handle: (body, request, signal, workerTrace) => runtime.handleChatCompletion(body, pool, {
      callerId: request.keyId,
      conversationId: request.assignmentId,
      signal,
      workerTrace,
      allowModelFallback: false,
      maxUpstreamAttempts: request.verification ? 1 : undefined,
    }),
    close: () => pool.close(),
  });
}
