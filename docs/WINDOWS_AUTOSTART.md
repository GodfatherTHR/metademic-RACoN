# Windows Autostart & Worker Service (Current)

**Updated:** 2026-12-16 — app 1.5.3 / CLI 1.7.1

## CLI worker startup service

`racon-cli service install` (also run by `racon-cli setup` and global npm postinstall)
writes a hidden per-user launcher into the Windows Startup folder (`RACoN CLI Worker.vbs`)
that launches `node <racon.mjs> worker --service` via `wscript.exe` with no console window.
`service start/stop/restart/status/uninstall` manage it; log is `worker-service.log` in the
RACoN data dir. `RACON_NO_AUTO_SERVICE=1` (or CI) skips postinstall service registration.

`racon-cli setup` additionally downloads/selects a serving model and marks it in
`worker-config.json` (`serving_models`); `racon-cli models serve <id>` changes advertised
models. Login/paste key: `racon-cli login`; remove saved key: `racon-cli logout`.

## Desktop app autostart (legacy notes)

Desktop shell supports `--autostart` / tray behavior and installer startup shortcut; earlier
limitations (window opening instead of hidden tray, unused local engine when remote) may
still apply. Current recommended always-on worker path is `racon-cli` worker service.

## Requirements/notes

- Node.js 22.19+ for CLI; optional Ollama or llama.cpp for local inference; no credentials
  included in repo/snapshot.
- Worker resolves coordinator from explicit `RACON_COORDINATOR_URL`, else public
  `https://racon.metademic.org` (loopback only with `RACON_WORKER_LOCAL=1`).
- GPU telemetry uses WMI discrete adapter name/VRAM where readable; utilization reports
  unavailable if not measurable (no fabricated values).
- Worker service runs hidden; `racon-cli service status` shows service and worker state,
  and `racon-cli worker --status` prints the worker status JSON file.
