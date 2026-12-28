# AGENTS.md — RACoN System Map for Research Agents

**Snapshot date:** 2026-12-16
**Deployed app version:** 1.5.3
**CLI version:** 1.7.3
**Repository:** https://github.com/GodfatherTHR/metademic-RACoN

This file is the primary entry point for an AI research agent or a human collaborator who
needs to understand and experiment with RACoN without production credentials. Read this
first, then [`ARCHITECTURE.md`](ARCHITECTURE.md), [`COLLABORATOR.md`](COLLABORATOR.md), and
the component docs in [`docs/`](docs/).

> **No credentials are included in this repository or in the research snapshot.**
> Production tokens, OAuth secrets, database passwords, tunnel credentials, API keys and
> model-provider keys are intentionally absent. You do **not** need them to read, test,
> run a local sandbox, or do research. Tests use a deterministic local test token and an
> isolated temporary SQLite database (`tests/conftest.py`).

---

## 1. What RACoN Is

RACoN (Resource-Aware Collaborative Network) is a self-hosted distributed AI inference
platform. A central coordinator accepts OpenAI-compatible requests, validates API keys,
routes work to enrolled worker machines (or local runtimes), decomposes suitable requests
into a task DAG, and synthesizes the final answer.

The public deployment at `https://racon.metademic.org` adds:

- a public **web chat** with Google/email accounts, guest allowance, semantic cache,
  self-hosted web search, persistent per-user memory, and profile-managed inference keys;
- an OpenAI-compatible **network gateway** (`/v1/chat/completions`, `/v1/models`);
- a **coordinator** serving worker ingress, jobs API, admin API and operator UIs from one
  FastAPI process;
- an operator **admin console** (`/admin`) with a worker **world map**;
- **DemicDB** (`/demicdb`), an admin-token-gated live PostgreSQL schema explorer and row
  CRUD console;
- a **website** container and Cloudflare Tunnel routing for the public surfaces;
- a cross-platform **`racon-cli`** Node.js agent/worker with the pi agent runtime.

---

## 2. System Topology (Current)

```
                         Public Internet
                                │
                    https://racon.metademic.org
                                │
                    Cloudflare Tunnel (cloudflared)
             ┌──────────────────┼───────────────────────┬──────────────────────┐
             │                  │                       │                      │
        /, /join, /serve,   /admin, /demicdb,        /api/*, /v1/*,        /chat
        downloads, assets    /admin/*, /admin/...    /chat/completions,   (via website
             │                  │                    /models, worker       nginx proxy)
             ▼                  ▼                    ingress (/enroll,
        racon-site         racn-coordinator          /heartbeat, /tasks/*)
        (nginx, port 80)   (FastAPI, port 8765)             │
                                │                            │
              ┌─────────────────┼─────────────────┐          ▼
              │                 │                 │     racon-chat.service
        racn-postgres     racn-llama        racn-model-     (host FastAPI,
        (Postgres 16)     (llama proxy)     registry        172.17.0.1:8080)
              │                 │             (port 8001)        │
              │                 │                                └── coordinator
              │                 └── model files volume                 /api/v1/network/*
              │
        all coordinator + web_chat_* tables

        Host services: systemd racon-chat.service, cloudflared.service,
                        optional SearXNG container (127.0.0.1:8888),
                        racon-stack.service / racon-watchdog.timer on Linux kit.
```

### Current public path map (`website/cloudflared/config.yml`)

| Path | Origin |
|---|---|
| `^/v1/.*` | coordinator `127.0.0.1:8765` |
| `^/health$` | coordinator |
| `^/admin(/.*)?$` | coordinator (`/admin` UI + admin API) |
| `^/demicdb(/.*)?$` | coordinator (DemicDB UI + API) |
| `^/api/.*` | coordinator |
| `^/chat/completions/?$`, `^/models/?$` | coordinator OpenAI aliases |
| `^/(enroll\|heartbeat\|discover\|worker/health)$` | coordinator worker ingress |
| `^/tasks/(claim\|progress\|report)$` | coordinator worker ingress |
| everything else (`/`, `/join`, `/serve`, `/downloads/*`, `/assets/*`, `/chat` via site proxy) | website `racon-site` (`127.0.0.1:80`) |

