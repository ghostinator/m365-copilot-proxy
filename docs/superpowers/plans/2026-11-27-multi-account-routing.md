# Multi-account proxy routing implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve multiple Microsoft 365 accounts behind the existing proxy URL, with per-key and per-model policy managed in the dashboard.

**Architecture:** The gateway authenticates clients, selects an account, retains conversation affinity, and adapts the public APIs. Each private child owns one account and reuses the single-account upstream handler. An inherited IPC channel binds the gateway to the child it launched and keeps worker endpoints off the network.

**Tech Stack:** Node 24, TypeScript ESM, Nitro, Zod, Node SQLite, Node child-process IPC, Vitest, existing Windows NSSM supervision.

**Spec:** [One proxy URL for multiple Microsoft 365 accounts](../specs/2026-11-27-multi-account-routing-design.md)

## Global constraints

- Preserve the default single-account mode and the existing public URL, keys,
  and API wire formats during the opt-in Windows migration.
- Prefer the first ready, eligible account. Existing conversations stay assigned
  to their account. Keep global one-at-a-time upstream admission for this release.
- Apply the intersection of application-key and model policy before dispatch.
  Recheck queued requests against current policy at admission.
- Use one independent authentication and quota state per enrolled account.
  Require named or legacy application-key authentication in gateway mode.
- Fail over for new conversations only before dispatch. Model substitution is
  disabled in gateway mode. The current single-account fallback still works.
- Keep real Copilot turns outside automated tests. Follow the repository's
  account-specific approval rules for paid verification. Stage Windows builds
  away from the live output and validate readiness before calling a deployment done.

## Review focus

- A replaced key, account, or policy revision must never inherit stale access
  or a queued authorization decision (tasks 1 and 4).
- An aborted response or ambiguous transcript must never move a conversation
  to another account (tasks 2 and 4).
- Old child messages, startup failures, and mismatched Microsoft identity
  must keep the affected worker unavailable (task 3).
- An ordinary key must never recover shared status from a cache, stream, or
  export created for a different identity (task 5).
- Rollback after the gateway fails readiness must preserve account state,
  application keys, history, and operator access (task 6).

### Task 1 — Define and persist the routing policy

**Files:** Create `packages/proxy-lib/src/account-routing-policy.ts` and
`account-routing-policy.test.ts` alongside it. Reuse
`packages/core/src/storage.ts` for writing private state and
`packages/proxy-lib/src/api-keys.ts` for stable key identities.

**Interfaces:** Export `RoutingPolicy`, `WorkerAvailability`,
`RoutingDecision`, `AccountRoutingStore`, and
`chooseAccount(policy, { keyId, model, pinnedAccountId }, workers)`.
`RoutingDecision` is either `{ accountId: string }` or
`{ status: 403 | 409 | 429 | 503, reason: string, retryAfterSeconds?: number }`. The store exposes
`read(): { revision: string, policy: RoutingPolicy }` and
`save(expectedRevision: string, candidate: unknown): { revision: string, policy: RoutingPolicy }`.

- [ ] **Write the failing policy tests** in `account-routing-policy.test.ts`.
  With key order `[A, B]`, model order `[B, A]`, and both ready, expect A.
  With gateway-default key order, expect B. When model eligibility is B only,
  expect B for `[A, B]` and 403 for `[A]`. When A has a known active quota
  wall, expect B for a fresh request and 429 for a request pinned to A.
  Return 429 with the earliest known retry time if every enabled permitted
  account is exhausted. If an eligible account is unavailable and another is
  exhausted, return 503. A missing policy entry denies access. Reject a stale
  concurrent save without changing the file.
- [ ] **Run the focused test and confirm the missing policy behavior.**
  `pnpm exec vitest run packages/proxy-lib/src/account-routing-policy.test.ts`
- [ ] **Implement the store and selector.** Persist a strict version 1
  `account-routing.json` in the gateway data root, with `accounts`,
  `defaultAccountOrder`, `keys`, and `models`. Accounts contain
  `id`, `label`, `enabled`, and internal enrolled identity reference.
  Keys contain `keyId`, `models`, `accounts`, and optional
  `defaultModel`. Models contain `modelId` and ordered `accounts`.
  Use explicit `"default"` for inherited account order and a separate
  `"deny"` value for denying access. Reject ambiguous empty lists,
  duplicates, invalid defaults, and references to unknown records. Use a
  serialized compare-and-swap write, atomic private file replacement, and
  last-valid in-memory snapshot. Refuse a model registry removal if any
  routing rule still references its ID. Disable a legacy migration exception
  permanently as soon as a key gains access to another account.
