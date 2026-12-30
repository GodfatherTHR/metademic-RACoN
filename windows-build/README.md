# Building RACoN Desktop for Windows

This folder is self-contained for a Windows x64 build. Copy the entire `windows-build`
folder to a USB drive and then to the Windows PC (for example `C:\RACoN-build\windows-build`).

It builds the Tauri 2 desktop app (`RACoN Desktop 2.2.2`) with a bundled Node.js runtime and
the RACoN CLI worker core, so the installed app does not need Node.js, Python, or the CLI
installed on the target PC.

> The Windows installer cannot be produced on the Linux host. The Linux build is already
> built and verified; this folder builds the Windows version on a Windows machine.
>
> **Teammate / AI-agent handoff:** see [`AGENT-HANDOFF.md`](AGENT-HANDOFF.md) for a
> self-contained task brief with checks, commands, and report format.

---

## 1. What is in this folder

```
windows-build/
  README.md                         This guide
  AGENT-HANDOFF.md                  AI coding agent task brief
  build-windows.ps1                 One-command build script
  vendor/
    node-v22.23.2-win-x64.zip       Portable Node.js 22.23.2 (SHA-256 verified by script)
  app/                              RACoN Desktop Tauri 2 source (React + TypeScript + Rust)
  cli/                              RACoN CLI core modules bundled into the app
```

Do not move `app`, `cli`, or `vendor` out of this folder. The staging script resolves
`..\cli` relative to `app` and expects `vendor` beside them.

---

## 2. Windows requirements (one-time setup)

- Windows 10 or Windows 11, x64.
- About 5 GB free disk space (Rust build artifacts + dependencies).
- Internet access during the first build (Rust crates, npm packages, NSIS bundler).
- Microsoft Visual C++ Build Tools (MSVC toolchain).
- Rust stable toolchain (`stable-msvc`).
- Microsoft Edge WebView2 Runtime (already present on Windows 11 and most updated Windows 10 PCs).

### Install the prerequisites

Open **PowerShell** (normal user is fine) and run:

```powershell
winget install --id Rustlang.Rustup -e
winget install --id Microsoft.VisualStudio.2022.BuildTools -e --override "--wait --quiet --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
```

Close PowerShell, open a **new** PowerShell window, and set the default Rust toolchain:

```powershell
rustup default stable-msvc
rustc --version
cargo --version
```

Both `rustc` and `cargo` must print a version before building.

- If `rustc` is not recognized, add Cargo to PATH in that session:
  ```powershell
  $env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
  ```
  or sign out and sign in again.
- If `winget` is unavailable, install:
  - Rust: https://rustup.rs
  - Visual Studio Build Tools: https://visualstudio.microsoft.com/visual-cpp-build-tools/
    with the **Desktop development with C++** workload selected.
  - WebView2: https://developer.microsoft.com/microsoft-edge/webview2/

**Node.js is not required** — the script extracts `vendor\node-v22.23.2-win-x64.zip`
and uses it for npm and for the bundled app runtime.

---

## 3. Build

1. Copy `windows-build` to a short path without spaces, e.g. `C:\RACoN-build\windows-build`
   (avoid OneDrive-synced folders and very long paths).
2. Open PowerShell in that folder and run:

```powershell
cd C:\RACoN-build\windows-build
powershell -ExecutionPolicy Bypass -File .\build-windows.ps1
```

Optional parameters:

```powershell
# Skip npm install after the first successful build
.\build-windows.ps1 -SkipInstall

# Build an MSI too (requires WiX Toolset)
.\build-windows.ps1 -Bundles "nsis,msi"
```

The first build compiles the Rust Tauri shell and downloads crates, so it can take
several minutes. The script prints each stage and stops with a clear error if
something is missing.

---

## 4. Output files

After a successful build:

- **Installer (NSIS):**
  `app\src-tauri\target\release\bundle\nsis\RACoN_2.2.2_x64-setup.exe`
- **Standalone executable:**
  `app\src-tauri\target\release\racon-desktop.exe`

Copy the installer `RACoN_2.2.2_x64-setup.exe` to the Windows PC where you want to
install RACoN Desktop. The installed app uses the bundled Node + CLI runtime from its
resources; it does not depend on this build folder after installation.

---

## 5. What the app does

- **Overview** — connection, worker heartbeat, service state, serving models, machine info.
- **Chat** — streaming chat through the RACoN network/CLI runtime, model selection,
  task plan/activity rail, stop generation.
