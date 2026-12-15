# Install the RACoN CLI, select a serving model, and install the Windows startup worker.
$ErrorActionPreference = "Stop"

$Server = if ($env:RACON_SERVER_URL) { $env:RACON_SERVER_URL } else { "https://racon.metademic.org" }
$Tarball = "metademic-racon-1.6.0.tgz"
$Temp = Join-Path $env:TEMP ("racon-cli-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $Temp | Out-Null

try {
    $nodeOk = node -e "const [a,b]=process.versions.node.split('.').map(Number); process.exit(a>22||(a===22&&b>=19)?0:1)" 2>$null
    if ($LASTEXITCODE -ne 0) {
        throw "Node.js 22.19 or newer is required."
    }

    Write-Host "Downloading RACoN CLI from $Server"
    Invoke-WebRequest -UseBasicParsing "$Server/downloads/$Tarball" -OutFile (Join-Path $Temp $Tarball)
    Invoke-WebRequest -UseBasicParsing "$Server/downloads/client.json" -OutFile (Join-Path $Temp "client.json")

    npm install -g --ignore-scripts (Join-Path $Temp $Tarball)
    if ($LASTEXITCODE -ne 0) { throw "npm install failed." }

    $NpmPrefix = (cmd /c "npm prefix -g" 2>$null | Select-Object -First 1).Trim()
    $CliCmd = Join-Path $NpmPrefix "racon-cli.cmd"
    $CliPs1 = Join-Path $NpmPrefix "racon-cli.ps1"

    $Client = Get-Content (Join-Path $Temp "client.json") -Raw | ConvertFrom-Json
    $Coordinator = if ($Client.coordinator_url) { $Client.coordinator_url } elseif ($Client.api_base) { $Client.api_base } else { "https://racon.metademic.org" }
    $JoinCode = if ($env:RACON_JOIN_CODE) { $env:RACON_JOIN_CODE } else { "RCN-PUBLIC-JOIN" }

    # Force the public coordinator for both the CLI worker and the desktop app.
    [Environment]::SetEnvironmentVariable("RACON_COORDINATOR_URL", $Coordinator, "User")
    [Environment]::SetEnvironmentVariable("RACON_JOIN_CODE", $JoinCode, "User")
    $env:RACON_COORDINATOR_URL = $Coordinator
    $env:RACON_JOIN_CODE = $JoinCode

    $DataDirs = @(
        (Join-Path $env:LOCALAPPDATA "RACoN\RACoN"),
        (Join-Path $env:LOCALAPPDATA "RACoN")
    )
    $Stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    foreach ($DataDir in $DataDirs) {
        New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
        foreach ($Name in @("client.json", "gateway.json", ".env")) {
            $Path = Join-Path $DataDir $Name
            if (Test-Path $Path) { Copy-Item $Path "$Path.bak-$Stamp" -Force }
        }
        $ClientPath = Join-Path $DataDir "client.json"
        Copy-Item (Join-Path $Temp "client.json") $ClientPath -Force
        $Gateway = @{ url = $Client.api_base; api_key = $Client.auth_token } | ConvertTo-Json
        Set-Content -Path (Join-Path $DataDir "gateway.json") -Value $Gateway -Encoding utf8
        Set-Content -Path (Join-Path $DataDir ".env") -Value "RACON_COORDINATOR_URL=$Coordinator`nRACON_JOIN_CODE=$JoinCode`n" -Encoding utf8
    }

    Write-Host ""
    Write-Host "RACoN CLI installed. Server: $Server"
    Write-Host "Worker coordinator: $Coordinator"
    Write-Host "Config: $(Join-Path $DataDirs[0] 'client.json')"
    if (Test-Path $CliCmd) {
        $env:RACON_DATA_DIR = $DataDirs[0]
        & $CliCmd setup --yes
        if ($LASTEXITCODE -ne 0) {
            Write-Host "Model/service setup did not finish. After fixing the runtime, run: racon-cli setup"
        }
    } else {
        Write-Host "Run: racon-cli setup"
    }
    Write-Host "Run: racon-cli          Paste a key: racon-cli login"
    Write-Host "If 'racon-cli' is not found, add $NpmPrefix to PATH and reopen the terminal."
} finally {
    Remove-Item -Recurse -Force $Temp -ErrorAction SilentlyContinue
}
