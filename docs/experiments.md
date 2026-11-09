# Experiments — a runnable catalog

## October 26 verification probes

Build first: `pnpm build`. Run live probes individually, sequentially, with at
least 60 seconds between fresh conversation starts. Stop on throttle/credit walls.
These commands describe the recorded Windows run with native Node, managed Pi
and Git Bash; the new Pi harness assumes that install layout. Existing Nix probes
retain their dev-shell instructions. Never commit private temp traffic or auth files.

```powershell
node scripts/offline-handler-contract-probe.mjs
$env:M365_LIVE='1'
node scripts/research/live-local-crud-probe.mjs
# Separate run, after cooldown:
node scripts/research/live-session-follow-up.mjs
# Separate run, after cooldown:
node scripts/research/live-local-crud-probe.mjs --http-cancel
# Separate run, after cooldown:
node scripts/research/live-deepwork-route-probe.mjs
```

Each live script asserts its result and prints a private evidence directory. CRUD
uses a dedicated rebuilt Nitro server on loopback port 42819 and disposable Pi
fixtures; `--http-cancel` instead tests a real SSE disconnect and full-history
recovery. Session follow-up uses direct rebuilt core sessions, two temporary/history
conditions and fresh nonces. DeepWork substitutes a literal wire tone only inside
the probe, rejects an invented-tone control, limits upstream sends and validates
a real local read/result loop. It does not install a model mapping.

Read [the measured outcomes and corrected probes](research/research-verification-2026-10-26.md)
before interpreting a failure. HTTP-200 alone is insufficient; exact values,
independent file checks, Stop evidence and the final result must agree.

Reusable experiments for this project. Each is a **hypothesis + an exact way to
run it + how to read the result**. This is the "press go" layer; the messy
thinking lives in [`hypotheses.md`](hypotheses.md), confirmed facts in
[`m365-copilot-api.md`](m365-copilot-api.md).

> **Science discipline (see `AGENTS.md`):** change ONE variable, give it a
> `--label`, record the number. Don't trust small differences at `n=1` — use
> `--repeat`. **Run comparative experiments on a RESTED account** — degradation
> (api doc §7) makes `Disengaged` look like a format/prompt failure and poisons
> A/Bs. Pace requests; if `Disengaged`/empty spikes across *fresh* conversations,
> stop and wait ~15 min.

## Setup

```sh
pnpm build && pnpm run proxy 4141          # one shell; add env flags per experiment
# probes: M365_NO_INTERACTIVE=1 CHROMIUM_PATH=$(which chromium) node scripts/<probe>.mjs
# bench:  node scripts/bench/run.mjs --base-url http://localhost:4141/v1 --model <id> --label <name>
```

Bench scorecards land in `scripts/bench/out/<label>-<ts>.json` — diff them.

---

## A. Tool-call compliance — the headline problem (baseline: 0/5, §8.12)

The model prose-hallucinates instead of emitting tool JSON. Goal: any config that
gets a non-zero `SOLVED` / tool-call rate. **Always diff against the magic baseline.**

### E-C0 — Re-baseline (run first, on a rested account)
- **Why:** the `0/5` was measured while degraded; confirm it holds when fresh.
- **Run:** `node scripts/bench/run.mjs --model m365-copilot --label baseline --repeat 2`
- **Read:** `SOLVED %` + outcome mix. If still ~0 with few disengages → the prose
  failure is real (not throttle). If disengages vanish but prose stays → confirms
  the two failure modes are independent.
- **Cost:** ~25–50 msgs.

### E-C1 — Fenced format vs JSON  ✅ RESOLVED (JSON deleted)
- **Hypothesis (H4):** the model emits ` ```bash `/` ```edit ` blocks far more readily
  than `{"tool":...}` JSON. **Confirmed and then some** — fenced is now the *only* format;
  the JSON format was removed (it scored 0/5 on real agentic tasks). See E-C1b for the win.
