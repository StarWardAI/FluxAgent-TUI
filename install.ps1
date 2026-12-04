$ErrorActionPreference = 'Stop'

$Repo = if ($env:FLUXAGENT_REPO) { $env:FLUXAGENT_REPO } else { 'StarWardAI/FluxAgent-TUI' }
$Version = if ($env:FLUXAGENT_VERSION) { $env:FLUXAGENT_VERSION } else { 'latest' }
$InstallDir = if ($env:FLUXAGENT_INSTALL_DIR) { $env:FLUXAGENT_INSTALL_DIR } else { Join-Path $HOME '.fluxagent\app' }
$BinDir = if ($env:FLUXAGENT_BIN_DIR) { $env:FLUXAGENT_BIN_DIR } else { Join-Path $HOME '.local\bin' }

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw 'Node.js >= 22.12.0 is required. Install Node.js from https://nodejs.org/ and retry.'
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  throw 'npm is required alongside Node.js.'
}

node -e "const [maj,min]=process.versions.node.split('.').map(Number);process.exit(maj>22||(maj===22&&min>=12)?0:1)"
if ($LASTEXITCODE -ne 0) {
  throw "Node.js >= 22.12.0 is required (detected $(node -v))."
}

$WorkTmp = Join-Path ([System.IO.Path]::GetTempPath()) ("fluxagent-install-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $WorkTmp | Out-Null

try {
  $BaseUrl = if ($Version -eq 'latest') {
    "https://github.com/$Repo/releases/latest/download"
  } else {
    "https://github.com/$Repo/releases/download/$Version"
  }

  $ArchivePath = Join-Path $WorkTmp 'fluxagent-tui.tar.gz'
  Write-Host "==> Downloading FluxAgent TUI ($Version) from $Repo..." -ForegroundColor Cyan
  Invoke-WebRequest -Uri "$BaseUrl/fluxagent-tui.tar.gz" -OutFile $ArchivePath

  tar -xzf $ArchivePath -C $WorkTmp
  $Extracted = Join-Path $WorkTmp 'fluxagent-tui'
  Write-Host '==> Installing runtime dependencies...' -ForegroundColor Cyan
  Push-Location $Extracted
  try {
    npm install --omit=dev --no-audit --no-fund --loglevel=error
    if ($LASTEXITCODE -ne 0) { throw 'npm install failed' }
  } finally {
    Pop-Location
  }

  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $InstallDir) | Out-Null
  if (Test-Path $InstallDir) {
    Remove-Item -Recurse -Force $InstallDir
  }
  Move-Item -Path $Extracted -Destination $InstallDir

  New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
  $CmdPath = Join-Path $BinDir 'fluxagent.cmd'
  "@echo off`r`nnode `"$InstallDir\dist\cli.mjs`" %*`r`n" | Set-Content -Path $CmdPath -Encoding ASCII

  $InstalledVer = & $CmdPath --version
  Write-Host "==> Installed $InstalledVer -> $CmdPath" -ForegroundColor Green
  if (($env:PATH -split ';') -notcontains $BinDir) {
    Write-Host "`nAdd $BinDir to your user PATH, then run: fluxagent" -ForegroundColor Yellow
  } else {
    Write-Host "`nRun 'fluxagent' in any project directory to start."
  }
} finally {
  Remove-Item -Recurse -Force $WorkTmp -ErrorAction SilentlyContinue
}