The website nginx proxies `/chat` to `racon-chat.service` over the Docker bridge. The chat
service binds `172.17.0.1:8080`, not a LAN/public interface.

---

## 3. Repository Map (Read in This Order)

| Path | Responsibility |
|---|---|
| `TEAMMATE-AGENT.md` | CI/CD pipeline, branch/PR workflow, production deploy & rollback rules for teammate AI agents |
| `AGENTS.md` | This system map for agents |
| `COLLABORATOR.md` | Research onboarding, credentials notice, local sandbox guide |
| `README.md` | Product overview, quick start, current documentation index |
| `ARCHITECTURE.md` | Current architecture, flows, trust boundaries, invariants |
| `SECURITY.md` | Current auth model, secret handling, operator checklist |
| `backend/racon/api/` | Unified FastAPI coordinator: app, middleware, all route modules |
| `backend/racon/network/` | Public gateway, intent classifier, API keys, rate limits, broker, GeoIP |
| `backend/racon/orchestration/` | Planner, DAG validation, model router, capacity/selector, executors, synthesizer, job service |
| `backend/racon/agentic/` | Optional Together-AI agentic scheduler: decision, planning, task execution, merge, cache |
| `backend/racon/scheduler/` | Deterministic multi-objective scheduler and Laya shadow/assisted advisors |
| `backend/racon/storage/` | SQLAlchemy models, engine/session helpers, database abstraction |
| `backend/racon/workers/` | Worker manager/state machine |
| `backend/racon/hardware*`, `runtime/`, `observability/` | Hardware telemetry, runtime adapters, metrics |
| `backend/racon/admin_ui/` | Self-contained `/admin` dashboard + world map, `/demicdb` UI, `world-geo.json` |
| `backend/racon/api/routes_demicdb.py` | Admin-only catalog and live row CRUD API |
| `backend/racon/api/routes_admin.py` | Admin overview, nodes, world-map data, users, scheduler, events, invites, diagnostics |
| `chat/` | Standalone public web chat service (static UI + FastAPI backend + tests docs) |
| `racon/coordinator/` | Signed worker protocol: registry, invites, task manager, leases, ingress |
| `racon/agent/` | Legacy desktop/provider agent (worker loop, runtime supervisor) |
| `racon/runtime/` | llama.cpp, Ollama, mistral.rs, RPC/distributed runtimes + tool-call parser |
| `racon/models/`, `racon/services/` | Model catalog/download/estimate, EngineService, benchmarks, monitoring |
| `racon/scheduler/` | Legacy/desktop scheduling modules retained for desktop compatibility |
| `racon/storage/`, `racon/ui/`, `racon/desktop.py` | Desktop SQLite storage, PySide6 UI, product shell |
| `protocols/` | Pydantic protocol envelopes, Ed25519 signing/verification, canonical JSON |
| `apps/cli/` | `racon-cli` Node.js/pi agent, TUI, tools, worker, model downloader, startup service |
| `apps/desktop/` | React + Vite desktop UI and Tauri shell |
| `apps/mcp/` | Role-agent MCP server: 12 RACoN specialist sessions, multi-role workflows, ECC skill loading |
| `website/` | Static public website, join/serve pages, nginx config, Cloudflare config |
| `researchmesh/` | Sibling research-workload service (separate FastAPI app, SQLite) |
| `db/` | Published PostgreSQL DDL (`schema-postgres.sql`), DB notes |
| `deploy/linux/`, `packaging/`, `scripts/`, `docker/` | Deployment, packaging, build and utility scripts |
| `tests/` | Python tests (69 test files + conftest) |
| `agent/skills/` | Vendored design/UI agent skills (not RACoN product code) |
| `docs/` | Current guides, historical design/audit records, ADRs |

---

## 4. Runtime Flows

### 4.1 Web Chat request (`chat/`)

