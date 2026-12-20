param(
  [int]$KillAfterSeconds = 4
)

$ErrorActionPreference = "Stop"

Write-Host "==> [pull-the-plug] Starting crew process..."
$proc = Start-Process -FilePath "npm" -ArgumentList "run","cycle" -PassThru -NoNewWindow
Write-Host "==> [pull-the-plug] Crew PID: $($proc.Id)"

Start-Sleep -Seconds $KillAfterSeconds

if (-not $proc.HasExited) {
  Write-Host "==> [pull-the-plug] Force-killing PID $($proc.Id)..."
  Stop-Process -Id $proc.Id -Force
} else {
  Write-Host "==> [pull-the-plug] Process exited before kill window."
}

Write-Host "==> [pull-the-plug] Saved ledger status right after kill:"
npm run status

Write-Host "==> [pull-the-plug] Resuming from last saved step..."
npm run resume
Write-Host "==> [pull-the-plug] Recovery complete."
