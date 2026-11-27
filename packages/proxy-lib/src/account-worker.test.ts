import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccountWorkerClient, withAccountEnrollment } from "./account-worker.js";

let dir: string;
let workers: AccountWorkerClient;

const bindingFor = (id: string) => createHash("sha256").update(id).digest("hex");
const request = { requestId: "test-request", assignmentId: "test-assignment", keyId: "legacy", body: { model: "gpt-5.5", messages: [{ role: "user" as const, content: "hello" }] } };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "m365-worker-"));
  for (const id of ["alpha", "beta", "wrong", "missing", "restart", "registry"]) {
    const root = join(dir, "accounts", id);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const accountKey = bindingFor(id);
    writeFileSync(join(root, "identity.json"), JSON.stringify({ version: 1, accountKey }));
    if (id !== "missing") writeFileSync(join(root, "fixture-cache"), id === "wrong" ? "wrong identity" : accountKey);
  }
  const script = join(dir, "fixture.mjs");
  writeFileSync(script, `
    import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
    import { join, basename } from 'node:path';
    const root = process.env.M365_DATA_DIR;
    const id = basename(root);
    process.on('message', frame => {
      const { version, nonce, requestId, sequence } = frame;
      const send = message => process.send({ version, nonce, requestId, ...message });
      if (frame.type === 'init') {
        appendFileSync(join(root, 'launches'), 'init\\n');
        if (id === 'restart' && !existsSync(join(root, 'restarted'))) {
          writeFileSync(join(root, 'restarted'), 'yes');
          process.exit(1);
        }
        if (id === 'restart') process.send({ version, nonce: 'stale', type: 'ready', accountKey: 'mismatched' });
        if (id === 'missing') send({type:'sign-in-required', detail:'secret'});
        else send({type:'ready', accountKey:readFileSync(join(root,'fixture-cache'),'utf8'), modelFingerprint:id === 'registry' ? 'stale-registry' : 'fixture'});
      }
      if (frame.type === 'run') {
        appendFileSync(join(root,'requests'), 'run\\n');
        send({type:'headers', status:200, headers:[['Content-Type','text/plain'], ['Set-Cookie','private']]});
        send({type:'chunk', bytes:Buffer.from(id), sequence:0});
      }
      if (frame.type === 'ack') {
        appendFileSync(join(root,'requests'), 'ack\\n');
        send({type:'done', completion:{status:200, upstreamAttempts:1, upstreamFailures:0, model:'gpt-5.5', quota:{exhaustedUntil: id === 'beta' ? null : 123}}});
      }
      if (frame.type === 'cancel') {
        appendFileSync(join(root,'requests'), 'cancel\\n');
        const quota = requestId === 'known-reset' ? {exhaustedUntil: Date.UTC(2099,0,1)}
          : requestId === 'invalid-reset' ? {exhaustedUntil: 'invalid'} : undefined;
        send({type:'done', completion:{status:499, upstreamAttempts:1, upstreamFailures:0, model:'gpt-5.5', quota}});
      }
      if (frame.type === 'close') process.disconnect();
    });
  `);
  workers = new AccountWorkerClient({ dataDir: dir, workerPath: script, modelFingerprint: () => "fixture", accountBinding: bindingFor });
});
afterEach(async () => {
  await workers?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("account workers", () => {
  it("recovers a stale enrollment lock and rejects a live lock", async () => {
    const directory = join(dir, "accounts", "alpha");
    const path = join(directory, ".enrollment.login-lock");
    writeFileSync(path, String(process.pid));
    await expect(withAccountEnrollment(directory, async () => {})).rejects.toThrow(/in use/);
    const exited = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
    expect(exited.status).toBe(0);
    writeFileSync(path, String(exited.pid));
    await expect(withAccountEnrollment(directory, async () => "enrolled")).resolves.toBe("enrolled");
    expect(() => readFileSync(path)).toThrow(/ENOENT/);
  });

  it("uses and removes an empty private profile while leaving residual Chromium state alone", async () => {
    const directory = join(dir, "accounts", "alpha");
    const residual = join(directory, "browser-profile");
    mkdirSync(residual);
    const singleton = join(residual, "SingletonLock");
    symlinkSync(join(dir, "accounts", "beta"), singleton, process.platform === "win32" ? "junction" : "dir");
    let profile: string | undefined;
    await expect(withAccountEnrollment(directory, async path => {
      profile = path;
      expect(dirname(path)).toBe(realpathSync.native(directory));
      expect(readdirSync(path)).toEqual([]);
      if (process.platform !== "win32") expect(lstatSync(path).mode & 0o077).toBe(0);
      writeFileSync(join(path, "generated"), "test");
      throw new Error("login interrupted");
    })).rejects.toThrow("login interrupted");
    expect(profile).toBeDefined();
    expect(lstatSync(profile!, { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(singleton).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(dir, "accounts", "beta", "fixture-cache"), "utf8")).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects a mismatched launch and keeps sign-in failures isolated", async () => {
    expect(await workers.start("alpha")).toEqual({ state: "ready" });
    expect(await workers.start("wrong")).toEqual({ state: "sign-in-required" });
    expect(await workers.start("missing")).toEqual({ state: "sign-in-required" });
    await expect(workers.run("wrong", request)).rejects.toThrow("unavailable");
    expect(() => readFileSync(join(dir, "accounts", "wrong", "requests"))).toThrow(/ENOENT/);
    expect(workers.status("alpha")).toEqual({ state: "ready" });
    expect(() => workers.status("../alpha")).not.toThrow();
  });

  it("rejects redirected account roots and mismatched model registries", async () => {
    symlinkSync(join(dir, "accounts", "alpha"), join(dir, "accounts", "redirect"), process.platform === "win32" ? "junction" : "dir");
    expect((await workers.start("redirect")).state).toBe("sign-in-required");
    expect((await workers.start("registry")).state).toBe("unavailable");
    await expect(workers.run("registry", request)).rejects.toThrow("unavailable");
  });

  it("stops using a worker after its identity binding changes", async () => {
    await workers.start("alpha");
    const binding = join(dir, "accounts", "alpha", "identity.json");
    writeFileSync(binding, JSON.stringify({ version: 1, accountKey: "a".repeat(64) }));
    expect(workers.status("alpha").state).toBe("sign-in-required");
    await expect(workers.run("alpha", request)).rejects.toThrow("unavailable");
  });

  it("rejects a different enrolled principal after restarting a worker under the same account ID", async () => {
    const restart = () => new AccountWorkerClient({
      dataDir: dir, workerPath: join(dir, "fixture.mjs"), modelFingerprint: () => "fixture", accountBinding: bindingFor,
    });
    await workers.close();
    workers = restart();
    expect(await workers.start("alpha")).toEqual({ state: "ready" });
    await workers.close();

    const root = join(dir, "accounts", "alpha");
    const accountKey = "f".repeat(64);
    writeFileSync(join(root, "identity.json"), JSON.stringify({ version: 1, accountKey }));
    writeFileSync(join(root, "fixture-cache"), accountKey);
    workers = restart();
    expect(await workers.start("alpha")).toEqual({ state: "sign-in-required" });
    expect(readFileSync(join(root, "launches"), "utf8")).toBe("init\n");
    await expect(workers.run("alpha", request)).rejects.toThrow("unavailable");
  });

  it("ignores a stale nonce after a crash and replacement launch", async () => {
    expect(await workers.start("restart")).toEqual({ state: "unavailable" });
    await expect.poll(() => workers.status("restart").state, { timeout: 4000 }).toBe("ready");
  });

  it("keeps quota signals separate and holds chunks until consumption", async () => {
    await workers.start("alpha");
    await workers.start("beta");
    for (const [id, reset] of [["alpha", 123], ["beta", null]] as const) {
      const reply = await workers.run(id, request);
      let complete = false;
      void reply.completion.then(() => { complete = true; });
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(complete).toBe(false);
      expect(reply.headers.has("set-cookie")).toBe(false);
      expect(await new Response(reply.body).text()).toBe(id);
      expect((await reply.completion).quota?.exhaustedUntil).toBe(reset);
    }
  });

  it("retains a valid reset discovered before the client cancelled", async () => {
    await workers.start("alpha");
    await workers.start("beta");
    const invalid = await workers.run("beta", { ...request, requestId: "invalid-reset" });
    await invalid.body.cancel();
    expect((await invalid.completion).status).toBe(499);
    expect(workers.status("beta").exhaustedUntilByModel).toBeUndefined();
    const known = await workers.run("alpha", { ...request, requestId: "known-reset" });
    await known.body.cancel();
    expect((await known.completion).status).toBe(499);
    expect(workers.status("alpha").exhaustedUntilByModel?.["gpt-5.5"]).toBe(Date.UTC(2099, 0, 1));
    expect(workers.status("beta").exhaustedUntilByModel).toBeUndefined();
  });

  it("retires a stale registry only after the admitted stream finishes", async () => {
    let fingerprint = "fixture";
    await workers.close();
    workers = new AccountWorkerClient({ dataDir: dir, workerPath: join(dir, "fixture.mjs"), modelFingerprint: () => fingerprint, accountBinding: bindingFor });
    expect(await workers.start("alpha")).toEqual({ state: "ready" });
    const reply = await workers.run("alpha", request);
    fingerprint = "replacement";
    expect(workers.status("alpha").state).toBe("unavailable");
    expect((await workers.start("alpha")).state).toBe("unavailable");
    await expect(workers.run("alpha", { ...request, requestId: "another" })).rejects.toThrow("unavailable");
    expect(await new Response(reply.body).text()).toBe("alpha");
    expect((await reply.completion).status).toBe(200);
    fingerprint = "fixture";
    await expect.poll(() => workers.status("alpha").state, { timeout: 4000 }).toBe("ready");
    expect(readFileSync(join(dir, "accounts", "alpha", "launches"), "utf8")).toBe("init\ninit\n");
  });

  it("sends cancellation before releasing the request ID", async () => {
    await workers.start("alpha");
    const reply = await workers.run("alpha", request);
    await reply.body.cancel();
    expect((await reply.completion).status).toBe(499);
    const replacement = await workers.run("alpha", request);
    await replacement.body.cancel();
    await replacement.completion;
  });
});
