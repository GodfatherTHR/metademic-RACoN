---
name: racon-testing
description: RACoN pytest and CLI test commands, isolation rules, live markers, and reporting.
metadata:
  origin: racon-mcp
---

# RACoN testing skill

## Python

From the repo root:

```bash
python3.12 -m venv .venv && . .venv/bin/activate
pip install -e ".[dev]"
pytest -q
```

`tests/conftest.py` injects a deterministic local token, `RACON_DEV_MODE=true`, and temp
SQLite/data/model paths. Tests must not depend on a developer `.env` or production
credentials. Live tests are opt-in: `live_laya`, `live_runtime`, `live_gpu`.

Core suites:

```bash
pytest tests/test_orchestration.py tests/test_network_gateway.py \
  tests/test_task_dag_streaming.py tests/test_world_map.py tests/test_demicdb.py \
  tests/test_netdefaults.py tests/test_client_config.py tests/test_model_matching.py \
  tests/test_model_catalog.py tests/test_desktop_shell.py tests/test_local_worker.py \
  tests/test_hardware.py -q
```

Useful groups: orchestration/capacity/leases (`test_orchestration.py`,
`test_task_dag_streaming.py`, `test_task_cancellation.py`, `test_capacity*.py`,
`test_warm_*.py`, `test_leases.py`); gateway/auth (`test_network_gateway.py`,
`test_model_router.py`, `test_openai_compat.py`, `test_token_scopes.py`,
`test_api_keys.py`); workers (`test_protocols.py`, `test_coordinator_and_agent.py`,
`test_remote_single_worker.py`, `test_abuse_and_hardening.py`); chat
(`test_chat_*.py`, `test_voice_bridge.py`); storage/models (`test_storage.py`,
`test_migrations.py`, `test_model_manager.py`, `test_runtime_adapters.py`,
`test_engine_service.py`).

`test_coordinator_and_agent.py` expects no reachable local Ollama/llama runtime.

## CLI

```bash
cd apps/cli
npm install --ignore-scripts
npm test
```

Node built-in test runner, local HTTP fixture, temp dirs, synthetic keys. Node 22.19+.

## Writing tests

- Reproduce the bug or define the contract first; assert the invariant.
- Prefer fakes, local fixtures, and temp DBs over live workers or models.
- Cover failure paths: timeout, cancel, retry exclusion, duplicate/late report, bad plan,
  cycle, missing model, no free worker, cache conflict, per-user isolation, path escape.
- For concurrency tests, bound waits and assert terminal states; avoid sleeps that hide
  races.
- Never write real tokens into fixtures.

## Reporting

State the exact command, pass/fail/skip counts, Python/Node version, and what was not
run. Separate environmental failures (missing GPU/package/model) from code failures. Do
not turn a subset run into a full-suite claim.
