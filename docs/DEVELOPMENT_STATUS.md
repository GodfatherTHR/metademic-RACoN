# RACoN Development Status (Current)

**Updated:** 2026-12-16
**Version:** app 1.5.3 / CLI 1.7.1
**Branch:** `main`

This is the current engineering summary. Earlier dated development logs were retained as
historical context in `CHANGELOG.md` and Git history; current architecture is in
[`../AGENTS.md`](../AGENTS.md), [`../ARCHITECTURE.md`](../ARCHITECTURE.md), and
[`STATUS.md`](STATUS.md).

## Active codebase shape

- **Unified backend** (`backend/racon/`): FastAPI coordinator with middleware auth, OpenAI
  gateway, orchestration DAG, optional agentic layer, deterministic scheduler, worker
  ingress, model/engine routes, admin APIs, world map GeoIP, DemicDB catalog/CRUD.
- **Web chat** (`chat/`): separate FastAPI service + CSP-safe static UI; PostgreSQL
  `web_chat_*` tables; Google/email accounts; semantic cache; SearXNG; memory; profile API
  keys; account management CLI.
- **CLI** (`apps/cli/`): Node.js pi-agent coding agent, TUI, workspace-guarded tools,
  model catalog/download/serving selection, worker mode, startup service, packaging/tests.
- **Worker/protocol** (`racon/coordinator/`, `protocols/`, `racon/agent/`): Ed25519 signed
  protocol, registry/tasks/invites/leases, desktop agent retained.
- **Admin** (`backend/racon/admin_ui/`): self-contained `/admin` + world map and `/demicdb`
  live PostgreSQL explorer/CRUD.
- **Website** (`website/`): static site, join/serve pages, nginx config, Cloudflare ingress.
- **Desktop** (`apps/desktop/`, `racon/desktop.py`, `racon/runtime/`, `racon/models/`,
  `racon/services/`): React/Vite UI, local runtime adapters, model manager, engine service.
- **ResearchMesh** (`researchmesh/`): independent sibling research compute-sharing service.

## Recently completed (current snapshot context)

- CLI 1.7.1: pi agent runtime integration, model serving selection/download verification,
  `setup`, auto-installed startup service, API-key paste login/logout, cross-platform
  packaging/Homebrew.
- `/task` DAG hardening: event streaming + keepalive, fast task model selection, terminal
  result fallback, 600s timeout, coordinator 32k context guard, planner multimodal filter,
  idempotent late reports.
- Web profile API keys in PostgreSQL + one-active-key/one-device policy.
- Admin world map with anonymized HMAC labels + cached IP geolocation + offline SVG geometry.
- DemicDB admin-only catalog/overview + safe live PostgreSQL CRUD UI.
- Google OAuth sign-in, semantic cache, SearXNG web search, per-user memory in web chat.
- Website command/docs updates and Cloudflare routing for `/demicdb`.

## Verification approach

- Unit/integration Python tests (`pytest`, default markers exclude live GPU/runtime/Laya).
  Focused suite verified: 109 passed (orchestration, gateway, DAG streaming, world map,
  DemicDB, netdefaults/client config, model matching/catalog, desktop shell, local worker,
  hardware). Additional suites cover scheduler, leases, worker protocol, chat features, CLI.
- CLI tests: `npm --prefix apps/cli test` (43 passed).
- Live deployment checks: health, auth scope enforcement, admin/DemicDB/world-map pages,
  PostgreSQL CRUD round-trip, `/task` multi-task streaming, API-key device lock/rotation,
  CLI `login`/`ask`, public routes from Cloudflare domain.

## Immediate research opportunities

- Evaluate orchestration selector/model-router strategies on heterogeneous workers.
- Compare deterministic scheduler objectives vs agentic scheduler under load.
- Study lease/capacity fairness, cancellation propagation, worker trust/security.
- Extend semantic cache guardrails or memory isolation experiments.
- Explore DemicDB safety/performance on larger schemas and world-map privacy trade-offs.
- See [`../AGENTS.md`](../AGENTS.md) §9 for file-level starting points.

## Non-negotiables

- Never commit credentials or copy live tokens into docs/tests/zips.
- Keep no-fabrication invariants (unmeasured stays unmeasured; explicit failures).
- Preserve admin-scope boundary and inference-key isolation.
- Keep current docs accurate; mark historical audits/ADRs clearly.
