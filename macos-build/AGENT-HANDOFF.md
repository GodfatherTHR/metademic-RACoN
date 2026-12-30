# AI Agent Handoff — Build RACoN Desktop 2.2.2 for macOS

You have been given a self-contained macOS build folder for **RACoN Desktop 2.2.2** (Google
account sign-in + verified worker owner identity), a Tauri 2
desktop app (React + TypeScript frontend, Rust shell) that bundles Node.js and the RACoN CLI
core. Your job is to build and verify the macOS `.app` and `.dmg` on this Mac, then report
the artifact paths and verification results. Do not implement new features unless the build
is blocked; keep changes minimal and report anything unexpected.

## Ground rules

- Work only inside this `macos-build` folder unless you are installing system prerequisites.
- Never ask for, print, paste, or commit API keys, npm tokens, Hugging Face tokens, or other
  secrets. The app reads credentials from the user's RACoN CLI data directory at runtime.
- Do not `npm install -g` or install a system Node.js; the script uses the bundled portable
  Node tarballs in `vendor/`.
- Do not upgrade major dependency versions. `app/package.json` and
  `app/src-tauri/Cargo.toml` are pinned to the Tauri 2.13 line; keep `Cargo.lock` intact.
- Do not remove or edit `vendor/`, `cli/`, or `app/scripts/prepare-runtime.mjs` paths.
- If a step needs administrator/GUI interaction (Xcode CLT install, Gatekeeper prompt),
  report the exact command the user must run; do not claim success without evidence.

## Mission

1. Check the Mac environment.
2. Install missing prerequisites if needed (Xcode Command Line Tools, Rust stable).
3. Run the provided build script.
4. Verify artifacts: bundled resources, architecture, app launch, and core pages/chat.
5. Return a concise report with artifact paths, sizes, checksums, and any warnings.

## Environment checks (run first)

```bash
uname -s                    # must be Darwin
uname -m                    # arm64 (Apple Silicon) or x86_64 (Intel)
sw_vers                     # macOS version
xcode-select -p             # must print a developer dir; else run: xcode-select --install
command -v cargo || true    # else install rustup (below)
command -v rustc || true
```

Prerequisite install commands if missing:

```bash
xcode-select --install

curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
source "$HOME/.cargo/env"
rustup default stable
```

The script extracts the matching portable Node from:
- `vendor/node-v22.23.2-darwin-arm64.tar.gz` (Apple Silicon)
- `vendor/node-v22.23.2-darwin-x64.tar.gz` (Intel)

## Build command

```bash
cd "<path-to>/macos-build"
chmod +x build-macos.sh
./build-macos.sh
```

Useful fallbacks:

```bash
./build-macos.sh --skip-install        # after a successful npm install
./build-macos.sh --bundles app         # if DMG creation fails; still builds RACoN.app
```

## Expected results

- Script exits 0 and prints `Build complete.`
- `app/src-tauri/resources/` contains `node`, `racon_bridge.mjs`, and `cli/*.mjs`.
- App bundle exists at `app/src-tauri/target/release/bundle/macos/RACoN.app`.
- DMG exists at `app/src-tauri/target/release/bundle/dmg/RACoN_2.2.2_*.dmg`.
- Standalone binary exists at `app/src-tauri/target/release/racon-desktop`.

## Verification checklist (do these, capture outputs)

```bash
APP_DIR="app/src-tauri/target/release/bundle/macos/RACoN.app"

# 1. Bundle + architecture
test -d "$APP_DIR" && echo "app exists"
file "$APP_DIR/Contents/MacOS/racon-desktop"
find "$APP_DIR/Contents/Resources" -name node -o -name racon_bridge.mjs
# Resource layout may be Contents/Resources/resources/... or Contents/Resources/...
# Either location is supported by the app; report what you find.

# 2. Version / Info.plist
/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$APP_DIR/Contents/Info.plist"

# 3. Launch
open "$APP_DIR"
sleep 3
# Confirm a RACoN window/process exists (GUI check is preferred; screenshot if possible):
pgrep -fl racon-desktop

# 4. CLI bridge smoke (locate bridge + node inside the bundle)
BRIDGE="$(find "$APP_DIR/Contents/Resources" -name racon_bridge.mjs | head -n 1)"
NODE="$(find "$APP_DIR/Contents/Resources" -name node -type f | head -n 1)"
printf '{}' | "$NODE" "$BRIDGE" bootstrap | head -c 400; echo
# Expect a JSON line with {"type":"result","ok":true,...}; if no credentials are configured,
# connection.connected may be false — that is a valid result, not a build failure.
```

Manual UI checks (screenshot or inspect):
- Overview loads without runtime-missing error.
- Settings shows the **Account** panel with **Sign in with Google**. Clicking it opens the
  browser to `https://racon.metademic.org/chat/device?code=...`; after approving, the app
  shows the signed-in Google email and the sidebar shows the account. Do not use personal
  credentials on a shared build Mac; if you cannot test sign-in, report that as untested.
- Models page loads the catalog (or the built-in fallback if offline) with tier filters.
- Chat page opens; if configured, a short message streams a reply.
- Worker, Voice, Activity, Settings pages render and show status/paths.

If macOS quarantines or blocks the unsigned app when launched from the build folder:

```bash
xattr -dr com.apple.quarantine "$APP_DIR"
# optional local ad-hoc signing:
codesign --force --deep --sign - "$APP_DIR"
open "$APP_DIR"
```

## Known failure modes and fixes

| Symptom | Fix |
| --- | --- |
| `xcode-select: error` / `clang` missing | `xcode-select --install`, then rerun |
| `cargo: command not found` | Install rustup, `source "$HOME/.cargo/env"`, rerun |
| `npm ci` fails | Script falls back to `npm install`; if both fail, remove `app/node_modules` and rerun |
| DMG fails in `hdiutil` / signing | Retry `./build-macos.sh --bundles app`; report DMG failure separately |
| Tauri version mismatch error | Do not change versions; confirm `Cargo.lock` and `package-lock.json` are intact |
| App window is blank / does not show | Check Terminal output; try launching from the app bundle directly (`"$APP_DIR/Contents/MacOS/racon-desktop"`), report stderr |
| Gatekeeper blocks app | Right-click → Open, or `xattr -dr com.apple.quarantine` / ad-hoc `codesign` |
| Bundled runtime missing | Rerun `./build-macos.sh`; confirm `src-tauri/resources/node` exists before Tauri build |

Do not attempt to fix build failures by changing app features, deleting files, or relaxing
security settings. Capture the error and report it.

## Final report format

Return:
1. Mac environment: macOS version, chip/arch, Rust version.
2. Commands executed and exit status.
3. Artifact paths + sizes (and SHA-256 if available):
   - `.app`
   - `.dmg`
   - standalone executable
4. Verification results:
   - bundled Node + bridge present and executable
   - bootstrap JSON result (`ok: true` or connection reason)
   - app launches; pages/chat status
5. Any warnings or failures and the exact next action needed from the human.
