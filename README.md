# m365-copilot-proxy

October 26 research follow-up: [verified parser fixes, real local Pi CRUD,
cancellation/context checks and a bounded DeepWork route probe](docs/research/research-verification-2026-10-26.md).
The probe does not add a public DeepWork model ID or change defaults.

Client integration work adds [Responses and Messages API adapters, strict tool
argument validation](docs/client-api-adapters.md), and an [offline real-client
test pack](docs/client-test-pack.md). These changes are separate from the running
live benchmark's deployed baseline.

Use Microsoft 365 Copilot as an LLM backend for OpenAI-compatible coding agents like [pi](https://pi.dev/) and [OpenClaw](https://docs.openclaw.ai/). Wraps M365 Copilot's WebSocket/SignalR API in an OpenAI-compatible interface with tool calling support.

> **Want the gory protocol details?** See [docs/m365-copilot-api.md](docs/m365-copilot-api.md) — a full write-up of M365 Copilot's undocumented WebSocket API: auth, SignalR frames, tones/models, throttling, the "Disengaged" filter, and the Copilot Studio agent trick that makes tool calling work.

## Dashboard and operations (0.24.0)

New in 0.24: **Settings → Managed updates & rollback** checks published GitHub
releases only when requested. Windows users can download and verify a stable
release, stage it, drain current chats, apply it, and return to the previous
compatible release. Failed readiness triggers recovery; account and history files
stay in place. See [update commands and compatibility limits](docs/operations.md#managed-updates-and-rollback-0240).

**Linux user services** now support install/start/status/stop/disable/uninstall
with the same CLI, private environment files and restart bounds. They start with
your user session; running before login requires separately configured lingering.
**Application profiles** assign a default model to a named key when its request
omits `model`. Explicit models win. Per-key usage remains on Clients. Optional
`M365_FAIR_QUEUE=1` rotates waiting applications while keeping upstream requests
sequential; FIFO remains the default. See [profiles and queue settings](docs/operations.md#application-profiles-and-queue-fairness-0240).

**Chat performance charts** now show a labeled time axis, units and numbered
vertical scales. Hover, focus or select a bar for its exact interval, value,
errors and cancellations; the data table remains available. **Notifications**
show explicit enabled/disabled next steps, select newly saved destinations and
place action feedback beside the controls. Saving sends nothing: enable, preview,
acknowledge and queue a test. Teams webhooks use Adaptive Cards; HTTP acceptance
alone does not confirm that a Teams workflow posted the message.

Export **all matching history** as streamed JSON/CSV, create verified online
SQLite backups, and prepare an explicit offline restore with a safety snapshot.
Request history is kept indefinitely by default and manual backups are kept until
you remove them. Scheduled backups keep the newest seven by default.
See [history management](docs/history-management.md).

New: **Settings** can create, rename and revoke application keys, configure Windows
sign-in startup, and restart after active work finishes. Unlock management with an
administrator password after one-time host-authorized setup. Application keys
remain optional. **Requests** adds error-category/UUID filters and a redacted
saved-page JSON export; **Errors** groups failures across matching history.
See [dashboard management](docs/dashboard-operations.md).

This fork adds a tabbed operations dashboard, persistent activity/error history,
model capability checks, portable runtime packaging and Windows sign-in startup
on top of [cramt/m365-copilot-proxy](https://github.com/cramt/m365-copilot-proxy).
The original protocol research and model-routing behavior remain the foundation.
This source version is **not an npm publication**; build this checkout or use an
archive explicitly built from this fork to get these features.

| Feature | What is included |
| --- | --- |
| Dashboard | Overview, Requests, Clients, Models, Errors and Settings tabs, shared filters, keyboard navigation and direct links. |
| Activity | One live/saved request list, queue visibility, full-history filters, inspectors and scrollable 20/50/100-row saved pages. |
| Application keys | Multiple named keys, per-application/model usage, optional attribution, explicit required mode, hot reload, renaming and revocation. |
| History | Built-in SQLite, rolling 24-hour/7-day/30-day/90-day/year/all-time summaries, optional request retention, storage-size reporting and migration from older JSON history. |
| Clients and models | Connection IP rankings, friendly labels, this-device detection, recognized client software and requested/served-model breakdowns. |
| Model usage and routing | Local usage windows, upstream attempt counts, last observed quota and operator preview/reload of custom routes. |
| Model checks | Eight explicitly requested checks: identity, function tool, shell tool, tool-result round trip, streaming, JSON, instruction following and multi-turn recall. Results and evidence persist per model/check. |
| Errors and logging | Saved HTTP/application failures (including HTTP-200 SSE errors), expandable diagnostics and separate operational/debug logs. |
| Conversation diagnostics | Operator-only capture, transcript viewing, JSON export and offline tool-parser replay. |
| Setup and startup | `setup`, `login`, `doctor`, `diagnostics`, guided pi/OpenClaw configuration, portable archives and supervised Windows startup at sign-in. |
| Managed updates | Explicit GitHub checks, release notes, verified Windows ZIP staging, drain/readiness checks and compatible-release rollback. No scheduled checks or automatic installation. |
| Linux startup | Private systemd user units, readiness-aware start, bounded failure restarts, graceful stop and uninstall preserving account state. |
| Client profiles | Named-key default models, existing per-key usage and opt-in round-robin admission for waiting clients. |

Start from source:

```sh
git clone https://github.com/ghostinator/m365-copilot-proxy.git
cd m365-copilot-proxy
pnpm install
pnpm build
pnpm proxy setup
pnpm proxy login
pnpm proxy serve 4141
```

Open **[http://127.0.0.1:4141/dashboard](http://127.0.0.1:4141/dashboard)**, or
use your configured listener address. Source builds require Node 24+ and pnpm 10+;
portable archives can bundle Node. Setup/login can require tenant SSO/MFA. The
legacy account directory stays `~/.config/opencode-m365` across upgrades.

API keys are optional on loopback by default. A network listener requires a key
unless you explicitly allow keyless binding with `M365_ALLOW_KEYLESS_BIND=1`.
See [application keys](docs/api-keys.md), including the dashboard read allowlist for trusted peers.
When authentication is required, enter a valid key under **Settings → Connection**;
the page holds it only in memory. Dashboard polling and
local health/model-list checks do not start chats. Capability checks run only
after you select models/checks and click **Test selected models**. They consume
Microsoft quota, run sequentially with a 30-second cooldown, and never execute
model-generated commands. A passing synthetic sample is not a reliability claim;
identity is self-reported, and configured retries/fallbacks can apply.

**Where do check results appear?** In **Models**, each model row has
**Latest checks / served route** (verdict, status, route, time, duration, turns)
and **Evidence / identity** (why it passed/failed or the reported version).
Results are kept independently per check type. Request failures also appear in
**Errors**. HTTP 200 with prose can still be a failed tool check.

- [Dashboard, filters, tests and troubleshooting](docs/dashboard.md)
- [Model routing and operator-managed routes](docs/models.md)
- [Install, configure, operate, update and roll back](docs/operations.md)
- [Configuration reference: every environment variable](docs/configuration.md)
- [Security model](docs/security.md) and [Windows boot-time service](docs/windows-service.md)
- [Staying in sync with upstream](docs/upgrading-from-upstream.md)
- Research logs, dated validation reports and evidence live in [docs/research/](docs/research/)
- [Logging, diagnostic limits and privacy](docs/logging.md)
- [Conversation capture, transcript and replay](docs/logging.md#record-one-conversation)
- [SQLite storage, migration, retention and backups](docs/activity-database.md)
- [Implemented features and remaining roadmap](docs/roadmap.md)
- [Validation evidence](docs/research/dashboard-capabilities-validation-2026-10-25.md)

### Dashboard screenshots

These screenshots use synthetic clients, requests and model reports with an
**offline fixture**. They are UI examples, not live model benchmarks or account
telemetry. [Capture instructions and the expected content of every image](docs/screenshots.md)
are included for future updates.

| Overview | Requests |
| --- | --- |
| ![Overview: instance health, activity summaries and storage](docs/images/dashboard-overview.png) | ![Requests: scrollable recent and saved history](docs/images/dashboard-requests.jpg) |
| **Clients** | **Models** |
| ![Clients: labeled source systems and model usage](docs/images/dashboard-clients.jpg) | ![Models: selected capability checks and saved evidence](docs/images/dashboard-models.png) |
| **Errors** | **Settings** |
| ![Errors: saved failures with expanded diagnostics](docs/images/dashboard-errors.png) | ![Settings: optional key and recovery instructions](docs/images/dashboard-application-keys.jpg) |

## How it works

M365 Copilot uses a SignalR WebSocket protocol, not the OpenAI API. This project translates between the two:

1. **Standalone proxy** — HTTP server exposing `/v1/chat/completions`, `/v1/responses` and `/v1/messages` (Anthropic Messages), plus `/v1/models`, health probes (`/health`, `/health/live`, `/health/ready`), the operator dashboard (`/dashboard`) and operator APIs under `/v1/proxy/*`. Works with any OpenAI- or Anthropic-compatible client (pi, OpenClaw, etc.).
2. **OpenClaw plugin** — Config generator + setup CLI for OpenClaw's provider system.

### Tool calling

M365 Copilot doesn't support OpenAI-style `tool_calls` natively. Instead, tools are
emulated via a **Markdown-fence format** (the JSON `{"tool":...}` format was removed —
it scored 0/5 on real agentic tasks; see [hypotheses §9](docs/hypotheses.md)):

- Tool definitions are injected into the prompt as fenced templates inside a `<tools>` block
- The model emits a fenced tool call — a code block whose info-string is the tool name
  (scalar args as `key: value` header lines, one free-form body arg as the fence body,
  `old`/`new` edits as aider-style `SEARCH/REPLACE` diffs)
- The proxy/handler parses that and converts it to OpenAI `tool_calls` format
- **Shell-routing (the key lever):** M365's chat-tuned model won't "act as an agent" on
  demand but *will* reflexively write a ```` ```bash ```` block. When the toolset includes a
  shell tool (`bash`/`shell`/`run`/`run_command`/… — any name), the proxy injects "do the
  whole step by writing one ```` ```bash ```` block" framing and routes that block to the
  shell tool. This exploits the one agentic behavior Microsoft's system prompt permits, and
  is what turns 0/5 into real multi-turn loops (verified 9-tool-call bug fix).
- **Reliability depends on model routing + the fenced/shell framing** —
  routing is model/account-specific: some routes use the agent, while Claude and GPT-6 routes often work agent-less. See [prompting findings](docs/prompt-engineering.md) and the model notes below

**Browser evidence update (October 26, 2026):** the [settings capture](docs/research/browser-settings-2026-10-26.md)
and [explicit model/tool comparison](docs/research/browser-model-tools-2026-10-26.md) found
remote sandbox CRUD on three models, but no measured tool-cooperation benefit from
turning protection off. Manual relay cooperation did not establish proxy compatibility:
the initial probe used the wrong argument format. Local-client CRUD and DeepWork
proxy support remain unverified. See the [next checks](docs/research-follow-up.md).
An [offline parser follow-up](docs/research/parser-boundaries-2026-10-26.md) found typed-argument
conversion concerns; fixes and actual-client impact remain unverified.
The [handler follow-up](docs/research/handler-contract-2026-10-26.md) confirms those shapes
reach JSON/SSE callers. The current server exposes Chat Completions, Responses and
Messages (`docs/client-api-adapters.md`); the 404 for Responses/Messages recorded in
the October 26 reports describes the earlier baseline they tested, not HEAD.

### Agent mode

For routes that use the tool agent, the system discovers or creates a **Copilot Studio agent** with tool-calling instructions baked into its server-side system prompt. This is done via the PowerPlatform API:

1. Discovers the environment URL via the BAP API (`api.bap.microsoft.com`)
2. Creates a bot with instructions in the Copilot Studio `minimalBots` API
3. Publishes the bot to get a `TitleId`
4. Uses the agent ID (`T_{titleId}.{botId}.gpt.default`) in WebSocket chat requests
5. Caches the agent ID in `~/.config/opencode-m365/agent-id.json`

### Conversation reuse

Verified continuation histories reuse the same M365 conversation (same `sessionId` + `conversationId`), scoped to caller/conversation identity and tool definitions. Ambiguous histories start fresh. The WebSocket reconnects per turn but M365 maintains server-side context. This saves quota — the 600 message limit applies per-conversation.

## Packages

| Package | Role |
| --- | --- |
| `@m365-copilot/core` | Authentication, SignalR/WebSocket sessions, model/agent routing and tool formatting. |
| `@m365-copilot/proxy-lib` | OpenAI translation, serialized session pool, dashboard, activity database and model checks; embeddable fetch handler. |
| `@m365-copilot/proxy` | Standalone Nitro server, `m365-proxy` CLI, portable packaging and Windows runner. |
| `@m365-copilot/openclaw-plugin` | OpenClaw configuration generator and setup CLI. |

## Setup

For a prebuilt runtime, Windows sign-in startup, diagnostics and update/rollback,
see [Install and operate the proxy](docs/operations.md). The CLI provides `setup`,
`login`, `doctor`, `serve` and `service` commands. The default listener is loopback;
API keys are optional on all bind addresses; set `M365_API_KEY` to require bearer authentication.

### Prerequisites

- Node.js 24+
- pnpm 10+
- A **work or school (Entra ID) account** with M365 Copilot Chat. Personal Microsoft
  accounts — Microsoft 365 Personal/Family, Outlook.com, copilot.microsoft.com — are
  not supported: the proxy talks to the enterprise M365 Copilot service, and the Office
  client it signs in as rejects personal accounts ("You can't sign in here with a
  personal account", #64). "Every account" elsewhere in this README means every work
  or school account, premium or not.
- A way to sign in, either:
  - **TOTP-based MFA with the base32 secret in hand** — the automated login types the
    6-digit code itself, so it needs the seed, not an app on your phone. See
    [Getting the TOTP secret](#getting-the-totp-secret). This is the headless-friendly
    option; prefer it if your tenant allows it.
  - **or a display and 30 seconds** — set `M365_ENABLE_INTERACTIVE_APPROVAL=1` and sign
    in by hand once. Required if your tenant has [no TOTP option](#if-your-tenant-has-no-totp-option)
    (push-only MFA, FIDO2, Okta/Ping/Duo).

### 1. Install

```sh
git clone https://github.com/ghostinator/m365-copilot-proxy
cd m365-copilot-proxy
pnpm install
pnpm build
```

### 2. Configure credentials

Create `~/.config/opencode-m365/secrets.json`:

```json
{
  "email": "you@company.com",
  "password": "your-password",
  "mfaSecret": "YOUR_TOTP_BASE32_SECRET"
}
```

`mfaSecret` is the **base32 seed** your authenticator app derives its 6-digit codes
from — not a code itself. It looks like `JBSWY3DPEHPK3PXP`: 16–32 characters, `A`–`Z`
and `2`–`7` only, no spaces.

#### Getting the TOTP secret

**Already using a password manager for TOTP? Just read it back out.** 1Password,
Bitwarden, KeePassXC, Aegis, Ente Auth and friends all keep the seed and will show it
on demand — open the item's one-time-password field and reveal it. You'll get either a
bare base32 string or an `otpauth://totp/...?secret=JBSWY3DPEHPK3PXP&...` URI; in the
second case the `secret=` parameter is the bit you want. No re-enrollment needed.

**If the seed is trapped in Microsoft Authenticator, enroll a second method.** That app
deliberately never exposes it, and Microsoft's security-info page won't re-display the
key after enrollment either — between them that's the only case where the seed is
genuinely unrecoverable. Enroll a fresh entry and copy it on the way past:

1. Go to <https://aka.ms/mfasetup> (**My Account → Security info**).
2. **Add sign-in method → Authenticator app**.
3. Click **"I want to use a different authenticator app"**. This step is the one that
   matters — the default path assumes Microsoft Authenticator and registers a
   push-only method with no seed you can extract.
4. At the QR-code screen, click **"Can't scan image?"**. It reveals a **Secret key** —
   that's your base32 string.
5. Generate a code from it to finish enrollment — `oathtool --totp -b <secret>`, or
   paste the seed into your password manager — and enter that code.

Store it somewhere that will give it back (see above) so this is a one-time chore. The
new entry sits alongside your existing sign-in methods; you don't have to remove
Microsoft Authenticator.

#### If your tenant has no TOTP option

Plenty of tenants can't do the above, and then there is no seed to extract:

- the authenticator-app / software-OATH method is disabled by tenant policy;
- MFA is push / number-matching only, FIDO2, Windows Hello, or certificate-based;
- sign-in is federated to a third-party IdP (Okta, Ping, Duo) that owns the MFA step.

The stored-credentials flow above cannot work in those cases — the automated login has
no code to type, and no amount of configuration fixes that.

**Use interactive approval instead.** Skip `secrets.json` entirely and set:

```sh
export M365_ENABLE_INTERACTIVE_APPROVAL=1
m365-proxy 4141
```

A real browser window opens; you complete SSO/MFA by hand exactly as you would in
Outlook — push, FIDO2, Okta, whatever your tenant enforces. The proxy captures the
resulting OAuth code and from then on refreshes tokens silently from the MSAL cache,
so the window is a **one-time cost**, not a per-run prompt. It also kicks in when
stored credentials exist but stop working (policy change, MFA method swap).

Contributed by [@EatonWu](https://github.com/EatonWu). Two honest caveats:

- It is **opt-in on purpose.** Without the flag a headless host (systemd, CI, a second
  PC) fails loudly instead of hanging on a window nobody can see. Set
  `M365_NO_INTERACTIVE=1` to veto it outright.
- The redirect capture and token exchange are the same ones the automated path uses in
  production, but **nobody has yet run this end to end against a federated Okta/Ping/Duo
  tenant.** If that's you, please report in
  [#4](https://github.com/cramt/m365-copilot-proxy/issues/4) — working or not.

> **Not device code.** The obvious headless alternative — `login.microsoft.com/device`
> with a short code — is permanently dead here, not merely unimplemented. Initiation
> returns a valid code, but redeeming it fails with `AADSTS7000218`: Entra treats
> Microsoft's own Copilot client as confidential for that grant and demands a
> `client_secret` only Microsoft holds. No tenant admin can grant it. Measured, with the
> sign-in actually completed, in [§13 H13.2](docs/hypotheses.md).

#### First run

On first run, the system does an automated browser login (via Playwright/Chromium) to get OAuth tokens. After that, tokens refresh silently from the MSAL cache.

### 3. Use with pi (or any OpenAI-compatible agent)

Start the proxy:

```sh
m365-proxy 4143        # or: pnpm run proxy 4143
```

Point [pi](https://pi.dev/) at it via `~/.pi/agent/models.json`:

```json
{
  "providers": {
    "m365": {
      "baseUrl": "http://localhost:4143/v1",
      "api": "openai-completions",
      "apiKey": "not-needed",
      "compat": {
        "supportsDeveloperRole": false,
        "supportsReasoningEffort": false,
        "supportsUsageInStreaming": false
      },
      "models": [
        { "id": "gpt-5.5-think-deeper", "name": "M365 Copilot (GPT-5.5, recommended)" },
        { "id": "m365-copilot", "name": "M365 Copilot (Auto)" }
      ]
    }
  }
}
```

> `apiKey` is a client-schema placeholder when the proxy is keyless. If you enable
> `M365_API_KEY` or `server.json` authentication, supply that configured key instead.

To let the model see images — a screenshot, a chart the agent drew, a PNG it `read`s — add
`"input": ["text", "image"]` to each model entry. pi then sends them as `image_url` parts and the proxy
uploads them to M365 the way the web client does.

Then run pi (use `gpt-5.5-think-deeper` — the reliable tool-calling model — and keep the
toolset lean; M365 "disengages" on very large tool payloads, see
[docs/m365-copilot-api.md](docs/m365-copilot-api.md#9-the-disengaged-filter)):

```sh
pi --models "gpt-5.5-think-deeper" -p --tools read,list,edit,write "your task"
```

This is verified working end-to-end, including multi-tool calls and real file edits.

**Long sessions.** Every turn draws on the account's throttle budget, about 100 turns refilled at
~1.6 a minute. A busy pi session can run it dry, and M365 then refuses every turn for about an hour
(`PerUserThrottled`). Start the proxy with `M365_AVOID_THROTTLING=1` (and `M365_DEBUG=1`, so it can
read the budget from its logs) and it slows the session down instead. Once the budget is down to a
reserve, it waits before each turn, inside the open stream so pi doesn't time out. See
[`M365_AVOID_THROTTLING`](docs/environment-variables.md).

### 4. Use with OpenClaw

```sh
# Configure and start in one command
m365-openclaw-setup --start

# Or configure only, then start separately
m365-openclaw-setup
m365-proxy 4141
```

The proxy uses session reuse and delta messages — follow-up turns only send new messages, saving M365 quota. Reuse requires the exact acknowledged history and assistant reply; unrelated or ambiguous histories start a new conversation.

### 5. Use as standalone proxy

```sh
pnpm proxy serve 4141
# or
pnpm run dev
```

Then point any OpenAI-compatible client at `http://localhost:4141/v1`.

#### Temporary chats

Proxy conversations use M365 **temporary-chat mode by default**
(`disableMemory=1` on the authenticated Chathub URL), so they are not added to
the Copilot history sidebar while multi-turn context still works for the live
conversation. Set `M365_SAVE_HISTORY=1` before starting the proxy only if you
deliberately want proxy chats saved in Copilot history.

### 6. Run on NixOS (systemd service)

The proxy is a [Nitro](https://nitro.build/) service. The flake exposes a package
(built from the workspace via [pnpm2nix](https://github.com/cramt/pnpm2nix)) and a NixOS
module:

```nix
# flake.nix
{
  inputs.m365.url = "github:ghostinator/m365-copilot-proxy";

  outputs = { nixpkgs, m365, ... }: {
    nixosConfigurations.myhost = nixpkgs.lib.nixosSystem {
      modules = [
        m365.nixosModules.default
        {
          services.m365-copilot-proxy = {
            enable = true;
            # JSON with { email, password, mfaSecret } — kept out of the Nix store,
            # delivered via systemd LoadCredential. Manage with sops-nix/agenix.
            secretsFile = "/run/secrets/m365-copilot.json";
            # port = 4141;          # default
            # host = "127.0.0.1";   # default — do not expose; unauthenticated, paid account
            # openFirewall = false;
          };
        }
      ];
    };
  };
}
```

The service runs as a hardened `DynamicUser` unit. Auth state (`msal-cache.json`,
`agent-id.json`) persists in `/var/lib/m365-copilot-proxy`; a fresh deploy self-bootstraps
via headless login using `secretsFile` + the bundled Chromium. To run the package directly
without NixOS: `nix run github:ghostinator/m365-copilot-proxy -- 4141`.

## Models and routing

See [docs/models.md](docs/models.md).

## Image generation

See [docs/image-generation.md](docs/image-generation.md).

## Authentication

The auth flow uses Azure MSAL with PKCE:

1. **Silent refresh** — cached tokens from `~/.config/opencode-m365/msal-cache.json`. The
   normal path; costs nothing and opens nothing.
2. **Automated login** — headless Playwright browser driving the AAD form with stored
   credentials + a TOTP code generated from `mfaSecret`.
3. **Interactive approval** — visible browser, human completes SSO/MFA (§13). Only when
   `M365_ENABLE_INTERACTIVE_APPROVAL=1`, and only after step 2 is unavailable or has
   actually failed. This is the path for tenants where no TOTP seed exists.

All three redeem the code against `https://login.microsoftonline.com/common/oauth2/nativeclient`
with PKCE. That redirect isn't a stylistic choice: the client is Microsoft's own Copilot app
(the Sydney scopes are granted to no other), so nobody can register a loopback URI — a
generated `http://localhost:<port>` callback is rejected with `AADSTS50011`, and the device-code
grant demands a `client_secret` only Microsoft holds (`AADSTS7000218`). Both measured live in
[§13](docs/hypotheses.md); don't spend probes re-deriving them.

Three token scopes are acquired:
- `substrate.office.com/sydney/*` — For M365 Copilot chat
- `api.powerplatform.com/.default` — For Copilot Studio agent management
- `api.bap.microsoft.com/.default` — For environment discovery

## Environment variables

See [docs/environment-variables.md](docs/environment-variables.md).

## Config files

All stored in `~/.config/opencode-m365/`:

| File | Description |
|---|---|
| `secrets.json` | Login credentials (email, password, mfaSecret) |
| `msal-cache.json` | MSAL token cache (auto-managed) |
| `client-profiles.json` | Named application-key IDs and default models; no raw keys |
| `service.env` | Optional private environment settings for the Linux user service |
| `updates/` | Explicit update status, staged/previous runtimes and retained download/install caches |
| `agent-id.json` | Cached Copilot Studio agent ID |
| `server.json` | Listener, optional API key/origins and source labels |
| `activity.sqlite`, `activity.sqlite-wal`, `activity.sqlite-shm` | Persistent request/error history, rollups and explicit model-check reports |
| `request-sources.json` | Preserved one-time migration input from older versions |
| `quota-observations-<hash>.json` | Expiring account-scoped allowance/fallback observations |
| `browser-profile/` | Private sign-in browser profile |
| `instance.json`, `shutdown-<nonce>` | Runtime identity and graceful-stop control |
| `service-logs/` | Windows sign-in runner logs |
| `debug.log`, `debug.log.1` | Rotated local logging; ERROR lines are written even without debug flags |
| `frames/` | WebSocket frame dumps (when `M365_DUMP_FRAMES=1`; moved by `M365_FRAME_DIR`) |

## Development

```sh
pnpm install
pnpm build            # Build all packages
pnpm typecheck        # Strict workspace and generated Nitro type checks (build first)
pnpm run dev          # Start standalone proxy on :4141
pnpm run test:unit    # Run vitest unit tests (no auth/network)
pnpm run test:live    # Live M365 tests: account/quota required; use the Nix dev shell
node scripts/test-installed-runtime.mjs  # Built-server checks, offline fake backend
node scripts/build-release.mjs --include-node  # Portable runtime + manifest/checksums
node scripts/verify-release.mjs <release-directory>  # Verify hashes and isolated startup
```

## Known limitations

- **M365 "disengages" on large tool payloads** — heavy agent harnesses (e.g. opencode's ~15-tool prompt) get empty `Disengaged` responses. Keep the toolset lean (this is why [pi](https://pi.dev/) works well). A heavy harness can be trimmed to fit, though opencode in particular needs that done in the proxy rather than through its own config, and its tool count has since dropped — see [docs/m365-copilot-api.md](docs/m365-copilot-api.md#9-the-disengaged-filter).
- Tool calling is prompt-emulated, not native function calling. Model/account-specific routing and framing determine whether an agent or agent-less route works; check the current model notes and real harness evidence
- The `think-deeper` / `*_Reasoning` models take 10-30s per response
- Hard quota of ~600 messages **per conversation** (mitigated by session reuse + delta sends)
- `claude-opus` needs a paid/premium seat and has its own small priority-access quota (40 turns a day, 75 a week; every tool call is a turn) that resets at midnight UTC (weekly on Monday); exhaustion surfaces as a 429, or as a switch to `M365_OPUS_FALLBACK_MODEL`. `claude-opus-4.8` needs a premium account too, but has no such quota
- `claude-sonnet-5.5` needs a paid/premium seat and has a priority-access quota of its own (80 turns a day, 150 a week), handled the same way (`M365_SONNET_FALLBACK_MODEL`). `claude-sonnet-5` needs the seat but has no quota
- Streaming: **tool-less** responses stream incrementally (deltas forwarded as they arrive). **Tool-calling** turns are still buffered server-side — the raw text has to be parsed for tool-call fences before it can be emitted — so those arrive as a single chunk at the end (with an immediate HTTP 200 + heartbeats so the client never times out waiting)

## License

[MIT](LICENSE). Use at your own risk — this speaks to Microsoft's API with your own
credentials, on your own account, and that's between you and your tenant's
acceptable-use policy.

Feature-by-feature release notes: [docs/feature-history.md](docs/feature-history.md).
