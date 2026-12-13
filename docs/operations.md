# Install and operate the proxy

Node.js 24+ is supported. On Windows the default startup runs as your user at sign-in, using your existing MSAL and browser profile. An optional boot-time Windows service (NSSM) that does not need a sign-in is described in [windows-service.md](windows-service.md). The default data directory remains `~/.config/opencode-m365`; upgrades do not rename or delete it.

## Portable release

Extract a release archive into a permanent directory. Run its `m365-proxy.cmd` on Windows, or `./m365-proxy` on Linux/macOS. Releases can include Node; otherwise install Node 24+. Git, pnpm, Nix and a compiler are not needed at runtime. Chromium is provisioned separately by setup using the Playwright version included in the release.

```powershell
.\m365-proxy.cmd setup
.\m365-proxy.cmd login
.\m365-proxy.cmd doctor
.\m365-proxy.cmd serve
```

`login` explicitly permits a visible browser for your tenant's SSO/MFA if silent or automated authentication is unavailable. Password/TOTP storage is optional; existing `secrets.json` continues to work. Background startup disables interactive prompts. If a tenant policy requires renewed human approval, run `login` again and restart.

`doctor` inspects local configuration and browser/runtime availability without authenticating or sending a chat. `doctor --live` checks authentication and can contact Microsoft, but sends no chat. `diagnostics output.json` exports only runtime/configuration status, excluding credentials, browser state, logs, environment dumps and prompts.

For a versioned per-user installation, run `INSTALL.cmd` or `windows\Install.ps1` from an extracted Windows ZIP. It verifies manifest hashes, copies into `%LOCALAPPDATA%\Programs\M365CopilotProxy\versions`, and creates a stable `m365-proxy.cmd` in the parent directory. It does not add itself to PATH or install startup automatically. Rerun from a newer release to update. An installed/running startup task is stopped, repointed, restarted and checked for readiness. The previous version is retained; `Install.ps1 -Rollback` switches back. Failed running-service updates restore the previous selection/task. An explicitly chosen data directory is remembered across updates and rollback.

## Start when you sign in

After a successful login:

```powershell
.\m365-proxy.cmd service install
.\m365-proxy.cmd service start
.\m365-proxy.cmd service status
.\m365-proxy.cmd service stop
.\m365-proxy.cmd service uninstall
```

The task uses the current user's interactive identity, stays attached to a watchdog, has no 72-hour execution limit and disallows duplicate task instances. The watchdog restarts unexpected Node failures up to three times, five seconds apart; authentication/configuration exit 78 is not retried rapidly. `M365_SERVICE_RESTARTS=0..10` adjusts the watchdog's bound. Task Scheduler is additionally configured with three one-minute fallback retries. It opens no console or login window. `start` waits for `/health/ready`. `stop` verifies the recorded process identity and asks the server to drain; after 20 seconds it can force-stop the verified process. Logs are in `service-logs` under the data directory. Startup registration is separate from installing the files. Uninstall removes the startup task and preserves account/configuration state; remove application files separately when no longer needed.

## Linux user services (0.24.0)

Extract a Linux portable runtime into a permanent location, run setup/login as
the intended user, then:

```sh
./m365-proxy service render  # inspect generated unit, writes nothing
./m365-proxy service install
./m365-proxy service start   # waits for this process's readiness
./m365-proxy service status
./m365-proxy service disable # disables future login startup; leaves current work running
./m365-proxy service stop
./m365-proxy service uninstall
```

Installation enables a unit named `m365-copilot-proxy-<data-directory-hash>.service`
under `$XDG_CONFIG_HOME/systemd/user` (normally `~/.config/systemd/user`). It does
not start it automatically. Optional private `KEY=value` settings belong in
`<data-directory>/service.env`, mode 0600; this file is preserved across reinstall
and uninstall. A working `systemctl --user` session bus is required. Standard
user-session startup ends with the user session unless the host's login manager
has lingering enabled. If you intentionally need startup before login, configure
`loginctl enable-linger USER` separately with the host administrator. The installer
does not enable it or modify the existing NixOS system-service module.

