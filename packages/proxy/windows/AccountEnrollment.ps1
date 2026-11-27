[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidateSet('Install','Probe','Start','Run')][string]$Action,
    [Parameter(Mandatory=$true)][string]$DataDir,
    [Parameter(Mandatory=$true)][string]$NodePath,
    [ValidatePattern('^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-4[a-fA-F0-9]{3}-[89aAbB][a-fA-F0-9]{3}-[a-fA-F0-9]{12}$')][string]$JobId
)
$ErrorActionPreference = 'Stop'
$DataDir = [IO.Path]::GetFullPath($DataDir)
$NodePath = [IO.Path]::GetFullPath($NodePath)
$helper = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\bin\account-enrollment.mjs'))
if ($Action -eq 'Run') {
    if (-not $JobId -or [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { exit 1 }
    & $NodePath $helper $DataDir $JobId
    exit $LASTEXITCODE
}

$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}" -Action Run -DataDir "{1}" -NodePath "{2}" -JobId "$(Arg0)"' -f $PSCommandPath,$DataDir,$NodePath
$working = Split-Path -Parent $helper
$private = Join-Path $DataDir 'dashboard-enrollment'
$installation = Join-Path $private 'installation.json'
$sha = [Security.Cryptography.SHA256]::Create()
try {
    $hash = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($DataDir.ToLowerInvariant()))
    $name = 'M365CopilotProxy-AccountEnrollment-' + ([BitConverter]::ToString($hash)).Replace('-','').Substring(0,16).ToLowerInvariant()
} finally { $sha.Dispose() }

if ($Action -eq 'Install') {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    if ([Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0 -or $identity.IsSystem -or $identity.User.Value -match '-500$') {
        throw 'Install the enrollment helper as the Windows desktop user.'
    }
    foreach ($file in @($NodePath,$helper)) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw 'The installed proxy runtime is incomplete.' }
    }
    $old = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
    if ($old -and $old.State -in @('Running','Queued')) { throw 'Wait for the enrollment helper to finish before installing it again.' }

    if (-not (Test-Path -LiteralPath $DataDir -PathType Container)) { throw 'Run proxy setup before installing the enrollment helper.' }
    if ((Get-Item -LiteralPath $DataDir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid proxy data directory.' }
    New-Item -Path $private -ItemType Directory -Force | Out-Null
    $folder = Get-Item -LiteralPath $private -Force
    if ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid enrollment directory.' }
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in @($identity.User.Value,'S-1-5-18','S-1-5-32-544')) {
        $account = New-Object Security.Principal.SecurityIdentifier($sid)
        $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($account,'FullControl','ContainerInherit, ObjectInherit','None','Allow')))
    }
    $folder.SetAccessControl($acl)

    $taskAction = New-ScheduledTaskAction -Execute $powershell -Argument $arguments -WorkingDirectory $working
    $principal = New-ScheduledTaskPrincipal -UserId $identity.User.Value -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 12) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $taskAction -Principal $principal -Settings $settings -Force | Out-Null
    $record = @{ sid = $identity.User.Value } | ConvertTo-Json -Compress
    $temporary = Join-Path $private ([Guid]::NewGuid().ToString() + '.tmp')
    [IO.File]::WriteAllText($temporary, $record)
    if ([IO.File]::Exists($installation)) { [IO.File]::Replace($temporary, $installation, [NullString]::Value) }
    else { [IO.File]::Move($temporary, $installation) }
    'installed'
    exit
}

$task = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
if (-not $task) { 'missing'; exit }
$record = $null
try {
    $folder = Get-Item -LiteralPath $private -Force
    $file = Get-Item -LiteralPath $installation -Force
    if (-not ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
        -not ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -and $file.Length -lt 4096) {
        $record = [IO.File]::ReadAllText($installation) | ConvertFrom-Json
    }
} catch { }
$taskSid = $null
if ($task) {
    try {
        $xml = [xml](Export-ScheduledTask -TaskName $name -TaskPath '\')
        $taskSid = $xml.Task.Principals.Principal.UserId
        if ($taskSid -notmatch '^S-1-[\d-]+$') {
            $taskSid = (New-Object Security.Principal.NTAccount($taskSid)).Translate([Security.Principal.SecurityIdentifier]).Value
        }
    } catch { Write-Verbose $_.Exception.Message }
}
$checks = @{
    Task = $task -and $task.State -ne 'Disabled'
    Action = @($task.Actions).Count -eq 1 -and $task.Actions[0].Execute -eq $powershell -and $task.Actions[0].Arguments -eq $arguments -and $task.Actions[0].WorkingDirectory -eq $working
    Triggers = -not $task.Triggers
    Principal = $record.sid -match '^S-1-[\d-]+$' -and $taskSid -eq $record.sid
    Token = $task.Principal.LogonType -eq 'Interactive' -and $task.Principal.RunLevel -eq 'Limited'
    Serialization = $task.Settings.MultipleInstances -eq 'IgnoreNew'
}
if ($false -in $checks.Values) {
    Write-Verbose (($checks.GetEnumerator() | Where-Object { -not $_.Value } | ForEach-Object Key) -join ', ')
    'missing'
    exit
}
if ($task.State -in @('Running','Queued')) { 'busy'; exit }
if ($Action -eq 'Probe') { 'ready'; exit }
if (-not $JobId) { exit 1 }

try {
    # The only scheduler substitution is a locally generated request UUID.
    $scheduler = New-Object -ComObject 'Schedule.Service'
    $scheduler.Connect()
    $registered = $scheduler.GetFolder('\').GetTask($name)
    $registered.Run($JobId) | Out-Null
    'started'
} catch {
    Write-Verbose $_.Exception.Message
    'unavailable'
}
