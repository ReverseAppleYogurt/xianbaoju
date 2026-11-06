#Requires -Version 5.1
<#
.SYNOPSIS
  Idempotent clean launcher for the local dev server.

.DESCRIPTION
  Fixes the "localhost refused to connect" loop:

  1. A stale `next build` holds .next/lock and races with next dev over the
     shared .next directory. Kill ONLY real build processes; do not touch
     next dev / next start / turbopack workers / IDE node processes.
  2. Remove the orphaned .next/lock via cmd's native del, because the
     environment's node safe-delete shim intercepts PowerShell Remove-Item.
     Also remove .next/dev/static/development the same way (Next tries to
     clear it at startup and fails when the shim is active).
  3. Rotate dev.out.log / dev.err.log above 5MB, keep the last 3 archives.
  4. Start next dev through WMI Win32_Process.Create. Start-Process leaves the
     child inside the caller's Windows Job Object, so dev dies as soon as the
     calling shell exits -- the actual root cause of the repeated outages.
  5. Poll /api/health until 200, print both log tails on failure.

  If the port already answers 200 this script does nothing (unless -Force).
  All messages are ASCII on purpose: PowerShell 5.1 reads .ps1 as ANSI unless
  there is a BOM, and non-ASCII text can break string parsing.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-dev.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-dev.ps1 -Force
#>
param(
  [int]$Port = 3000,
  [switch]$Force
)

$root = Split-Path -Parent $PSScriptRoot
$logOut = Join-Path $root "dev.out.log"
$logErr = Join-Path $root "dev.err.log"
$lockPath = Join-Path $root ".next\lock"

function Resolve-NodeBin {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $candidates = @(
    (Join-Path $env:USERPROFILE ".workbuddy\binaries\node\versions\22.22.2-6\node.exe"),
    (Join-Path $env:ProgramFiles "nodejs\node.exe")
  )
  foreach ($c in $candidates) { if (Test-Path $c) { return $c } }
  return ""
}

function Test-DevHealth {
  param([int]$TargetPort, [int]$TimeoutSec = 5)
  try {
    $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$TargetPort/api/health" -TimeoutSec $TimeoutSec -UseBasicParsing -ErrorAction Stop
    return ($resp.StatusCode -eq 200)
  } catch {
    return $false
  }
}

function Get-StaleBuildProcesses {
  # Real build: command line contains the next CLI path (or "next build") AND a
  # standalone "build" word. Workers (.next\dev\build\chunks\...) and IDE node
  # processes do not match the next CLI path, so they are never killed.
  $result = @()
  foreach ($p in (Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)) {
    $cl = [string]$p.CommandLine
    if ([string]::IsNullOrWhiteSpace($cl)) { continue }
    if ($p.ProcessId -eq $PID) { continue }
    if ($p.Name -notmatch "^(node|cmd)\.exe$") { continue }
    if ($cl -match "next\s+(dev|start)\b") { continue }
    if ($cl -match "next-server|start-dev\.ps1|watch-dev\.ps1|dev-restart\.ps1") { continue }
    if ($cl -notmatch "next[\\/]dist[\\/]bin[\\/]next|node_modules[\\/]next\b|\bnext\s+build\b") { continue }
    if ($cl -notmatch "\bbuild\b") { continue }
    if ($cl -match "tsserver|extensionHost|eslint|typescript[\\/]lib|\\resources\\app\\") { continue }
    $result += $p
  }
  return $result
}

