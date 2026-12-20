# RACoN Documentation Index

**Snapshot:** 2026-12-16 — app 1.5.3 / CLI 1.7.3

## Start Here (Current)

| Doc | What it covers |
|---|---|
| [`../AGENTS.md`](../AGENTS.md) | Whole-system map for research agents: topology, flows, modules, DB, auth, invariants, research entry points |
| [`../COLLABORATOR.md`](../COLLABORATOR.md) | Research collaboration onboarding; no-credentials notice; local sandbox |
| [`../README.md`](../README.md) | Product overview, quick start, current surfaces/docs index |
| [`../ARCHITECTURE.md`](../ARCHITECTURE.md) | Current architecture, data flows, storage, trust boundaries, failure behavior |
| [`../SECURITY.md`](../SECURITY.md) | Current auth model, secret handling, operator checklist |
| [`../HANDOFF.kit.md`](../HANDOFF.kit.md) | Current deployment state & operations handoff |
| [`../session.md`](../session.md) | Current session continuity snapshot |

## Current Component & Operations Guides

- [WEB_CHAT.md](WEB_CHAT.md) — web chat service, auth/Google, cache, SearXNG, memory, profile API keys
- [ADMIN_DEMICDB_WORLDMAP.md](ADMIN_DEMICDB_WORLDMAP.md) — `/admin`, worker world map, `/demicdb` CRUD
- [API_SPECIFICATION.md](API_SPECIFICATION.md) — all current HTTP surfaces and auth
- [ARCHITECTURE.md](ARCHITECTURE.md) — detailed current component/data-flow reference
- [RACON_NETWORK.md](RACON_NETWORK.md) — public gateway, intent/model routing, API keys
- [TASK_EXECUTION_PROTOCOL.md](TASK_EXECUTION_PROTOCOL.md) — DAG job lifecycle, events, synthesis
- [WORKER_PROTOCOL.md](WORKER_PROTOCOL.md) — signed enrollment/heartbeat/claim/progress/report
- [SCHEDULER.md](SCHEDULER.md) — deterministic scheduler, placement layers, objectives
- [AGENTIC_SCHEDULER.md](AGENTIC_SCHEDULER.md) — optional Together agentic layer, decision/tools/merge
- [CAPACITY_AND_RUNTIME.md](CAPACITY_AND_RUNTIME.md) — slots, leases, timeouts, runtime selection
- [RUNTIME_CONFIGURATION.md](RUNTIME_CONFIGURATION.md) — llama.cpp/Ollama/mistral.rs/env configuration
- [MODEL_REGISTRY.md](MODEL_REGISTRY.md) — model catalog/download/verify/serving selection
- [HUGGINGFACE_MODELS.md](HUGGINGFACE_MODELS.md) — verified HF downloads and token handling
- [CLI.md](CLI.md) — `racon-cli` install/login/setup/models/worker/service
- [TESTING.md](TESTING.md) — test suites, markers, commands, environment caveats
- [OPERATIONS.md](OPERATIONS.md) — runbook for coordinator/chat/database/tunnel/backups
- [SERVER_DEPLOYMENT.md](SERVER_DEPLOYMENT.md) — server deployment (containers, config, workers)
- [LINUX_SERVER.md](LINUX_SERVER.md) — Linux server deployment and autostart
- [WEBSITE_CLOUDFLARE.md](WEBSITE_CLOUDFLARE.md) — website pages, downloads, Cloudflare ingress
- [SECURITY.md](SECURITY.md) — platform security architecture and guidelines
- [THREAT_MODEL_PUBLIC.md](THREAT_MODEL_PUBLIC.md) — public ingress threat model
- [STATUS.md](STATUS.md) — current verified status and notable caveats
- [DEVELOPMENT_STATUS.md](DEVELOPMENT_STATUS.md) — current development summary
- [ZERO_CONFIG.md](ZERO_CONFIG.md) — public coordinator defaults, join/discovery, worker setup
- [TAILSCALE_DOCKER.md](TAILSCALE_DOCKER.md) — private mesh/Tailscale + Docker deployment notes
- [WINDOWS_AUTOSTART.md](WINDOWS_AUTOSTART.md) — Windows autostart and worker service notes
- [BUILD_LINUX.md](BUILD_LINUX.md), [BUILD_WINDOWS.md](BUILD_WINDOWS.md) — build/package guides
- [CLUSTER_API.md](CLUSTER_API.md), [CLUSTER_LAYER_SCHEDULING.md](CLUSTER_LAYER_SCHEDULING.md),
  [DISTRIBUTED_MODEL_EXECUTION.md](DISTRIBUTED_MODEL_EXECUTION.md),
  [DISTRIBUTED_RUNTIME.md](DISTRIBUTED_RUNTIME.md), [DISTRIBUTED_BRIDGE.md](DISTRIBUTED_BRIDGE.md),
  [RPC_LINK_MEASUREMENTS.md](RPC_LINK_MEASUREMENTS.md) — optional opt-in layer-RPC cluster
- [LAYA_INTEGRATION.md](LAYA_INTEGRATION.md) — optional Laya advisory scheduler
- [RESEARCHMESH.md](RESEARCHMESH.md) — sibling research-workload service

## Historical / Reference (superseded by current docs above where they differ)

These are retained for provenance and research history; each has a current-status banner:

- `adr/ADR-005` … `adr/ADR-015` — historical architectural decisions
- `PHASE1_AUDIT.md`, `PRODUCTION_READINESS_AUDIT.md`, `MVP.md`, `MVP_ACCEPTANCE.md`,
  `DEVELOPMENT_ROADMAP.md`, `IMPLEMENTATION_PLAN.md`, `BUILD_PLAN.md`
- `DARKBLOOM_MAC_VS_WINDOWS_ANALYSIS.md`, `LATENCY.md`,
  `measurements/TAILSCALE_FUNNEL_BENCHMARKS.md`
- `SUPABASE_SCHEMA.md` / `supabase_schema.json` — optional read-only Supabase snapshot
- `../CHANGELOG.md` — current release notes on top + historical entries below
- `../agent/skills/**` — vendored design-tooling agent skills (not RACoN runtime docs)

## Snapshots / Credentials

No credentials are included in the repository or research snapshot. Tests use deterministic
local test tokens and isolated temp paths (`tests/conftest.py`). See
[`../COLLABORATOR.md`](../COLLABORATOR.md) and [`../SECURITY.md`](../SECURITY.md).
- [CI_CD.md](CI_CD.md) — private repo, PR CI, self-hosted deploy runner, backup/rollback