1. Browser loads `/chat` (`chat/static/chat.html`, `chat.css`, `chat.js`, no CDN, CSP-safe).
2. `chat/app.py` serves pages and APIs under `/chat/api/*`:
   - `/bootstrap`, `/network`, `/auth/signup`, `/auth/login`, `/auth/logout`,
     `/auth/google/start`, `/auth/google/callback`, `/profile/keys` (GET/POST/DELETE),
     `/memory` (GET/POST/DELETE), `/conversations` (GET/POST/DELETE),
     `/conversations/{id}/messages`, `/messages` (SSE chat).
   - Session cookie; PBKDF2-HMAC-SHA256 passwords; SHA-256 session token hashes.
   - Guest allowance (`RACON_CHAT_FREE_PROMPTS`, default 3) counted server-side.
   - Google OAuth 2.0 Authorization Code + PKCE; verified email links/creates account;
     `google_sub`/`avatar_url` stored, no Google access tokens stored.
3. For a prompt, `chat/engine.py`:
   - checks coordinator `GET /api/v1/network/availability` (1s cache);
   - queues per-node with FIFO slots; streams chosen node via
     `POST /api/v1/network/node-chat`;
   - falls back to local Ollama server model (`RACON_CHAT_SERVER_MODEL`) if no free node or
     the node fails before first token; failures fail open only to the fallback path;
   - streams SSE deltas; stores the conversation/message in `web_chat_*` tables.
4. Before routing, `chat/semantic_cache.py` checks exact normalized prompt and local
   `BAAI/bge-small-en-v1.5` embedding similarity (with guardrails: negation, numbers,
   opposite intents, entity/language/currency swaps, follow-up prompts excluded). Web-grounded
   answers are not long-cached; personalized users bypass shared cache.
5. `chat/web_search.py` optionally calls self-hosted SearXNG (`127.0.0.1:8888`) with
   Auto/On/Off trigger rules, injects bounded citations, stores sources in
   `web_chat_messages.sources` and `web_chat_web_cache`.
6. `chat/memory.py` extracts/validates explicit user memories into `web_chat_user_memory`
   and injects them per `user_id`.
7. Profile API keys live in coordinator `api_keys` (`user_id` FK to `web_chat_users`):
   one active key per user (creation revokes prior; partial unique index), SHA-256 hash at
   rest, inference scope, one active device at a time (`X-RACoN-Device` → coordinator 409
   `key_in_use` during active request/stream).

### 4.2 OpenAI Gateway (`backend/racon/api/app.py` + `network/gateway.py`)

1. `token_auth_middleware` protects `/api/v1/*` and `/v1/*`:
   - admin token → scope `admin`; client token → scope `client` (denied on `/api/v1/admin/*`);
   - `rk_` keys → `/v1` only; verify SHA-256 hash, scope, rate limit, device lock.
2. `gateway.handle_chat()`:
   - optional agentic layer for `racon`/`racon-agent` when `TOGETHER_ENABLED` and available;
   - otherwise `choose_intent(model, messages, tools)`:
     - `racon` / `auto` / listed model → single or task heuristics;
     - `racon-single` / `racon-single:<model>` → one target, optional explicit model;
     - `racon-task` / `racon-task:<model>` → planner DAG, optional explicit model;
     - `racon-agent` → Together agentic layer, fallback to single; tool loops always stay
       on one worker.
   - **Single path**: `_select_targets` ranks workers with that model (warm/load-aware),
     falls back to local runtime, streams SSE OpenAI chunks; errors are explicit.
   - **Task path**: `_handle_task` selects a fast capable task model (unless explicit),
     builds `PlanRequest`, streams `plan`, `task_started`, `task_done`, `task_delta`,
     synthesis and terminal events, with 10s keepalive frames; fallback result emission
     if no synthesis deltas were emitted.

### 4.3 Orchestration DAG (`backend/racon/orchestration/`)

- `schemas.py`: bounded `PlanSpec` / `TaskSpec` (max tasks/instructions/dependencies;
  default task timeout 600s, max 900s; retries 1 max 3; `capacity` injected by coordinator).
- `planner.py`: model-driven JSON plan with bounded timeout/repair/fallback to a single
  honest task; invalid JSON/cycles/unknown deps are repaired or rejected.
