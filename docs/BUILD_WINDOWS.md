# RACoN Desktop — Windows Build & Packaging (Current)

**Updated:** 2026-12-16 — app 1.5.3 / CLI 1.7.1

## Development prerequisites

- Windows 10/11 64-bit, Python 3.12, Node.js 22.19+ (CLI/desktop frontend), optional
  llama.cpp (`llama-server`), optional Ollama.
- Virtualenv + `pip install -e ".[dev]"`; run desktop with `run.bat`/`run.ps1` or
  `python -m racon.desktop`. Local engine prefers `127.0.0.1:1420` (random fallback).
- Build desktop frontend (`apps/desktop`, React/Vite); Tauri specs/config in
  `apps/desktop/src-tauri/`; PyInstaller specs `RACoN*.spec`; Inno Setup script
  `installer/racon_desktop_setup.iss`.

## Packaging flow (historical scripts retained)

Scripts in `scripts/` support PyInstaller build, Inno Setup installer, website manifest
publishing, and auto-start helpers (`build_desktop.ps1`, `build_windows.ps1`,
`publish_website.ps1`, `create_shortcut.ps1`, etc.). Prebuilt EXE/installers are gitignored
and shipped via website downloads/releases — do not commit binaries/secrets. Installer
configs/token seeding files (`client.json`) are excluded from git.

## CLI on Windows

`downloads/install-cli.ps1` or `npm install -g @metademic/racon`; global npm postinstall
installs per-user Startup worker launcher; `racon-cli setup` selects model + installs
service; PowerShell script named pipes support `racon-cli login`/`logout`, `models` commands,
and `service` controls (`racon-cli service status`).

## Notes

Windows GPU telemetry prefers discrete adapter (largest AdapterRAM) via WMI; utilization
remains unavailable without vendor tools (not fabricated). Worker local runtime prefers
llama.cpp for installed GGUF models, Ollama for Ollama tags; failure stays explicit if no
runtime reachable. Credentials/tokens never compiled into client or committed; use server
env files / local placeholders.
