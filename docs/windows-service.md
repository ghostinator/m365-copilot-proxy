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

## Opt in to account routing

Schedule a maintenance window and start with the existing Microsoft account only.
Use the installed launcher and the same data directory, bind address, API key
environment and Windows identity as the service. The usual NSSM install runs as
your own account or as LocalSystem. For a custom service identity, run migration
as that account. For a LocalSystem service, the data owner can run migration
because the private directories grant SYSTEM access. Keep the previous installed
release available. Clear
`M365_ACCOUNT_GATEWAY` in both the shell and service environment. Migration uses
`msal-cache.json` in the data directory. It requires exactly one unambiguous
cached tenant/object identity with a usable local token entry and at least one
application key. For a keyless installation, create a key and switch clients to
it before scheduling the cutover.

1. Set `$env:M365_DATA_DIR` to the service's data directory. Run
   `m365-proxy accounts migrate --preview`. Check the address, existing key IDs,
   and the proposed `original` account and client default models. Preview reads
   the cache locally and makes no authentication request.
2. Pause traffic and let active requests finish. Set `$service` to your NSSM
   service name. Create the watchdog pause file, then stop and wait for the
   supervised process. Keep the pause file in place through readiness or
   rollback. For a sign-in scheduled task use `m365-proxy service stop` instead
   of the NSSM service commands.

   ```powershell
   $service = 'M365CopilotProxy'
   $pause = Join-Path $env:M365_DATA_DIR 'watchdog.pause'
   $instance = Join-Path $env:M365_DATA_DIR 'instance.json'
   New-Item -ItemType File -Force -Path $pause | Out-Null
   if (Test-Path -LiteralPath $instance) {
       $proxyPid = (Get-Content -LiteralPath $instance -Raw | ConvertFrom-Json).pid
       m365-proxy stop
       if ($LASTEXITCODE -ne 0) { throw 'Graceful proxy stop failed. Inspect the instance before continuing.' }
       Wait-Process -Id $proxyPid -Timeout 30 -ErrorAction SilentlyContinue
       if (Get-Process -Id $proxyPid -ErrorAction SilentlyContinue) { throw 'Proxy process is still present.' }
   }
   if ((Get-Service -Name $service).Status -ne 'Stopped') { Stop-Service -Name $service -ErrorAction Stop }
   (Get-Service -Name $service).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
   if (Test-Path -LiteralPath $instance) { throw 'Proxy instance is still recorded. Inspect it before continuing.' }
   ```

3. Run `m365-proxy accounts migrate --apply`. The command refuses an existing
   instance record or a busy listener. It verifies a private rollback snapshot,
   copies the original MSAL cache into the private worker directory, pins
   existing application keys to that worker and enables gateway mode in
   `server.json`. Keep other host maintenance commands paused until apply
   finishes.
4. Run `Start-Service -Name $service` and poll `/health/ready` at the existing
   service address. The response must return HTTP 200 and `status: ready`.
   With only the original worker configured, this verifies its silent sign-in.
   Audit an existing application's model listing and authorized request before
   reopening traffic. Remove the pause file only after those checks pass.
5. To enroll from the dashboard, install the enrollment helper once as the
   Windows user who will finish Microsoft sign-in on this VM. Run
   `m365-proxy accounts install-enrollment` from the active install with
   `M365_DATA_DIR` set to the service data directory. Leave that Windows
   user signed in for enrollment. The task runs with their normal privileges.
   The Windows service continues serving existing requests. Rerun helper setup
   if you move the active installation to a new directory.
6. Connect an API key, unlock Operator access, and open **Accounts**. Enter an
   unused lower-case account ID and click **Enroll account**. Complete MFA
   in the Microsoft window on the VM. After the dashboard shows completion,
   select an application key and preview **Enable and route traffic**. Applying
   the preview makes the account preferred when ready for the models the selected
   key already has routes for. Established gateway conversations stay assigned.
   Older unassigned conversations on a migrated key may need a fresh start if its
   scope is expanded.

The host command `m365-proxy accounts enroll <id>` remains available during a
maintenance window with the service stopped.

The account ID remains bound to the enrolled Microsoft identity. If you need to
add a different Microsoft account, enroll it under a new ID. Disable the old
account under **Account routing** when it should stop serving requests.

While the gateway is active, the dashboard and CLI can check and stage releases.
Activate a compatible release through host maintenance. Managed apply and
rollback are disabled because an older launcher can start without enforcing
gateway routing or key scopes.

### Roll back failed readiness

Keep the watchdog paused. Repeat the graceful stop and SCM wait from step 2.
Run `m365-proxy accounts migrate --rollback` using the migration-capable
launcher. It verifies the snapshot and restores the saved mode in
`server.json` while preserving current activity and application state. Start
the service on the previous release if necessary. Wait for `/health/ready` and
verify the original key at the same URL before removing `watchdog.pause`.
Use this rollback during the initial cutover with only the original account. It refuses if the
routing policy has changed, a second account directory exists or activity is
attributed to a second account. Keep the gateway in place for those cases and
recover its workers on the host. Disabling a route or revoking an account's key
does not authorize shared legacy dashboard access to that account's history.

If legacy mode would allow keyless requests, run `m365-proxy keys mode required`
before retrying rollback. Retire any newly issued active keys that the command
identifies. The command retains revocations, the snapshot, the worker state,
and the original routing policy.
A subsequent apply refuses existing migration artifacts. If apply was interrupted
and left `account-migration.lock`, confirm the migration process and service are
stopped before recovering the lock on the host.
