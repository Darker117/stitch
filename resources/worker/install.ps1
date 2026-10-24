# Stitch Worker — lends this Windows PC to Stitch on __PCNAME__. Served by that PC. Run in PowerShell:
#   & ([scriptblock]::Create((irm __PC__/api/worker/install.ps1))) <pairing code>
param([Parameter(Mandatory = $true)][string]$Code)
$ErrorActionPreference = 'Stop'
$PC = '__PC__'
$dir = if ($env:STITCH_WORKER_DIR) { $env:STITCH_WORKER_DIR } else { Join-Path $env:USERPROFILE '.stitch-worker' }
$py = $null
foreach ($name in @('python', 'py', 'python3')) {
  $c = Get-Command $name -ErrorAction SilentlyContinue
  if ($c -and $c.Source -notlike '*WindowsApps*') { $py = $c.Source; break }
}
if (-not $py) {
  Write-Host 'Stitch Worker needs Python 3 — install it from python.org (or: winget install Python.Python.3.12), then run this again.'
  exit 1
}
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$script = Join-Path $dir 'stitch_worker.py'
Invoke-WebRequest -UseBasicParsing -Uri "$PC/api/worker/stitch_worker.py" -OutFile $script
& $py $script pair $PC $Code
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& $py $script service
