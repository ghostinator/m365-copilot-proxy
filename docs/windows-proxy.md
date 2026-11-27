# Windows quick start

Use Node 24+ and run `scripts\windows\Setup-Proxy.ps1` from a source checkout, or use the prebuilt release and its `m365-proxy.cmd setup`. Setup installs the browser matching the pinned Playwright version. It preserves the existing `~/.config/opencode-m365` account state.

Run `node packages\proxy\bin\m365-proxy.mjs login` for explicit sign-in. Then run `Start-Proxy.ps1` for a foreground proxy, or use `m365-proxy service install` followed by `service start` for hidden, supervised startup at your next sign-in. No task is registered by setup. `Stop-Proxy.ps1` requests a graceful stop without trusting or killing an arbitrary PID.

`Test-Proxy.ps1` checks readiness and model discovery without spending a chat turn. Add `-Live` to explicitly send one completion, or `-Tools` for one isolated real-pi tool loop that must write a unique marker to disk. An HTTP check alone does not prove tool behavior.

The default bind is `127.0.0.1`. IPv6 loopback is `::1`. API keys are optional
on loopback. Network and wildcard binds require an API key unless you explicitly
set `M365_ALLOW_KEYLESS_BIND=1`. Set the host and port in private `server.json`
or override them with environment variables. Background tasks disable
interactive login and use the same Windows identity as setup.

For automatic startup before sign-in, see the [NSSM Windows service guide](windows-service.md).

This is a model backend, not a Microsoft Graph/mail/calendar integration. Native tool calling remains outside scope. See [operations](operations.md) for releases, update/rollback, diagnostics, limits and recovery.

## Build into a staging directory

Set `M365_BUILD_OUTPUT_DIR` to build the proxy into a dedicated staging directory. Nitro clears the target before building. Relative paths resolve from `packages/proxy`. Run the build from the repository root.

```powershell
$env:M365_BUILD_OUTPUT_DIR = Join-Path $env:TEMP ("m365-proxy-stage-" + [guid]::NewGuid())
try {
    pnpm build
} finally {
    Remove-Item Env:M365_BUILD_OUTPUT_DIR
}
```

The staged server and CLI runtime are under `server\index.mjs` and `server\runtime.mjs` in that directory. The installed CLI loads its runtime from `.output`.