The unit uses a private umask, no-new-privileges, up to three starts per five
minutes, ten-second failure backoff and no rapid restart for auth/configuration
exit 78. Stop allows 120 seconds for graceful shutdown. Logs go to the user journal
with a 200-message/30-second rate limit; disk retention follows the host's journald
configuration. Inspect `journalctl --user -u UNIT`. Uninstall removes this unit,
not credentials, history or `service.env`. See the
[systemd service reference](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html).

## Managed updates and rollback (0.24.0)

Settings → Managed updates & rollback requires administrator management access.
Checking GitHub, downloading, applying and rolling back are separate explicit
actions. Browsing/polling reads local status; it does not check GitHub. Current
automatic archive activation supports **Windows with bundled Node**. Linux/macOS
continue using extracted portable releases and their normal installer/startup path.

```sh
m365-proxy update status
m365-proxy update check
m365-proxy update source ghostinator/m365-copilot-proxy
m365-proxy update stage v0.24.0
m365-proxy update stage-local /path/to/extracted/compatible-release
m365-proxy update apply
m365-proxy update rollback
# Stopped host only, after inspecting a crashed update's selection and logs:
m365-proxy update recover
```

Use a stable published version with one matching Windows architecture ZIP and its
`.sha256` asset. Archives must come from the host-configured repository; HTTPS
redirects are restricted to GitHub asset hosts. ZIP preflight refuses traversal,
links, duplicate names and oversized contents. Every manifest file is verified
before execution, then the staged CLI must answer `--help`. The checksum protects
against corruption; it is not a signature independent of the release publisher.

Apply/rollback verifies the selection, blocks new chats/tests and waits up to two
minutes for admitted work and backups. A detached helper waits for the old process
to exit cleanly, installs the candidate with the existing versioned Windows
installer, verifies readiness/version and repoints existing startup registration.
Failed readiness recovers the preceding runtime. It does not restore databases or
delete account state. No other listener/process is killed. CLI apply/rollback
creates a short-lived host grant internally; existing administrator password
sessions remain valid, but a previous host-issued operator grant is replaced.

Only manifests declaring `stateCompatibility: 1` are accepted. Older releases
without that declaration and releases with incompatible state schemas cannot be
activated through this mechanism. Future schema migrations must update this
compatibility contract before enabling cross-version rollback. The previous
compatible release becomes available after the first successful update. Download,
staging and installation caches are retained under `<data-directory>/updates`;
allow extra disk space for multiple runtime copies. There is no cache retention
policy yet. `recover` clears a dead owner's update lock/pending marker only while
the proxy is stopped; it never chooses a runtime or repairs account files.

## Application profiles and queue fairness (0.24.0)

Settings → Application profiles assigns one default registered model per active
named application key. Client requests that explicitly specify `model` always win;
profiles apply only when the field is omitted. Keyless, legacy-key and revoked-key
requests retain normal defaults/access behavior. Named keys remain optional, and
Clients continues to show per-key/model traffic. Profiles live in the private
`client-profiles.json` file and contain key IDs/model names, not raw tokens.

```sh
m365-proxy client profile list
m365-proxy client profile set KEY_UUID claude-sonnet
m365-proxy client profile remove KEY_UUID
```

For waiting applications, set `"fairQueue": true` in `server.json` or
`M365_FAIR_QUEUE=1`, then restart. The default remains FIFO. Fair admission rotates
by authenticated-header identity and preserves FIFO within a client; it still
runs only one upstream request at a time and never interrupts an active turn.
Keyless callers share an identity. This is admission fairness, not per-key quotas
or protection against callers choosing multiple identities. Queue limits and
timeouts still apply.

## Local dashboard and client setup

Version 0.7.0 includes a six-tab dashboard at `http://127.0.0.1:4141/dashboard`
(or your configured listener). [The dashboard guide](dashboard.md) explains every
panel, filter, check type and result column. [Logging](logging.md) covers saved
errors, operational summaries, debug/frame logs and their different retention.

Overview shows process/readiness/instance information, current counters, saved
summaries and last-observed budgets. Requests provides scrollable current and
saved history. Clients ranks systems and model/client use. Models contains
registered IDs and eight explicitly selected capability checks. Errors shows
persistent HTTP/application failures and cancellations with expandable details.
Settings contains the optional-key form and recovery instructions.