- `dag.py`: validation, topological order, ready/blocked computation.
- `capacity.py`, `selector.py`, `local_worker.py`: live worker telemetry, slots, queue depth,
  model warmth, RAM/VRAM/capability hard constraints, weighted score, lease reservation.
- `executor.py`: `LocalDispatcher`, `CoordinatorDispatcher`, `InProcessDispatcher` (signed
  task envelopes, streaming progress, cancellation).
- `timeouts.py`: warm vs cold first-token budgets.
- `service.py`: persisted job lifecycle (`queued → planning → running → synthesizing →
  completed|partial|failed|cancelled`), parallel waves, retries, dependency failures,
  cancellation, synthesis reuse for single task, job event persistence +
  `task_started`/`task_done`/`plan` broker publication, interrupted-job recovery.
- `synthesizer.py`: gap-aware merge; returns explicit missing tasks; no fake completion.
- `model_router.py`: deterministic classification (code/reasoning/chat/tool/creative/info/
  image; quick/moderate/deep), capability inference from names/metadata, filtering/scoring;
  explicit models always honored.

### 4.4 Schedulers (`backend/racon/scheduler/` and `backend/racon/agentic/`)

There are **three distinct scheduling layers** — keep them separate when researching:

1. **Deterministic scheduler** (`scheduler/deterministic.py`, `engine.py`, `advisor.py`,
   `models.py`): multi-objective placement over `WorkerCandidate` with hard constraints
   (availability, saturation, RAM, runtime, sanity) and objectives `LOWEST_LATENCY`,
   `HIGHEST_THROUGHPUT`, `RESOURCE_EFFICIENCY`, `BALANCED`; modes `det`, `laya_shadow`,
   `laya_assisted` with deterministic fallback; decisions persisted to
   `scheduler_decisions`. Exposed at `/api/v1/scheduler/{route,config,preview}` and admin
   diagnostics.
2. **Orchestration placement** (`orchestration/selector.py`, `capacity.py`, `leases.py`):
   chooses real workers per DAG task using heartbeat telemetry, model fit, slots/leases,
   warm-model affinity; lease ledger prevents double-booking across jobs and enforces
   `RACON_MAX_CONCURRENT_TASKS`.
3. **Agentic scheduler** (`backend/racon/agentic/`): optional Together-AI layer for
   network model `racon` / `racon-agent`:
   - `decision.py`: heuristic + small-model chat-vs-task gate;
   - `service.py`: plan with tool calls (`PLANNING_TOOLS`), queue tasks, execute on workers,
     stream progress events, merge outputs with low-token merge call, fallback/degraded
     notices; local-first and decision cache support;
   - `executor.py`, `selection.py`, `merge.py`, `prompts.py`, `schemas.py`, `client.py`;
   - disabled unless `TOGETHER_ENABLED=true` and key configured; otherwise deterministic
     gateway handles everything.
4. `network/intent.py` + `orchestration/model_router.py` provide the deterministic
   request shape/model classifiers shared by gateway paths.

### 4.5 Worker Protocol & Worker Nodes

- Coordinator ingress (`backend/racon/api/routes_worker.py` + `racon/coordinator/`):
  `GET /discover`, `GET /worker/health`, `POST /enroll`, `POST /heartbeat`,
  `POST /tasks/claim`, `POST /tasks/progress`, `POST /tasks/report`.
- Enrollment/result envelopes are Ed25519 signed (`protocols/crypto.py`) and verified;
  invites (`racon/coordinator/invites.py`) or built-in join code; optional auto-approve;
  operator approve/revoke via admin API; temporary worker sessions.
- `TaskManager` (`racon/coordinator/tasks.py`): signed task envelopes, atomic claim,
  expiry, streamed progress sequence validation, result signature verification, late
  terminal-result acknowledgement, signed cancellation messages.
- `NodeRegistry` tracks live trust/heartbeat/telemetry; DB mirrors nodes/capabilities so
  admin data survives restarts.
- `racon-cli worker` (`apps/cli/worker.mjs`) and legacy `racon/agent/worker.py` both
  implement the worker protocol; CLI worker registers a per-user startup service and
  advertises `serving_models` from `worker-config.json`.