- [ ] **Rerun the focused test and commit** `feat(proxy): define account routing policy`.

### Task 2 — Persist conversation assignments

**Files:** Create `packages/proxy-lib/src/account-affinity.ts` and
`account-affinity.test.ts`. Reuse normalized message and tool digests from
`packages/proxy-lib/src/session-pool.ts`; extract shared fingerprint logic
there if needed. Keep the existing pool matching tests.

**Interfaces:** `AffinityStore.lookup(input): AffinityMatch`,
`reserve(input, accountId): Assignment`, and
`acknowledge(assignmentId, requestFingerprint, assistantFingerprint): void`.
`AffinityInput` contains stable key ID, normalized transcript and tool
fingerprints, optional explicit conversation ID, and an explicit fresh flag.
The match is `new`, `pinned`, `ambiguous`, or `unbound-continuation`.

- [ ] **Write the failing affinity tests.** Assert a reserved first turn selects
  A across a store reopen, a streamed abort keeps the pending assignment on A,
  a completed reply matches the next full-history turn, and two competing
  matches return `ambiguous`. Different keys using the same explicit ID must
  be independent. Test that expiry or eviction never turns a transcript with
  prior assistant or tool turns into an ordinary new conversation.
- [ ] **Run the focused test and confirm the missing affinity behavior.**
  `pnpm exec vitest run packages/proxy-lib/src/account-affinity.test.ts`
- [ ] **Implement durable assignment.** Use gateway-owned
  `account-affinity.sqlite` with a private persisted HMAC key and store
  keyed digests, account/key IDs and timestamps. Use a transaction for
  lookup-plus-reservation at admission. Keep the newest 50,000 assignments
  within a 30-day idle retention window. Retain pending assignments so a
  transport failure cannot trigger cross-account replay. Use the existing
  acknowledged transcript and tool-schema semantics for full-history lookups.
  Apply the migration exception only to existing keys exclusively pinned to
  the original account. An explicit fresh request requires an unused ID and
  clean history. An unknown ID without recognized history needs the fresh flag
  or the migration exception. Match extensions through the latest acknowledged
  assistant reply and preserve exact pending retries on their assigned account.
- [ ] **Rerun the affinity and session-pool tests and commit**
  `feat(proxy): persist account affinity for conversations`.

### Task 3 — Launch isolated account workers and enroll identities

**Files:** Create `packages/proxy/bin/account-worker.mjs`,
`packages/proxy-lib/src/account-worker.ts`,
`packages/proxy-lib/src/account-worker.test.ts`, and
`scripts/test-account-worker.mjs`. Modify `packages/proxy/runtime.ts`,
`packages/proxy/bin/cli.mjs`, and the account selection helpers in
`packages/core/src/auth.ts`. Integrate child cleanup with
`packages/proxy/bin/service-host.mjs`.

**Interfaces:** `AccountWorkerClient.start(accountId)`,
`status(accountId): WorkerAvailability`,
`run(accountId, request): Promise<WorkerReply>`, and `close(): Promise<void>`.
`WorkerRequest` carries request ID, stable key ID, assignment ID, and a
normalized chat body. It carries no client bearer token. `WorkerReply`
carries status, safe headers, a byte stream, and a completion promise with
upstream attempt totals, model, assistant fingerprint, and quota evidence.
Host CLI `m365-proxy accounts enroll <id>` uses the selected account data
root and completes explicit Microsoft account selection before saving a binding.

- [ ] **Write the failing worker tests.** Launch two offline identities with
  independent fake cache and quota values. Assert that a child reporting a
  different identity is unavailable and receives zero requests. Assert that
  a stale message from a replaced child gets ignored. Pause a response consumer
  and assert the child sends no additional chunk until acknowledgment. Cancel it
  and assert the child releases admission. Assert missing account auth sends a
  sanitized status and the other child stays running.
