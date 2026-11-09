# Configuration reference: environment variables

Generated from the source tree (`process.env` reads under `packages/`, excluding tests). The table below lists every variable the shipped code reads. "See source." means the code was not annotated during review; read the cited location. Defaults and notes for the others were checked against the code at review time and can drift: when changing a default, update this file.

Persistent settings (port, bind host, API key) can also live in `server.json` in the data directory; environment variables override it.

Security-relevant settings: bind address and API key (`M365_HOST`, `M365_API_KEY`, `M365_ALLOW_KEYLESS_BIND`, `M365_ALLOWED_HOSTS`, `M365_ALLOWED_ORIGINS`), debug output that records prompts and responses (`M365_DEBUG`, `M365_TRACE`, `M365_DUMP_FRAMES`) and credential locations (`M365_DATA_DIR`, `M365_SECRETS_FILE`). See [security.md](security.md).

| Variable | Default / behaviour | Read at |
|---|---|---|
| `HOST` | update-handoff:18; nix module — bind address | proxy-lib/src/dashboard.ts:22, proxy/bin/cli.mjs:27, proxy/bin/cli.mjs:212, +3 more |
| `M365_ALLOWED_HOSTS` | Comma-separated `Host` names accepted while no API key is required (loopback names and IP literals are always accepted); others get HTTP 421. `*` disables the check. | proxy-lib/src/http-policy.ts:36 |
| `M365_ALLOWED_ORIGINS` | CORS allowlist | proxy-lib/src/http-policy.ts:24, proxy/bin/cli.mjs:36, proxy/bin/cli.mjs:36 |
| `M365_ALLOW_KEYLESS_BIND` | `1` lets the server listen on a non-loopback address without an API key. Default: refuse. | proxy-lib/src/http-policy.ts:63 |
| `M365_ALLOW_MULTI_TOOL` | off | proxy-lib/src/handler.ts:843 |
| `M365_API_KEY` | legacy key; also set from on `apiKey` | proxy-lib/src/api-keys.ts:41, proxy-lib/src/api-keys.ts:41, proxy-lib/src/api-keys.ts:49, +7 more |
| `M365_BACKOFF_BASE_MS` | 90000 | core/src/auth-recovery.ts:123 |
| `M365_BACKOFF_MAX_MS` | 600000 | core/src/auth-recovery.ts:124 |
| `M365_BACKOFF_THRESHOLD` | 3 | core/src/auth-recovery.ts:122 |
| `M365_BACKOFF_WINDOW_MS` | 120000 — unvalidated `Number()` | core/src/auth-recovery.ts:121 |
| `M365_REQUEST_RETENTION_DAYS` | Unset (default): per-request history is kept forever. When set to a number of days, older per-request rows are deleted hourly; lifetime and hourly totals are kept. | proxy-lib/src/activity-database.ts |
| `M365_BACKUP_KEEP` | Number of newest scheduled backups to keep (default 7). Manual backups are never pruned. | proxy-lib/src/backup-scheduler.ts:69 |
| `M365_BROWSER_PROFILE` | `<dir>/browser-profile` | core/src/auth.ts:123, core/src/storage.ts:53 |
| `M365_CACHE_FILE` | `<dir>on` — via `resolveFile`; — duplicated logic | core/src/auth.ts:46, core/src/storage.ts:53 |
| `M365_CONFAB_RETRIES` | (set); proxy-lib handler (read) — tool-forcing retries | proxy-lib/src/handler.ts:750 |
| `M365_CONNECT_TIMEOUT_MS` | 30000 | core/src/session.ts:551, core/src/session.ts:563 |
| `M365_CONTEXT_WINDOW` | 1,000,000 — advertised only | proxy-lib/src/http-policy.ts:13 |
| `M365_DATA_DIR` | `~/.config/opencode-m365` — `\ — \ — `, so empty uses default | core/src/storage.ts:7, proxy/bin/cli.mjs:13, proxy/bin/restart.mjs:6, +7 more |
| `M365_DEBUG` | off | core/src/log.ts:17 |
| `M365_DUMP_FRAMES` | off | core/src/session.ts:81, core/src/session.ts:81 |
| `M365_EARLY_STOP_AFTER` | 2000; off (any non-empty value disables) | proxy-lib/src/handler.ts:145, proxy-lib/src/handler.ts:146 |
| `M365_ENABLE_INTERACTIVE_APPROVAL` | off; must be `"1"` | core/src/auth.ts:59, proxy/bin/cli.mjs:191, proxy/windows/Runner.ps1:10 |
| `M365_EXTRA_OPTIONSSETS` | unset — comma list, no validation | core/src/session.ts:667, core/src/session.ts:667 |
| `M365_FAIR_QUEUE` | feature flags from on | proxy-lib/src/session-pool.ts:50, proxy/bin/cli.mjs:31, proxy/bin/cli.mjs:31 |
| `M365_FORCE_AGENT` | unset (`"1"` / `"0"`) | core/src/copilot.ts:417, proxy-lib/src/handler.ts:535 |
| `M365_FRAME_DIR` | `frames` | core/src/log.ts:10 |
| `M365_FRAMING_FILE` | unset — sync read per call | core/src/fenced.ts:394 |
| `M365_FRAMING_VARIANT` | tone default or `baseline` | core/src/fenced.ts:409 |
| `M365_HOST` | Bind address; wins over `NITRO_HOST`/`HOST` and `server.json`. | proxy/bin/cli.mjs:27 |
| `M365_HOST_SHELL` | autodetect — `bash\ — sh\ — posix\ — powershell\ — pwsh` | core/src/fenced.ts:314 |
| `M365_IDLE_TIMEOUT_MS` | 180000 | core/src/session.ts:565, core/src/session.ts:602 |
| `M365_INJECT_REPLY_TOOL` | off (truthy = on) — `"0"` enables | core/src/tools.ts:168 |
| `M365_INTERACTIVE_TIMEOUT_MS` | 600000 | core/src/auth.ts:67 |
| `M365_LICENSE_TYPE` | `Starter` / `Premium` | core/src/copilot.ts:452 |
| `M365_LOGIN_LOCALE` | `en-GB` | core/src/auth.ts:54 |
| `M365_LOGIN_TIMEZONE` | `Europe/Copenhagen` | core/src/auth.ts:55 |
| `M365_LOGIN_UA` | Linux Chrome/146 string | core/src/auth.ts:132 |
| `M365_LOG_FILE` | `debug.log` rel. to data dir | core/src/log.ts:7 |
| `M365_LOG_STDOUT` | off | core/src/log.ts:22, proxy/windows/Runner.ps1:11 |
| `M365_MAX_IMAGE_BYTES` | 20 MiB | core/src/image-input.ts:25, core/src/image.ts:130 |
| `M365_MAX_OUTPUT_TOKENS` | 1,000,000 — advertised only | proxy-lib/src/http-policy.ts:13 |
| `M365_MAX_PENDING_REQUESTS` | 32 | proxy-lib/src/session-pool.ts:36 |
| `M365_MAX_REQUEST_BYTES` | 32 MiB (`positiveInt`) | proxy-lib/src/http-policy.ts:7 |
| `M365_MAX_RESPONSE_CHARS` | 2 000 000 — read per delta | core/src/session.ts:481 |
| `M365_MAX_SESSIONS` | 128 | proxy-lib/src/session-pool.ts:69 |
| `M365_METRICS` | feature flags from on | proxy-lib/src/metrics.ts:4, proxy/bin/cli.mjs:33, proxy/bin/cli.mjs:33 |
| `M365_NO_AUTO_REAUTH` | legacy aliases — keep until docs drop them | core/src/auth-recovery.ts:118 |
| `M365_NO_BACKOFF` | off (truthy) — `"0"` disables | core/src/auth-recovery.ts:118 |
| `M365_NO_CODE_INTERPRETER` | off (truthy) — `"0"` disables | core/src/session.ts:665 |
| `M365_NO_CONFAB_RETRY` | 0 if the first is set, else `Number(x ?? 1)` — NaN silently gives 0 | proxy-lib/src/handler.ts:748 |
| `M365_NO_DISENGAGE_RETRY` | off (any non-empty) | proxy-lib/src/handler.ts:605 |
| `M365_NO_EARLY_STOP` | 2000; off (any non-empty value disables) | proxy-lib/src/handler.ts:431 |
| `M365_NO_IMAGE_GEN` | off (truthy) | core/src/model.ts:155 |
| `M365_NO_INTERACTIVE` | off; `"1"` vetoes | core/src/auth.ts:63, proxy/bin/cli.mjs:190, proxy/bin/cli.mjs:213, +1 more |
| `M365_NO_SESSION_ROUTING` | off (truthy = off routing) — `"0"` disables routing | core/src/session.ts:295 |
| `M365_OUTPUT_CHAR_CEILING` | 12000; read at import; NaN disables — F3 | proxy-lib/src/handler.ts:123, proxy-lib/src/handler.ts:124 |
| `M365_PORT` | Listen port; wins over `NITRO_PORT`/`PORT` and `server.json`. | proxy/bin/cli.mjs:25 |
| `M365_QUEUE_TIMEOUT_MS` | 120000 | proxy-lib/src/session-pool.ts:34 |
| `M365_REAUTH_EMPTY_THRESHOLD` | legacy aliases — keep until docs drop them | core/src/auth-recovery.ts:122 |
| `M365_SAVE_HISTORY` | off; `"1"` saves | core/src/model.ts:60 |
| `M365_SCENARIO` | per-tone scenario | core/src/copilot.ts:451 |
| `M365_SECRETS_FILE` | `<dir>on` | core/src/auth.ts:47, core/src/storage.ts:53 |
| `M365_SERVICE_RESTARTS` | 0-10, default 3 | proxy/bin/supervise.mjs:10 |
| `M365_TRACE` | off — implies debug, no truncation | core/src/log.ts:16 |
| `M365_TURN_TIMEOUT_MS` | 600000 | core/src/session.ts:564 |
| `M365_UPDATE_PENDING` | (set); (read) — gates service changes during update | proxy-lib/src/service-control.ts:23, proxy-lib/src/service-control.ts:30 |
| `NITRO_HOST` | update-handoff:18; nix module — bind address | proxy-lib/src/dashboard.ts:22, proxy/bin/cli.mjs:27, proxy/bin/cli.mjs:212, +4 more |
| `NITRO_PORT` | update-handoff:18; (HOST) — port; overrides on (#13) | proxy-lib/src/dashboard.ts:22, proxy-lib/src/operator-checks.ts:25, proxy/bin/cli.mjs:25, +4 more |
| `OPENCLAW_CONFIG_PATH` | client config targets | proxy/bin/cli.mjs:159 |
| `OPENCLAW_STATE_DIR` | client config targets | proxy/bin/cli.mjs:159 |
| `PORT` | update-handoff:18; (HOST) — port; overrides on (#13) | proxy-lib/src/dashboard.ts:22, proxy-lib/src/operator-checks.ts:25, proxy/bin/cli.mjs:25, +4 more |
| `XDG_CONFIG_HOME` | systemd user unit location | proxy/bin/linux-service.mjs:8 |
