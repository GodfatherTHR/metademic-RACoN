#requires -Version 5.1
<#
.SYNOPSIS
  Builds the RACoN Desktop 2.1 Tauri 2 application for Windows.

.DESCRIPTION
  Uses the portable Node.js runtime bundled in .\vendor (no Node install needed),
  installs npm packages, stages the bundled CLI runtime + node.exe, and builds a
  Windows NSIS installer plus the standalone executable.

.PARAMETER SkipInstall
  Skip `npm ci` (use after the first build when package.json has not changed).

.PARAMETER Bundles
  Comma-separated Tauri bundles. Default: nsis. Use "nsis,msi" if WiX is installed.
#>
[CmdletBinding()]
param(
  [switch]$SkipInstall,
  [string]$Bundles = "nsis"
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

function Write-Step([string]$Message) {
  Write-Host ""
  Write-Host "==> $Message" -ForegroundColor Cyan
}

Write-Host "RACoN Desktop 2.1 - Windows build" -ForegroundColor Green
Write-Host "Folder: $Root"

# 1. Portable Node from vendor zip -------------------------------------------------
Write-Step "Preparing portable Node.js"
$vendorDir = Join-Path $Root "vendor"
$zip = Get-ChildItem -Path $vendorDir -Filter "node-v*-win-x64.zip" -File -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $zip) {
  throw "Portable Node zip was not found in $vendorDir. Copy the complete windows-build folder from the pendrive."
}

$expectedSha = "1177b4137ba5adaa56354ae40f1080c7450e8ae09cecb47da459d1c52ac99f97"
$actualSha = (Get-FileHash -Path $zip.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actualSha -ne $expectedSha) {
  throw "Portable Node zip checksum mismatch. Re-copy node-v22.23.2-win-x64.zip from the pendrive."
}

$extractRoot = Join-Path $vendorDir "node"
if (-not (Test-Path $extractRoot)) {
  New-Item -ItemType Directory -Path $extractRoot | Out-Null
}
$nodeExe = Get-ChildItem -Path $extractRoot -Recurse -Filter "node.exe" -File -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $nodeExe) {
  Write-Host "Extracting $($zip.Name)..."
  Expand-Archive -Path $zip.FullName -DestinationPath $extractRoot -Force
  $nodeExe = Get-ChildItem -Path $extractRoot -Recurse -Filter "node.exe" -File -ErrorAction SilentlyContinue | Select-Object -First 1
}
if (-not $nodeExe) {
  throw "Could not find node.exe after extracting $($zip.Name)."
}

$nodeDir = $nodeExe.Directory.FullName
$env:PATH = "$nodeDir;$env:PATH"
$env:RACON_NODE_BIN = $nodeExe.FullName
$env:NODE_ENV = "development"
Write-Host "Node: $(& $nodeExe.FullName --version) ($($nodeExe.FullName))"

# 2. Rust toolchain ----------------------------------------------------------------
Write-Step "Checking Rust toolchain"
$cargo = Get-Command cargo -ErrorAction SilentlyContinue
if (-not $cargo) {
  $cargoCandidate = Join-Path $env:USERPROFILE ".cargo\bin\cargo.exe"
  if (Test-Path $cargoCandidate) {
    $env:PATH = "$(Split-Path $cargoCandidate);$env:PATH"
    $cargo = Get-Command cargo -ErrorAction SilentlyContinue
  }
}
if (-not $cargo) {
  throw @"
Rust was not found.

Install it once, then open a NEW PowerShell window and rerun this script:
  1) winget install --id Rustlang.Rustup -e
  2) rustup default stable-msvc
Also install the Visual Studio C++ Build Tools:
  winget install --id Microsoft.VisualStudio.2022.BuildTools -e --override "--wait --quiet --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
Or see README.md in this folder.
"@
}
Write-Host "Cargo: $(& cargo --version)"

# 3. npm dependencies --------------------------------------------------------------
$appDir = Join-Path $Root "app"
if (-not (Test-Path (Join-Path $appDir "package.json"))) {
  throw "app\package.json is missing. Copy the complete windows-build folder from the pendrive."
}
$npm = Join-Path $nodeDir "npm.cmd"
if (-not (Test-Path $npm)) { $npm = "npm.cmd" }

Set-Location $appDir
if (-not $SkipInstall) {
  Write-Step "Installing app dependencies"
  & $npm ci --include=dev --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) {
    Write-Host "npm ci failed; trying npm install instead..." -ForegroundColor Yellow
    & $npm install --include=dev --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm dependency installation failed." }
  }
} else {
  Write-Host "Skipping npm install (-SkipInstall)."
}

# 4. Stage bundled runtime ---------------------------------------------------------
Write-Step "Staging bundled CLI + Node runtime"
& $nodeExe.FullName "scripts/prepare-runtime.mjs"
if ($LASTEXITCODE -ne 0) { throw "Runtime staging failed." }

$runtimeNode = Join-Path $appDir "src-tauri\resources\node.exe"
$runtimeBridge = Join-Path $appDir "src-tauri\resources\racon_bridge.mjs"
if (-not (Test-Path $runtimeNode) -or -not (Test-Path $runtimeBridge)) {
  throw "Runtime resources are incomplete. Expected node.exe and racon_bridge.mjs under src-tauri\resources."
}
Write-Host "Bundled runtime node.exe: $runtimeNode"

# 5. Tauri build -------------------------------------------------------------------
Write-Step "Building RACoN Desktop ($Bundles)"
Write-Host "The first build downloads Rust crates and the NSIS bundler; this can take several minutes."
$tauriArgs = @("run", "tauri", "--", "build")
if ([string]::IsNullOrWhiteSpace($Bundles)) {
  $tauriArgs += "--no-bundle"
} else {
  $tauriArgs += @("--bundles", $Bundles)
}
& $npm @tauriArgs
if ($LASTEXITCODE -ne 0) {
  throw "Tauri build failed. Check the error above; see README.md troubleshooting."
}

# 6. Report outputs ----------------------------------------------------------------
$releaseDir = Join-Path $appDir "src-tauri\target\release"
$bundleDir = Join-Path $releaseDir "bundle"
Write-Host ""
Write-Host "Build complete." -ForegroundColor Green
Write-Host "Standalone executable: $(Join-Path $releaseDir 'racon-desktop.exe')"
if (Test-Path $bundleDir) {
  Get-ChildItem -Path $bundleDir -Recurse -File -Include *.exe,*.msi | ForEach-Object {
    Write-Host "Bundle: $($_.FullName)"
  }
}
Write-Host ""
Write-Host "Copy the installer (*.exe) from the bundle folder to install RACoN Desktop on this or another Windows PC."