### 4.5b CI/CD & production deploy

Private repo `GodfatherTHR/metademic-RACoN`; PR CI is GitHub-hosted
(`python-tests`, `cli-tests`, `validate`), and the `deploy` workflow runs only on `main` on
the self-hosted `racon-prod` Ubuntu runner. `deploy/linux/deploy.sh` backups DB/config,
syncs tracked source into `/opt/racon` while preserving `.env`, `chat/chat.env`, venvs,
downloads/models/backups and other runtime paths, rebuilds changed components, runs
updated `verify.sh`, and rolls back on failure. Details: `docs/CI_CD.md`.

### 4.6 CLI (`apps/cli/`)

`racon-cli` 1.7.0 includes an interactive `setup` menu (use installed model, import local
GGUF, download Model Hub, keep current, skip), `setup --import PATH`, auto-serving
`models import`, interactive `models serve` picker, and the refreshed TUI/console UI.
`ui.mjs` provides styled prompts/panels/menus; `models.mjs` exports
`importLocalGgufModel`; `tui.mjs` renders the upgraded TUI. 41 CLI Node tests cover these
flows. `models serve <id>` / `models serve` changes the serving model in
`worker-config.json` and restarts the installed worker service.


- `racon.mjs`: command parser/entry (`chat`, `ask`, `login`, `logout`, `setup`,
  `models`, `worker`, `service`), model download/serving selection, workspace guard.
- `agent.mjs`: pi agent runtime (`@earendil-works/pi-agent-core` + `pi-ai`) tool loop,
  approvals, transcript events; preserves local tools/workspace restriction.
- `tui.mjs`: full terminal UI (chat/dashboard/models/workers/service views, task panel).
- `tools.mjs`: `list_files`, `read_file`, `search_files`, `write_file`, `edit_file`,
  `run_command` with workspace guard and approval.
- `client.mjs`: credential resolution order: `cli-auth.json` (from `login`), `client.json`,
  `gateway.json`, env tokens; adds `X-RACoN-Device` stable device header; streaming SSE.
- `models.mjs`: catalog fallback, HTTPS downloads with SHA-256 verification, atomic writes,
  Ollama pulls, resume/skip; serving selection in `worker-config.json`.
- `service.mjs`: Windows Startup launcher, Linux systemd user unit (asks linger), macOS
  launch agent (modern launchctl + fallback), Termux wake-lock; `scripts/postinstall.mjs`
  installs service on global npm installs (skippable via `RACON_NO_AUTO_SERVICE=1`).
- `packaging/`: installers, Homebrew formula, CLI install scripts.

### 4.7a Public landing page world map

`website/index.html` includes a live map section immediately after “Runs on your machines.”
It loads geometry from `/admin/world-geo.json` and polls the unauthenticated read-only
endpoint `GET /api/v1/public/world-map` every 4 seconds. The public map renders one
status dot per country (no worker names/labels; hover shows country + counts). Public payload is trimmed
(`worker_label`, `online`, `connected_before`, `trust_state`, `status`, `geo`, `geo_status`)
and excludes local, probe and revoked nodes; admin `/api/v1/admin/world-map` remains
admin-only. See `website/world-map.js`, `website/world-map.css`,
`backend/racon/api/routes_public.py`.

### 4.7 Admin, World Map, DemicDB

- `/admin` (`backend/racon/admin_ui/index.html`) served by coordinator; token login; tabs:
  Overview, Workers, World map, API keys, Live routing, Users, Agentic scheduler,
  Downloads & invites, Diagnostics.
- `/api/v1/admin/world-map` (in `routes_admin.py` + `network/geoip.py`):
  - excludes local/probe nodes; uses public IPs server-side only;
  - cached HTTPS city-level IP geolocation (ipwho.is → ipapi.co → ipinfo.io; private/
    invalid/reserved never sent);
  - response exposes `worker_label` (8-char HMAC-SHA256 pseudonym), status, OS family,
    model/task counts, approximate geo, never raw IP/name/node id;
  - `admin_ui/index.html` renders offline SVG land geometry (`world-geo.json`) with green
    online dots, black offline-seen dots, amber pending, labels/leader lines/pan/zoom.
