# One proxy URL for multiple Microsoft 365 accounts

## Goal

Clients use the current proxy URL and application keys. Operators can link more
than one Microsoft 365 account, limit which models and accounts each key may
use, and choose which accounts can serve each model. The proxy automatically
selects an eligible account for a new conversation and keeps later turns with
that account. Model and usage reports show the serving account by a local label.

The first deployment target is the existing supervised Windows service. Existing
installations can continue in single-account mode. Deployment and account
enrollment are separate from approval of this design.

## Approach

Use one public gateway with a private worker process per account. The gateway
owns application keys, account and model routing rules, client API adapters,
conversation affinity, and the operator dashboard. Workers reuse the existing
single-account chat, sign-in, agent, session, and metering code. A worker has its
own data root and explicit credential selection. This is the approach selected
for the first version.

A single process with multiple authentication contexts would reduce process
management. It would require separating the current shared account selection,
agent state, and quota handling inside that process. Running standalone public
listeners per account would keep state isolated and require clients to choose
their endpoint. Private workers preserve isolation and let the gateway apply
one routing policy for the current URL.

## Routing policy

| Configuration | Operator choices |
| --- | --- |
| Application key | Allowed models, ordered allowed accounts, and optional default model. An ordered list with one account pins new conversations to it. |
| Model | Eligible accounts and optional account order when a key uses the gateway default. |
| Account | Local label and enabled or disabled status. Sign-in state and observed allowance appear read-only. |

- Require a valid application key in multi-account mode. An omitted model uses
  the key's configured default or the proxy default, with the same policy checks
  as an explicit model. Reject invalid defaults when saving rules.
- An eligible account must appear in the intersection of the application's
  account policy and the model's account policy. The application's explicit
  order wins. For a key that uses the gateway default, use the model order and
  then the gateway account order.
- Select the highest-priority eligible account that is enabled, ready, and
  available for the requested model. Skip a known allowance wall before sending
  a new conversation. An unknown allowance is displayed as unknown. Once any
  request has been dispatched, keep retries on its assigned account. Automatic
  cross-account retry after dispatch and automatic substitution of a different
  model are outside the first version.
- A new account starts with no application or model assignments. Migrated keys
  and existing models start with their existing access through the original
  account. Routing to multiple accounts requires an explicit assignment, including
  for accounts in different tenants. Disabling an account or revoking permission
  stops new turns through that route, including turns in a pinned conversation.
- Apply policy to Chat Completions, Responses, and Messages, including existing
  aliases. Filter `/v1/models` and key-scoped model listings to allowed models.
  An upstream outage leaves the allowed model listed with its health shown in
  operator views. A missing permission returns 403. An exhausted permitted
  allowance returns 429. An unavailable worker returns a retryable 503. Public
  errors omit account identifiers and rules. Operator diagnostics include the
  local account label and the decision.

## Conversation affinity

- Scope affinity to the stable application key ID. Use the existing explicit
  conversation ID where the client API supports it. For clients that send their
  full conversation each turn, share the existing acknowledged transcript and
  tool-schema matching rules. Keep the affinity index on the gateway so workers
  never receive candidate transcripts as probes. Record the assignment before
  forwarding the first request. Connect a streamed reply to its route using
  worker-only completion metadata after the stream finishes.
- Store bounded affinity records with keyed transcript digests, route IDs, and
  timestamps. Keep the index across gateway restarts. If a worker restarts, a
  supported client can replay its full history to the same account. A recognized
  continuation with a missing, ambiguous, disabled, or unauthorized route
  receives a clear error. A fresh conversation can select an account independently.
  Use an unused explicit ID and a clean history when starting fresh. A request
  with assistant or tool history needs evidence that pins it to the same account.
  An exact retry after an abort keeps its assignment. Extending a transcript
  requires proof of the latest assistant reply.
- At migration, preserve full-history requests from existing keys that stay
  pinned exclusively to the original account. This exception only permits the
  original account and still checks model policy. Permanently turn it off for a
  key when that key gains access to any other account. From then on, an expired or
  absent affinity record requires an explicit fresh-conversation choice.
- Preserve the current wire contracts for OpenAI Chat Completions, Responses,
  and Anthropic Messages. Responses callers continue to supply history using
  the currently supported API shape. The first release keeps one-at-a-time
  admission on this deployment. Concurrent execution across accounts and
  round-robin balancing can be evaluated after the routing and isolation checks.

## Worker isolation and operations

- Start workers as private child processes under the gateway, which runs under
  the existing Windows supervisor. Use an inherited process channel and separate
  private data roots. Isolate token caches, browser profiles, secrets, quota state,
  agent state, recordings, and worker logs. Bind each worker to the Microsoft
  tenant and account identity verified at enrollment. If the binding changes,
  report sign-in required and remove that worker from routing.
- Bind both ends of the private channel to the same child launch. The gateway
  verifies the child and its enrolled account identity before forwarding any
  client payload. It strips client authorization and internal routing headers. The shared
  Windows service identity has access to each worker's files. Separate roots
  prevent accidental state sharing between accounts. Worker credentials and raw
  Microsoft identifiers stay off the public endpoints and dashboard. The
  dashboard changes routing rules through existing operator authorization.
  Interactive Microsoft sign-in remains a host
  operation. The dashboard reports ready, disabled, sign-in required, or
  unavailable for each worker.
- Validate complete routing changes before publishing them atomically. Reject
  unknown accounts or models, duplicate accounts, defaults outside policy, and
  accidental denial created by ambiguous empty lists. An explicit deny or
  disable takes effect at the next admission. Already-admitted work retains
  its assignment until completion or cancellation.
- Keep public request IDs and authentication at the gateway. Track requested
  model, served route, account label, outcome, and upstream attempts precisely
  once in the gateway activity view. Attribute allowance observations to their
  account; an allowance for one account never changes another's readiness.
  Mark older history as legacy account attribution where it cannot be proven.
  Preserve private recording boundaries and scope operator access to the
  gateway's existing controls.
- An application key can view its own activity and its permitted model
  information. Account labels, per-account quotas, other clients' history,
  shared diagnostics, backups, recordings, and routing settings require
  operator access in multi-account mode.

## Rollout and verification

1. Verify the gateway with two fake workers and a fresh copy of the single-account
   configuration. Cover each policy intersection, key-scoped model listing,
   spoofed internal headers, stale messages from a replaced worker, missing
   sign-in, quota selection, and account isolation. Exercise JSON, streaming,
   and cancellation across the three
   supported APIs.
2. Verify that conversation affinity survives repeated turns, worker and gateway
   restart, edits to routing rules, aborted streams, and ambiguous transcript
   matches. Prove a disallowed transcript never reaches the other worker.
3. Deploy as opt-in. Back up the existing configuration, preserve the public
   port and all application keys, and start with the original account as the only
   route. Keep the previous single-account configuration for initial cutover
   recovery. Legacy rollback requires the original routing policy and sole
   account. If a second account has served requests, recover the gateway to
   preserve access boundaries. Verify dashboard, client, restart and recovery
   flows on Windows.
4. Enroll the second account privately. Add one test key and a narrow, explicitly
   approved model rule before expanding access. Run offline fixtures first.
   Schedule any paid live verification separately with approval for that run.

The implementation plan will define the file schema, private worker request
contract, affinity retention and lookup design, and Windows handoff commands.