- **Models** — live catalog with Low / Medium / High / Voice filters, pull progress,
  GGUF import, remove local models, serving selection (or automatic all-local mode).
- **Worker** — worker identity/trust/heartbeat, install/start/stop/restart/uninstall
  startup service, service paths. Service installs use a stable copy of the worker
  runtime under the RACoN data directory (`worker-runtime`) so AppImage/update paths
  do not break the service.
- **Voice** — one-command voice setup (portable Python env + faster-whisper-small +
  NeuTTS Mini 1), progress log, optional Hugging Face read token (never saved).
- **Activity** — live worker service log tail with filter, auto-refresh, copy, refresh.
- **Mesh** — one-switch “Share this computer” private RPC worker, owned-device picker, layer-split model parallelism planner/start/stop, and local `racon-mesh` chat handoff.
- **Settings** — sign in with Google (browser device authorization), sign out and revoke
  the account key, or save/test a pasted RACoN API key (`rk_...`); inspect credential files
  and local paths. Signing in links this computer's worker to the verified Google account,
  so the coordinator admin dashboard shows the owner's name/email instead of "Not identified".

No API keys, npm tokens, or Hugging Face tokens are stored in this folder or in the app
build. Credentials live in the same CLI data directory the RACoN CLI uses
(`~/.local/share/RACoN` on Linux, `~/Library/Application Support/RACoN` on macOS, and
under `%LOCALAPPDATA%\RACoN` on Windows — resolved by the CLI core). Existing
`client.json` installer credentials continue to work.

---

## 6. Troubleshooting

**`cargo` or `rustc` is not recognized**
Install Rust via the prerequisites above, then open a new PowerShell window. If it is
still missing, prepend `%USERPROFILE%\.cargo\bin` to PATH.

**`link.exe not found` / MSVC linker errors**
The Visual Studio C++ Build Tools are missing or incomplete. Re-run the Build Tools
installer and select **Desktop development with C++**, then open a new PowerShell window.

**`Tauri build failed` while downloading NSIS**
The first bundle build downloads NSIS from GitHub. Check internet/proxy access and
rerun. You can also build only the standalone executable with:
```powershell
.\build-windows.ps1 -Bundles ""
```
(or `npm run tauri -- build --no-bundle` inside `app`).

**PowerShell blocks the script**
Run it with `powershell -ExecutionPolicy Bypass -File .\build-windows.ps1` (as shown above).

**Path too long / strange errors**
Move the folder to `C:\RACoN-build\windows-build` and avoid OneDrive/Desktop sync paths.

**Antivirus flags the freshly built executable**
This is common for unsigned developer builds. Add an exclusion for
`app\src-tauri\target` or allow the installer; production release signing is a separate step.

**App opens but says the bundled runtime is missing**
Re-run `node scripts/prepare-runtime.mjs` inside `app` (using the extracted `vendor\node`
node.exe) and check `app\src-tauri\resources\node.exe` and `racon_bridge.mjs` exist,
then rebuild.

---

## 7. Verify before shipping the installer

- Install `RACoN_2.2.2_x64-setup.exe` on the Windows PC.
- Launch **RACoN** from Start Menu.
- Overview shows worker/connection state.
- Settings → **Account → Sign in with Google** opens the browser approval page
  (`/chat/device?code=...`); approving signs the app in and restarts the worker so it
  re-enrolls under your account. The sidebar shows the signed-in email after approval.
- Settings also lets you save/test a pasted API key and sign out (which revokes the key).
- Models loads the live catalog and shows Low/Medium/High/Voice filters.
- Chat streams a reply; Worker service controls work; Voice setup launches.
- Activity shows the worker log.
- On the server admin dashboard (`/admin`), the worker's **Owner** row shows the verified
  Google name/email. Public world-map payloads never expose owner details.

---

## 8. Publishing a new version for in-app auto-update

RACoN Desktop 2.0.1+ checks `https://racon.metademic.org/downloads/manifest.json` on launch
and every 6 hours. To publish a Windows update:

1. Copy the new `RACoN_<version>_x64-setup.exe` to `/opt/racon/downloads/` on the server.
2. Update `desktop.windows` in `/opt/racon/downloads/manifest.json` with the new `version`,
   `file`, `size_bytes`, `sha256`, and `built_at` (version must be higher than the previous one).
3. Existing 2.0.1+ apps will show an **Update now** banner, download with progress, verify
   SHA-256, launch the installer, and close so setup can finish.

Older 2.0.0 apps do not contain the updater yet; they need one manual install of 2.0.1+.
