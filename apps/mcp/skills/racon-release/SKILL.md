---
name: racon-release
description: Release, packaging, deployment, verification, and rollback checklist for RACoN.
metadata:
  origin: racon-mcp
---

# RACoN release skill

## Version alignment

- App version: `racon/version.py`. CLI version: `apps/cli/package.json`.
- Check `CHANGELOG.md`, `docs/AGENTS.md`, docs, website download links, and installer
  manifests for stale version strings. Update them together.
- Historical ADRs, audits, and measurement docs keep current-status banners; do not
  present them as current architecture.

## Pre-release

1. Run focused Python suites and the CLI suite from the testing skill.
2. If packaging changed, rebuild and test install from a fresh temporary prefix.
3. Verify no `.env`, `chat.env`, `client.json`, `gateway.json`, `cli-auth.json`, tunnel
   credentials, DB dumps, API key plaintext, or model binaries enter the package/commit.
4. Confirm image tags match product versions. Rebuild only changed components.
5. Check that docs and UI do not advertise a disabled-by-default feature without saying so.

## Deploy and rollback

- Scripts must be idempotent and non-destructive. Preserve `.env`, chat env, models,
  downloads, backups, and database volumes.
- Back up PostgreSQL, config, and coordinator data before risky updates.
- Stage changes: backup, sync, migrate, restart changed services, verify, then declare
  success. Roll back on failed verification.
- Linux stack: Docker Compose plus systemd units and a watchdog. Check container health,
  coordinator health, website, public HTTPS, worker liveness, and a real inference
  request when in scope.
- Never run `uninstall --purge`, `docker compose down -v`, volume deletion, or DB deletion
  without explicit approval.
- Reboot, power-loss, tunnel, and DNS checks are separate acceptance steps. Do not claim
  unattended recovery until tested on the target host.

## Observability

Metrics: queue depth, idle score, time to first token, task latency, lease counts, model
swaps, supervisor restarts, router cache. Logs must redact tokens. Error payloads stay
structured and explicit. Operator console, world map, routing events, and diagnostics
should match deployed behavior.
