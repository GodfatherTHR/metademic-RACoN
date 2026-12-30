# AI Agent Handoff — Build RACoN Desktop 2.2.2 for Windows

You have been given a self-contained Windows x64 build folder for **RACoN Desktop 2.2.2**
(Google account sign-in + verified worker owner identity), a
Tauri 2 desktop app (React + TypeScript frontend, Rust shell) that bundles Node.js and the
RACoN CLI core. Build and verify the Windows installer on this PC, then report artifact paths
and verification results. Do not add features unless the build is blocked; keep changes
minimal.

## Ground rules

- Work only inside this `windows-build` folder unless installing prerequisites.
- Never request, print, paste, or commit API keys, npm tokens, Hugging Face tokens, or other
  secrets. Credentials stay in the user's RACoN CLI data directory at runtime.
- Do not install Node.js globally; the script extracts the bundled
  `vendor/node-v22.23.2-win-x64.zip` and verifies its SHA-256.
- Do not change major dependency versions. `app/package.json` and
  `app/src-tauri/Cargo.toml` are pinned to the Tauri 2.13 line; keep `Cargo.lock` intact.
- Do not move `app`, `cli`, or `vendor` apart; `app/scripts/prepare-runtime.mjs` resolves
  `..\cli` and `..\vendor` relative to `app`.
- If a step needs elevation/GUI interaction (Visual Studio installer, WebView2, Gatekeeper
  style security prompts), report the exact command for the human; do not claim success.

## Mission

1. Check Windows + toolchain.
2. Install prerequisites if missing (Visual Studio C++ Build Tools, Rust MSVC, WebView2).
3. Run `build-windows.ps1`.
4. Verify artifacts, resources, app launch, and core pages/chat.
5. Return a concise report with artifact paths, sizes, checksums, and warnings.

## Environment checks (run first)

```powershell
$PSVersionTable.PSVersion
[System.Environment]::OSVersion.VersionString
$env:PROCESSOR_ARCHITECTURE   # expect AMD64
Get-Command cargo -ErrorAction SilentlyContinue
Get-Command rustc -ErrorAction SilentlyContinue
Get-Command cl -ErrorAction SilentlyContinue   # optional; MSVC linker comes from Build Tools
```

If Rust/Visual Studio build tools are missing:

```powershell
winget install --id Rustlang.Rustup -e
winget install --id Microsoft.VisualStudio.2022.BuildTools -e --override "--wait --quiet --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
```

Then **open a new PowerShell window** and run:

```powershell
rustup default stable-msvc
rustc --version
cargo --version
```

If `cargo` is still not recognized in the session:

```powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
```

WebView2 Runtime is preinstalled on Windows 11 and most updated Windows 10 PCs. If the app
window is blank or missing on a minimal Windows 10 image, install WebView2 from Microsoft:
https://developer.microsoft.com/microsoft-edge/webview2/

Node.js is **not required** — `build-windows.ps1` extracts `vendor\node-v22.23.2-win-x64.zip`.

## Build command

```powershell
cd "<path-to>\windows-build"
powershell -ExecutionPolicy Bypass -File .\build-windows.ps1
```

Useful fallbacks:

```powershell
.\build-windows.ps1 -SkipInstall          # after a successful npm install
.\build-windows.ps1 -Bundles ""           # standalone exe only (no installer)
.\build-windows.ps1 -Bundles "nsis"       # default installer
.\build-windows.ps1 -Bundles "nsis,msi"   # MSI requires WiX installed
```

## Expected results

- Script exits 0 and prints `Build complete.`
- `app\src-tauri\resources\` contains `node.exe`, `racon_bridge.mjs`, and `cli\*.mjs`.
- Installer exists at `app\src-tauri\target\release\bundle\nsis\RACoN_2.2.2_x64-setup.exe`.
- Standalone executable exists at `app\src-tauri\target\release\racon-desktop.exe`.
- Optional MSI at `app\src-tauri\target\release\bundle\msi\RACoN_2.2.2_x64_en-US.msi`.

## Verification checklist (run and capture outputs)

```powershell
$AppDir = "app\src-tauri\target\release"
$Staged = Join-Path (Get-Location) "app\src-tauri\resources"
Test-Path (Join-Path $Staged "node.exe")
Test-Path (Join-Path $Staged "racon_bridge.mjs")
Get-ChildItem "$AppDir\bundle" -Recurse -File -Include *.exe,*.msi | Select-Object FullName,Length

# Bridge smoke test using the staged bundled node:
$node = Join-Path $Staged "node.exe"
$bridge = Join-Path $Staged "racon_bridge.mjs"
'{}' | & $node $bridge bootstrap | Select-Object -First 1
```

Note: the NSIS installer bundles the resources and is the file to copy to another PC. The
standalone `racon-desktop.exe` in `target\release` is for quick local testing on the build PC
(it relies on the staged resources in `app\src-tauri\resources`).

The bootstrap line should be JSON starting with `{"type":"result","ok":true,...}`. If the PC
has no RACoN credentials configured, `connection.connected` may be `false`; that is a valid
result, not a build failure.

Manual/UI checks:
- Run the installer or standalone `racon-desktop.exe`; a **RACoN** window opens.
- Overview loads without a bundled-runtime error.
- Settings shows the **Account** panel with **Sign in with Google**. Clicking it opens the
  browser to `https://racon.metademic.org/chat/device?code=...`; after approving, the app
  shows the signed-in Google email and the sidebar shows the account. Do not use personal
  credentials on a shared build PC; if you cannot test sign-in, report that as untested.
- Models page loads catalog/fallback and shows Low/Medium/High/Voice filters.
- Chat opens; if connected, a short message streams a reply.
- Worker, Voice, Activity, Settings pages render and show status/paths.
- If screenshot tooling is available, capture the main window for the user.

## Known failure modes and fixes

| Symptom | Fix |
| --- | --- |
| `cargo`/`rustc` not recognized | Install rustup, open new PowerShell, prepend `%USERPROFILE%\.cargo\bin` to PATH |
| `link.exe not found` / MSVC linker errors | Install VS Build Tools with Desktop development with C++ workload, rerun in new shell |
| PowerShell script blocked | Use `powershell -ExecutionPolicy Bypass -File .\build-windows.ps1` |
| `npm ci` fails | Script falls back to `npm install`; if both fail, delete `app\node_modules` and rerun |
| NSIS download/Tauri bundle fails | Check internet/proxy; retry, or build exe only with `-Bundles ""` |
| Tauri version mismatch error | Do not change versions; keep `package-lock.json` + `Cargo.lock` intact (Tauri 2.13 line) |
| Path too long / odd errors | Move folder to `C:\RACoN-build\windows-build` (avoid OneDrive and long paths) |
| Antivirus flags unsigned exe | Normal for unsigned local builds; allow/exclude `app\src-tauri\target` for testing |
| App opens but runtime missing | Rerun script; verify `src-tauri\resources\node.exe` and `racon_bridge.mjs` before Tauri build |

Do not bypass build failures by deleting features, weakening CSP/security settings, or
upgrading major versions. Capture exact errors and report them.

## Final report format

Return:
1. Windows version, architecture, Rust version.
2. Commands executed and exit status.
3. Artifact paths + sizes (and SHA-256 if available).
4. Verification results: bundled runtime tests, bootstrap JSON, app window, UI pages/chat.
5. Any warnings/failures and exact next action for the human.