- **DemicDB** (`/demicdb`, `/admin/demicdb`): token login using same `AUTH_TOKEN`; APIs
  under `/api/v1/admin/demicdb/*` automatically admin-only:
  - `GET /overview`, `GET /catalog` (all schemas/tables/views/columns/PK/FK/indexes/counts/
    sizes + PostgreSQL stats);
  - `GET/POST/PATCH/DELETE /tables/{schema}/{table}/rows` (pagination/sort/filter; insert/
    update/delete); identifiers validated against live catalog; values bound parameters;
    PostgreSQL casts from catalog `format_type`; `ctid` row identity; views read-only;
  - UI: live polling toggle, schema map, table browser, structure tab, row editor drawer,
    delete confirm, filters, search, pagination.

---

## 5. Current Database (PostgreSQL 16, database `racon`, 22 user tables)

| Group | Tables |
|---|---|
| Coordinator / control | `nodes`, `node_capabilities`, `worker_sessions`, `api_keys`, `models`, `inference_tasks`, `task_transitions`, `scheduler_decisions`, `benchmark_runs`, `settings`, `audit_events`, `routing_events`, `orchestration_jobs`, `orchestration_tasks`, `orchestration_events` |
| Web chat | `web_chat_users`, `web_chat_sessions`, `web_chat_conversations`, `web_chat_messages`, `web_chat_semantic_cache`, `web_chat_web_cache`, `web_chat_user_memory` |

Key DB invariants:
- `api_keys.key_hash` is SHA-256 (unique); `user_id` FK to `web_chat_users(id)` with
  `ON DELETE CASCADE`; partial unique index `uq_api_keys_user_active` allows at most one
  active key per user. `api_keys` legacy JSON projection may exist for port-8000 gateway
  compatibility.
- `web_chat_messages.sources` is JSON; chat tables are prefixed `web_chat_` and managed by
  `chat/db.py` migrations; coordinator schema managed by `backend/racon/storage/models.py`
  + `init_db()` and explicit migrations.
- `orchestration_tasks` primary key `(job_id, task_id)`.
- `nodes`/`node_capabilities` mirror live registry; node names/hosts are operator data and
  must not be exposed through public/anonymized endpoints.

---

## 6. Current Auth & Trust Boundaries

| Surface | Auth | Notes |
|---|---|---|
| Static website `/`, `/join`, `/serve` | none | public; no live credentials in pages |
| Web chat `/chat` | session cookie / guest allowance | Google OAuth optional; PBKDF2; HttpOnly session digest |
| Web chat profile `/chat/profile` | signed-in account | profile API keys; one active key, one device |
| OpenAI `/v1/*` | `rk_` inference key (or shared tokens as permitted) | rate limit, `X-RACoN-Device` 409 lock, SSE |
| Coordinator jobs/admin APIs `/api/v1/*` | `AUTH_TOKEN` admin / `RACON_CLIENT_TOKEN` client | `/api/v1/admin/*` admin only; 403 for client token |
| Admin UI `/admin`, DemicDB `/demicdb` | browser login → `AUTH_TOKEN` | token in `sessionStorage`; all data APIs under `/api/v1/admin/*` |
| Worker ingress `/enroll`, `/heartbeat`, `/tasks/*` | signed Ed25519 envelopes + session token; join code/invite for enrollment | public tunnel exposes signed ingress; operator approval/revocation controls trust |
| Worker `/health`, `/discover` | none | public capability/health probes |
| Cloudflare tunnel / deployments | operator host config | credentials only on server; never in repo |

Full details: [`SECURITY.md`](SECURITY.md), [`docs/THREAT_MODEL_PUBLIC.md`](docs/THREAT_MODEL_PUBLIC.md),
[`docs/SECURITY.md`](docs/SECURITY.md).

---

## 7. Local Research Sandbox (No Credentials Needed)

### Python tests (no network, no models, no real tokens)

```bash
python3.12 -m venv .venv
. .venv/bin/activate
pip install -e ".[dev]"
pytest -q
```

