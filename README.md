# RACoN — Resource-Aware Collaborative Network

**Self-hosted distributed AI inference + web chat + agent CLI + live operator console**

- **Website / public chat:** https://racon.metademic.org
- **Source:** https://github.com/GodfatherTHR/metademic-RACoN
- **Current application version:** 1.5.3
- **Current CLI version:** 1.7.3 (Node.js 22.19+)
- **Snapshot date:** 2026-12-16
- **License:** Apache-2.0

> **Research collaborators:** start with [`AGENTS.md`](AGENTS.md) (full system map for your
> agent) and [`COLLABORATOR.md`](COLLABORATOR.md). **No credentials are included in this
> repository and none are required for reading, testing, or local research.** All live
> tokens, OAuth secrets, database passwords, tunnel credentials and API keys are excluded.

---

## 1. What RACoN Does

RACoN connects independent machines into a private AI network:

- **Public web chat** (`chat/`): email/Google sign-in, guest allowance, streaming answers,
  semantic response cache, self-hosted SearXNG web search, per-user persistent memory,
  profile-managed `racon-cli` API keys, stop-generation, source citations.
- **OpenAI-compatible gateway** (`/v1/chat/completions`, `/v1/models`): `rk_…` inference
  keys with SHA-256 storage, rate limits, one active key per user, one active device at a
  time, deterministic model routing, single-worker and DAG task paths.
- **Unified coordinator** (`backend/racon/api/app.py`, Docker `racn-coordinator` on port
  8765): worker ingress, jobs API, admin API, admin/DemicDB UIs and public gateway in one
  FastAPI process, backed by PostgreSQL 16 (`racn-postgres`).
- **Worker network** (`racon-cli worker` / legacy provider agent): Ed25519-signed
  enrollment, heartbeats, atomic task claims, streamed progress, signed results,
  cancellation, lease ledger and operator approval/revocation.
- **Orchestration DAG** (`backend/racon/orchestration/`): bounded planner → validated task
  DAG → capacity/warm-aware worker selection → parallel execution with retries → synthesis;
  live `plan`/`task_started`/`task_done` events and keepalives.
- **Schedulers**:
  - deterministic multi-objective scheduler (latency/throughput/efficiency/balanced) with
    optional Laya shadow/assisted advisories and deterministic fallback;
  - orchestration selector + lease/capacity ledger for real worker placement;
  - optional Together-AI agentic scheduler (`racon` / `racon-agent`) for small-model
    chat-vs-task decisions, tool-call planning, distributed task execution and merge.
- **`racon-cli`** (`apps/cli/`): pi-agent-powered terminal coding agent, refreshed TUI,
  local tools with approvals/workspace guard, interactive setup menu with local GGUF
  import/download/model picker (`racon-cli models serve`), `racon-cli login` API-key paste,
  per-user startup worker service (Windows/Linux/macOS/Termux), Homebrew/npm/installer
  packaging.
- **Role agents MCP** (`apps/mcp/`): Model Context Protocol server with 12 RACoN specialist
  roles as persistent sessions, multi-role workflows (`software_design`, `code_review`,
  `release_readiness`, `research_brief`, `feature_delivery`), and optional ECC skill and
  agent loading. See [`apps/mcp/README.md`](apps/mcp/README.md).
- **Operator admin** (`/admin`): node inventory, world geometry map with IP-geolocated
  pins and HMAC-encrypted worker labels, API keys, routing log, users, scheduler/jobs,
  downloads/invites, diagnostics.
- **DemicDB** (`/demicdb`): admin-token-gated live PostgreSQL schema explorer and row CRUD
  console with overview, schema map, table browser, structure view and row editor.
- **Website** (`website/`): public/join/serve pages, CLI installers/downloads, Cloudflare
  Tunnel ingress configuration.
- **CI/CD & private repo** (`.github/workflows/`, `deploy/linux/deploy.sh`, `docs/CI_CD.md`):
  PR-gated GitHub-hosted CI (Python/CLI/config) and a self-hosted production runner that
  syncs `main` into `/opt/racon` with backup, selective rebuild/restart, verification and rollback.

For exact flows, module ownership, database tables and invariants, read
[`AGENTS.md`](AGENTS.md) and [`ARCHITECTURE.md`](ARCHITECTURE.md).

---

## 2. Current Topology

```
Public internet → racon.metademic.org → Cloudflare Tunnel (cloudflared)
  ├─ /admin, /demicdb, /api/*, /v1/*, worker ingress → racn-coordinator (FastAPI :8765)
  ├─ / → racon-site (nginx :80) → /chat proxy → racon-chat.service (host :172.17.0.1:8080)
  └─ coordinator → racn-postgres (Postgres 16), racn-llama, racn-model-registry
```

