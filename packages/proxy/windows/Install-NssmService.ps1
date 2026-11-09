#Requires -RunAsAdministrator
# Replaces the sign-in scheduled task with a Windows service (NSSM) that starts at boot, no logon needed.
#
# Security model:
#  - The watchdog is a SYSTEM scheduled task. It runs a copy of Watchdog.ps1 kept under %ProgramData% with an
#    administrators-only ACL, never a script from the (user-writable) checkout.
#  - By default the service runs as LocalSystem (it needs no password) but executes Node and the launcher from the
#    checkout/data dir, which your user can write: any process running as you could then run code as SYSTEM.
#    Pass -ServiceCredential (Get-Credential) to run the service as your own account instead, which removes that
#    escalation path. The account needs the "Log on as a service" right and access to -DataDir.
[CmdletBinding()]
param(
    [string]$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path,
    [string]$DataDir = (Join-Path $env:USERPROFILE '.config\opencode-m365'),
    [string]$NodePath,
    [string]$TaskName,
    [string]$Service = 'M365CopilotProxy',
    [pscredential]$ServiceCredential
)
$ErrorActionPreference = 'Stop'
$win = Join-Path $Repo 'packages\proxy\windows'
$launcher = Join-Path $Repo 'packages\proxy\bin\m365-proxy.mjs'
if (-not $NodePath) {
    $found = Get-ChildItem (Join-Path $DataDir 'updates\installation\versions') -Directory -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | ForEach-Object { Join-Path $_.FullName 'node.exe' } | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $found) { throw "No installed node.exe found under $DataDir\updates\installation\versions; pass -NodePath." }
    $NodePath = $found
}
foreach ($p in @($launcher, $NodePath, (Join-Path $DataDir 'tools\nssm.exe'))) { if (-not (Test-Path $p)) { throw "Missing $p" } }

# Protected working area: only SYSTEM and Administrators can modify; Users can only read/execute.
$secure = 'C:\ProgramData\m365-copilot-proxy'
New-Item -ItemType Directory -Force $secure | Out-Null
& icacls.exe $secure /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
$nssm = Join-Path $secure 'nssm.exe'
Copy-Item (Join-Path $DataDir 'tools\nssm.exe') $nssm -Force
$watchdog = Join-Path $secure 'Watchdog.ps1'
Copy-Item (Join-Path $win 'Watchdog.ps1') $watchdog -Force

# Stop the old task and its processes so the port is free. Only this launcher's own node processes are stopped.
if ($TaskName) {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task) { Stop-ScheduledTask -TaskName $TaskName; Disable-ScheduledTask -TaskName $TaskName | Out-Null }
}
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($launcher) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

if (Get-Service $Service -ErrorAction SilentlyContinue) { & $nssm stop $Service | Out-Null; & $nssm remove $Service confirm | Out-Null }
$runnerArgs = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$win\Runner.ps1`" -Launcher `"$launcher`" -NodePath `"$NodePath`" -DataDir `"$DataDir`""
& $nssm install $Service "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" $runnerArgs
& $nssm set $Service AppDirectory (Split-Path $launcher)
& $nssm set $Service DisplayName 'M365 Copilot Proxy'
& $nssm set $Service Start SERVICE_DELAYED_AUTO_START
& $nssm set $Service DependOnService Tailscale          # proxy binds the Tailscale address
& $nssm set $Service AppEnvironmentExtra "M365_DATA_DIR=$DataDir" "M365_CONFAB_RETRIES=2"   # 2 forcing retries when a named tool is not called
& $nssm set $Service AppStdout (Join-Path $DataDir 'service-logs\nssm-stdout.log')
& $nssm set $Service AppStderr (Join-Path $DataDir 'service-logs\nssm-stderr.log')
& $nssm set $Service AppRotateFiles 1
& $nssm set $Service AppRotateBytes 10485760
if ($ServiceCredential) {
    & $nssm set $Service ObjectName $ServiceCredential.UserName $ServiceCredential.GetNetworkCredential().Password
} else {
    Write-Warning 'Service runs as LocalSystem and executes code from user-writable paths. Re-run with -ServiceCredential to run it as your own account.'
}
# Let the service exit when the app exits; Windows recovery then restarts it up to 3 times.
& $nssm set $Service AppExit Default Exit
sc.exe failure $Service reset= 86400 actions= restart/10000/restart/10000/restart/10000 | Out-Null
sc.exe failureflag $Service 1 | Out-Null

# Recovery rules ignore a requested stop, and the Tailscale dependency makes Windows stop us whenever Tailscale
# updates or restarts. This SYSTEM task starts the service again within a minute (and at boot).
$watchdogTask = "$Service-Watchdog"
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$watchdog`" -Service $Service -DataDir `"$DataDir`""
$triggers = @((New-ScheduledTaskTrigger -AtStartup), (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)))
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -StartWhenAvailable
Register-ScheduledTask -TaskName $watchdogTask -Action $action -Trigger $triggers -Settings $settings -User 'SYSTEM' -RunLevel Highest -Force | Out-Null

Start-Service $Service
Start-Sleep 20
Get-Service $Service | Format-Table Name, Status, StartType
Get-NetTCPConnection -LocalPort 4141 -State Listen -ErrorAction SilentlyContinue | Format-Table LocalAddress, OwningProcess
