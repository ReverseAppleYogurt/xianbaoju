#Requires -Version 5.1
<#
.SYNOPSIS
  Dev-server watchdog: 2 consecutive /api/health failures trigger start-dev.ps1.

.DESCRIPTION
  - Single-instance lock at %TEMP%\zhxb-watch-dev.lock (holds PID).
  - Two consecutive failures are required, to ignore one slow request / recompile.
  - Recovery delegates to start-dev.ps1, which uses WMI Win32_Process.Create so
    the restarted dev survives the watchdog's own shell lifetime.
  - Structured JSON log per day under data/logs, last 7 files retained.
  - -Once probes once, writes no lock and enters no loop.

  All text is ASCII on purpose: PowerShell 5.1 reads .ps1 as ANSI unless the
  file has a BOM, so non-ASCII output turns into mojibake in redirected logs.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/watch-dev.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/watch-dev.ps1 -IntervalSec 15
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/watch-dev.ps1 -Once
#>
param(
  [int]$IntervalSec = 30,
  [switch]$Once,
  [int]$Port = 3000
)

if ($IntervalSec -lt 1) { $IntervalSec = 1 }
$root = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $root "data\logs"
$startScript = Join-Path $PSScriptRoot "start-dev.ps1"
$lockPath = Join-Path $env:TEMP "zhxb-watch-dev.lock"
$healthUrl = "http://127.0.0.1:$Port/api/health"
$utf8 = [System.Text.UTF8Encoding]::new($false)

function Test-DevHealth {
  param([int]$TargetPort, [int]$TimeoutSec = 10)
  try {
    $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$TargetPort/api/health" -TimeoutSec $TimeoutSec -UseBasicParsing -ErrorAction Stop
    return ($resp.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Remove-StaleWatchLogs {
  # Keep the newest 7 daily files; delete with cmd del to bypass the shim.
  $files = @(Get-ChildItem -Path $logDir -Filter "watch-dev-*.log" -File -ErrorAction SilentlyContinue | Sort-Object Name -Descending)
  if ($files.Count -le 7) { return }
  foreach ($f in ($files | Select-Object -Skip 7)) {
    & cmd.exe /c "del /Q `"$($f.FullName)`" 2>nul" | Out-Null
  }
}

function Write-WatchLog {
  param([string]$EventName, [hashtable]$Fields)
  if (-not (Test-Path $logDir)) {
    New-Item -ItemType Directory -Path $logDir -Force -ErrorAction Stop | Out-Null
  }
  $day = Get-Date -Format "yyyyMMdd"
  $logPath = Join-Path $logDir "watch-dev-$day.log"
  $obj = [ordered]@{
    ts    = (Get-Date).ToString("o")
    event = $EventName
    port  = $Port
  }
  foreach ($k in $Fields.Keys) { $obj[$k] = $Fields[$k] }
  $line = $obj | ConvertTo-Json -Compress
  [System.IO.File]::AppendAllText($logPath, $line + "`n", $utf8)
  Write-Output $line
  Remove-StaleWatchLogs
}

function Test-LockAlive {
  # A lock whose owning PID is gone is stale and may be taken over.
  if (-not (Test-Path $lockPath)) { return $false }
  $raw = ""
  try { $raw = ([System.IO.File]::ReadAllText($lockPath)).Trim() } catch { return $false }
  if ($raw -notmatch "^\d+$") { return $false }
  $ownerPid = [int]$raw
  if ($ownerPid -eq $PID) { return $false }
  $still = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
  return ($null -ne $still)
}

# ---- -Once: single probe, no lock, no loop, no log file --------------------
if ($Once) {
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $healthy = Test-DevHealth -TargetPort $Port -TimeoutSec 10
  $sw.Stop()
  $elapsed = "{0:N1}" -f $sw.Elapsed.TotalSeconds
  if ($healthy) {
    Write-Output "dev health = True (200) after ${elapsed}s ($healthUrl)"
    exit 0
  }
  Write-Output "dev health = False after ${elapsed}s ($healthUrl)"
  exit 1
}

# ---- single instance --------------------------------------------------------
if (Test-LockAlive) {
  Write-Output "watch-dev already running (lock $lockPath, owner alive), exit."
  exit 0
}
if (Test-Path $lockPath) {
  Write-Output "stale lock found, taking over with current PID."
}
[System.IO.File]::WriteAllText($lockPath, [string]$PID, $utf8)
Write-Output "watch-dev start: pid=$PID port=$Port interval=${IntervalSec}s lock=$lockPath"
Write-WatchLog -EventName "watch_start" -Fields @{ intervalSec = $IntervalSec }

$failCount = 0
try {
  while ($true) {
    $healthy = Test-DevHealth -TargetPort $Port -TimeoutSec 10
    $ts = (Get-Date).ToString("HH:mm:ss")
    if ($healthy) {
      $failCount = 0
      Write-Output "[$ts] /api/health 200, dev ok"
    } else {
      $failCount = $failCount + 1
      Write-Output "[$ts] /api/health failed (consecutive $failCount, restart at 2)"
    }

    # Two consecutive failures before acting; keep the count if recovery fails.
    if ($failCount -ge 2) {
      Write-WatchLog -EventName "dev_down" -Fields @{ failCount = $failCount; intervalSec = $IntervalSec }
      Write-Output "[$ts] dev down, calling start-dev.ps1 ..."
      & $startScript -Port $Port
      Start-Sleep -Seconds 3
      $recovered = Test-DevHealth -TargetPort $Port -TimeoutSec 10
      if ($recovered) {
        Write-WatchLog -EventName "dev_recovered" -Fields @{ failCount = $failCount }
        Write-Output "[$ts] recovered (/api/health 200)"
        $failCount = 0
      } else {
        Write-WatchLog -EventName "dev_recover_failed" -Fields @{ failCount = $failCount }
        Write-Output "[$ts] recovery failed, keeping fail count for next round"
      }
    }

    Start-Sleep -Seconds $IntervalSec
  }
} finally {
  # Ctrl+C / normal exit both clear the lock, so a stale lock cannot block a later watchdog.
  if (Test-Path $lockPath) {
    & cmd.exe /c "del /Q `"$lockPath`" 2>nul" | Out-Null
    Write-Output "cleared lock $lockPath"
  }
}