- [ ] **Run the focused unit and installed worker fixtures.**
  `pnpm exec vitest run packages/proxy-lib/src/account-worker.test.ts` and
  `node scripts/test-account-worker.mjs` should initially fail.
- [ ] **Implement private workers and enrollment.** Fork the worker with a
  versioned inherited IPC channel, a new launch nonce, and Node advanced
  serialization. Resolve each worker's data root from its validated opaque ID
  under a private accounts directory. Reject filesystem redirects and clear
  inherited per-file credential paths, public API credentials, and interactive
  login flags. Bind the child to the enrolled tenant/account pair before it can
  announce ready. Worker login selects the bound identity explicitly. Use
  request-scoped frames for headers, bounded 64 KiB chunks, acknowledgments,
  cancel, and terminal metadata. Send at most one unacknowledged response chunk
  per request. Apply bounded restart backoff. Treat sign-in required separately
  from transient worker crashes. Close children during service drain.
- [ ] **Rebuild to a staging output, rerun both fixtures, and commit**
  `feat(proxy): run isolated Microsoft account workers`.

### Task 4 — Connect the gateway to the client APIs

**Files:** Create `packages/proxy-lib/src/account-gateway.ts` and
`account-gateway.test.ts`. Modify
`packages/proxy-lib/src/completion-request.ts`, `handler.ts`,
`http-policy.ts`, `index.ts`, and
`packages/proxy/routes/v1/models.get.ts`. Wire both the framework-free
`createApp()` and the standalone Nitro route helpers.

**Interfaces:** `AccountGateway.complete(request, parsed, authorization, trace)`
and `availableModels(keyId)`. Parse once in the existing public adapters,
carry a normalized chat body into the worker, then adapt its response at the
gateway. Add `allowModelFallback` to worker handler options and keep the
existing single-account default.

- [ ] **Write the failing gateway tests.** For each supported SDK/API verify
  JSON, streaming, cancel, denied model, and correct 401/403/409/429/503
  response shapes without synthetic traffic reaching an unauthorized worker.
  Change a policy while a request is queued and assert zero unauthorized
  dispatches. Send spoofed account hints, internal headers, and foreign Origin
  values. Assert the gateway ignores the former and enforces the latter. Fail A
  before admission and expect B for a fresh turn. Fail A after dispatch and
  assert B receives no prompt, even if the client retries with the same history.
  Assert model fallback is disabled and unknown quota never appears as zero.
- [ ] **Run the focused gateway and client-adapter tests.**
  `pnpm exec vitest run account-gateway.test.ts client-api.test.ts http-policy.test.ts`
- [ ] **Implement gateway admission and wire behavior.** Authenticate at the
  edge and retain the stable key ID. Resolve the effective model, acquire the
  gateway's one-turn admission slot, then validate current permissions and
  reserve or reuse the account assignment. Hold the slot until stream
  completion or cancellation. Expose `X-M365-New-Conversation: 1` with the
  existing conversation ID mechanism for clients intentionally starting a
  fresh history. Validate it at the edge. Filter `/v1/models` by key and model
  policy, independent of current worker health. Keep response and quota
  diagnostics free of private account identifiers.
- [ ] **Rerun the focused tests and commit** `feat(proxy): enforce account routing across client APIs`.

### Task 5 — Add operator controls and scope dashboard data

**Files:** Create `packages/proxy-lib/src/dashboard-account-routing.ts` and
`account-dashboard.test.ts`. Modify `operator-actions.ts`,
`dashboard-operations.ts`, `dashboard-ui.ts`, `model-info-response.ts`,
`http-activity.ts`, `activity-schema.ts`, `activity-database.ts`,
`request-sources.ts`, `usage-observations.ts`, and the Nitro status,
model-info, metrics, and model-check routes under `packages/proxy/routes/v1/proxy`.

**Interfaces:** Operator actions `account-routing-status`,
`account-routing-preview` with proposed policy, and `account-routing-apply`
with revision, preview digest, and exact previewed policy. Bind the preview
digest to the canonical validated policy and current revision. Authenticated application reads carry
`{ keyId }`; operator reads carry an explicit authorized operator scope.
Gateway request traces record internal account ID, selected model, attempt
counts, and outcome once. Account labels and quota details are operator data.

