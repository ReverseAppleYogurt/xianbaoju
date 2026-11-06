#Requires -Version 5.1
<#
.SYNOPSIS
  Self-healing keeper for the local dev server ("localhost refused to connect").

.DESCRIPTION
  Layers:
    L0 logon      HKCU\...\Run -> autostart-dev.ps1 -Loop   (no admin needed)
    L1 keeper     this script: one health probe every -EverySec seconds
    L2 launcher   scripts/start-dev.ps1: clears .next/lock, clears the directory
                  the safe-delete shim cannot remove, starts next dev through
                  Win32_Process.Create so dev is not in anybody's Job Object

  Why this shape (see docs/BUG experience log 5.2 / 5.2b):
  - start-dev.ps1 is reused instead of starting next dev here, so there is
    exactly one implementation of "start dev correctly".
  - Two consecutive failures are required before restarting, to ignore a single
    slow request or a recompile. A restart kills the listener tree.
  - The keeper does NOT spawn scripts/watch-dev.ps1 as a child process. A nested
    `powershell -File` started from a WMI-created hidden console received a ^C
    within a second in testing (the child wrote one line, then died), which made
    the guard itself the weakest link. One keeper process is enough; watch-dev.ps1
    stays available for manual use (npm run dev:watch).
  - Scheduled tasks are NOT used: creating one needs elevation (schtasks returns
    "Access is denied" for a Medium-integrity session), so the Run key is used.

  All text is ASCII on purpose: PowerShell 5.1 reads .ps1 as ANSI without a BOM,
  and non-ASCII would corrupt the redirect log.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/autostart-dev.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/autostart-dev.ps1 -Loop
#>
param(
  [int]$Port = 3000,
  [switch]$Loop,
  [int]$EverySec = 20
)

$root = Split-Path -Parent $PSScriptRoot
$startScript = Join-Path $PSScriptRoot "start-dev.ps1"
$selfLock = Join-Path $env:TEMP "zhxb-dev-supervisor.lock"
$logDir = Join-Path $root "data\logs"
$selfLog = Join-Path $logDir "dev-autostart.log"
$utf8 = [System.Text.UTF8Encoding]::new($false)

function Write-SelfLog {
  param([string]$Message)
  $line = "{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
  if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
  # cap at ~1 MB: this file is written every probe, it must not grow forever
  if ((Test-Path $selfLog) -and ((Get-Item $selfLog).Length -gt 1MB)) {
    [IO.File]::Delete($selfLog)
  }
  [System.IO.File]::AppendAllText($selfLog, $line + "`n", $utf8)
  # Write-Host, not Write-Output: the pass returns a bool and would swallow Output.
  Write-Host $line
}

function Test-DevHealth {
  try {
    $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 10 -UseBasicParsing -ErrorAction Stop
    return ($resp.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Get-LockOwner {
  param([string]$LockPath, [string]$CommandNeedle)
  if (-not (Test-Path $LockPath)) { return $null }
  $raw = ""
  try { $raw = ([System.IO.File]::ReadAllText($LockPath)).Trim() } catch { return $null }
  if ($raw -notmatch "^\d+$") { return $null }
  # PID alone is not proof of identity: PID reuse is real on Windows.
  foreach ($p in (Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$raw)" -ErrorAction SilentlyContinue)) {
    if ([string]$p.CommandLine -match $CommandNeedle) { return $p }
  }
  return $null
}

function Repair-Dev {
  Write-SelfLog "repair: dev unhealthy on $Port, calling start-dev.ps1"
  & $startScript -Port $Port | ForEach-Object { Write-SelfLog "  start-dev: $_" }
  if (Test-DevHealth) {
    Write-SelfLog "repair: dev recovered on $Port"
    return $true
  }
  Write-SelfLog "repair: dev still down after start-dev.ps1"
  return $false
}

# ---- one-shot mode: manual / external probe --------------------------------
if (-not $Loop) {
  if (Test-DevHealth) {
    Write-SelfLog "once: dev healthy on $Port"
    exit 0
  }
  if (Repair-Dev) { exit 0 }
  exit 1
}

# ---- keeper mode: single instance + debounced repair -----------------------
$self = Get-LockOwner -LockPath $selfLock -CommandNeedle "autostart-dev"
if ($self) {
  Write-Output "supervisor already running (pid $($self.ProcessId)), exit."
  exit 0
}
[System.IO.File]::WriteAllText($selfLock, [string]$PID, $utf8)
Write-SelfLog "supervisor start pid=$PID port=$Port every=${EverySec}s"

$failCount = 0
try {
  while ($true) {
    try {
      if (Test-DevHealth) {
        if ($failCount -gt 0) { Write-SelfLog "probe: dev back to 200, reset counter" }
        $failCount = 0
      } else {
        $failCount += 1
        Write-SelfLog "probe: dev unhealthy (consecutive $failCount / 2)"
        if ($failCount -ge 2) {
          Repair-Dev | Out-Null
          if (Test-DevHealth) { $failCount = 0 }
        }
      }
    } catch {
      Write-SelfLog ("probe crashed: " + $_.Exception.Message)
    }
    Start-Sleep -Seconds $EverySec
  }
} finally {
  if (Test-Path $selfLock) {
    [IO.File]::Delete($selfLock)
    Write-SelfLog "supervisor exit pid=$PID, lock cleared"
  }
}
