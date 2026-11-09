# Windows boot-time service (NSSM)

The default Windows startup (`m365-proxy service install`) is a scheduled task that runs as you at sign-in; see [operations.md](operations.md). For a host that must serve clients over Tailscale or the LAN before anyone signs in, `packages/proxy/windows/Install-NssmService.ps1` installs the proxy as a Windows service instead.

## What it installs
- A service (default name `M365CopilotProxy`, delayed automatic start) running `Runner.ps1` through [NSSM](https://nssm.cc), with stdout/stderr rotated under `<data dir>\service-logs`. It depends on the `Tailscale` service so it can bind the tailnet address.
- `M365_DATA_DIR` points at the existing data directory, so the service reuses your MSAL cache and `secrets.json`. `M365_CONFAB_RETRIES=2` is set (two forcing retries when a named tool is not called).
- A SYSTEM scheduled task, `<service>-Watchdog`, that runs every minute and at boot. Windows stops a dependent service whenever Tailscale stops and does not start it again, so the watchdog starts it. It runs a copy of `Watchdog.ps1` kept in `C:\ProgramData\m365-copilot-proxy` (administrators-only write access), never a file from the checkout.

## Install
From an elevated PowerShell in the repository:

```powershell
.\packages\proxy\windows\Install-NssmService.ps1                      # service runs as LocalSystem
.\packages\proxy\windows\Install-NssmService.ps1 -ServiceCredential (Get-Credential)   # recommended: run as your own account
```

Defaults derive from the checkout location and `%USERPROFILE%\.config\opencode-m365`; `-NodePath` is discovered from the installed releases. Override `-Repo`, `-DataDir`, `-NodePath`, `-Service` as needed.

**Why `-ServiceCredential`:** without it the service runs as LocalSystem but executes Node and the launcher from locations your user account can write, so any process running as you could get code running as SYSTEM. Running the service as your own account removes that escalation. The account needs the "Log on as a service" right and access to the data directory.

## Authentication failures and the watchdog
On a startup authentication failure the proxy writes `<data dir>\needs-login` and exits with code 78 (a person must sign in: run `m365-proxy login`). The watchdog does **not** restart the service while that marker is newer than `msal-cache.json`; it resumes automatically after a successful login. To stop the proxy on purpose, create `<data dir>\watchdog.pause` first and delete it afterwards.

## Exposure
Listening on a Tailscale or LAN address requires an API key (`M365_API_KEY` or a required application key); the server refuses to start otherwise unless `M365_ALLOW_KEYLESS_BIND=1` is set. When keyless, requests with an unrecognised `Host` name get HTTP 421; add MagicDNS names to `M365_ALLOWED_HOSTS`. See [security.md](security.md).
