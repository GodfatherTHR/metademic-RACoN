# RACoN Current Session Snapshot

**Updated:** 2026-12-16
**App version:** 1.5.3
**CLI version:** 1.6.0
**Branch:** `main`
**Repository:** https://github.com/GodfatherTHR/metademic-RACoN

> **No credentials are included.** This file is a sanitized continuity note; live server
> environment files and keys remain outside git. See [`AGENTS.md`](AGENTS.md),
> [`COLLABORATOR.md`](COLLABORATOR.md), and [`HANDOFF.kit.md`](HANDOFF.kit.md).

## Recent completed productization work

1. **Web chat accounts**: Google OAuth 2.0 Authorization Code + PKCE alongside email/password,
   account linking by verified email, guest chats carried into account, anti-abuse note,
   `chat/manage_users.py` list/show/revoke/delete.
2. **Profile API keys + device policy**: `/chat/profile` UI and `/chat/api/profile/keys`
   backed by PostgreSQL `api_keys` (`user_id`, SHA-256 hash, inference scope). One active
   key per user (rotation + partial unique index); one active device per key (`X-RACoN-Device`
   → coordinator 409 `key_in_use`). `racon-cli login/logout` paste flow.
3. **CLI productization (1.6.0)**: pi agent runtime (`@earendil-works/pi-agent-core` +
   `pi-ai`) with preserved TUI/tools/approvals/workspace guard; model download/verification
   and serving selection (`models catalog/pull/serving/serve`, `worker-config.json`); `setup`;
   startup service auto-install via postinstall/installers; Windows/Linux/macOS/Termux
   support; Homebrew formula; 1.6.0 tarball on website downloads.
4. **`/task` DAG hardening**: plan/task lifecycle events + keepalive SSE frames, fast task
   model preference, result fallback on terminal events, 600s task timeout, coordinator
   context cap (`RACON_SERVER_CONTEXT_SIZE` default 32768), planner multimodal filtering,
   idempotent late task reports; live multi-task DAG verified end-to-end.
5. **Admin world map**: `/admin` World map tab, offline SVG geometry (`world-geo.json`),
   cached city-level IP geolocation (public IP only; private/reserved never sent), HMAC
   worker labels, green online pins, black offline-seen pins, amber pending, pan/zoom,
   tooltips/filtering/side list; `/api/v1/admin/world-map`.
6. **DemicDB**: `/demicdb` (also `/admin/demicdb`) admin-token-gated live PostgreSQL
   observatory/CRUD UI + `/api/v1/admin/demicdb/*` catalog/overview/rows endpoints with
   catalog-validated identifiers, bound parameters, `ctid` row targeting, views read-only.
7. **Website/API docs**: command snippets updated for login/setup/1.6.0 tarball, `/chat/profile`
   links, Cloudflare ingress route for `/demicdb`, `website/cloudflared/config.yml` synced.

## Verified checks (snapshot date)

- Publish tree core Python tests: `tests/test_orchestration.py`,
  `tests/test_network_gateway.py`, `tests/test_task_dag_streaming.py`,
  `tests/test_world_map.py`, `tests/test_demicdb.py`, plus synced module suites
  (`test_netdefaults.py`, `test_client_config.py`, `test_model_matching.py`,
  `test_model_catalog.py`, `test_desktop_shell.py`, `test_local_worker.py`,
  `test_hardware.py`) → 109 passed.
- CLI tests: `npm --prefix apps/cli test` → 39 passed.
- Live PostgreSQL CRUD round-trip via DemicDB endpoints (insert → update → delete, cleanup).
- Live `/task` DAG streaming events + synthesis; API key rotation/device lock; public
  `/demicdb` and `/admin` routes; admin map screenshot/DOM verification.
- Note for local test runs: `tests/test_coordinator_and_agent.py` expects no reachable local
  Ollama/llama runtime; on a host with Ollama running it may start a real local generation.

## Next useful work / handoff

- See [`AGENTS.md`](AGENTS.md) §9 for research/extension entry points.
- Keep credentials out of every branch, issue, doc and zip archive.
- The GitHub repo + rewritten current docs are the canonical source for collaboration.
