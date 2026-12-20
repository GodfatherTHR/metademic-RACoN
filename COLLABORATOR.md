# RACoN Research Collaboration Guide

Welcome! This repository snapshot is prepared for research collaboration on RACoN.

## Important: You do not need any credentials

**No production credentials are included in this repository or in the research snapshot,
and you do not need any to research RACoN.** Specifically:

- No live `AUTH_TOKEN` / `RACON_CLIENT_TOKEN`
- No Google OAuth client ID/secret
- No `chat.env`, `.env`, `client.json`, `gateway.json`, or `rk_…` inference keys
- No PostgreSQL passwords or production database dumps
- No Cloudflare tunnel credential JSON/cert
- No Hugging Face, Together AI, or other provider API keys
- No GGUF model binaries or prebuilt Docker images

The live server at `https://racon.metademic.org` is a separate runtime. You can read,
reason about, test, and run the full codebase locally with synthetic/dev-only values and
the test suite without touching the live deployment or holding any real token.

## Read this first (in order)

0. [`TEAMMATE-AGENT.md`](TEAMMATE-AGENT.md) — **CI/CD, branch, PR, and automatic production
   deploy workflow for teammate AI agents**; read this before opening a PR.
1. [`AGENTS.md`](AGENTS.md) — complete system map for your agent: topology, flows, module
   ownership, database schema, auth boundaries, research entry points, invariants.
2. [`ARCHITECTURE.md`](ARCHITECTURE.md) — architecture and failure behavior.
3. [`README.md`](README.md) — current product overview and quick start.
4. [`SECURITY.md`](SECURITY.md) — auth model and secret-handling rules.
5. `docs/` — current guides:
   - [`docs/API_SPECIFICATION.md`](docs/API_SPECIFICATION.md)
   - [`docs/WEB_CHAT.md`](docs/WEB_CHAT.md)
   - [`docs/ADMIN_DEMICDB_WORLDMAP.md`](docs/ADMIN_DEMICDB_WORLDMAP.md)
   - [`docs/SCHEDULER.md`](docs/SCHEDULER.md)
   - [`docs/AGENTIC_SCHEDULER.md`](docs/AGENTIC_SCHEDULER.md)
   - [`docs/TASK_EXECUTION_PROTOCOL.md`](docs/TASK_EXECUTION_PROTOCOL.md)
   - [`docs/WORKER_PROTOCOL.md`](docs/WORKER_PROTOCOL.md)
   - [`docs/OPERATIONS.md`](docs/OPERATIONS.md)
   - [`docs/TESTING.md`](docs/TESTING.md)
   - [`docs/CLI.md`](docs/CLI.md)

## Local research setup (no secrets required)

### 1. Python tests

```bash
python3.12 -m venv .venv
. .venv/bin/activate
pip install -e ".[dev]"
pytest -q
```

Tests use `tests/conftest.py`, which injects the deterministic test token
`racon-local-dev-token`, `RACON_DEV_MODE=true`, and isolated temp paths. Live-model/GPU/
Laya tests are opt-in markers excluded by default.

Focused core suites verified on the snapshot date:

```bash
pytest tests/test_orchestration.py tests/test_network_gateway.py \
  tests/test_task_dag_streaming.py tests/test_world_map.py tests/test_demicdb.py -q
```

### 2. CLI tests

```bash
cd apps/cli
npm install --ignore-scripts
npm test
```

Requires Node.js 22.19+; tests use a local HTTP fixture, no real RACoN key.

### 3. Running a local sandbox

- Copy `.env.example` to `.env` and use **local-only placeholder values** (for example
  `AUTH_TOKEN=local-dev-token`, `RACON_CLIENT_TOKEN=local-client-token`,
  `RACON_DEV_MODE=true`). For Docker Compose, choose local disposable passwords for
  PostgreSQL; never reuse production values.
- Start the unified backend with `python -m backend.racon.api` or
  `docker compose -f docker-compose.yml -f docker-compose.linux.yml up --build`.
- For the web chat sandbox, use PostgreSQL and a local `chat/chat.env` copied from
  `chat/chat.env.example` with placeholder values; leave Google OAuth unset to use
  email/password locally.
- For the browser-node page (`/serve`), the ~71 MB ONNX runtime files under
  `website/serve/vendor/` are gitignored as large binaries. Small `serve.js`/`worker.js`
  are tracked; vendor assets are present on the deployed website or can be supplied from a
  release build.

## What is included in the research snapshot zip

- Full tracked source: web chat, coordinator/backend, network gateway, orchestration DAG,
  agentic scheduler, deterministic scheduler, worker protocol, CLI, desktop app, website,
  protocols, tests, deploy/scripts, current documentation and historical design records.
- `.env.example` and `chat/chat.env.example` with placeholders only.
- A `SNAPSHOT.txt` with commit hash, date, and exclusion rules.

Excluded: `.git`, `node_modules`, virtualenvs, caches, `.pytest_cache`, local databases,
`.env`/`chat.env`/`client.json`/`gateway.json`, tunnel credentials, API keys, model files,
build artifacts, and large browser-node vendor wasm binaries.

## Research ideas / starting points

- Combine deterministic model routing + DAG planner for heterogeneous CPU/GPU workers.
- Compare orchestration selector vs deterministic scheduler vs agentic scheduler under
  synthetic worker telemetry.
- Extend task scheduling with cost/latency/energy objectives and evaluate against the
  reservation ledger.
- Explore semantic-cache thresholding/guardrails or per-user memory privacy trade-offs.
- Analyze worker trust, cryptographic task envelopes, cancellation, and lease correctness.
- Study the CLI agent's tool-approval/workspace-guard model and local model-serving policy.
- Evaluate the admin world-map privacy design (HMAC labels + approximate geolocation) and
  DemicDB's catalog-validated CRUD safety.

## Working together

- Prefer additive experiments behind tests or new modules over changing production defaults.
- Keep credentials out of every branch, issue, document, and zip. If you ever find a
  secret-like value, do not copy it into shared material; report it privately using the
  process in [`SECURITY.md`](SECURITY.md).
- Cite the module/file and test you used when sharing findings so results are reproducible.
- The GitHub repository is the canonical source:
  https://github.com/GodfatherTHR/metademic-RACoN
