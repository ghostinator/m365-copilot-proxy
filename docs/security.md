# Security model

The proxy holds your Microsoft 365 identity and Copilot licence and sits in front of agents that run tools. Anyone who can reach it spends your licence and acts as you.

## What is protected, and where it lives
| Asset | Location (default `~/.config/opencode-m365`, or `M365_DATA_DIR`) | Protection |
|---|---|---|
| Refresh tokens | `msal-cache.json` | file mode 0600 / directory 0700 on POSIX; on Windows the setup scripts restrict the data root to your user and SYSTEM |
| Optional password + TOTP seed for automated sign-in | `secrets.json` | same; stored in plaintext, so use disk encryption and keep the directory private |
| API keys | `proxy-api-keys.json` (hashed application keys), `server.json` `apiKey` (plaintext) | private file modes |
| Request history | `activity.sqlite`, `history-backups/` | private modes; contains request metadata and error details; scheduled backups keep the newest `M365_BACKUP_KEEP` (7) |
| Debug output | `debug.log`, frame dumps, `login-debug/` | only with `M365_DEBUG`/`M365_TRACE`/`M365_DUMP_FRAMES`/login failures; may include prompts and responses; secrets are redacted by pattern (bearer, JWT, `code=`, tokens) but prompts are not |

## Exposure rules
- Default bind is `127.0.0.1`. A non-loopback bind is refused unless an API key is required (or `M365_ALLOW_KEYLESS_BIND=1`).
- Dashboard > Application API keys has **Allow connections without a key** / **Require an API key** buttons (also `m365-proxy keys mode optional|required`). Requiring needs at least one active key. A non-loopback bind still needs `M365_ALLOW_KEYLESS_BIND=1` to start while keyless.
- While keyless, a request whose `Host` is not loopback, an IP literal or listed in `M365_ALLOWED_HOSTS` is rejected (421), which blocks DNS-rebinding from a web page.
- Browser origins are rejected unless same-origin or listed in `M365_ALLOWED_ORIGINS`.
- `/dashboard` serves a static page; operator actions need a same-origin request plus the administrator password session or a host grant. Operator sign-in attempts are rate-limited per source address.
- Health endpoints (`/health*`) and the `X-M365-Proxy-*` headers are unauthenticated.

## Tool calls and prompt injection
Tool calling is emulated: model text is parsed into tool calls that your agent executes. Content the agent reads (files, web pages, tool output) can steer the model. The proxy validates arguments against the declared tool schemas and neutralises `<tool_response>` tags inside tool output, but it cannot judge intent. Keep your agent's approval prompts and sandboxing on for shell and file-writing tools.

## Automated sign-in
Stored-credential sign-in launches a headless browser and types your password and TOTP. After a failure the proxy pauses further automated attempts for 2 minutes, doubling to 30 minutes, to avoid Entra Smart Lockout. Repeated automated sign-ins are visible in your tenant's sign-in logs and use an undocumented Microsoft endpoint; check your organisation's policy before deploying.

## Updates and supply chain
- Release archives are verified against a SHA-256 checksum published with the same release, so trust rests on the release repository. Pin the repository you trust (`m365-proxy update` shows it).
- GitHub Actions are pinned to commit SHAs. Run `pnpm audit --prod` to check the locked runtime dependencies. The proxy uses MSAL Node 7 and can read existing MSAL 5 token caches.

## Reporting
Report vulnerabilities privately to the repository owner rather than in a public issue.
