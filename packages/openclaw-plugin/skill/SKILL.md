---
name: m365-copilot
description: Use Microsoft 365 Copilot as your LLM backend via an OpenAI-compatible proxy
user-invocable: false
metadata: {"openclaw":{"requires":{"bins":["node"]}}}
---

# M365 Copilot Provider

This skill configures OpenClaw to use Microsoft 365 Copilot as the LLM backend through an OpenAI-compatible proxy server.

## How it works

The M365 Copilot proxy translates OpenAI-format chat completion requests into M365 Copilot WebSocket calls. It supports:

- **Copilot models**: the GPT and Claude models your licence exposes (run `GET /v1/models` on the running proxy for the current list; the default is `gpt-5.5-think-deeper`)
- **Tool calling**: Automatic translation of OpenAI tool_call format through prompt injection + fenced code block parsing
- **Agent mode**: Uses a Copilot Studio agent for server-side system prompt control
- **Streaming**: SSE streaming; tool-calling turns are buffered and then emitted as one tool-call event
- **Session reuse**: Conversations share a single M365 session, saving quota (600 msg limit per conversation)
- **Delta messages**: Follow-up turns only send new messages, not the full history

## Setup

Run `m365-openclaw-setup` to configure OpenClaw. Add `--start` to also launch the proxy:

```sh
# Configure only
m365-openclaw-setup

# Configure and start proxy
m365-openclaw-setup --start

# Configure with custom port
m365-openclaw-setup --start 8080

# Preview the config change without writing it
m365-openclaw-setup --dry-run
```

## Authentication

Sign in with `m365-proxy login` (tokens are cached in `~/.config/opencode-m365`, or `M365_DATA_DIR`). Optional automated sign-in reads `secrets.json` in that directory (`M365_SECRETS_FILE` overrides the path):
- `email`: Your M365 email address
- `password`: Your M365 password
- `mfaSecret`: Your TOTP MFA secret (base32)

The proxy refreshes tokens silently using MSAL. A visible-browser sign-in happens only when `M365_ENABLE_INTERACTIVE_APPROVAL=1` is set. `secrets.json` is plaintext: keep the directory private (see docs/security.md).