- Format per tool: fence info-string = tool name, scalar args as `key: value` header lines,
  one free-form body arg as the fence body, an `old`/`new` pair as an aider-style
  `SEARCH/REPLACE` diff. Code: `packages/core/src/fenced.ts`, wired via `tools.ts`/`agent.ts`.
- **Known weakness:** a `write_file` body that itself contains a ` ``` ` fence can't be
  carried unambiguously — but in practice the model routes file writes through ```` ```bash ````
  heredocs (shell-routing), which sidesteps it.

### E-C1b — Shell-routing ⭐ THE WIN (June 14, hypotheses F12)
- **Result:** fenced format + the proxy's shell-first framing turns 0/5 into real
  multi-turn agent loops (verified 9-tool-call `fix-bug` solve on a NEUTRAL harness
  prompt). The model won't "be an agent" but will write ```bash; the proxy routes
  that block to the harness's shell tool (any name) and executes it. **Shipped as the
  default** (no env flag — fenced + shell-routing is the only path).
- **Run (winning config):**
  ```sh
  pnpm build && pnpm run proxy 4141   # fenced + shell framing are the default
  node scripts/bench/run.mjs --model m365-copilot --label tier1-neutral --tasks fix-bug,count-lines
  ```
- **New bench knobs (this session):** `--system <file>` / `BENCH_SEED=ls|cat`; prompt
  hypotheses live in `scripts/bench/prompts/p*.txt` (p0 neutral … p8/p9 bash-elicitation).
