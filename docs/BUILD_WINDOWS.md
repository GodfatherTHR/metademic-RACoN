# RACoN Desktop — Windows Build & Packaging (Tauri 2)

**Updated:** 2026-12-28 — RACoN Desktop 2.1.1 (Tauri 2 + React/TypeScript + bundled CLI/Node)

> 2.1 adds Google account sign-in (device authorization) in Settings → Account and verified
> worker owner identity in the coordinator admin dashboard. The handoff folder is synced to
> 2.1.1; Windows builds produce `RACoN_2.1.1_x64-setup.exe`. macOS handoff:
> [`BUILD_MACOS.md`](BUILD_MACOS.md).

## Recommended: pendrive-ready build folder

The Windows build is self-contained in [`../windows-build/`](../windows-build/README.md).
Copy that whole folder to a Windows x64 PC and follow its `README.md` — or hand it to a
teammate's AI agent with [`../windows-build/AGENT-HANDOFF.md`](../windows-build/AGENT-HANDOFF.md):

```powershell
cd C:\RACoN-build\windows-build
powershell -ExecutionPolicy Bypass -File .\build-windows.ps1
```

What the folder contains:

- `vendor/node-v22.23.2-win-x64.zip` — portable Node.js for npm and the bundled app runtime
  (SHA-256 verified by the script).
- `app/` — RACoN Desktop Tauri 2 source (`apps/desktop`, React + TypeScript + Rust).
- `cli/` — RACoN CLI core modules copied into the app's resources by `prepare-runtime.mjs`.
- `build-windows.ps1` — one-command build (extract Node, npm install, stage runtime,
  `tauri build --bundles nsis`).
- `README.md` — step-by-step prerequisites (Rust MSVC + Visual Studio C++ Build Tools +
  WebView2), outputs, troubleshooting, and verification checklist.

Outputs on Windows:

- `app\src-tauri\target\release\bundle\nsis\RACoN_2.1.1_x64-setup.exe`
- `app\src-tauri\target\release\racon-desktop.exe`

The app bundles its own Node runtime, CLI worker core, and bridge (`src-tauri/resources`),
so target PCs do not need Node.js, Python, or the CLI installed. Service installs stage a
stable copy of the worker runtime under the RACoN data directory (`worker-runtime`).

## Building from the main repo on Windows

If working from a full checkout instead of `windows-build/`:

1. Install Tauri 2 prerequisites: Rust (`stable-msvc`), Visual Studio C++ Build Tools,
   WebView2 Runtime, Node.js 22.19+.
2. Optionally place a Windows `node.exe` at `apps/desktop/../vendor/node.exe` or set
   `RACON_NODE_BIN` to a Windows `node.exe`.
3. Run:

```powershell
cd apps\desktop
$env:NODE_ENV = "development"
npm ci --include=dev
npm run tauri -- build --bundles nsis
```

Tauri versions are pinned to the 2.13 line in both `package.json` and `Cargo.toml`.

## Linux build (host reference)

Built and verified on this host with Rust stable + WebKitGTK 4.1:

```bash
cd apps/desktop
NODE_ENV=development npm ci --include=dev
npx tauri build --bundles deb,appimage
```

Outputs:

- `apps/desktop/src-tauri/target/release/bundle/deb/RACoN_2.1.1_amd64.deb`
- `apps/desktop/src-tauri/target/release/bundle/appimage/RACoN_2.1.1_amd64.AppImage`
- `apps/desktop/src-tauri/target/release/racon-desktop`

## Notes

- Historical PyInstaller/Inno Setup scripts remain in `scripts/` for reference, but the
  current desktop product is the Tauri 2 app in `apps/desktop`.
- Installer configs and tokens are never committed or bundled. Credentials live in the
  CLI data directory and are shared with `racon-cli`.
- Windows GPU telemetry and worker runtime behavior still come from the RACoN CLI core;
  failures stay explicit in the UI.
