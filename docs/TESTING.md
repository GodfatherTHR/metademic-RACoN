# RACoN Verification & Testing Guide (Current)

**Updated:** 2026-12-16
**App:** 1.5.3 / **CLI:** 1.7.0

No production credentials, network services, model files, or GPUs are required for the
default Python tests. `tests/conftest.py` injects deterministic test token
(`racon-local-dev-token`), `RACON_DEV_MODE=true`, and isolated temporary DB/data/log/model
paths.

## 1. Setup

```bash
python3.12 -m venv .venv
. .venv/bin/activate
pip install -e ".[dev]"
pytest -q
```

`pyproject.toml` test defaults: `testpaths=["tests"]`, `addopts` excludes `live_laya`,
`live_runtime`, `live_gpu` markers. Opt in explicitly when you have models/GPU/Laya.

## 2. Test inventory (69 files in `tests/`)

| Area | Representative files |
|---|---|
| Orchestration DAG | `test_orchestration.py`, `test_task_cancellation.py`, `test_task_dag_streaming.py`, `test_capacity_planner.py`, `test_capacity.py` |
| Gateway/routing | `test_network_gateway.py`, `test_model_router.py`, `test_openai_compat.py` |
| Agentic / scheduler | `test_agentic.py`, `test_decision_cache.py`, `test_deterministic_scheduler.py`, `test_laya_adapter.py` |
| Workers/leases/protocol | `test_protocols.py`, `test_coordinator_and_agent.py`, `test_remote_single_worker.py`, `test_leases.py`, `test_abuse_and_hardening.py`, `test_local_worker.py`, `test_node_capabilities.py`, `test_warm_affinity.py`, `test_warm_timeouts.py` |
| Auth/keys/scopes | `test_token_scopes.py`, `test_api_keys.py`, `test_key_unification.py`, `test_client_config.py`, `test_netdefaults.py` |
| Admin / world map / DemicDB | `test_admin_and_worker_routes.py`, `test_world_map.py`, `test_demicdb.py` |
| Web chat | `test_chat_backend_resolution.py`, `test_chat_google_auth.py`, `test_chat_inference_fallback.py`, `test_chat_memory.py`, `test_chat_panel.py`, `test_chat_semantic_cache.py`, `test_chat_streaming.py`, `test_chat_web_search.py` |
| Models/runtime/hardware | `test_model_catalog.py`, `test_model_matching.py`, `test_model_manager.py`, `test_recommendations.py`, `test_huggingface.py`, `test_runtime_adapters.py`, `test_runtime_supervisor.py`, `test_mistralrs_runtime.py`, `test_engine_service.py`, `test_hardware.py`, `test_gpu_telemetry.py`, `test_distributed_gguf.py`, `test_storage_guard.py` |
| Storage/desktop/support | `test_storage.py`, `test_migrations.py`, `test_desktop_shell.py`, `test_config_paths.py`, `test_platform_support.py`, `test_cloud.py`, `test_metrics.py`, `test_update_manifest.py`, `test_automation.py`, `test_concurrency_and_lifecycle.py`, `test_cluster*.py`, `test_distributed_bridge.py`, `test_rpc_link.py`, `test_enroll_url_and_root.py`, `test_latency_budgets.py`, `test_backend_modules.py`, `test_api_endpoints.py` |
| Opt-in live | `test_live_laya.py` (marker `live_laya`) |

## 3. Verified commands (this snapshot)

Core deploy-critical slices run in the publish tree on 2026-12-16:

```bash
pytest tests/test_orchestration.py tests/test_network_gateway.py \
  tests/test_task_dag_streaming.py tests/test_world_map.py tests/test_demicdb.py \
  tests/test_netdefaults.py tests/test_client_config.py tests/test_model_matching.py \
  tests/test_model_catalog.py tests/test_desktop_shell.py tests/test_local_worker.py \
  tests/test_hardware.py -q
# 110 passed in 13.7s
```

Other focused runs verified individually: `test_netdefaults.py` (3), `test_client_config.py`
(5), `test_model_matching.py` (5), `test_model_catalog.py` (3), `test_desktop_shell.py` (8),
`test_local_worker.py` (4), `test_hardware.py` (16), plus earlier admin/DAG suites.

CLI tests (Node.js 22.19+):

```bash
cd apps/cli
npm install --ignore-scripts
npm test          # 43 passed
```

CLI tests use a local HTTP fixture, temp data dirs, and synthetic keys—no network/real key.

## 4. Important environment caveat

`tests/test_coordinator_and_agent.py::test_full_coordinator_agent_loopback_lifecycle`
asserts a worker with no runtime fails honestly. On a developer machine where Ollama is
reachable at `127.0.0.1:11434`, the worker may call it and start a long local generation.
Stop Ollama or skip that test when running unit-only research.

## 5. Live/sandbox checks (optional, no prod credentials needed)

- Start local stack with a disposable `.env` from `.env.example` (local-only tokens).
- Check auth scopes: `/api/v1/status` client 200; `/api/v1/admin/overview` client 403,
  admin 200; unauthenticated 401; `rk_` key only on `/v1`.
- DemicDB live checks: `/api/v1/admin/demicdb/overview|catalog`, rows list/filter, insert →
  update → delete on a disposable row/table (clean up after).
- World map: `/admin/world-map` returns HMAC labels and no raw hosts/names/IDs; GeoIP
  provider calls can be disabled with `RACON_GEOIP_DISABLED=1`.
- `/task` DAG: submit a multi-section prompt with `model: "racon-task"` and verify `plan`,
  `task_started`, `task_done` events and final synthesis (worker/model runtime required).
- CLI: tests plus optional local `racon-cli models catalog`, `login` against a local key.

## 6. Opt-in live markers (require local resources)

```bash
pytest tests/test_live_laya.py -m live_laya -s     # Laya package/model
pytest -m live_runtime                             # real llama.cpp/Ollama
pytest -m live_gpu                                 # real GPU telemetry
```

## 7. Manual verification notes

- Admin/DemicDB pages are self-contained; headless Chrome screenshots/DOM dumps can verify
  without external assets (`/admin?token=...&tab=world`, `/demicdb?token=...`).
- Desktop/windowless tests (`test_desktop_shell.py`) simulate `sys.stdout/stderr=None`.
- Never write real credentials into test fixtures; use local placeholders/test token.
