#Requires -Version 5.1
<#
.SYNOPSIS
  Registers the local dev supervisor (logon autostart) and starts it right now.

.DESCRIPTION
  Two independent things are needed for "the site heals itself":

  1. A logon entry so the supervisor exists after every reboot / re-login.
     HKCU\Software\Microsoft\Windows\CurrentVersion\Run is used on purpose:
     a Scheduled Task needs elevation (schtasks returns "Access is denied" for a
     Medium-integrity session), while the Run key is per-user and needs none.

  2. A running supervisor right now, launched through Win32_Process.Create so it
     does not belong to the caller's Windows Job Object and survives this shell.
     Start-Process would be killed with the shell (docs/BUG experience log 5.2).

  The supervisor (scripts/autostart-dev.ps1 -Loop) is idempotent: it exits
  immediately when another instance owns %TEMP%\zhxb-dev-supervisor.lock, so
  running this script twice is harmless.

  All text is ASCII on purpose (PowerShell 5.1 reads .ps1 as ANSI without a BOM).

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/register-dev-autostart.ps1
#>
param(
  [string]$RunKeyName = "XianbaojuDevSupervisor",
  [switch]$Unregister
)

$root = Split-Path -Parent $PSScriptRoot
$supervisor = Join-Path $PSScriptRoot "autostart-dev.ps1"
$runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
$selfLock = Join-Path $env:TEMP "zhxb-dev-supervisor.lock"
$supervisorOut = Join-Path $root "data\logs\dev-supervisor.out.log"

if (-not (Test-Path $supervisor)) { throw "supervisor script not found: $supervisor" }

function Get-SupervisorOwner {
  if (-not (Test-Path $selfLock)) { return $null }
  $raw = ""
  try { $raw = ([System.IO.File]::ReadAllText($selfLock)).Trim() } catch { return $null }
  if ($raw -notmatch "^\d+$") { return $null }
  foreach ($p in (Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$raw)" -ErrorAction SilentlyContinue)) {
    if ([string]$p.CommandLine -match "autostart-dev") { return $p }
  }
  return $null
}

# ---- 1) logon entry ---------------------------------------------------------
$runValue = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$supervisor`" -Loop"
if ($Unregister) {
  Remove-ItemProperty -Path $runKey -Name $RunKeyName -ErrorAction SilentlyContinue
  Write-Output "unregistered: $RunKeyName"
} else {
  New-ItemProperty -Path $runKey -Name $RunKeyName -Value $runValue -PropertyType String -Force | Out-Null
  $check = (Get-ItemProperty -Path $runKey -Name $RunKeyName).$RunKeyName
  Write-Output "registered: $RunKeyName"
  Write-Output "  value: $check"
}

if ($Unregister) {
  $owner = Get-SupervisorOwner
  if ($owner) {
    Write-Output "stopping running supervisor pid $($owner.ProcessId)"
    taskkill /PID $owner.ProcessId /T /F | Out-Null
  }
  if (Test-Path $selfLock) { [IO.File]::Delete($selfLock) }
  exit 0
}

# ---- 2) start now -----------------------------------------------------------
$owner = Get-SupervisorOwner
if ($owner) {
  Write-Output "supervisor already running pid=$($owner.ProcessId)"
  exit 0
}

$q = [char]34
$logDir = Split-Path -Parent $supervisorOut
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$cmd = "cmd.exe /c cd /d $q$root$q && powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File $q$supervisor$q -Loop >> $q$supervisorOut$q 2>&1"
$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }
if ($created.ReturnValue -ne 0) { throw "Win32_Process.Create returned $($created.ReturnValue)" }
Write-Output "supervisor launched pid=$($created.ProcessId)"

Start-Sleep -Seconds 4
$now = Get-SupervisorOwner
if ($now) {
  Write-Output "verified: supervisor alive pid=$($now.ProcessId) lock=$selfLock"
  exit 0
}
Write-Output "warning: supervisor lock not observed yet, check $supervisorOut"
exit 1
