# RACoN Desktop 2.2.2 / CLI 1.10.1 — Pendrive Bundle

## Linux (already installed on this PC)

Install `RACoN_2.2.2_amd64.deb` (or run the AppImage). This PC is already upgraded and
Mesh sharing is enabled on its private address (`racon-cli mesh status`).

## Windows PC

1. Copy the `windows-build` folder from this pendrive to the Windows PC (e.g. `C:\RACoN-build\windows-build`).
2. Install prerequisites once: Rust (`winget install --id Rustlang.Rustup -e`), Visual Studio
   C++ Build Tools, then open a new PowerShell and run `rustup default stable-msvc`.
3. Run:
   ```powershell
   cd C:\RACoN-build\windows-build
   powershell -ExecutionPolicy Bypass -File .\build-windows.ps1
   ```
4. Install the produced `app\src-tauri\target\release\bundle\nsis\RACoN_2.2.2_x64-setup.exe`.
5. In RACoN Desktop → **Mesh → Share this computer**. RACoN downloads the managed
   `llama-server.exe` + `ggml-rpc-server.exe` pair into `%LOCALAPPDATA%\RACoN\tools\llama.cpp\`
   and advertises the Windows private LAN/Tailscale IP.

The Windows installer is not prebuilt here because native Windows Rust/MSVC packaging must run
on Windows; the complete updated source/CLI/runtime handoff is on this pendrive.

## macOS

Copy `macos-build`, run `./build-macos.sh` on the Mac, and install the produced `.dmg`.
The 2.2.2 source/CLI/runtime handoff is updated on the pendrive; DMG packaging requires macOS.

## Android / Termux

Use the `termux-mesh` folder:

1. Copy `termux-mesh/` to the phone (e.g. `~/storage/downloads/termux-mesh`).
2. In Termux:
   ```bash
   pkg install -y bash
   bash termux-mesh/termux_mesh_setup.sh termux-mesh/metademic-racon-1.10.1.tgz
   source ~/.bashrc
   racon-cli login
   racon-cli service install
   racon-cli mesh share on --mesh-host <phone-private-IP> --mesh-threads 4
   racon-cli mesh status
   ```
3. Keep the phone and both PCs on the same private Wi-Fi LAN or Tailscale network.

## Mesh layout

- Head PC (Linux or Windows): holds the GGUF and runs `llama-server --rpc ...` on loopback.
- Linux PC / Windows PC / Android Termux: each runs `ggml-rpc-server` on a private IP and
  contributes layers. Only the head PC needs the GGUF model.
- `racon-mesh` appears as one serving node on RACoN.
