import { closeSync, existsSync, openSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import * as runtime from "../.output/server/runtime.mjs";

if (process.argv.length === 3 && process.argv[2] === "--enroll" && !process.connected) {
  const directory = runtime.statePaths().dataDir;
  const binding = join(directory, "identity.json");
  const lock = join(directory, ".enrollment.lock");
  const fd = openSync(lock, "wx", 0o600);
  try {
    const expected = existsSync(binding) ? runtime.readAccountBinding(directory) : null;
    const accountKey = await runtime.enrollAuthenticationAccount(expected);
    runtime.atomicWritePrivate(binding, JSON.stringify({ version: 1, accountKey }) + "\n");
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
} else {
  if (!process.connected) throw new Error("Account worker requires private IPC");
  const pool = new runtime.SessionPool();
  runtime.runAccountWorker({
    authenticate: runtime.getToken,
    accountKey: runtime.authenticationAccountKey,
    authRequired: error => error === undefined
      ? runtime.authenticationStatus().status === "auth_required"
      : error instanceof runtime.BoundAccountError,
    modelFingerprint: runtime.accountModelFingerprint,
    handle: (body, request, signal, workerTrace) => runtime.handleChatCompletion(body, pool, {
      callerId: request.keyId,
      conversationId: request.assignmentId,
      signal,
      workerTrace,
    }),
    close: () => pool.close(),
  });
}