- [ ] **Write the failing dashboard and activity tests.** Verify ordinary keys
  see their own saved activity and permitted model info. Warm an operator
  status response and assert that an ordinary key receives none of its account
  labels, quota, other-key rows, diagnostics, exports, or backup data. Repeat
  with two keys and a warm status cache. Assert that stale previews and foreign
  origins cannot mutate policy, locking clears protected data from the page,
  and switching account usage views cannot update another account's allowance.
  Verify one logical request with two upstream attempts yields one request and
  two attempts in account-scoped analytics. Verify older records still render.
- [ ] **Run the scoped tests.**
  `pnpm exec vitest run account-dashboard.test.ts dashboard.test.ts activity-insights.test.ts usage-observations.test.ts`
- [ ] **Implement operator controls and reporting.** Reuse the dashboard
  operator unlock flow and key/model lists. Add account readiness and enablement,
  ordered key allowlists and model eligibility, preview/apply, and account
  usage views. Require operator scope for shared status, metrics, active model
  checks, archives, backups, and recordings. Use role-and-key-specific query
  scopes at storage and invalidate status caches when policy changes. Preserve
  existing one-use downloads, with creation restricted to authorized scope and
  exported data bounded to that scope. Keep
  internal identifiers out of client JSON and stream content. Add an additive,
  backward-compatible activity schema path and keep pre-migration archive
  history identifiable. Store quota evidence with the serving account.
- [ ] **Rerun the scoped tests and commit** `feat(proxy): manage account routing in the dashboard`.

### Task 6 — Validate migration, release packaging, and Windows rollback

**Files:** Create `scripts/test-account-gateway-runtime.mjs`. Update
`docs/windows-service.md`, `docs/dashboard-operations.md`,
`docs/dashboard.md`, `docs/api-keys.md`, `docs/models.md`, and
`docs/history-management.md`. Wire the fixture into
`.github/workflows/validate.yml`.

**Interfaces:** `m365-proxy accounts migrate --preview` reports old state,
proposed roles, original-account bindings, and rollback instructions.
`m365-proxy accounts migrate --apply` saves the verified private backup and
enables the gateway configuration after confirming that the supervised service
can drain. Restore the saved single-account configuration on failed readiness.

- [ ] **Write the failing supervised fixture.** Start with an isolated clone
  of the single-account shape, with one existing key, model preset, history
  row, and preexisting full-history conversation. Migrate while preserving
  the URL, key, preset, and history. Assert the existing transcript stays
  with A. Enroll offline B, assign a second key, and assert assigned requests
  and usage are separated. Verify both services boot and authenticate without
  interactive login, and then simulate B's bad binding and a gateway startup
  failure. Assert the original build and state can be restored and the old key
  still works. Test complete shutdown of worker children and graceful stop.
- [ ] **Run the installed fixture for the expected failures.**
  `node scripts/test-account-gateway-runtime.mjs`
- [ ] **Implement migration and document operations.** Start with the original
  cache and account state preserved in the rollback snapshot. Copy only the
  intended upstream account state into its private worker directory. Keep the
  same gateway port and application-key store. Keep any legacy account state
  protected throughout the handoff and document export/backup coverage. Start
  with A only, then separately enroll and assign B. Confirm the gateway and
  original worker are ready before completing the cutover.
- [ ] **Run the release gate in an isolated clean checkout.** Run
  `pnpm install --frozen-lockfile`, `pnpm test`, `pnpm typecheck`,
  `pnpm audit --prod`, `node scripts/test-installed-runtime.mjs`,
  `node scripts/test-operator-runtime.mjs --supervised`, and the new installed
  fixture. From the clean output run `node scripts/build-release.mjs --include-node`
  and `node scripts/verify-release.mjs <release-directory>`. Record exit codes
  and the revision. Verify the Windows service recovery against isolated state.
- [ ] **Commit** `docs(proxy): document multi-account rollout and recovery`.
  Production activation is a separate step. Capture the verified backup, use
  the supervised Windows handoff, verify readiness, and audit the original
  account route before adding B. Verify one explicit two-account test policy
  before expanding client access.