The shared rolling time, model and System filters apply to saved data. Current
counters and the latest-100 request buffer remain instance-wide; those reset on
restart, while SQLite history persists. The dashboard polls every five seconds
while visible. Polls/asset loads/operator inspection are excluded from activity.
Run local checks sends only sequential health/model-list GETs labeled self-checks.
These checks, readiness and registered model IDs do not prove upstream availability.

Response headers include `X-M365-Proxy-Instance`, `X-M365-Proxy-Version` and, for
tracked requests, `X-M365-Request-Id`. Compare them with Overview if traffic seems
missing. Separate addresses can belong to different proxy processes.

SQLite stores completed request metadata, requested/served model, recognized
client software, source IP, status, duration, bytes, error diagnostics and explicit
check reports. Request retention is unlimited by default. Display limits are top-50 rankings,
latest-100 current requests and 20/50/100-row saved/error pages. The emergency
outage buffer is 10,000 records; it is not a retention limit. Writes batch for up
to 500 ms/100 records. Normal chat content/headers/queries are excluded; bounded
error diagnostics and explicitly requested synthetic test evidence are retained.
See [storage and backup rules](activity-database.md) before copying an active DB.

Old `request-sources.json` data migrates transactionally and is preserved. Undated
aggregate remainder appears only in All time; earlier model IDs/reasons are not
invented. Model/client details and diagnostic reasons begin when their respective
instrumented versions first recorded them.

Sources use socket addresses and ignore forwarded-IP headers. Shared gateways
appear as one system. Client software is a recognized-product hint, not identity.
Local interfaces are labeled This device. Add friendly names to `server.json`
and restart; the addresses below are illustrative and must be replaced:

```json
{ "host": "127.0.0.1", "port": 4141,
  "sourceLabels": { "192.0.2.20": "Build agent",
    "192.0.2.30": "Production host · example-app",
    "192.0.2.40": "Development laptop · example-app" } }
```

Standalone routes supply connection metadata. Embedded `createApp` adapters can
pass trusted `{ remoteAddress }`; their default activity store is in-memory.
Labels/forwarded headers do not authorize callers.

Model checks run only after selecting model rows and check types in Models and
clicking Test selected models. **Latest checks / served route** and **Evidence /
identity** show results independently per model/check; prior reports stay stored.
`POST /v1/proxy/model-check` accepts a registered `model` and optional `kind`
(default `identity`). Cooldown is 30 seconds; deadline is four minutes per check.
Tool commands are never executed, identity is unverified and JSON is prompt-based.
Checks consume quota; configured retries/fallbacks apply. Stop after current test
prevents subsequent checks. Ordinary page loads/status polling never start a chat.

Status queries accept `range`, `model`, `address`, `offset`, `limit`,
`errorOffset` and `errorLimit`; invalid queries return 400. Saved errors include
HTTP-200 SSE failures via separate application status and client disconnects (499).
Older failures may lack reasons; failures that never reach the proxy are invisible.

Quota observations persist atomically in private `quota-observations-<hash>.json`
files under the data directory. The hash scopes them to the authenticated tenant
and account; raw identifiers/tokens are not stored in these files or exposed by
the status API. Counts and route observations expire after six hours or a UTC
date change and then display as unknown. The last upstream route includes requested
and actual model IDs and indicates fallback use; it may describe a refused/failed
upstream attempt and does not establish successful client delivery. Observations
are a snapshot, not a live authoritative balance. Persistence failures do not
fail chat delivery. Process-local exhaustion walls retain their existing behavior.

Configure pi without manually editing JSON:

```text
m365-proxy client setup pi --dry-run
m365-proxy client setup pi
pi --provider m365 --model claude-sonnet
```

The command uses `PI_CODING_AGENT_DIR/models.json`, or `~/.pi/agent/models.json`,
and the current server endpoint/key and model registry. Other providers and top-level
settings are preserved. Existing different `m365` settings require `--replace`;
an exact private backup is made before writing. Invalid JSON is left untouched.
Dry-run writes nothing and prints no API key. `--config path` selects another file;
`--base-url https://host/v1` selects another endpoint. Remote endpoints require
HTTPS. Setup sends no chat, changes no pi defaults and does not install pi itself.

Current Pi versions send a stable session UUID when the provider enables
session affinity. To enable it on an existing Pi provider, merge these settings
into the corresponding objects and restart Pi.