`tests/conftest.py` sets deterministic `AUTH_TOKEN=racon-local-dev-token`,
`RACON_DEV_MODE=true`, and temp DB/data/model/log paths; default `addopts` excludes
`live_laya`, `live_runtime`, `live_gpu` markers. Focused verified subsets from this tree:

```bash
pytest tests/test_orchestration.py tests/test_network_gateway.py \
  tests/test_task_dag_streaming.py tests/test_world_map.py tests/test_demicdb.py \
  tests/test_netdefaults.py tests/test_client_config.py tests/test_model_matching.py \
  tests/test_model_catalog.py tests/test_desktop_shell.py tests/test_local_worker.py \
  tests/test_hardware.py -q
# 109 passed on 2026-12-16
```

Note: `tests/test_coordinator_and_agent.py` expects no reachable local Ollama/llama runtime;
on a developer machine with Ollama running, it can start a real local generation. Stop
Ollama or skip that test if you only want unit-level research.

### CLI tests

```bash
cd apps/cli
npm install --ignore-scripts
npm test          # 43 tests (Node.js 22.19+)
```

### Run a local API without production credentials

```bash
cp .env.example .env
# choose local-only values; for example AUTH_TOKEN=local-dev-token,
# RACON_CLIENT_TOKEN=local-client-token, RACON_DEV_MODE=true
# (or run tests, which inject their own token)
python -m backend.racon.api     # or docker compose up --build
```

Never copy production `.env`, `chat.env`, `client.json`, `gateway.json`, or cloudflared
credentials into a research branch or zip.

### Web chat in a sandbox

`chat/` is a standalone FastAPI app with its own `.venv`/requirements and a PostgreSQL
connection. For UI/code research you can run it against a local Postgres and placeholder
`chat.env` values (`chat/chat.env.example`); Google login requires your own OAuth client
or simply leave the client ID/secret unset to keep email/password login only. Static CSS/JS
can be reasoned about without running it.

---

## 8. Invariants and Engineering Rules

1. **No fabricated measurements or answers.** Unmeasurable hardware/tokens are `None`/unreported;
   failed tasks/jobs carry explicit reasons; no simulated inference in production paths.
2. **Planner proposes, validators decide.** Plans are bounded and validated; cycles/unknown
   deps repaired or rejected; deterministic fallback when planning fails.
3. **Explicit model requests are honored**; tool loops stay on one worker; `racon-task` never
   decomposes tool calls.
4. **One active API key per web user; one active device per key at a time.** Device lock is
   released when request/stream ends; late cancelled task reports are acknowledged idempotently.
5. **Never expose credentials** in repo, zip, logs, frontend, or API responses. Never commit
   `.env`, `chat.env`, tunnel JSON/certs, DB dumps, API key plaintext.
6. **Admin-only boundary:** `/api/v1/admin/*` (including DemicDB and world-map data) requires
   the admin token; client token must receive 403; inference keys are scoped to `/v1`.
7. **Dynamic SQL safety:** DemicDB validates identifiers through live catalog and binds
   values; no raw user-supplied identifiers; types cast from catalog metadata.
8. **Worker trust:** results must be signed by assigned node; task envelope expiry/claim
   atomicity; revocations reject further claims; cancellation is signed and delivered.
9. **Web chat privacy:** Google access tokens never stored; users only access own chats/
   memory/keys; personalized users bypass shared semantic cache; web-grounded answers not
   long-cached.
10. **Frontend CSP:** chat/website static pages have no inline script/style/CDN dependencies;
    admin and DemicDB are standalone inline assets served by coordinator.

---

## 9. Where to Research / Extend