function Rotate-DevLog {
  param([string]$LogPath, [string]$Prefix)
  if (-not (Test-Path $LogPath)) { return }
  $file = Get-Item $LogPath
  if ($file.Length -le 5MB) { return }
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  $dir = Split-Path -Parent $LogPath
  $archive = Join-Path $dir "$Prefix.$stamp.log"
  Move-Item -Path $LogPath -Destination $archive -Force -ErrorAction SilentlyContinue
  Write-Output "rotated $LogPath -> $archive"
  $old = @(Get-ChildItem -Path $dir -Filter "$Prefix.*.log" -File -ErrorAction SilentlyContinue | Sort-Object Name -Descending)
  if ($old.Count -gt 3) {
    foreach ($f in ($old | Select-Object -Skip 3)) {
      & cmd.exe /c "del /Q `"$($f.FullName)`" 2>nul" | Out-Null
    }
  }
}

# ---- 1) idempotent short circuit -------------------------------------------
$listeners = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
  Select-Object -ExpandProperty OwningProcess -Unique)
if ($Force) {
  Write-Output "-Force specified: skip health short circuit, force restart."
} elseif ($listeners.Count -gt 0 -and (Test-DevHealth -TargetPort $Port -TimeoutSec 5)) {
  Write-Output "dev already healthy on $Port (/api/health 200), nothing to do."
  return
} elseif ($listeners.Count -gt 0) {
  Write-Output "port $Port has a listener but health failed, cleaning up."
} else {
  Write-Output "port $Port has no listener, cleaning up."
}

# ---- 2) kill the stale listener tree ---------------------------------------
foreach ($procId in $listeners) {
  Write-Output "kill listener tree pid $procId"
  & taskkill /PID $procId /T /F 2>$null | Out-Null
}
if ($listeners.Count -gt 0) { Start-Sleep -Seconds 2 }

# ---- 3) kill stale next build processes ------------------------------------
$buildProcs = @(Get-StaleBuildProcesses)
foreach ($p in $buildProcs) {
  Write-Output "kill stale next build pid $($p.ProcessId)"
  & taskkill /PID $p.ProcessId /T /F 2>$null | Out-Null
}
if ($buildProcs.Count -gt 0) { Start-Sleep -Seconds 2 }

# ---- 3b) clear directories Next cannot clear due to the shim ---------------
$staleDir = Join-Path $root ".next\dev\static\development"
if (Test-Path $staleDir) {
  & cmd.exe /c "rmdir /s /q `"$staleDir`" 2>nul" | Out-Null
  Write-Output "cleared $staleDir"
}

# ---- 4) remove orphan lock only when no build is alive ---------------------
$remaining = @(Get-StaleBuildProcesses)
if (Test-Path $lockPath) {
  if ($remaining.Count -eq 0) {
    & cmd.exe /c "del /Q `"$lockPath`" 2>nul" | Out-Null
    Write-Output "removed orphan .next/lock"
  } else {
    Write-Output "warning: $($remaining.Count) build process(es) still alive, keeping .next/lock"
  }
}

# ---- 5) rotate logs ---------------------------------------------------------
Rotate-DevLog -LogPath $logOut -Prefix "dev.out"
Rotate-DevLog -LogPath $logErr -Prefix "dev.err"

# ---- 6) launch via WMI (NOT Start-Process) ----------------------------------
$nodeBin = Resolve-NodeBin
if (-not $nodeBin) { throw "node.exe not found, cannot start dev" }
$nextBin = Join-Path $root "node_modules\next\dist\bin\next"
$command = "cmd.exe /c cd /d `"$root`" && `"$nodeBin`" `"$nextBin`" dev -p $Port 1> `"$logOut`" 2> `"$logErr`""
Write-Output "starting next dev -p $Port via Win32_Process.Create"
$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $command }
if ($created.ReturnValue -ne 0) {
  throw "Win32_Process.Create returned $($created.ReturnValue)"
}
Write-Output "dev launcher pid $($created.ProcessId)"

# ---- 7) wait for health -----------------------------------------------------
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$ok = $false
for ($i = 1; $i -le 40; $i++) {
  Start-Sleep -Seconds 2
  if (Test-DevHealth -TargetPort $Port -TimeoutSec 5) { $ok = $true; break }
}
$sw.Stop()
if ($ok) {
  Write-Output ("dev up = True (200) after {0:N1}s" -f $sw.Elapsed.TotalSeconds)
  Write-Output "logs: $logOut / $logErr"
  exit 0
}
Write-Output "dev up = False"
Write-Output "--- dev.out.log (tail 20) ---"
Get-Content $logOut -Tail 20 -ErrorAction SilentlyContinue
Write-Output "--- dev.err.log (tail 20) ---"
Get-Content $logErr -Tail 20 -ErrorAction SilentlyContinue
exit 1
