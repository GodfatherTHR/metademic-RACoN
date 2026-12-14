# Build the RACoN Windows bundle and Inno Setup installer.
#
# The frontend is built first so the limited-scope client token from .env is embedded
# (VITE_DEFAULT_AUTH_TOKEN). The administrator token is never included.
param(
    [switch]$SkipFrontend,
    [switch]$SkipInstaller,
    [switch]$SkipMistralRs
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

if (-not $SkipFrontend) {
    & (Join-Path $PSScriptRoot "build_desktop.ps1")
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

$clientConfigPath = Join-Path $root "installer\client.json"
if (-not (Test-Path $clientConfigPath)) {
    throw "installer/client.json is missing. Run scripts/build_desktop.ps1 before packaging."
}

Push-Location $root
try {
    if (-not $SkipMistralRs) {
        Write-Host "Ensuring the mistral.rs fallback is available to PyInstaller..." -ForegroundColor Cyan
        & .\.venv\Scripts\python.exe -m pip install --disable-pip-version-check "mistralrs>=0.9.5,<0.10"
        if ($LASTEXITCODE -ne 0) {
            Write-Host "WARNING: mistralrs could not be installed; the fallback will not be bundled." -ForegroundColor Yellow
        }
    }

    & .\.venv\Scripts\python.exe -m PyInstaller RACoN.spec --noconfirm --clean --log-level WARN
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    if (-not $SkipInstaller) {
        $isccPath = (Get-Command iscc.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
        if (-not $isccPath) {
            $isccPath = @(
                "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
                "C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
                "C:\Program Files\Inno Setup 6\ISCC.exe"
            ) | Where-Object { Test-Path $_ } | Select-Object -First 1
        }
        if (-not $isccPath) {
            throw "Inno Setup ISCC.exe was not found. Install Inno Setup 6 or pass -SkipInstaller."
        }
        & $isccPath installer\racon_desktop_setup.iss
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
} finally {
    Pop-Location
}