| Research direction | Start here |
|---|---|
| Gateway routing & model selection | `backend/racon/network/gateway.py`, `intent.py`, `orchestration/model_router.py`, `tests/test_network_gateway.py` |
| DAG planning/execution reliability | `backend/racon/orchestration/{service,planner,dag,executor,synthesizer}.py`, `tests/test_orchestration.py`, `tests/test_task_dag_streaming.py` |
| Capacity/leases/warm affinity | `backend/racon/orchestration/{capacity,selector,local_worker,timeouts}.py`, `racon/coordinator/leases.py`, `tests/test_capacity*.py`, `test_leases.py`, `test_warm_*.py` |
| Agentic Together scheduler | `backend/racon/agentic/*`, `tests/test_agentic.py`, `tests/test_decision_cache.py` |
| Deterministic scheduler/Laya | `backend/racon/scheduler/*`, `racon/scheduler/*`, `tests/test_deterministic_scheduler.py`, `test_laya_adapter.py` |
| Worker protocol & security | `racon/coordinator/{registry,tasks,invites}.py`, `backend/racon/api/routes_worker.py`, `protocols/`, `tests/test_protocols.py`, `test_abuse_and_hardening.py` |
| Web chat retrieval/cache/memory | `chat/{app,engine,semantic_cache,web_search,memory}.py`, `tests/test_chat_*.py` |
| Auth & API keys | `backend/racon/security/`, `backend/racon/network/api_keys.py`, `backend/racon/api/routes_keys.py`, `chat/apikeys.py`, `tests/test_token_scopes.py`, `test_api_keys.py` |
| Admin world map/geolocation | `backend/racon/network/geoip.py`, `routes_admin.py`, `backend/racon/admin_ui/index.html`, `tests/test_world_map.py` |
| DemicDB schema/CRUD safety | `backend/racon/api/routes_demicdb.py`, `backend/racon/admin_ui/demicdb.html`, `tests/test_demicdb.py` |
| CLI agent/models/startup | `apps/cli/{racon,agent,client,models,worker,service}.mjs`, `apps/cli/*.test.mjs` |
| Deployment/Cloudflare | `docker-compose.yml`, `docker-compose.linux.yml`, `docker/`, `website/nginx.conf`, `website/cloudflared/config.yml`, `deploy/linux/`, `docs/SERVER_DEPLOYMENT.md`, `docs/OPERATIONS.md` |
| Desktop app/runtime | `apps/desktop/`, `racon/desktop.py`, `racon/runtime/*`, `racon/services/engine_service.py` |

---

## 10. Known Caveats / Historical Material

- `docs/adr/ADR-*`, audits, benchmark measurements, and old build/roadmap docs are kept as
  **historical records**; current architecture wins where they differ.
- `docs/SUPABASE_SCHEMA.md` and `docs/supabase_schema.json` describe an optional read-only
  Supabase registry snapshot; production self-hosted research uses PostgreSQL 16 with the
  22 tables listed above.
- Cluster layer-RPC (`backend/racon/distributed/`, `racon/cluster/`) is opt-in
  (`RACON_CLUSTER_ENABLED=false` default) and experimentally slower on slow links.
- `agent/skills/**` is vendored design-tooling skill material, not RACoN runtime code.
- Browser-node ONNX vendor assets (`website/serve/vendor/`, ~71 MB wasm) are intentionally
  gitignored as large binaries; small `serve.js`/`worker.js` are in the repo. The deployed
  site carries the vendor bundle; see `docs/WEBSITE_CLOUDFLARE.md`.
- Public production endpoints exist on the server, but this snapshot contains no tokens;
  do not attempt to use live credentials from anywhere else.

---

## 11. Quick Glossary

- **Coordinator**: unified FastAPI app in `backend/racon/api/app.py` (API + worker ingress +
  admin/DemicDB + gateway routes).
- **Worker**: enrolled machine running `racon-cli worker` or desktop/provider agent; signs
  results and advertises models/slots.
- **Gateway**: `/v1` OpenAI-compatible surface selecting agentic/single/DAG paths.
- **Agentic layer**: optional Together-AI router/planner/merge layer (`racon-agent` / `racon`).
- **Orchestration job**: persisted DAG job (`orchestration_jobs/tasks/events`).
- **Scheduler**: deterministic multi-objective placement module (`backend/racon/scheduler`).
- **Concierge/Web chat**: standalone `chat/` FastAPI service + public static UI.
- **DemicDB**: admin-only live PostgreSQL catalog/CRUD console at `/demicdb`.
- **World map**: anonymized IP-geolocated worker status map in `/admin`.
