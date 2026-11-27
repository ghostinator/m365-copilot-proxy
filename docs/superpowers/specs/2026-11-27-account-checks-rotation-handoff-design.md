# Account checks, rotation, and conversation handoff

## Current behavior

Run local checks observes the proxy listener, global readiness, and the
application's model catalog. It sends no Microsoft chat. Gateway readiness
starts enabled workers as needed and reports ready as soon as one is ready.
That status does not establish that every account can serve every model.
Active model checks are currently disabled in gateway mode.

At the time of review, Original account and gnet were both enabled and
reported ready. The five existing application rules still routed exclusively
to Original account. The last 24 hours of account-attributed history showed
26 successful requests for Original and zero for gnet. These observations
establish local readiness and configured routing, independent of upstream
model entitlements.

## Account checks

Add **Check all accounts** to Accounts. Show one result per enrolled account
with enrollment, enablement, observed worker authentication, registry match,
number of routes with at least one eligible application, and timestamp.
Report enrolled-but-disabled, starting, sign-in required, and ready with no
traffic routes distinctly. Retain the global readiness endpoint's current
contract and show the account-level results alongside it.

Add a separate operator action, **Verify a model**, with an account, a model,
and an explicit confirmation for quota use. Target the selected account
directly through its worker and the existing admission and activity counters.
Apply the existing configured entitlement and application boundaries; a test
cannot silently fall through to another identity. Let an operator select
one configured model and verify it on the enabled, eligible accounts in order.
Keep runs sequential, stop a throttled sweep, and record observed account,
requested model, result, and timestamp. Worker readiness and a successful run
are distinct indicators. One sample establishes only the tested route at that
time.

## Rotate new conversations

Add a per-application choice between **Priority and fallback** and **Rotate new
conversations**. Existing keys begin in Priority and fallback. On a new
assignment, rotation considers only accounts permitted for that application's
requested model. Skip disabled or unready workers and observed model credit
walls, keep unknown credit readings visible, and select the next eligible
account in the configured order. Record the assignment before dispatch.
Advance rotation once per new assignment, independent of the number of turns
or retries.

Use a cursor scoped to application and requested model. For the first
implementation the cursor can be in memory and resets on process restart or an
effective order change. Established assignments stay durable. A new account
joins rotation only after both the application and model grants are applied.
The Accounts view shows how many routes can actually use each account and
recent new assignments. On exhaustion report the existing explicit wait or
handoff action for an already assigned conversation.

## Continue on another account

Offer an explicit action when the assigned route is unavailable or the user
requests a move. The first version accepts a client-provided recap or a
user-selected conversation export, then shows editable context and the
destination account for approval. If the proxy has no transcript, ask the
user to provide the context. Keep transcript capture off by default. Until
there is a client integration, a user can paste the approved recap and
receive a fresh-conversation continuation package for their client.

Submit approved text as a new conversation on the selected destination
account. Recheck the application and model grants, identity, readiness and
observed credit wall at submission. Preserve the original conversation and
assignment. The new conversation has its own identifier. Include only
reviewed text by default. Exclude attachments, raw tool payloads, secrets
and retained Microsoft session state. Treat previous assistant text and
tool results as context and never re-execute historical tool calls.

Start with same-tenant handoffs, including a fail-closed check when tenant
membership cannot be established. Today the routing binding is a hash of
tenant and account identity together. Comparing those binding hashes cannot
establish shared tenant membership, so this first version needs a private
tenant comparison value from a freshly verified sign-in, with a way to
refresh existing bindings. Decide separately whether to allow explicitly
approved handoffs across tenant boundaries. No automatic cross-account replay.

## Delivery sequence and verification

1. Add per-account local status and the targeted model verification action.
   Test disabled workers, ready-but-unrouted workers, an unhealthy secondary
   account while the service is healthy, and sequential model probes credited
   to the selected account. Verify a charged run only with approval.
2. Add the rotation policy, cursor and operator preview. Test three accounts,
   no shared routes, two shared routes, known allowance exhaustion, one
   unavailable worker, repeated retries, unchanged pinned chats, and restart.
3. Add the handoff preview and new conversation reservation. Test missing
   context, cancellation, cross-tenant rejection, destination revocation
   after preview, a quota wall appearing before submission, separate
   original and destination assignments, and zero historical tool execution.
   Confirm client compatibility for Chat Completions, Responses and Messages
   using synthetic histories before live verification.
