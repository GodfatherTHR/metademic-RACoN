# Build the React desktop bundle with the limited-scope client token embedded.
#
# The administrator token (AUTH_TOKEN) is never embedded. Release builds compile only
# RACON_CLIENT_TOKEN, which cannot reach /api/v1/admin/* or change settings.
param(
    [switch]$SkipTypecheck
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $root ".env"

function Get-EnvValue([string]$Name) {
    $value = [Environment]::GetEnvironmentVariable($Name)
    if ($value) { return $value }
    if (Test-Path $envFile) {
        $line = Get-Content $envFile |
            Where-Object { $_ -match "^$([regex]::Escape($Name))=" } |
            Select-Object -First 1
        if ($line) {
            return (($line -split "=", 2)[1]).Trim().Trim('"').Trim("'")
        }
    }
    return ""
}

function New-ClientToken {
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $rng.GetBytes($bytes)
    } finally {
        $rng.Dispose()
    }
    $value = [Convert]::ToBase64String($bytes).Replace("+", "-").Replace("/", "_").TrimEnd("=")
    return "rk_client_$value"
}

$clientToken = Get-EnvValue "RACON_CLIENT_TOKEN"
if (-not $clientToken) {
    $clientToken = New-ClientToken
    if (-not (Test-Path $envFile)) {
        New-Item -ItemType File -Path $envFile -Force | Out-Null
    }
    Add-Content -Path $envFile -Value "`r`n# Generated automatically by scripts/build_desktop.ps1`r`nRACON_CLIENT_TOKEN=$clientToken"
    Write-Host "Generated RACON_CLIENT_TOKEN and stored it in .env" -ForegroundColor Yellow
}

$apiBase = Get-EnvValue "RACON_PUBLIC_URL"
if (-not $apiBase) {
    $apiBase = "https://your-host.your-tailnet.ts.net"
}

# The installer writes this file outside the frontend bundle. It is the authority for
# a packaged install; the compiled values below remain the fallback for web builds.
$clientConfig = [ordered]@{
    api_base   = $apiBase
    auth_token = $clientToken
} | ConvertTo-Json -Depth 3
$clientConfigPath = Join-Path $root "installer\client.json"
[System.IO.File]::WriteAllText($clientConfigPath, $clientConfig, (New-Object System.Text.UTF8Encoding($false)))

# Vite reads these only at build time. They are not written to a checked-in source file.
$env:VITE_DEFAULT_AUTH_TOKEN = $clientToken
$env:VITE_DEFAULT_API_BASE = $apiBase

Push-Location (Join-Path $root "apps\desktop")
try {
    if (-not $SkipTypecheck) {
        npm run typecheck
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    npm run build
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Pop-Location
}

Write-Host "Desktop bundle built with the client token and $apiBase" -ForegroundColor Green
