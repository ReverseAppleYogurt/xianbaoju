#Requires -Version 5.1
<#
.SYNOPSIS
  Restart the local dev server (kills whatever listens on the port, then starts `next dev` again).

.DESCRIPTION
  Windows-only helper. Kills the process tree that owns the port, starts Next in the repo root,
  waits for /api/health and prints the tail of the server log.

  Why a script: killing by a remembered PID fails after the first restart (the PID changes),
  and inline PowerShell loses `$` when invoked through another shell.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/dev-restart.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/dev-restart.ps1 -Port 3100
#>
param(
  [int]$Port = 3000,
  [int]$TimeoutSec = 60
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$logOut = Join-Path $env:TEMP "xianbaoju-dev-$Port.out.log"
$logErr = Join-Path $env:TEMP "xianbaoju-dev-$Port.err.log"

function Resolve-NodeBin {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $candidates = @(
    "$env:USERPROFILE\.workbuddy\binaries\node\versions\22.22.2-6\node.exe",
    "$env:ProgramFiles\nodejs\node.exe"
  )
  foreach ($c in $candidates) { if (Test-Path $c) { return $c } }
  throw "node.exe not found. Add Node to PATH or pass NODE_BIN."
}

$node = if ($env:NODE_BIN) { $env:NODE_BIN } else { Resolve-NodeBin }
Write-Output "node: $node"

$listeners = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
  Select-Object -ExpandProperty OwningProcess -Unique
foreach ($procId in $listeners) {
  Write-Output "kill pid $procId (listening on $Port)"
  & taskkill /PID $procId /T /F | Out-Null
}
if ($listeners) { Start-Sleep -Seconds 2 }

Set-Location $root
# WMI is used because Start-Process / spawn(detached) keep the child in the
# caller job object: when the shell exits, dev dies after one /api/health probe.
# WMI processes live under WmiPrvSE, outside session jobs, so they persist.
$logOut = Join-Path $env:TEMP "xianbaoju-dev-$Port.out.log"
$logErr = Join-Path $env:TEMP "xianbaoju-dev-$Port.err.log"
$command = "cmd.exe /c cd /d `"$root`" && `"$node`" node_modules\next\dist\bin\next dev -p $Port >> `"$logOut`" 2>&1"
Write-Output "starting: next dev -p $Port (via WMI)"
$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $command }
if ($created.ReturnValue -ne 0) {
  Write-Output "FAILED: Win32_Process.Create returned $($created.ReturnValue)"
  exit 1
}
Write-Output "launcher pid: $($created.ProcessId)"

$deadline = (Get-Date).AddSeconds($TimeoutSec)
$ok = $false
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 2
  try {
    $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 5 -UseBasicParsing
    $health = $resp.Content
    $ok = $true
    break
  } catch {
    # not ready yet
  }
}

if (-not $ok) {
  Write-Output "FAILED: /api/health not ready in $TimeoutSec s"
  Write-Output "--- stdout ---"; Get-Content $logOut -Tail 20 -ErrorAction SilentlyContinue
  Write-Output "--- stderr ---"; Get-Content $logErr -Tail 20 -ErrorAction SilentlyContinue
  exit 1
}

Write-Output "OK: http://localhost:$Port"
Write-Output $health
Write-Output "logs: $logOut"