Docker Compose services (`docker-compose.yml` + `docker-compose.linux.yml`):
`racn-postgres`, `racn-coordinator`, `racn-webapp` (legacy desktop web shell, optional),
`racn-model-registry`, `racn-llama`, `racon-site` (Linux overlay).

Host/Linux services: `racon-chat.service` (web chat), `cloudflared.service` (public tunnel),
optional self-hosted SearXNG at `127.0.0.1:8888`, and the Linux deployment kit’s
`racon-stack.service` / `racon-watchdog.timer`.

For current public path rules see [`docs/WEBSITE_CLOUDFLARE.md`](docs/WEBSITE_CLOUDFLARE.md).

---

## 3. Quick Start

### 3.1 Local research/tests (no credentials)

```bash
python3.12 -m venv .venv
. .venv/bin/activate
pip install -e ".[dev]"
pytest -q
```

`tests/conftest.py` injects deterministic test credentials and isolated temp paths.
Focused suites verified in this snapshot:

```bash
pytest tests/test_orchestration.py tests/test_network_gateway.py \
  tests/test_task_dag_streaming.py tests/test_world_map.py tests/test_demicdb.py -q
```

CLI tests (Node.js 22.19+):

```bash
cd apps/cli && npm install --ignore-scripts && npm test   # 43 tests
```

### 3.2 Local sandbox configuration

```bash
cp .env.example .env
# Use disposable local values, e.g. AUTH_TOKEN=local-dev-token,
# RACON_CLIENT_TOKEN=local-client-token, RACON_DEV_MODE=true.
docker compose -f docker-compose.yml -f docker-compose.linux.yml up --build
```

Never reuse production credentials. For web chat copy `chat/chat.env.example` to a local
`chat.env` (mode 600) with placeholder values; leave Google OAuth unset to keep
email/password login only.

### 3.3 CLI quick usage

```bash
curl -fsSLO https://racon.metademic.org/downloads/install-cli.sh && bash install-cli.sh
# or npm install -g @metademic/racon

racon-cli login          # paste API key from Chat → Profile → API keys
racon-cli setup          # select/download serving model + install startup worker
racon-cli                # interactive pi agent TUI
# inside TUI: /task Compare CPU and GPU inference
racon-cli ask --model racon-task "Compare CPU and GPU inference"
racon-cli service status
```

Full CLI guide: [`docs/CLI.md`](docs/CLI.md).

### 3.4 Desktop app — RACoN Desktop 2.0 (Tauri 2)

- Self-contained Tauri 2 app in `apps/desktop`: Chat, Models, Worker/service, Voice, Activity,
  Settings — backed by the bundled Node runtime and RACoN CLI core (no system Node/Python needed).
- Linux bundles (built): `apps/desktop/src-tauri/target/release/bundle/deb/RACoN_2.0.0_amd64.deb`
  and `.../bundle/appimage/RACoN_2.0.0_amd64.AppImage`.
- Windows: copy the `windows-build/` folder to a Windows x64 PC and follow
  [`windows-build/README.md`](windows-build/README.md) (AI-agent brief:
  [`windows-build/AGENT-HANDOFF.md`](windows-build/AGENT-HANDOFF.md)).
- macOS: copy the `macos-build/` folder to a Mac and follow
  [`macos-build/README.md`](macos-build/README.md) — or hand it to an AI agent with
  [`macos-build/AGENT-HANDOFF.md`](macos-build/AGENT-HANDOFF.md) — to build the `.app`/`.dmg`.
- Build details: [`docs/BUILD_WINDOWS.md`](docs/BUILD_WINDOWS.md),
  [`docs/BUILD_MACOS.md`](docs/BUILD_MACOS.md).

---

## 4. Current Operator Surfaces

| Surface | Purpose |
|---|---|
| `/admin` | Overview, workers, world map, API keys, live routing, users, scheduler, downloads/invites, diagnostics |
| `/demicdb` (also `/admin/demicdb`) | Live PostgreSQL catalog/overview + row insert/edit/delete, structure, schema map |
| `/chat` | Public web chat |
| `/chat/profile` | Account profile, API keys, CLI instructions |
| `/v1/*` | OpenAI-compatible gateway |
| `/api/v1/jobs` | Orchestration DAG jobs/list/detail/stream/cancel |
| `/api/v1/network/*` | Web chat → coordinator node availability / node streaming bridge |
| `/enroll`, `/heartbeat`, `/tasks/*` | Signed worker ingress |

Auth boundaries are described in [`SECURITY.md`](SECURITY.md) and
[`docs/API_SPECIFICATION.md`](docs/API_SPECIFICATION.md). `AUTH_TOKEN` is the admin token;
`RACON_CLIENT_TOKEN` is limited-scope; `rk_…` keys are inference-only on `/v1`.

---

## 5. Current Documentation Map

**Start here (current):**

