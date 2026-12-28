---
name: racon-architecture
description: RACoN module map, ownership boundaries, storage, and change checklist for design and implementation work.
metadata:
  origin: racon-mcp
---

# RACoN architecture skill

Use this when locating a module, checking ownership, or reasoning about a change that
crosses components. `docs/AGENTS.md` and `ARCHITECTURE.md` are canonical.

## Module ownership

| Concern | Start here |
|---|---|
| Auth scopes, route wiring, admin pages | `backend/racon/api/app.py`, `routes_*.py` |
| OpenAI gateway and streaming | `backend/racon/network/gateway.py` |
| Intent and model routing | `network/intent.py`, `orchestration/model_router.py` |
| Plan contract, validation, DAG | `orchestration/{schemas,planner,dag}.py` |
| Placement, capacity, timeouts | `orchestration/{selector,capacity,local_worker,timeouts}.py` |
| Execution, retries, synthesis | `orchestration/{service,executor,synthesizer}.py` |
| Worker trust and leases | `racon/coordinator/`, `protocols/`, `routes_worker.py` |
| Runtimes and model catalog | `racon/runtime/`, `racon/services/engine_service.py`, `racon/models/` |
| Deterministic scheduler / Laya | `backend/racon/scheduler/` |
| Optional agentic layer | `backend/racon/agentic/` |
| Web chat | `chat/` (`app.py`, `engine.py`, `semantic_cache.py`, `web_search.py`, `memory.py`, `voice.py`, `static/`) |
| CLI agent and worker | `apps/cli/` (`agent.mjs`, `client.mjs`, `tools.mjs`, `worker.mjs`, `tui.mjs`, `models.mjs`, `service.mjs`) |
| Desktop | `apps/desktop/`; legacy shell in `racon/desktop.py`, `racon/ui/` |
| Website and browser worker | `website/`, `website/serve/` |
| Admin, world map, DemicDB | `backend/racon/admin_ui/`, `routes_admin.py`, `routes_demicdb.py`, `network/geoip.py` |
| Storage and migrations | `backend/racon/storage/`, `chat/db.py`, `db/schema-postgres.sql` |
| Deployment and CI | `deploy/linux/`, `docker/`, `docker-compose*.yml`, `.github/workflows/`, `scripts/` |
| Tests | `tests/` (pytest), `apps/cli/*.test.mjs` (Node test runner) |
| Docs and paper | `docs/`, `README.md`, `CHANGELOG.md`; paper at `../paper/` in the kit |

## State boundaries

- Live node registry, sessions, task progress buffers, and lease ledger are in memory.
  Durable records live in PostgreSQL: nodes, capabilities, worker sessions, API keys,
  models, inference tasks, transitions, scheduler decisions, benchmark runs, settings,
  audit events, routing events, orchestration jobs/tasks/events.
- Web chat tables are `web_chat_*`: users, sessions, conversations, messages, semantic
  cache, web cache, memory, RAG documents, RAG chunks.
- Desktop and tests use SQLite. Do not put PostgreSQL-only SQL in shared paths.

## Change checklist

1. Name the owning module and the public contract affected.
2. Check whether API schema, worker protocol, database column, or frontend contract
   changes; update both sides and add compatibility handling where needed.
3. Add tests for the invariant and failure path.
4. Run narrow tests, then the core suites from the testing skill.
5. Update docs/changelog when behavior, defaults, commands, or versions change.
6. State what was verified and what remains unverified.
