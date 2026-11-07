#Requires -Version 5.1
<#
.SYNOPSIS
  Stop local dev / E2E / guard processes that own the given ports.

.DESCRIPTION
  Windows-only helper for the "one writer at a time" rule: `next build` and
  `next dev` share `.next`, and a stray guard stub on 3000 makes contract tests
  fail with "service not ready". This script kills only processes whose command
  line matches a known dev/E2E/guard script; any other listener is reported and
  left alone.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/dev-stop.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/dev-stop.ps1 -DryRun
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/dev-stop.ps1 -Ports 3000,3200
#>
param(
  [int[]]$Ports = @(3000, 3200),
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$killed = 0

foreach ($port in $Ports) {
  $listeners = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty OwningProcess -Unique

  foreach ($procId in $listeners) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction SilentlyContinue
    if (-not $proc) { continue }

    $cmd = [string]$proc.CommandLine
    $isGuard = $cmd -match 'guard-stub\.mjs'
    $isNext = $proc.Name -eq 'node.exe' -and $cmd -match 'next[\\/]dist[\\/](bin[\\/]next|server[\\/]lib[\\/]start-server\.js)'
    $isE2E = $cmd -match 'e2e-server\.mjs'

    if (-not ($isGuard -or $isNext -or $isE2E)) {
      Write-Output "skip pid $procId on port $port (not a known dev/e2e/guard process)"
      Write-Output "  $cmd"
      continue
    }

    if ($DryRun) {
      Write-Output "would kill pid $procId on port $port"
      continue
    }

    Write-Output "kill pid $procId on port $port"
    & taskkill /PID $procId /T /F | Out-Null
    $killed++
  }
}

if ($DryRun) {
  Write-Output "dry-run: no process killed"
} else {
  Write-Output "killed $killed process(es)"
}