- [`TEAMMATE-AGENT.md`](TEAMMATE-AGENT.md) — CI/CD, branch/PR workflow, and production deploy guide for teammate AI agents
- [`AGENTS.md`](AGENTS.md) — agent-oriented whole-system map and research entry points
- [`COLLABORATOR.md`](COLLABORATOR.md) — colleague onboarding, no-credentials notice
- [`ARCHITECTURE.md`](ARCHITECTURE.md) — current architecture and data flow
- [`SECURITY.md`](SECURITY.md) — current auth/secret policy
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — detailed component/data-flow reference
- [`docs/WEB_CHAT.md`](docs/WEB_CHAT.md) — web chat backend, auth, cache, search, memory, keys
- [`docs/ADMIN_DEMICDB_WORLDMAP.md`](docs/ADMIN_DEMICDB_WORLDMAP.md) — admin, world map, DemicDB
- [`docs/API_SPECIFICATION.md`](docs/API_SPECIFICATION.md) — current routes and schemas
- [`docs/SCHEDULER.md`](docs/SCHEDULER.md) — deterministic scheduler + placement layers
- [`docs/AGENTIC_SCHEDULER.md`](docs/AGENTIC_SCHEDULER.md) — agentic layer, Together gate, tools/merge
- [`docs/TASK_EXECUTION_PROTOCOL.md`](docs/TASK_EXECUTION_PROTOCOL.md) — DAG job lifecycle and events
- [`docs/WORKER_PROTOCOL.md`](docs/WORKER_PROTOCOL.md) — worker enrollment/heartbeat/tasks/results
- [`docs/RACON_NETWORK.md`](docs/RACON_NETWORK.md) — public gateway, intent routing, API keys
- [`docs/CAPACITY_AND_RUNTIME.md`](docs/CAPACITY_AND_RUNTIME.md) — capacity/leases/timeouts/runtime
- [`docs/CLI.md`](docs/CLI.md) — `racon-cli` install/login/setup/models/worker/service
- [`docs/TESTING.md`](docs/TESTING.md) — tests, markers, verified commands
- [`docs/OPERATIONS.md`](docs/OPERATIONS.md) / [`docs/SERVER_DEPLOYMENT.md`](docs/SERVER_DEPLOYMENT.md) / [`docs/LINUX_SERVER.md`](docs/LINUX_SERVER.md) — deployment/operations
- [`docs/WEBSITE_CLOUDFLARE.md`](docs/WEBSITE_CLOUDFLARE.md) — website + Cloudflare ingress
- [`docs/SECURITY.md`](docs/SECURITY.md) / [`docs/THREAT_MODEL_PUBLIC.md`](docs/THREAT_MODEL_PUBLIC.md) — security details
- [`docs/STATUS.md`](docs/STATUS.md) — current verified status
- Component READMEs: [`chat/README.md`](chat/README.md), [`apps/cli/README.md`](apps/cli/README.md),
  [`db/README.md`](db/README.md), [`deploy/linux/README.md`](deploy/linux/README.md),
  [`researchmesh/README.md`](researchmesh/README.md)

**Historical/reference records (kept for provenance, may describe older architecture):**
`docs/adr/ADR-*`, `docs/PHASE1_AUDIT.md`, `docs/PRODUCTION_READINESS_AUDIT.md`,
`docs/MVP*`, `docs/DEVELOPMENT_ROADMAP.md`, `docs/IMPLEMENTATION_PLAN.md`,
`docs/BUILD_PLAN.md`, `docs/DARKBLOOM_MAC_VS_WINDOWS_ANALYSIS.md`, `docs/LATENCY.md`,
`docs/RPC_LINK_MEASUREMENTS.md`, `docs/measurements/*`, `docs/SUPABASE_SCHEMA.md`,
`CHANGELOG.md` older entries, and `HANDOFF.kit.md`/`session.md` historical sections.
`agent/skills/**` is vendored design-tooling skill material, not RACoN runtime code.

---

## 6. Principles

1. **No fabricated measurements or completions** — unmeasurable values stay unmeasured;
   failed tasks/jobs explain what failed; no simulated inference in production paths.
2. **Deterministic safety boundaries** — planners/LLM advisers propose; bounded schemas,
   validators, leases, budgets and deterministic fallbacks decide.
3. **Local-first, self-hosted** — loopback/private services, tunnel ingress only where
   intended, no required third-party SaaS/API keys for core operation (Together AI,
   Supabase, Google OAuth, Hugging Face tokens are optional for specific features).
4. **Credentials never ship** — secrets live only in server-side environment files;
   snapshots/tests use placeholders and deterministic test tokens.
5. **Explicit failure over silent fallback** — when no worker/model/runtime is available,
   APIs return structured errors or honest partial results.

See [`LICENSE`](LICENSE) (Apache-2.0) and [`SECURITY.md`](SECURITY.md).
