import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { fork } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import assert from "node:assert/strict";

const directory = mkdtempSync(join(tmpdir(), "m365-installed-worker-"));
try {
  const bin = join(directory, "bin");
  const output = join(directory, ".output", "server");
  mkdirSync(bin);
  mkdirSync(output, { recursive: true });
  const entry = join(bin, "account-worker.mjs");
  copyFileSync(new URL("../packages/proxy/bin/account-worker.mjs", import.meta.url), entry);
  writeFileSync(join(output, "runtime.mjs"), `
    export { runAccountWorker } from ${JSON.stringify(new URL("../packages/proxy-lib/dist/index.mjs", import.meta.url).href)};
    export async function getToken() { return 'fake-token'; }
    export function accountModelFingerprint() { return "fixture"; }
    export function authenticationStatus() { return { status: "ready" }; }
    export function authenticationAccountKey() { return process.env.M365_BOUND_ACCOUNT_KEY; }
    export class SessionPool { close() {} }
    let admitted = false;
    export async function handleChatCompletion(body, pool, { workerTrace }) {
      assertAdmission();
      admitted = true;
      workerTrace.upstream(body.model);
      const release = () => { admitted = false; workerTrace.released(); };
      let payloadSent = false;
      return new Response(new ReadableStream({
        pull(controller) {
          if (!payloadSent) { controller.enqueue(new Uint8Array(150_000)); payloadSent = true; }
          else { controller.close(); release(); }
        },
        cancel: release,
      }, { highWaterMark: 0 }), { headers: { 'Content-Type': 'application/octet-stream' } });
    }
    function assertAdmission() { if (admitted) throw new Error("Previous request still admitted"); }
  `);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^M365_/i.test(key)));
  const child = fork(entry, [], { env: { ...env, M365_DATA_DIR: directory, M365_BOUND_ACCOUNT_KEY: "tenant:fixture" }, execArgv: [], serialization: "advanced", stdio: ["ignore", "ignore", "inherit", "ipc"] });
  try {
    const queue = [];
    child.on("message", frame => queue.push(frame));
    const next = async () => {
      for (let i = 0; i < 250; i++) {
        if (queue.length) return queue.shift();
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail("account worker did not send a frame");
    };
    const frame = { version: 1, nonce: "fixture-launch" };
    const send = message => child.send({ ...frame, ...message });
    send({ type: "init" });
    assert.equal((await next()).accountKey, "tenant:fixture");
    const request = { type: "run", requestId: "a", keyId: "legacy", assignmentId: "assignment", body: { model: "gpt-5.5", messages: [{ role: "user", content: "fixture" }] } };
    send(request);
    assert.equal((await next()).type, "headers");
    const first = await next();
    assert.equal(first.bytes.byteLength, 65536);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(queue, []);
    send({ type: "cancel", requestId: "a" });
    assert.equal((await next()).completion.status, 499);
    send(request);
    assert.equal((await next()).status, 200);
    for (const length of [65536, 65536, 18928]) {
      const chunk = await next();
      assert.equal(chunk.bytes.byteLength, length);
      send({ type: "ack", requestId: "a", sequence: chunk.sequence });
    }
    assert.equal((await next()).completion.upstreamAttempts, 1);
    const closed = once(child, "exit");
    send({ type: "close" });
    assert.equal((await closed)[0], 0);
  } finally {
    if (child.exitCode === null) child.kill();
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
