# RACoN Platform Status (Current)

**Updated:** 2026-12-16
**Application version:** 1.5.3
**CLI version:** 1.7.1
**Current architecture:** see [`../AGENTS.md`](../AGENTS.md) and [`../ARCHITECTURE.md`](../ARCHITECTURE.md).

> Historical Phase/gate reports (`PHASE1_AUDIT.md`, `PRODUCTION_READINESS_AUDIT.md`,
> `MVP*.md`, `DEVELOPMENT_ROADMAP.md`) describe earlier milestones and are retained as
> reference only. This page reflects the present system.

## Implemented and deployed

| Area | Current state |
|---|---|
| Unified coordinator | FastAPI app in `backend/racon/api/app.py`: auth scopes, OpenAI gateway, jobs, admin/DemicDB, worker ingress, model/engine/status/logs/settings routes |
| Database | PostgreSQL 16 `racon`, 22 user tables (coordinator/orchestration + `web_chat_*`), SQLite fallback for local/tests |
| Web chat | Separate `racon-chat.service` + static UI: email/password, optional Google OAuth PKCE, guest allowance, SSE, semantic cache + local embeddings/fallback, SearXNG search/citations, per-user memory, profile API keys, stop generation |
| API keys | `rk_…` SHA-256 hashed, inference-scoped, per-key rate limits; profile page + admin UI; one active key per user; one active device at a time (`X-RACoN-Device`, 409 `key_in_use`) |
| OpenAI gateway | `/v1/models`, `/v1/chat/completions`; intent router (`racon`, `racon-single[:model]`, `racon-task[:model]`, `racon-agent`, explicit); deterministic model router; streaming/keepalive/task events |
| Orchestration DAG | bounded plans, validation/repair/fallback, parallel waves, capacity/warm-aware selector, lease ledger, retries, cancellation, late-result idempotency, interrupted-job recovery, 600s default task timeout |
| Agentic scheduler | Optional Together-AI layer: heuristic/small-model decision, tool planning, worker execution, merge, cache, local-first; disabled unless configured |
| Deterministic scheduler | Multi-objective hard-constraint scheduler + Laya shadow/assisted advisories with deterministic fallback; persisted decisions |
| Workers | Ed25519 protocol; `racon-cli worker` model serving selection + startup service; legacy desktop/provider agent; approval/revocation |
| CLI | `racon-cli` 1.7.0: pi agent runtime/TUI refresh, interactive setup menu + local GGUF import, serving picker (`models serve`), model catalog/pull/serve/import, login/logout, service install/start/stop/restart/uninstall; npm/Homebrew/installer tarball |
| Admin | `/admin` with Overview, Workers, World map, API keys, Live routing, Users, Scheduler, Downloads/invites, Diagnostics |
| World map | `/api/v1/admin/world-map`: cached public-IP city geolocation, HMAC 8-hex worker labels, no raw IP/name/id; offline SVG geometry; green online/black offline-seen/amber pending pins |
| DemicDB | `/demicdb` admin login: PostgreSQL overview/vitals, schema map, table browser/sort/filter/pagination, structure, insert/edit/delete, live polling; admin-only catalog-validated CRUD API |
| Website/ingress | Website `/`, `/join`, `/serve`, downloads; Cloudflare ingress for `/admin`, `/demicdb`, `/api`, `/v1`, worker paths, `/chat` proxy |

## Verified in this snapshot

- Publish-tree Python suites: `test_orchestration.py`, `test_network_gateway.py`,
  `test_task_dag_streaming.py`, `test_world_map.py`, `test_demicdb.py`,
  `test_netdefaults.py`, `test_client_config.py`, `test_model_matching.py`,
  `test_model_catalog.py`, `test_desktop_shell.py`, `test_local_worker.py`,
  `test_hardware.py` → **109 passed**.
- CLI tests: `npm --prefix apps/cli test` → **43 passed**.
- Live PostgreSQL DemicDB CRUD round-trip (insert/update/delete, cleanup) verified.
- Live multi-task `/task` DAG streaming events + synthesis verified.
- API-key device lock (`409 key_in_use`), key rotation/revocation, CLI login/ask verified.
- Public `/admin`, `/demicdb`, `/api.html`, `/chat/profile`, downloads routes verified.
- Additional module tests: orchestrator/capacity, gateway, scheduler, protocol, model
  catalog, desktop shell, hardware, client config, netdefaults.

## Caveats / known gaps

- `tests/test_coordinator_and_agent.py` expects no reachable local Ollama/llama runtime; on
  a dev host with Ollama running it may start a real local generation (stop Ollama or skip).
- `racn-webapp` legacy web shell service may be stopped/restarting when unused; public site
  and coordinator/admin/DemicDB/chat are independent.
- Browser-node ONNX vendor bundle (`website/serve/vendor/`, ~71 MB) is gitignored as large
  binary; deployed site includes it. Small `serve.js`/`worker.js` are tracked.
- Cluster layer-RPC remains opt-in (`RACON_CLUSTER_ENABLED=false`) and is not required.
- Together agentic mode and Google OAuth require operator-supplied optional credentials;
  core research/tests do not need them.
- Historical docs may contain old paths/versions; current docs supersede them.
