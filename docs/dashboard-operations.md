# Dashboard management and troubleshooting (0.10.0)

## Unlock management

Use **Settings → Operator access** to sign in with the administrator password
after [one-time setup](#administrator-password-0180). For initial setup or recovery,
run `.\m365-proxy.cmd operator authorize` in the portable release folder on the host
and paste the generated token in First-time setup. No development environment is
needed. The host grant expires 15 minutes after generation;
issuing a new one invalidates the previous grant. Only a SHA-256 digest and expiry
are stored in private `operator-access.json`. Treat the grant as a management
credential: it permits application-key and service changes.

Application keys never authorize management. Operator commands require an exact
same-origin POST with the separate `X-M365-Operator` header, even with keyless
application access. Application CORS allowlists do not widen this origin policy.
The browser holds the grant only in memory. Reload, Lock management or Forget key
clears it, along with any newly displayed application token. Expired grants are
rejected on every command, not merely hidden by a browser timer.

## Application keys

After unlocking, create a key with an application label, copy its token to the
client and dismiss it. A new token appears once; existing tokens and stored hashes
cannot be retrieved. Select an active key to rename it or acknowledge and revoke
it. Changes affect new requests. Historical labels remain unchanged.

Creating keys preserves the access mode. Revocation in optional mode removes
attribution and the caller can still use keyless access. Once every client uses
a valid key, select **Require an API key** or run `m365-proxy keys mode required`
on the host. Changes apply to new requests without a restart.
See [application keys](api-keys.md).

## Client configuration editor

Open **Clients > Client configuration editor** and choose the file from the
machine that runs the client. The editor accepts UTF-8 text up to 1 MiB,
checks syntax for `.json` files, and lets you edit formats such as YAML and
TOML as text. **Save edits** keeps a copy in the active tab. **Download saved
file** exports it with the original filename. Files are processed in the
browser and disappear when the tab closes. Install the downloaded copy on
the client machine and reload or restart the client there.

For Pi, select the provider that points at this proxy and apply the **Pi
session affinity** preset. The preset updates the provider and relevant model
overrides, then reformats the JSON for review. For a different client, the
feature applies only if it can send `X-M365-Session-Affinity: 1` and a dynamic
`X-Session-Id` UUID on each request. Keep the UUID stable within one chat
and generate a new one for each new chat. See the
[session affinity contract](m365-copilot-api.md#8-conversations--sessions).

## Troubleshooting and exports

Combine Requests' application key, error category and exact request UUID with the
global time/model/system filters. Error category and UUID apply to saved requests;
pending requests have no final error category. Clear the filters to restore the
full view. The Requests controls also filter Errors' list and groups. Global charts
and client totals continue to use only time/model/system filters.

Errors groups the top 50 recorded type/code combinations across all matching
history, showing frequency, distinct systems/models and last occurrence. Categories
are inferred from observed error types/statuses, not confirmed root causes. HTTP-200
SSE errors use their recorded application status. Unknown failures remain unknown.

**Export saved page · JSON** downloads the displayed saved page, up to 100 rows.
It excludes live rows, normal prompts/replies, headers, credentials and arbitrary
fields. Metadata and error diagnostics pass through an additional redaction step.
IP addresses, labels and recorded failure text are included: review before sharing.
This is a scoped page export, not a full-history export or database backup.

## Service controls

Settings inspects the current user's Windows sign-in task. Enable start at my
sign-in installs/updates that task to the current launcher; Disable sign-in startup
preserves the running process. This uses the existing Windows login and M365 state,
not a pre-login system service. Changes are explicit operator actions.

Restart pauses admission of new chats/model tests with retryable 503 responses,
then waits for admitted chats/tests. If work remains after two minutes, restart
cancels and admission resumes. A supervised proxy asks its existing supervisor
to restart the proxy process after it exits. This keeps the Windows service or
sign-in task attached to the same supervisor. A foreground standalone proxy uses
a detached helper that waits for the old process and instance record to exit
before starting a replacement with the same data directory. History flushes
during normal shutdown. The dashboard reconnects.
If replacement startup fails, inspect `service-logs` and `restart-error.log` locally.

Linux supports restart through the standalone launcher; Windows sign-in task
configuration is platform-specific. Embedders have no service adapter by default.
A stopped server cannot serve its dashboard: use `m365-proxy service start` or
`m365-proxy serve` on the host. Authentication recovery still uses local
`m365-proxy login`. No action runs model tests or interactive login automatically.

## Validation

`node scripts/test-operator-runtime.mjs` tests grants, key mutations and a real
detached restart using isolated offline MSAL/WebSocket fixtures. Add
`--supervised` to verify that a restarted proxy keeps the same supervisor.
Outbound HTTP is disabled in the proxy and its replacement. `scripts/test-windows-service.ps1`
exercises a uniquely named temporary task and fake HTTP server. Unit tests cover
expiry, origin enforcement, drain timeout, late-response token clearing, filtered
full-history grouping and export allowlisting/redaction. No live Microsoft quota
is used. Actual sign-out/reboot and long-running soak checks remain host validation.


## Observed model reliability (0.12.0)

Models now opens with saved chat outcomes grouped by requested/served route: sample
counts, success/error/cancellation rates, mean and p95 latency, previous equal-length
period comparisons and up to 48 chart intervals. Time/model/system/application
filters apply. Error-only and request UUID controls do not change the rates.
Browsing this view sends no probes or notifications. Empty periods stay unknown,
and small sample labels do not claim significance.

## Opt-in background alerts (0.13.0)

Unlock management, review Settings → Opt-in alerts and explicitly enable monitoring.
Defaults: five-minute window, ten completed chats, five errors, 50% error rate,
60-second sustain. Throttling uses the minimum volume/count without the percentage
threshold; auth-required/storage failures use the same sustain timer. Check Errors
→ Alert center for current incidents and paged events. Acknowledgement marks an
incident as seen without suppressing a later recurrence. Settings changes close
existing incidents and restart pending timers.

Evaluation runs locally every 30 seconds while the proxy runs, independently of
browser polling and filters. No automatic model probes, auth refresh, remediation
or external notifications. A stopped/crashed proxy cannot report its own outage.
Settings/incidents/events use private alerts.sqlite with unlimited retention;
activity history backups do not include this separate state. Pending sustain timers
restart after process restart. Unknown observations do not imply recovery. If the
alert store fails, status explicitly reports monitor-unavailable.

## Notification delivery (0.17.0)

Operator access now manages named SMTP, Postal, SendGrid, ntfy and generic/Slack/Teams webhook destinations.
Saving/replacing always disables the destination and sends nothing. Preview before
explicit enablement or confirmed test. Credentials and endpoint/recipient settings
are private, stored without at-rest encryption, and never read back by the dashboard.
A separate notifications.sqlite retains the durable queue and delivery history;
activity backups do not include it. See [notification-delivery.md](notification-delivery.md) for complete setup,
lease/retry behavior, acknowledged-incident cancellation and remote acceptance limits.
No production destination or model probe is configured automatically.

## Screenshots

Synthetic data, isolated preview; no production credentials or model claims.

![Request filters and page export](images/dashboard-troubleshooting.jpg)

![Grouped errors](images/dashboard-error-groups.jpg)


## Administrator password (0.18.0)

After one-time setup, sign in directly in Settings → Operator access. Set the
administrator password using a valid host grant in First-time setup, enter matching
12–256 character passwords, then sign in. Passwords are salted and hashed with
scrypt in private operator-password.json; neither plaintext passwords nor raw
session tokens are stored there. Dashboard sign-in lasts 24 hours across page
reloads and proxy restarts. An HttpOnly, same-site cookie holds the session
token, and **Lock / sign out** revokes it. The saved API key is stored separately
in this browser for this dashboard address for up to 24 hours. Use **Forget key**
to clear it sooner. First-time setup grants still expire after 15 minutes.

Change password or explicitly Revoke all sessions to invalidate every administrator
session. Application API keys remain optional and never authorize management.
Requests require the dashboard's exact Origin; login is limited globally to five
attempts per minute with one hash operation at a time. Rate-limit counters reset
on process restart. Use a trusted network or HTTPS for management; the current
Tailnet listener's network encryption is provided by Tailscale, not HTTP itself.

First-time setup/recovery still requires host authority once. In an extracted
Windows archive containing its bundled Node runtime, open PowerShell in that folder
and run `.\m365-proxy.cmd operator authorize`. No pnpm, Nix, activation or developer
shell is needed. Installed copies have m365-proxy.cmd in the installation folder.
Paste the 15-minute grant into First-time setup, then set/reset your password.
A new host grant replaces the prior host grant but does not revoke administrator
sessions; password changes and Revoke all sessions do. Keep the private data folder.
Activity backups exclude administrator credentials and sessions.


## Per-model alert rules (0.22.0)

Settings → **Opt-in alerts → Per-model alerts** lets an administrator add up to ten
model rows. Choose exact requested model IDs from the suggestions. Aliases are
separate routes; a requested model that falls back still counts against the requested
ID, not the served model. Unknown/custom names are anonymized by existing request
logging, so choose an advertised ID rather than an arbitrary custom string.

Each row has failure/throttling switches, minimum completed chats, minimum errors
and failure percentage. Failure rules require both error count and percentage;
throttling requires the count without the percentage. The global rolling window
and sustain time apply to model rows too. **Enable background alert monitoring**
is required; global failures/throttling switches control only the all-model rules.
Saving empty model rows or duplicate IDs is rejected. Removing a row takes effect
only when Apply alert settings succeeds. Reload saved settings discards drafts.
Polling preserves edits. Existing settings default to no model rows on upgrade.

Only completed application chat requests count. SSE application errors count even
when HTTP status is 200. Explicit self-checks/model tests, unrelated endpoints and
future-dated requests are excluded. Cancellations count as traffic but not errors.
At least the row's minimum traffic is needed to open **or resolve** a model incident;
missing/low-volume observations and unavailable activity storage are unknown, so
quiet models do not falsely recover. Interrupted sustain timers restart. This uses
saved observations and never initiates a model probe or sign-in.

Overview/Errors → **Alert center** labels model-scoped incidents and events by
requested model. Each (rule, model) has an independent incident, acknowledgement
and recovery; all-model incidents can coexist. Settings changes still reset existing
incidents and sustain timers. Model notifications use existing failures/throttling
routing: enabling model rules authorizes their configured model IDs in notifications.
Fixed counts/messages and the configured ID are sent; no arbitrary error text,
prompts, answers, keys or client identifiers are included. Existing enabled destinations
may receive these future events if their routing matches. No destinations are created
or enabled by adding rules. A single condition can generate both global and model
notifications when both are configured.

The private alerts.sqlite upgrades transactionally from schema 1 to **schema 2**,
adding model scope and composite incident uniqueness while preserving incident IDs,
acknowledgements, event sequence numbers and saved configuration. New global rows
use an empty model scope. Activity schema remains 5, notification schema remains 1,
and activity backups still exclude alerts. Older binaries cannot read alert schema 2;
keep a stopped-host copy of alerts.sqlite and its sidecars before a rollback. Metrics
sum global and model incidents under existing fixed rule labels; no model labels are
added to Prometheus.

Screenshot placeholder: capture Settings → Per-model alerts with a synthetic model
row and thresholds, then Errors → Alert center showing two independently scoped
model incidents. Use fixture data; do not trigger live failures just for screenshots.

## Account routing in opt-in gateway mode

Follow the [supervised rollout and rollback](windows-service.md#opt-in-to-account-routing)
to enable gateway mode. Unlock **Settings → Operator access**, then use
**Accounts → Enroll account**. Complete Microsoft sign-in on the Windows host.
Use **Accounts → Connect an account to an app** for a newly enrolled or
existing account. Choose the app, models and routing mode, then preview and
save. Changing a selection prepares the preview automatically and enables
Save when validation finishes. The preview identifies other apps affected by shared model grants and
any additional models enabled by existing grants. **Routing by application**
shows the effective model coverage for each account. Use **Advanced routing
rules** for individual grants and account order.

**Check all accounts** shows each worker's observed authentication, registry
match and the number of model routes configured for at least one active
application. Trusted full-read viewers can run this local check without a key.
It sends no Microsoft chat. **Verify a model** requires an operator grant, a
connected application key and explicit quota confirmation. It targets the
selected account or sweeps the eligible accounts sequentially, with a delay
between requests. It stops at an upstream rate limit. Each result describes
the selected model and account at the recorded time. The Accounts panel keeps
recent assignments and verification results for the current proxy process.
Dispatched checks also appear in saved request history.

Each application can use **Primary + backup** or **Round robin**. Round robin
advances after a new assignment for a particular
application and model. It skips workers that are disabled, unready or have an
observed model allowance wall. The rotation cursor resets when the proxy
restarts or the effective account order changes. Existing conversations keep
their assigned account.

**Continue on another account** requires the key of the selected application
and an operator grant. Select the original and destination accounts and a
model available on both. When no model is shared, **Set up a shared route**
opens guided routing for the selected app. You can also open a request's details
and choose **Continue on another account** to prefill its known application,
model and account. Paste a recap or load a plain-text export and edit it
to remove credentials, attachments and raw tool payloads. If your client set
an original conversation ID, enter it to check the source assignment. Preview
and prepare the continuation. The proxy requires current identity evidence
for both accounts in the same Microsoft tenant. A worker with missing or
expired evidence needs to refresh its sign-in.

Copy the returned `X-Conversation-Id` header and use the selected model when
sending the continuation text as the first user message of a new chat. Keep
the header on later turns. Preparing the package uses no Microsoft quota.
The original conversation stays assigned to its original account. The proxy
stores hashes for the reviewed opener and the new assignment, while the text
stays in the dashboard until you submit it from your client.

In **Models**, use **Serving account** to inspect saved requests, upstream
attempts and observed allowance by account. **Legacy / unassigned** includes
history recorded before attribution. Readiness reports aggregate service health.
Use **Accounts → Check all accounts** for individual worker readiness.

Application credentials see scoped status and model usage for their own key.
Full-read allowlisted addresses can view activity across all accounts without
a key. Aggregate-only addresses see redacted totals. Shared diagnostics,
metrics, exports, backups, and retained recordings require operator access.
Arming new recordings returns HTTP 409 in gateway mode. Model registry previews
work while running. Applying a registry change requires a gateway restart.
