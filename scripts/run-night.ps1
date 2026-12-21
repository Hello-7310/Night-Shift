param(
  [double]$MaxHours = 6.5,
  [int]$CycleMinutes = 25,
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"

if (Test-Path "STOP") {
  Remove-Item "STOP" -Force
}

# Reuse active GitHub CLI token in memory only (never written to disk or logged)
if (-not $env:GITHUB_TOKEN) {
  $gh = Get-Command gh -ErrorAction SilentlyContinue
  if ($gh) {
    $token = (& gh auth token 2>$null)
    if ($token) {
      $env:GITHUB_TOKEN = $token.Trim()
      Write-Host "==> Loaded GITHUB_TOKEN from gh CLI keyring (in-memory only)."
    }
  }
}

$env:MAX_RUNTIME_HOURS = "$MaxHours"
$env:CYCLE_INTERVAL_MINUTES = "$CycleMinutes"
if ($DryRun) {
  $env:DRY_RUN = "true"
}

Write-Host "==> Building Night Shift Tech Debt Crew..."
npm run build

# Prevent Windows idle sleep while Night Shift runs unattended
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class PowerKeepAwake {
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint SetThreadExecutionState(uint esFlags);
}
"@ -ErrorAction SilentlyContinue

$ES_CONTINUOUS = [uint32]"0x80000000"
$ES_SYSTEM_REQUIRED = [uint32]"0x00000001"
[void][PowerKeepAwake]::SetThreadExecutionState($ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED)

try {
  Write-Host "==> Starting Night Shift for ${MaxHours}h (cycle every ${CycleMinutes}m, DRY_RUN=$($env:DRY_RUN))"
  Write-Host "==> Create a file named STOP in this folder for a clean stop at any time."
  node dist/crew/index.js run
} finally {
  [void][PowerKeepAwake]::SetThreadExecutionState($ES_CONTINUOUS)
}
