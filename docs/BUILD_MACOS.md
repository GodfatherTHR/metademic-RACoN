# RACoN Desktop — macOS Build & Packaging (Tauri 2)

**Updated:** 2026-12-28 — RACoN Desktop 2.1.1 (Tauri 2 + React/TypeScript + bundled CLI/Node)

> 2.1 adds Google account sign-in (device authorization) in Settings → Account and verified
> worker owner identity in the coordinator admin dashboard. The handoff folder is synced to
> 2.1.1; macOS builds produce `RACoN_2.1.1_*.dmg`.

## Handoff folder

The macOS build is self-contained in [`../macos-build/`](../macos-build/README.md).
Copy that whole folder to a Mac and either follow `README.md` or hand it directly to an AI
coding agent via [`../macos-build/AGENT-HANDOFF.md`](../macos-build/AGENT-HANDOFF.md).

What the folder contains:

- `vendor/node-v22.23.2-darwin-arm64.tar.gz` and `...-darwin-x64.tar.gz` — portable Node.js
  for Apple Silicon and Intel, verified via `vendor/SHA256SUMS.txt`.
- `app/` — RACoN Desktop Tauri 2 source (`apps/desktop`, React + TypeScript + Rust).
- `cli/` — RACoN CLI core modules copied into the app's resources by `prepare-runtime.mjs`.
- `build-macos.sh` — one-command build (extract correct Node, npm install, stage runtime,
  `tauri build --bundles app,dmg`).
- `README.md` and `AGENT-HANDOFF.md` — human setup/troubleshooting + AI-agent brief.

Requirements on the Mac: macOS 12+, Xcode Command Line Tools (`xcode-select --install`),
Rust stable (`rustup`), internet for the first build (npm + crates). Node.js is not required.

```bash
cd ~/Desktop/macos-build
chmod +x build-macos.sh
./build-macos.sh
```

Outputs:

- `app/src-tauri/target/release/bundle/macos/RACoN.app`
- `app/src-tauri/target/release/bundle/dmg/RACoN_2.1.1_*.dmg`
- `app/src-tauri/target/release/racon-desktop`

Unsigned local builds may need right-click → Open or
`xattr -dr com.apple.quarantine /Applications/RACoN.app`. Distributing to other Macs requires
Apple Developer ID signing + notarization (outside this handoff).

## Linux reference build

The Linux host built and verified the same source for `deb` and `AppImage`; the macOS build
uses the identical app/CLI snapshot with macOS-specific runtime resolution (bundled `node`,
`Contents/Resources` lookup, and launchd service support from `apps/cli/service.mjs`).
