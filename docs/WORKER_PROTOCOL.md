# Worker Protocol (Current)

**Updated:** 2026-12-16 — app 1.5.3 / CLI 1.7.1
**Code:** `protocols/`, `racon/coordinator/`, `backend/racon/api/routes_worker.py`,
`apps/cli/worker.mjs`, `racon/agent/worker.py`

## 1. Identity and enrollment

- Each worker has an Ed25519 keypair and node ID (`node-<hash>` or CLI identity); keys and
  worker state live under per-user RACoN data dir.
- `GET /discover`: public capability probe (protocol version, auto-join/auto-approve,
  gateway URL, coordinator public key).
- `POST /enroll` with signed `EnrollmentRequest`: node id/public key, invite code or built-in
  join code, role, hardware capabilities, models/features lists, protocol version, timestamp.
- `NodeRegistry` verifies signature/invite/join code; result trust state pending/approved/
  revoked (auto-approve controlled by `RACON_AUTO_APPROVE_WORKERS`). Approved nodes may
  receive gateway key; worker sessions created.
- Coordinator mirrors nodes/capabilities into PostgreSQL so admin data survives restart.
- Operators approve/revoke in `/admin` or `POST /api/v1/admin/workers/{node_id}/approve|revoke`;
  revoked nodes rejected on subsequent claims/heartbeats.

## 2. Heartbeat

`POST /heartbeat` signed `HeartbeatMessage` + session token: CPU/RAM/GPU telemetry, active
tasks, models inventory, loaded models, slots, supervisor restarts/model swaps; coordinator
returns `HeartbeatAck` with lease renewals/commands (e.g., `cancel:<task_id>`), rotates/
validates session, updates liveness (online window 30s). Persisted node heartbeat/routing
events support admin inventory and diagnostics.

## 3. Task lifecycle

1. Coordinator creates signed `TaskEnvelope` bound to node (type/model/parameters/expiry/
   idempotency key/coordinator signature). Task types include chat/text completion,
   embeddings, benchmark probe, distributed inference; chat_completion carries streaming
   flag.
2. Worker `POST /tasks/claim` ({node_id, session_token}) atomically claims one assigned
   task → running; task claim returns signed envelope + optional signed cancellation
   messages. A task is never delivered twice.
3. Worker executes allow-listed workload (no arbitrary code/unpickling): local Ollama daemon
   or worker RACoN engine/llama.cpp/mistral.rs; for chat completion it streams deltas via
   `POST /tasks/progress` ({node_id, task_id, session_token, seq, delta, finish_reason}).
   Coordinator validates session/assigned node/sequence order, stores bounded ring buffer,
   publishes to broker for gateway SSE.
4. Worker sends terminal signed `TaskResultEnvelope` via `POST /tasks/report` (status,
   result_data, execution_time_ms, error, worker_signature). Coordinator verifies signature
   with assigned node public key, assignment binding, task state/expiry; records result,
   releases lease/slot, publishes terminal event.
5. Cancellation: coordinator marks task cancelled, queues signed cancel message for worker
   heartbeat/claim; worker aborts generation; late reports for terminal/cancelled tasks are
   acknowledged idempotently and leases released.
6. Progress/report payloads size-limited (`limits.py`: heartbeat/result caps); malformed/
   tampered/duplicate/replayed envelopes rejected.

## 4. Worker implementations

- **CLI worker (`apps/cli/worker.mjs`)**: primary cross-platform worker; enrolls/heartbeats/
  claims/streams/reports; engine selection (Ollama/llama.cpp/local GGUF); advertises
  `serving_models` from worker-config (`racon-cli models serve`), model inventory cache;
  started by per-user startup service (Windows Startup VBS, systemd user unit, macOS launch
  agent, Termux wake-lock). Sends stable `X-RACoN-Device` on client calls; CLI-generated
  device id persisted per install.
- **Legacy desktop/provider agent (`racon/agent/worker.py`)**: retained for desktop app
  worker mode; local Ollama/engine execution; no fabricated output when no runtime.

## 5. Coordinator URL resolution

`racon/netdefaults.py`: explicit `RACON_COORDINATOR_URL` wins; otherwise public
`https://racon.metademic.org`; loopback `http://127.0.0.1:8765` only when
`RACON_WORKER_LOCAL=1` (and reachable). Join code default `RCN-PUBLIC-JOIN` configurable.
`client.json`/`client_config.py` can carry `coordinator_url`/`api_base`/token for installers.

## 6. Tests

`test_protocols.py`, `test_coordinator_and_agent.py`, `test_abuse_and_hardening.py`,
`test_remote_single_worker.py`, `test_task_cancellation.py`, `test_leases.py`,
`test_node_capabilities.py`, `test_warm_affinity.py`, `test_enroll_url_and_root.py`,
`test_netdefaults.py`. Caveat: `test_coordinator_and_agent` expects no reachable local
Ollama/llama runtime (see TESTING.md).
