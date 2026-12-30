# Building RACoN Desktop for macOS

This folder is self-contained for a macOS build (Apple Silicon **arm64** and Intel **x64**).
Copy the whole `macos-build` folder to the Mac and hand it to the teammate — or directly to
their AI agent using [`AGENT-HANDOFF.md`](AGENT-HANDOFF.md).

It builds **RACoN Desktop 2.2.2** (Tauri 2 + React/TypeScript + bundled Node.js and RACoN CLI
core). The built app does not need Node.js, Python, or `racon-cli` installed on the target Mac.

> The macOS `.app` / `.dmg` cannot be produced on the Linux host. This folder builds it on a Mac.

---

## 1. What is inside

```
macos-build/
  README.md                    This guide
  AGENT-HANDOFF.md             Instructions written for an AI coding agent
  build-macos.sh               One-command build script
  vendor/
    SHA256SUMS.txt                     SHA-256 checksums for vendor Node archives
    node-v22.23.2-darwin-arm64.tar.gz  Portable Node for Apple Silicon
    node-v22.23.2-darwin-x64.tar.gz    Portable Node for Intel Macs
  app/                         RACoN Desktop source (React + TypeScript + Rust Tauri 2)
  cli/                         RACoN CLI core modules bundled into the app
```

The build script picks the correct Node archive for the Mac's architecture. Do not move
`app`, `cli`, or `vendor` out of this folder: `app/scripts/prepare-runtime.mjs` resolves
`../cli` and `../vendor` relative to `app`.

---

## 2. Mac requirements (one-time setup)

- macOS 12 or newer (Intel or Apple Silicon).
- About 5 GB free disk space.
- Internet access during the first build (npm packages + Rust crates).
- Xcode Command Line Tools.
- Rust stable toolchain.

### Install prerequisites

Open **Terminal**:

```bash
xcode-select --install
```

Then install Rust (if not already installed):

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
source "$HOME/.cargo/env"
rustc --version
cargo --version
```

**Node.js is not required** — the script extracts the bundled `vendor/node-v22.23.2-darwin-*.tar.gz`
for the Mac's architecture and uses it for npm and the bundled app runtime.

---

## 3. Build

```bash
cd ~/Desktop/macos-build        # wherever you copied the folder
chmod +x build-macos.sh
./build-macos.sh
```

Optional:

```bash
# Skip npm install after the first successful build
./build-macos.sh --skip-install

# Build only the .app (useful if DMG creation has a signing/hdiutil issue)
./build-macos.sh --bundles app
```

The first build compiles the Rust Tauri shell and downloads crates, so it can take several
minutes. The script prints every stage and stops with a clear error if something is missing.

---

## 4. Output files

After a successful build:

- **App bundle:**
  `app/src-tauri/target/release/bundle/macos/RACoN.app`
- **Disk image (DMG):**
  `app/src-tauri/target/release/bundle/dmg/RACoN_2.2.2_*.dmg`
- **Standalone executable:**
  `app/src-tauri/target/release/racon-desktop`

Open the app:

```bash
open app/src-tauri/target/release/bundle/macos/RACoN.app
```

or mount the DMG and drag `RACoN.app` into `/Applications`.

### Unsigned local build notes

A local build without an Apple Developer certificate is not notarized. If macOS blocks it:

- Right-click `RACoN.app` → **Open** → **Open** again, or
- Clear the quarantine flag:
  ```bash
  xattr -dr com.apple.quarantine /Applications/RACoN.app
  ```
- For local testing you can ad-hoc sign:
  ```bash
  codesign --force --deep --sign - /Applications/RACoN.app
  ```

Distributing to other people's Macs needs an Apple Developer ID certificate and
notarization (not required for this handoff build).

---

## 5. What the app does

- **Overview** — connection, worker heartbeat, service state, serving models, machine info.
- **Chat** — streaming chat through RACoN, model choice, task/activity rail, stop generation.
- **Models** — live catalog with Low / Medium / High / Voice filters, pull progress, GGUF
  import, remove local models, serving selection (or automatic all-local mode).
- **Worker** — worker identity/trust/heartbeat, install/start/stop/restart/uninstall the
  launchd agent, service paths. Service installs stage a stable copy of the worker runtime
  under the RACoN data directory (`worker-runtime`) so app updates do not break the service.
- **Voice** — one-command voice setup (portable Python env + faster-whisper-small +
  NeuTTS Mini 1), progress log, optional Hugging Face read token (never saved).
- **Activity** — live worker service log with filter, auto-refresh, copy, refresh.
- **Settings** — sign in with Google (browser device authorization), sign out and revoke
  the account key, or save/test a pasted RACoN API key (`rk_...`); inspect credential files
  and local paths. Signing in links this Mac's worker to the verified Google account, so
  the coordinator admin dashboard shows the owner's name/email instead of "Not identified".

No API keys, npm tokens, or Hugging Face tokens are stored in this folder or in the app
build. Credentials live in the same CLI data directory as `racon-cli`:
`~/Library/Application Support/RACoN` on macOS. Existing `client.json` installer
credentials continue to work.

---

## 6. Troubleshooting

**`xcrun: error` / clang not found**
Run `xcode-select --install` and finish the installer, then rerun the script.

**`cargo: command not found`**
Install Rust with the rustup command above, then `source "$HOME/.cargo/env"` in the same
terminal (or open a new Terminal window).

**`npm ci` fails**
The script automatically falls back to `npm install`. If both fail, delete `app/node_modules`
and rerun.

**DMG creation fails (`hdiutil`)**
Retry with `./build-macos.sh --bundles app`; the `.app` bundle is still produced and usable.
If you have a signing certificate, set `APPLE_SIGNING_IDENTITY` and rebuild.

**Gatekeeper blocks the app**
Right-click → Open, or `xattr -dr com.apple.quarantine /Applications/RACoN.app`.

**Bundled runtime missing**
Re-run `"$RACON_NODE_BIN" scripts/prepare-runtime.mjs` from `app/` (or simply rerun
`./build-macos.sh`). Check `app/src-tauri/resources/node` and `racon_bridge.mjs` exist.

---

## 7. Verify before shipping

- Launch `RACoN.app`: Overview shows connection + worker state.
- Open Models: live catalog loads with Low / Medium / High / Voice filters.
- Open Chat and send a message: reply streams and appears in the conversation.
- Open Worker: service controls and paths are shown.
- Open Voice: runtime status and setup form load.
- Open Activity: worker log lines are shown.
- Open Settings: **Account → Sign in with Google** opens
  `https://racon.metademic.org/chat/device?code=...` in the browser; approving signs in the
  app, shows the Google email in the sidebar/Account panel, and restarts the worker so it
  re-enrolls under your account. Sign out revokes the account key. The connection form,
  manual API key field, and local paths are also shown.
- On the server admin dashboard (`/admin`), the worker's **Owner** row shows the verified
  Google name/email; public world-map payloads never expose owner details.

For an AI agent workflow, use [`AGENT-HANDOFF.md`](AGENT-HANDOFF.md).

---

## 8. Publishing a new version for in-app auto-update

RACoN Desktop 2.0.1+ checks `https://racon.metademic.org/downloads/manifest.json` on launch
and every 6 hours. To publish a macOS update:

1. Copy the new `.dmg` to `/opt/racon/downloads/` on the server.
2. Add/update `desktop.macos` in `/opt/racon/downloads/manifest.json` with `version`, `file`,
   `size_bytes`, `sha256`, and `built_at` (version higher than the previous release).
3. Existing 2.0.1+ apps will show the update banner, download and verify the `.dmg`, then
   open it so the new app can be installed.