- **Read:** any multi-turn ```bash loop ending in a verifier pass. **Cost:** ~10 msgs
  but **2 threads** — mind F13 thread-throttle; keep runs small and spaced.
- **Caveat:** fakeable create-tasks (count-lines, fizzbuzz) still hallucinate; unfakeable
  ones (fix-bug, find-needle, edit-config) solve. See hypotheses §9 "Remaining gap".

### E-C2 — Task-type sensitivity
- **Hypothesis:** fakeable tasks (fizzbuzz, count-lines) hallucinate success;
  unfakeable tasks (find-needle, fix-bug, edit-config) disengage. Compliance
  depends on whether the model *can* fake an answer.
- **Run:** `--tasks fizzbuzz,count-lines --label fakeable` vs
  `--tasks find-needle,fix-bug,edit-config --label unfakeable`.
- **Read:** outcome mix per group. Confirms the §8.12 pattern; tells us whether
  "force a tool" framing should target fakeable tasks specifically.
- **Cost:** ~15 msgs.

### E-C3 — Anti-hallucination framing
- **Hypothesis:** a system/agent prompt that asserts the model has *no* prior
  knowledge of the sandbox ("the filesystem is unknown to you; you MUST inspect it;
  any claim about a file's contents without a tool_response is a hard error")
  lowers prose-hallucination.
- **Build:** variant of `getAgentInstructions` (or pass via the harness system
  prompt in `scripts/bench/run.mjs` `SYSTEM`).
- **Run:** bench A/B.  **Read:** SOLVED + prose-count delta.  **Cost:** ~25 msgs.

### E-C4 — `tool_choice` enforcement
- **Hypothesis:** sending `tool_choice:"required"` raises tool-call rate on
  actionable tasks (vs the false-bash foot-gun the docs found on prose questions —
  F3 — which the bench's tasks avoid, since all are actionable).
- **Run:** the bench always sends tools; add a flag to set `tool_choice` in the
  request, A/B.  **Read:** SOLVED delta.  **Cost:** ~25 msgs.

### E-C5 — Model comparison (agent path)
- **Hypothesis:** `gpt-5.5` (or another `*_Chat` tone) complies better than `magic` on the
  agent path. (Claude is **not** testable here — the agent forces GPT / disengages,
  §5; it's plain-chat only.)
- **Run:** `--model m365-copilot --label magic` vs `--model gpt-5.5 --label gpt55`
  vs `--model gpt-5.4-quick --label gpt54chat`. (Not `quick`: it now aliases `gpt-5.5`,
  so it would repeat the second arm — hypotheses §19.)
- **Read:** SOLVED per model.  **Cost:** ~25 msgs/model.

---

## B. Throttle / degradation (api doc §7)

### E-T1 — Characterise the throttle  (`scripts/research/throttle-probe.mjs`)
- **Hypothesis (H8.20):** account degradation is request-rate (RPM) driven with a
  recovery window — staying under some RPM avoids it.
- **Run:** `M365_NO_INTERACTIVE=1 CHROMIUM_PATH=$(which chromium) node scripts/research/throttle-probe.mjs --rpm 30 --max 25 --recover`
  Sweep `--rpm 10 / 30 / 60 / 120`.
- **Read:** request index where `Disengaged`/empty onset begins per RPM, and the
  recovery delay. Output → a safe client-side pacing config (requests/min the proxy
  should self-limit to).
- **Cost:** up to `--max` msgs/run (bursty by design).

### E-T2 — Is degradation grounding-path dependent?
- **Hypothesis (H8.8):** tenant-graph-grounded turns degrade sooner than ungrounded
  ones. (Pairs with E-O1's search toggle.)
- **Run:** throttle-probe with `plugins:[]` vs default Bing; compare onset.
- **Cost:** bursty.

### E-T3 — Does a fresh login clear throttle, or is it just idle time?  (`scripts/throttle-recovery-ab.mjs`)
- **Hypothesis (H-R1, §11):** re-auth does NOT clear thread-rate throttle (it's
  `oid`-keyed); F13's "fresh login recovered it" was confounded by ~4 min of rest.
  If true, auto-reauth is pure downside — it carries all the F25 login-fingerprint
  flag-risk for zero throttle benefit.
- **Run (needs a DEGRADED account):**
  `CHROMIUM_PATH=$(which chromium) node scripts/throttle-recovery-ab.mjs --rounds=12 --gap=45`
  Add `--induce=20` to force degradation first (burns ~20 threads). Within-episode
  two-token control: OLD (cache) vs NEW (fresh login), same `oid`, alternated probes.
- **Read:** the printed `verdict` — `H-R1_CONFIRMED_TOKEN_IRRELEVANT` (both recover
  together) vs `H-R1_REJECTED_TOKEN_IS_LEVER` (NEW recovers ≥2 rounds earlier).
- **Cost:** ~2 threads/round + one full login. Refuses to run on a rested account.

---

## C. License-free capability unlocks (optionsSets — §8.1)

All run with `scripts/research/_probe-chat.mjs` overrides; no license needed.

### E-O1 — Web-search toggle (H8.9)
- **Run:** a probe sending `plugins:[]` + `optionsSets:["nosearchall"]` vs default;
  same fresh-fact question.  **Read:** `InternalSearchQuery` frames + latency only
  in the search-on arm.  **Cost:** ~4 msgs.

### E-O2 — Memory / custom-instructions (H8.14)
- **Run:** `optionsSets:["add_custom_instructions","update_memory_plugin",
  "enable_inferred_memory_read"]`; turn 1 plant a code word, NEW conversation ask
  for it.  **Read:** recalled across conversations vs not.  **Cost:** ~3 msgs.

### E-O3 — Image input (H8.10)
- **Run:** POST a PNG to the substrate `UploadFile` endpoint (see PyRIT), attach
  `messageAnnotations`, ask "what's in this image?".  **Read:** pixel-level vision
  vs filename echo.  **Cost:** ~3 msgs.  **Needs:** the upload-flow probe.

### E-O4 — Code interpreter regression (already wired)
- **Run:** `node scripts/research/code-interpreter-probe.mjs` — SHA-256 oracle.
- **Read:** correct digest = real Python.  **Cost:** 1 msg. Use as a smoke test
  that the agent-less optionsSets path still works after changes.

---

## D. Limits / regression (confirmed once — re-run to catch M365 changes)

### E-L1 — Input ceiling / retrieval depth (F9/F10)
- **Run:** `node scripts/research/input-size-bisect.mjs` ; `code-interp-egress`-style needle
  tests.  **Read:** still ≥500k-token accept, dispersed-fact recall, benign size
  never disengages.  **Cost:** ~6 msgs.

### E-L2 — Output ceiling (F9)
- **Run:** essay word-target probe (output-ceiling-probe is integer-only; use an
  incompressible task).  **Read:** still wraps ~3k tokens.  **Cost:** ~2 msgs.

### E-L3 — Disengaged tool-count threshold (F6)
- **Hypothesis:** find the tool-count at which a *clean* (non-jailbreak) tool block
  disengages. Note: §8.12 showed tool *count* doesn't change the 0-compliance, but
  the disengage threshold is a separate axis.
- **Run:** `frame-dump-probe.mjs --many-tools` style, escalating tool count, watch
  `dea_violation` + `messageType`.  **Cost:** ~1 msg/step.

---

## E. Claude Sonnet 5 (paid scenario — §21)

Sonnet 5 is the `Claude_Sonnet_5` tone since 2026-10-06; `Claude_Sonnet` on the paid scenario is now
Sonnet 5.5, which has the same sandbox and a metered budget (80/day) — §26.

### E-S1 — What gates Sonnet 5's own sandbox tools? (F36)
- **Hypothesis:** some client-side field turns `bash_tool`/`create_file` off. Falsified so far for
  optionsSets, plugins, variants and `allowedMessageTypes`; next candidates: `gptDefinitions`,
  `clientOverrides.capabilities`, a different `clientInfo.clientPlatform`.
- **Run:** `node scripts/research/sonnet5-native-tools-probe.mjs pwd-proxy,pwd-none,pwd-bare,pwd-noprogress`
  (add a cell per candidate; `TONE=Claude_Sonnet` probes Sonnet 5.5 and spends its budget). **Read:** `native tool calls: N` and whether the reply says
  `/home/claude`. **Cost:** 1 fresh thread per cell — needs a paid seat.

### E-S2 — Framing sweep for Sonnet 5 (F37, F43)
- **Done:** `relay_inline` (the relay note inside the first `<user>` block) is falsified: 1/20 vs
  relay's 9/10 in the same session (F43). The variant was removed; F43 gives its prompt layout.
- **Hypothesis under test next (H-opening):** Sonnet 5 settles provenance from how the real message
  opens. Needs two single-change variants registered in `fenced.ts`: (a) relay with the harness
  block moved first, note still untagged; (b) the `<user>`-tagged note + task first, harness block
  after. Predicted: (a) fails like relay_inline, (b) works like relay.
- **Run:** `ARMS="<a> default <b> <a>" TAG=s5c bash scripts/bench/sonnet5-sweep.sh` (it starts
  a proxy per arm), alternating so each variant has a concurrent relay control.
  (`scripts/bench/phase-sweep.sh` now does the proxy and archiving too, and
  `scripts/bench/analyze-arms.mjs` reads the result back; see scripts/bench/README.md.)
  **Read:** SOLVED per arm, then `ChainOfThoughtSummary` frames in the archived
  `~/.config/opencode-m365/s5-sweep/<tag>-<n>-<arm>-frames` for *why* each miss refused.
  **Cost:** ~12 fresh threads per arm; ~190 threads in one day tripped `PerUserThrottled` (F40),
  so run at most ~8 arms per account per day.

---

## Adding an experiment

### Offline lifecycle and packaging regression suite (Oct 24, 2026)

```text
pnpm test
node scripts/test-installed-runtime.mjs
node scripts/build-release.mjs --include-node
node scripts/verify-release.mjs <release-directory>
powershell -NoProfile -File scripts/test-windows-ops.ps1
powershell -NoProfile -File scripts/test-windows-install.ps1 -ReleaseDirectory <release-directory>
```

These checks use temporary state and explicit local auth fixtures, not M365 chat.
`scripts/test-windows-service.ps1` additionally registers a uniquely named temporary
sign-in task with a fake local server, tests restart/stop, then removes the task.
See [verification](research/fix-verification-2026-10-24.md) and [operations](operations.md).

1. State the hypothesis + falsification criterion in `hypotheses.md`.
2. Add a runnable recipe here (commands + readout + cost).
3. Reuse `scripts/research/_probe-chat.mjs` (qualitative) or `scripts/bench/` (quantitative).
4. Record the result back in `hypotheses.md` with sample size + evidence pointer.

## Dashboard analytics / inspector / report history (offline)

Hypothesis: saved successful requests lose timings, and latest-only model tables
hide check regressions. Run after building:

```sh
pnpm exec vitest run packages/proxy-lib/src/activity-insights.test.ts packages/proxy-lib/src/dashboard.test.ts
node scripts/activity-db-bench.mjs
node scripts/test-installed-runtime.mjs
node scripts/docs-screenshots-server.mjs
```

Expect exact percentile/filter counts, preserved retry/fallback timelines after
restart, schema-3 upgrade preservation and separate reported-vs-graded samples.
The benchmark reports actual storage/query costs for 10,000 temporary synthetic
rows. The browser fixture uses an isolated temporary directory and fake backend,
expires after ten minutes and never authenticates to Microsoft. Check Overview
charts, expand Requests and browse Models history; no model test is needed.
Cost: local CPU/disk only, zero Microsoft quota. Large all-time exact quantile
queries should be measured separately before making scalability claims.

## Named keys and unified requests (offline)

```sh
pnpm test
node scripts/test-installed-runtime.mjs
node scripts/docs-screenshots-server.mjs
```

The runtime harness creates named keys in temporary state, sends model-list GETs
from separate credentials, checks required/optional access, renaming and revocation,
and verifies digest-only persistence. No Microsoft requests are sent: chats use an
isolated fake backend. Browser preview: Requests has one list with application-key
and type filters; Clients shows named-key usage; Settings lists safe metadata.
The oversized-body fixture must receive 413 and leave the server alive instead of
an incoming-stream enqueue exception. See incoming-body.test.ts for the late-chunk
cancellation probe and api-keys.test.ts for schema-4 migration/attribution.


## Dashboard operator grants and service handoff (offline)

Prediction: keyless applications cannot mutate keys/startup; a host-issued grant
permits exact-origin management only until expiry. Restart refuses new chats,
waits for admitted work, and preserves saved data and key mode across processes.

```sh
pnpm build
pnpm exec vitest run
node scripts/test-operator-runtime.mjs
powershell.exe -NoProfile -File scripts/test-windows-service.ps1
```

The runtime uses temporary state and an explicit offline MSAL/WebSocket loader
with outbound HTTP disabled, including in the replacement watchdog/child. It
creates/revokes only fixture keys and restarts only the temporary instance. The
Windows script registers/removes a uniquely named task and fake HTTP server;
it does not alter real startup. Unit probes cover expiry, exact-origin checks,
drain timeout, late-response token clearing, full-history grouping and export
allowlisting/redaction. Cost: local CPU/disk only, zero Microsoft quota.


## Full history / backup recovery (offline)

```sh
pnpm build
pnpm exec vitest run packages/proxy-lib/src/history.test.ts
node scripts/test-operator-runtime.mjs
```

The history unit fixture exercises multiple export batches with simultaneous arrivals,
CSV formulas/quotes, expiring one-use capabilities, online backup under writes,
corruption checks and stopped restore/safety-copy behavior. The installed runtime
performs JSON/CSV downloads, backup verification, active-restore refusal, detached
restart, then explicit CLI restore only after shutdown and startup-maintenance refusal.
State, keys and chats are synthetic and temporary. No production restore or deletion
is performed, and no Microsoft quota is used.


## Observed reliability accounting (offline, 0.12.0)

```sh
pnpm build
pnpm exec vitest run packages/proxy-lib/src/model-reliability.test.ts packages/proxy-lib/src/dashboard.test.ts
node scripts/test-installed-runtime.mjs
```

Fixtures check adjacent period boundaries, future exclusion, separate fallback and
unknown routes, HTTP-200 stream errors, cancellations, application/system filters,
previous-only routes, exact p95, empty samples and 130 route pairs with bounded
output and complete totals. The installed runtime compares reliability totals to
independent chat-performance totals through success, throttling, reconnect and
cancellation. UI tests render hostile strings as text and clear observations when
access is forgotten. These commands use synthetic offline traffic, not M365 quota.


## Sustained alert lifecycle (offline, 0.13.0)

```sh
pnpm build
pnpm exec vitest run packages/proxy-lib/src/alerts.test.ts packages/proxy-lib/src/dashboard-operations.test.ts
node scripts/test-operator-runtime.mjs
```

Fake-time engine fixtures test thresholds/sustain interruption, durable deduplication,
acknowledgement, recovery, recurrence, unknown observations, settings disable/reset,
corrupt-store reporting and event paging without network calls. A real HttpActivity
fixture records an SSE 429 plus cancellation and excludes polls/manual checks;
the background timer opens the expected incidents without a dashboard. The isolated
installed runtime verifies opt-in defaults, persisted settings and a running evaluator
through detached restart. No Microsoft request, notification or production alert
configuration change is required. Fatal startup/whole-process outage and long-running
soak remain external host checks; history backups do not cover the alert database.


## Storage planning and metrics (offline, 0.14.0)

```sh
pnpm build
pnpm exec vitest run packages/proxy-lib/src/observability.test.ts packages/proxy-lib/src/dashboard.test.ts
node scripts/test-installed-runtime.mjs
node scripts/test-operator-runtime.mjs
```

Fixtures exercise future/time-window exclusions, minimum sampling, in-memory state,
WAL checkpoint stability, finite classic histogram samples, duplicate finish guards,
HTTP-200 SSE failures, cancellation, disabled/no-I/O metrics, key/origin policy,
no scrape-generated history, missing storage, and fixed-label privacy. Installed
runtime fixtures test metrics disabled by default versus explicit file-based opt-in,
content type, no scrape counters and enabled state after detached restart. No M365
chat, production enablement, retention changes or deletion is performed.


## Notification delivery foundation (offline, 0.15.0)

```sh
pnpm build
pnpm exec vitest run packages/proxy-lib/src/notifications.test.ts packages/proxy-lib/src/dashboard-operations.test.ts
node scripts/test-operator-runtime.mjs
```

Engine fixtures use an injected sender, persisted temporary SQLite stores and fake
clocks to test cursor boundaries, no historical replay, restart, stable IDs, bounded
retry, acknowledgement, recovery, revision cancellation and leases. Transport tests
use loopback HTTP and a fake SMTP relay that never forwards email. The installed
fixture permits HTTP only to its one explicit random-port loopback receiver; all
Microsoft/outbound HTTP remains blocked. Saves/previews send nothing; one explicitly
confirmed local test exercises the worker. No production credentials, recipients,
external Slack/Teams/email messages or M365 model quota are used.


## Postal/SendGrid acceptance checks (offline, 0.16.0)

```sh
pnpm build
pnpm exec vitest run packages/proxy-lib/src/notification-providers.test.ts packages/proxy-lib/src/notifications.test.ts packages/proxy-lib/src/dashboard-operations.test.ts
```

Mocked fetch checks authenticated Postal and global/EU SendGrid payloads, fixed
endpoints, stable IDs, redirects/timeouts, retryable HTTP failures, permanent
rejections, Postal HTTP-200 errors, malformed/oversized response cancellation,
private metadata and two queued provider tests restored across restart through the
real worker. Dashboard checks field visibility and clearing on lock. These fixtures
send no email and use no real provider credentials or M365 quota. A provider setup
still requires its own explicitly requested live acceptance/delivery test.


## ntfy delivery (offline, 0.17.0)

```sh
pnpm build
pnpm exec vitest run packages/proxy-lib/src/notification-ntfy.test.ts packages/proxy-lib/src/dashboard-operations.test.ts
node scripts/test-operator-runtime.mjs
```

Unit fixtures publish to a loopback HTTP sink, verify plain text/title/authentication,
reject redirects, classify transient/permanent failures, validate topic/origin
boundaries, and recover a retry with the same delivery ID across restart. UI checks
verify transport-specific fields, save payloads and clearing private fields on lock.
The installed fixture allows only its one fixed loopback receiver; its explicitly
queued ntfy test never contacts ntfy.sh or sends a device notification. Disabled
saves/previews send nothing. No M365 model quota or production destination is used.


## Administrator sign-in (offline, 0.18.0)

```sh
pnpm build
pnpm exec vitest run packages/proxy-lib/src/operator-password.test.ts packages/proxy-lib/src/operator-actions.test.ts packages/proxy-lib/src/dashboard-operations.test.ts
node scripts/test-operator-runtime.mjs
```

Uses a synthetic password in a temporary private data directory. Asserts host-only
initial setup, optional application keys, exact origin, hashed credentials/sessions,
12-hour expiry, password rotation, logout/global revocation, five attempts/minute,
one verifier at a time and late-response clearing. Installed runtime checks password
login and immediate revocation after restart. No production password is chosen.


## Verified backup downloads (offline, 0.19.0)

```sh
pnpm build
pnpm exec vitest run packages/proxy-lib/src/backup-downloads.test.ts packages/proxy-lib/src/history.test.ts packages/proxy-lib/src/dashboard-operations.test.ts
node scripts/test-operator-runtime.mjs
```

Creates synthetic activity snapshots in temporary stores, checks exact downloaded
bytes/SHA-256, corruption/path rejection, one-use/foreign-origin behavior,
concurrent-preparation limits, expiry and cancellation. Installed runtime exercises
the actual operator/download routes and binary response. No production history is
exported, restored or removed by these tests.


## Scheduled backups (offline, 0.20.0)

```sh
pnpm build
pnpm exec vitest run packages/proxy-lib/src/backup-scheduler.test.ts packages/proxy-lib/src/dashboard-operations.test.ts
node scripts/test-operator-runtime.mjs
```

Fake clocks and injected backup creation test disabled/no-file defaults, interval
boundaries, unchanged settings, one overdue run, persisted audit history, failures,
exclusive leases, late-result fencing, disable/close during a run and paging.
Installed runtime explicitly enables a temporary schedule, advances only its private
due time, restarts and verifies the resulting snapshot, then disables scheduling.
There is no production due-time override, automatic enablement or M365 request.

## First-party browser settings comparison (October 26, 2026)

See [`browser-settings-2026-10-26.md`](research/browser-settings-2026-10-26.md) for exact
prompts, case order, falsification criteria, selected wire evidence and results.

1. Connect Playwright/Chrome DevTools MCP to the same dedicated, signed-in browser.
   Arm Network/WebSocket recording before changing settings or sending prompts.
2. In fresh chats, use the exact formatting prompt from the report. Run protection
   on then off; repeat off then on. Verify the switch and off-banner, not the model's
   claim. Space fresh test conversations by at least about a minute, sequentially.
3. Compare Auto, Quick response, Think deeper and Advanced reasoning with the same
   prompt. Compare observed chatStreamRequest fields, preserving arrays and types;
   distinguish identifiers/location from controls and compare flag sets separately.
4. Test Work IQ on/off, accounting for the UI starting a different conversation.
   Use the fixed-string SHA-256 prompts to require a verifiable execution result.
5. Stop on explicit throttle or credits exhaustion. Restore Auto, Work IQ on and
   protection on, and detach the recorder when finished.

Read: a bash fence is formatting compliance only; correct stdout plus execution
frames is evidence of Microsoft's remote tools, not local harness access. A
missing toggle field in StreamHub is not proof that downstream filters are off.
Do not publish raw credentials, tenant identifiers or unrelated conversation data.

## Explicit model/protection/tool matrix (October 26, 2026)

[`browser-model-tools-2026-10-26.md`](research/browser-model-tools-2026-10-26.md) records
the exact remote CRUD prompt, six conditions, shipped-framing follow-ups and an
important correction to the custom external-read probe.

For a repeat, create a disposable local fixture with a fresh random nonce per
condition. Keep that nonce out of the task prompt. Use the core dist exports
`formatToolDefinitions(tools, 'relay')` to construct the tool instructions and
`parseToolCalls(reply, tools)` to validate both tool name and complete arguments
before executing a call. A one-parameter read_file tool uses a raw path body;
do not substitute a `path:` header. Return the actual fixture contents using
`formatToolResponse`, then check that the answer matches the nonce.

Run each model protection on/off sequentially, rotate order, verify the UI state,
and compare remote execution-result frames rather than only assistant prose.
Use normal/temporary context as an explicit separate condition. Pace fresh chats,
stop on quota/transport trouble, and restore the initial settings. Do not count
stalled turns or manually repaired arguments as successful proxy/harness calls.

Read this as a follow-up to the separate [settings capture](research/browser-settings-2026-10-26.md),
not a replacement for its 11-turn record or historical harness benchmarks. The
updated [tool-call contract](tool-calling.md#grading-a-tool-call-october-26-2026)
defines the grading boundary; the [research checklist](research-follow-up.md)
orders the remaining local-client, parser, telemetry, context and DeepWork checks.

## Offline parser boundaries (October 26, 2026)

The [18-case report](research/parser-boundaries-2026-10-26.md) contains a minimal PowerShell/
Node command reproducing typed-body, inline object-header and malformed-array
observations against the existing core dist. It needs no auth or network and does
not execute returned tool calls. The probes did not rebuild dist or run the full
unit suite; source inspection confirmed the relevant branches.

Before any fix, retain controls for Unicode/backslash paths, nested code fences,
body whitespace, empty files, valid JSON/YAML values, unknown tools and intentionally
rejected unclosed fences. Verify full argument types against the actual client
schema, not merely hasToolCalls. See the [research checklist](research-follow-up.md)
for implementation/client checks that remain incomplete.

## Offline handler/client boundary (October 26, 2026)

```powershell
node scripts/offline-handler-contract-probe.mjs
```

See [handler-contract-2026-10-26.md](research/handler-contract-2026-10-26.md). After rebuilding
core/proxy-lib, six scripted replies through JSON/SSE produced twelve responses:
six controls compatible, six problematic argument outputs still emitted as tool
calls. The script isolates account paths, scripts the model session, guards external
fetch and checks admission release/acknowledgement; it executes no returned tool.
An incompatible count is a research observation, not a full-suite test failure.

The same report records 192 passing selected parser/cancellation/reconnect tests
and separate isolated fetch checks: health/models 200, Responses/Messages 404.
Do not substitute those checks for a live client loop or assume an endpoint is
supported because its name appears in saved request history.

## Offline client contracts and API adapters

Hypothesis H-CLIENT-CONTRACTS: actual client serializers, stream accumulators and
native Pi tools can consume the proxy's validated calls without changing exact
arguments or accepting failed turns.

```sh
pnpm test:clients
pnpm exec vitest run tool-validation.test.ts handler-validation.test.ts client-auth.test.ts
pnpm test:installed
pnpm typecheck # after the build generates Nitro's types
```

`test:clients` builds the workspace, runs real OpenAI/Anthropic SDK fixtures, then
the Docker-isolated Pi pack. SDK tests are in-process with a scripted upstream;
no account login or live M365 quota is used. Pi needs an installed managed client
and cached Docker image. Read pass/fail/skip counts separately; missing Docker is
a failure, missing optional clients are skips. Compare exact file bytes, actions,
returned tool history and acknowledgement counts. This proves the fixture
contract, not live model quality or full CLI support. See
[client-api-adapters.md](client-api-adapters.md) and
[client-test-pack.md](client-test-pack.md).