```json
{
  "headers": { "X-M365-Session-Affinity": "1" },
  "compat": { "sendSessionAffinityHeaders": true, "sessionAffinityFormat": "openrouter" }
}
```

The multi-account
gateway binds that UUID to an account for the application key. After Pi
compacts or rewrites the transcript, the account stays pinned and the worker
can replay the supplied history into a fresh upstream conversation. Existing
Pi chats can acquire the binding when the next request still matches the saved
history. A chat that already fails that check needs a new Pi session with a
summary as its first message.

OpenClaw uses the same model generator as the plugin:

```text
m365-proxy client setup openclaw --dry-run
m365-proxy client setup openclaw
m365-proxy client info
```

Setup honors `OPENCLAW_CONFIG_PATH`, then `OPENCLAW_STATE_DIR/openclaw.json`,
otherwise `~/.openclaw/openclaw.json`, following [OpenClaw's environment conventions](https://docs.openclaw.ai/help/environment).
It preserves other providers, existing aliases and the selected default model.
The same dry-run/backup/replace rules apply. This writer accepts strict JSON;
JSON5/comments or malformed nested config are rejected without changing the file.
Use `--config` to generate a separate JSON file for manual merging in that case.
`client info` prints credential-free connection instructions and model IDs for
other OpenAI-compatible clients. It never prints the configured proxy key or
probes Microsoft. Setup does not install or launch OpenClaw.

## Configuration and security

`setup` creates a private `server.json` in the data directory if none exists:

```json
{ "host": "127.0.0.1", "port": 4141 }
```

Environment overrides remain supported. `M365_DATA_DIR` explicitly selects a different data root; no automatic migration occurs. Per-file legacy overrides (`M365_CACHE_FILE`, `M365_SECRETS_FILE`, `M365_BROWSER_PROFILE`, log/frame paths) still work. Stop all instances before moving state. On Windows setup restricts data-root inheritance to the current user and SYSTEM; POSIX state files are written mode 0600 in a 0700 directory.

The default listener is loopback. A non-loopback bind (for example a Tailscale or LAN address) is refused at startup unless an API key is required; set `M365_ALLOW_KEYLESS_BIND=1` to accept the risk explicitly. While keyless, requests whose `Host` is a name other than loopback, an IP literal or an entry in `M365_ALLOWED_HOSTS` (comma-separated, for example a MagicDNS name) get HTTP 421 (DNS-rebinding guard). `M365_HOST`/`M365_PORT` override `server.json` and take precedence over the generic `HOST`/`PORT`. Leave `M365_API_KEY` and `apiKey` unset for keyless loopback operation. To enable authentication later, set `M365_API_KEY` or put `apiKey` in private `server.json`, then restart; clients then send `Authorization: Bearer <key>`. Restrict the network/firewall and use TLS at a reverse proxy for remote access. Browser origins are denied unless they match the request origin or are explicitly listed in `M365_ALLOWED_ORIGINS` (comma-separated), or the `allowedOrigins` array in `server.json`. Native clients without Origin remain supported.

`GET /health/live` reports process liveness. `/health` and `/health/ready` report readiness (503 until startup authentication completes). Health probes do not send a chat. Auth startup failures exit with configuration code 78. Readiness tracks the last acquired token's expiry; standalone and OpenClaw servers silently renew it near expiry during idle periods. This maintenance can contact Microsoft's token endpoint, never sends a chat, and never opens a browser. A separate explicit login can update the cache that maintenance reloads. Readiness does not prove Microsoft will serve any particular model.

Clients can send `X-Conversation-Id` or `conversation_id` in the request body. These identifiers are scoped to the caller's bearer credential and tool names, and reuse still requires the exact previously acknowledged history and assistant reply. Clients without IDs use verified history matching; ambiguous histories start fresh. Full turns are serialized for one account, including upstream production of streamed responses.

## Limits and compatibility

| Setting | Default |
| --- | --- |
| `M365_CONNECT_TIMEOUT_MS` | 30000, including SignalR handshake |
| `M365_IDLE_TIMEOUT_MS` | 180000 without upstream frames |
| `M365_TURN_TIMEOUT_MS` | 600000 per upstream connection/turn |
| `M365_MAX_REQUEST_BYTES` | 32 MiB, including JSON/base64 images |
| `M365_MAX_IMAGE_BYTES` | 20 MiB per image/download |
| `M365_MAX_SESSIONS` | 128 remembered histories |
| `M365_MAX_PENDING_REQUESTS` | 32 admitted/queued requests |
| `M365_QUEUE_TIMEOUT_MS` | 120000 waiting for account admission |
| `M365_MAX_RESPONSE_CHARS` | 2000000 characters per upstream turn |

Image HTTP requests have a 60-second deadline; inbound request bodies have a 30-second deadline. `M365_BUDGET_LOGS` uses the platform path delimiter (`;` on Windows, `:` on POSIX), preserving Windows drive letters. These are local operational limits, separate from M365 quotas. `M365_AVOID_THROTTLING=1` enables the existing estimated account-budget pacing. Expensive chat/model probes remain explicit, sequential experiments.

`/v1/models` and generated OpenClaw configuration share input/output hints from one registry, including image input and reasoning classification by resolved tone. Context/output values are client hints, not measured model guarantees. OpenAI `temperature` and `max_tokens` are accepted for compatibility but are not upstream generation controls; the undocumented protocol does not offer equivalent verified controls. Tool-mode streaming buffers tool calls; text-mode streaming forwards deltas. Streaming failures after headers are committed appear as error chunks rather than a new HTTP status.

Operational errors are always logged. `M365_LOG_STDOUT=1` also emits operational information (to stderr for service capture); detailed prompts/frames require opt-in debug/trace. Debug logs rotate at 10 MiB with one backup; frame dumps are explicit opt-in and require operator retention management. Diagnostics exports do not include these files.

## Developer validation and releases

```text
pnpm install --frozen-lockfile
pnpm test
node scripts/test-installed-runtime.mjs
node scripts/build-release.mjs --include-node
node scripts/verify-release.mjs <release-directory>
```

The installed-runtime tests use explicitly loaded offline MSAL/WebSocket fixtures and temporary state, with outbound HTTP disabled. Built-server tests cover successful and streamed chats, throttling inside HTTP-200 SSE, reconnects, cancellation, exact Unicode body-byte counts and request correlation. It is never enabled by the production launcher. Release smoke tests copy the app into a temporary path containing spaces and run outside the repository. Manifests contain SHA-256 hashes of all shipped files; each archive has a separate checksum file. Verify a downloaded archive against a checksum obtained from a trusted release channel before extraction; an included manifest is an integrity check, not an authenticity signature.

Windows/Linux CI runs build/unit tests and built/isolated runtime checks. The Windows runner, task definition and versioned installer have offline checks. `scripts/test-windows-service.ps1` additionally registers a uniquely named temporary sign-in task with a local fake server, verifies failure/restart and stop, then removes it. Real M365/pi validation, actual account startup, reboot/logoff behavior and 24–72-hour soak tests remain separate account/host checks. `scripts/windows/Test-Proxy.ps1 -Tools` runs one isolated, real pi tool loop; `-Live` runs one plain completion instead. NixOS users can continue using the existing `services.m365-copilot-proxy` module and systemd unit.

## Named application keys (0.9.0)

Use `m365-proxy keys create "Application label"` on the host to generate a key for
an individual client. `keys list`, `keys rename <id> "Label"`, `keys revoke <id>`
and `keys mode optional|required` manage keys without a restart. New keys do not
force authentication; the legacy configured `apiKey`/`M365_API_KEY` still requires
valid keys. Optional mode accepts keyless/placeholder traffic as unattributed.
Only digests and metadata are saved in private `proxy-api-keys.json`; generated
tokens are printed once. See [application keys](api-keys.md) for complete behavior.

Requests combines live/queued requests and saved history in one scrollable view.
Request-type and application-key filters query the complete saved history. Clients
adds application/model/served-route usage; Settings lists safe key metadata.

To require a key on an existing listener, check recent application attribution
in **Requests** and configure any remaining keyless clients. From each client,
verify its existing credentials with the local `GET /v1/models` endpoint after
enabling required mode. The endpoint uses no Copilot quota. An unauthenticated
request should return HTTP 401.


## Dashboard management (0.10.0)

See [dashboard management](dashboard-operations.md) for host-issued operator grants,
Windows sign-in startup and safe restart. `m365-proxy service disable` disables the
sign-in task without stopping the current proxy. Startup readiness uses the configured
listener address, including Tailnet-only/IPv6 binds. A supervised proxy asks its
existing supervisor to replace the process after it exits. A foreground proxy uses
a detached helper to start a replacement under the same launcher and data directory.
Check `service-logs` and `restart-error.log` if replacement startup fails. Exit 78
still requires `m365-proxy login` locally. A stopped dashboard must be started from
the host with `service start` or `serve`.


## History management (0.11.0)

[History management](history-management.md) covers full-history JSON/CSV exports,
verified online backups, explicit stopped-host restore, safety backups and
retention settings for request history and scheduled snapshots.

## Storage planning and metrics (0.14.0)

See [observability](observability.md) for disk-growth estimate semantics and optional
Prometheus setup. Add metricsEnabled: true to the existing server.json without
replacing other settings, or launch with M365_METRICS=1, then fresh stop/start.
Environment overrides take precedence and detached restarts inherit them. Disabled
by default. Existing application-key and origin policies apply. Scrapes are
excluded from activity.


## Notification delivery (0.17.0)

Settings supports named SMTP, Postal, SendGrid, ntfy and generic/Slack/Teams destinations.
See [notification delivery](notification-delivery.md) for private credential setup,
explicit tests, durable queue/retry semantics and provider acceptance limits.
All destinations save disabled; no provider account or recipient is provisioned.
Notification/alert databases are separate from activity-only history backups.

For remote administrator password setup and host recovery, see
[operator setup](dashboard-operations.md#administrator-password-0180). Portable
Windows archives include a bundled-runtime m365-proxy.cmd launcher.

[Scheduled backups](history-management.md#scheduled-backups-0200) are opt-in and
require a running proxy. Normal shutdown drains a scheduled copy. Forced exit may
leave a backup lock that needs host inspection. On successful runs the scheduler
keeps the newest seven scheduled snapshots by default.


## Storage footprint and optional capacity threshold (0.21.0)

Overview → Storage planning counts activity/operations SQLite files, managed backups
and root log files. Metadata scans are bounded and cached; partial totals are lower
bounds. It never reads credentials or deletes history. See [the exact scope and
limitations](observability.md#file-footprint-and-low-capacity-alerts-0210).

Settings → Opt-in alerts adds **Low free-space threshold (MiB; 0 = off)**. Monitoring
and the storage rule must also be enabled. It uses the normal sustain time and storage
notification routing. Existing settings load with threshold 0, so upgrades do not
activate this check. Unknown capacity does not clear an incident. The shared-volume
reading includes other programs, and notification delivery still requires a healthy
running proxy and alert store.


## Per-model monitoring (0.22.0)

Settings → Opt-in alerts → Per-model alerts adds up to ten exact requested-model
rules. Each row has its own failure/throttling and volume thresholds; global window
and sustain time apply. No quota-consuming tests are run. Independent incidents
appear in Alert center and use existing notification routing. Upgrades preserve
settings and enable no model rules. See [configuration, privacy and migration](dashboard-operations.md#per-model-alert-rules-0220).
Alert schema upgrades to 2; activity/notification schemas remain unchanged. Before
downgrading, preserve a stopped-host copy of alerts.sqlite and its sidecars: older
binaries cannot read the model-scoped alert store. Activity backups exclude it.


## Measured storage history (0.23.0)

Overview → Measured storage history charts actual activity/operations/backups/log
file lengths. Automatic local hourly snapshots start after authentication, persist
across restart in private storage-history.sqlite, and continue with the dashboard
closed. No model calls or automatic deletion. The chart has 24h/7d/30d/90d/365d/all
ranges, bounded last-per-bucket points and a measurement table. Partial scans and
missing hours are explicit; measured change uses complete endpoints and may be
negative. Older sizes cannot be backfilled. See [collection and query scope](observability.md#measured-storage-history-0230).

The read-only /v1/proxy/storage-history endpoint uses the existing optional-key/origin
policy and does not count as application traffic. Activity backups do not include
this operational database. No existing settings or alerts are enabled by this change.
