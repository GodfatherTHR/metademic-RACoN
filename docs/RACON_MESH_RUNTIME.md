# RACoN Mesh Runtime — User & Operator Guide

RACoN Mesh lets one signed-in owner turn a computer into a private RPC node and pool
owned devices into a layer-split model cluster. It runs on llama.cpp's official RPC
backend (`ggml-rpc-server` workers + loopback `llama-server --rpc ... -sm layer`).

## Desktop flow (3 steps)

1. **Sign in with Google** in RACoN Desktop → Settings → Account.
2. **Mesh → Share this computer**.
   - Enables `mesh.json` in the RACoN data directory.
   - Ensures the built-in llama.cpp runtime (which includes `ggml-rpc-server`) is present.
   - Restarts the startup worker service; the worker launches `rpc-server` bound to a
     private LAN/Tailscale address (auto-detected unless an advanced host is set) and
     advertises it in enrollment capabilities.
3. **Build a model-parallel cluster** on the head PC:
   - Choose a local GGUF model (layer count/context are read from the GGUF header).
   - Select online owned nodes. The current PC defaults as head; remote workers must have
     a shared RPC endpoint.
   - Choose split mode (`always` = model parallelism across selected devices; `auto` =
     split only when the head needs more memory) and click **Create cluster & plan layers**.
   - Review the exact layer map, then **Start model-parallel serving**.
   - Click **Chat with this mesh**; the model alias `racon-mesh` appears in the Chat model
     picker. Requests stream against the local loopback head.

Only the head PC needs the GGUF file. Workers contribute memory/compute via RPC and only
receive layer tensors during load.

## Worker configuration (`mesh.json`)

`<RACoN data dir>/mesh.json` is private (mode 0600):

```json
{
  "enabled": true,
  "host": "100.64.0.2",
  "port": 50052,
  "threads": 4,
  "cache": false
}
```

- `host: "auto"` (or omitted) detects a Tailscale/CGNAT `100.64.0.0/10` address first,
  then private LAN ranges. Public/wildcard binds are rejected.
- The worker exposes its local state in `worker-status.json` under `mesh`.
- Disable sharing from Mesh → Stop sharing; the worker restarts without the RPC listener.

## Public RACoN network serving

When the mesh head is started on the head PC:

- The head PC's RACoN **worker** reads `mesh-head.json`, health-checks the local head, and
  advertises the cluster alias (`racon-mesh`) in its enrollment/heartbeat model list. It
  re-enrolls when the alias appears or disappears so the coordinator registry and
  `GET /v1/models` include it with `streaming_chat`.
- Public `POST /v1/chat/completions` requests authenticated with a normal `rk_` API key and
  `"model": "racon-mesh"` are routed by the network gateway to the head worker as one
  serving node. The worker claims the signed `chat_completion` task, calls the loopback
  mesh head, streams progress deltas back through the RACoN task plane, and reports usage.
- The cluster is therefore one logical model-serving worker node from the RACoN network's
  perspective: the head PC worker owns the task lease, while the other PCs only supply
  private RPC layers.
- Raw `rpc-server`/`--rpc` ports are never public. Public clients use the normal RACoN API.
- Credit ledger/math and usage-event recording exist, but automatic mesh-request-to-credit
  settlement is not wired end-to-end yet.

## Security invariants

- Owner-only clusters: membership requires `node.owner_user_id == cluster.owner_user_id`;
  unidentified/other-owner nodes are refused.
- RPC endpoints must be loopback or private LAN/Tailscale/WireGuard addresses.
- Mesh head always binds to `127.0.0.1`; its internal API key is stored only in the
  private `mesh-head.json` state file and redacted from status.
- Stop order: head first, then worker RPC ranks (prevents shutdown RPC errors).
- State-changing Coordinator endpoints require `RACON_MESH_ENABLED=true` (server compose
  defaults to true).

## Coordinator API (`/api/v1/mesh/*`)

- `GET /api/v1/mesh/status` — feature flag, planner/credit metadata, cash-out boundary.
- `POST /api/v1/mesh/plan` — pure dry-run planner.
- `POST /api/v1/mesh/clusters` — create owner-only cluster (model id/size/layers/alias).
- `GET /api/v1/mesh/clusters?owner_user_id=...` — list owner clusters.
- `GET /api/v1/mesh/clusters/{id}?owner_user_id=...` — cluster with members.
- `POST /api/v1/mesh/clusters/{id}/members` — add verified owner node (`head`/`worker`).
- `DELETE /api/v1/mesh/clusters/{id}/members/{node_id}` — remove member.
- `POST /api/v1/mesh/clusters/{id}/plan` — create planned session + rank layer windows.
- `GET /api/v1/mesh/clusters/{id}/sessions` — recent sessions.
- `GET /api/v1/mesh/sessions/{id}` — session, plan, topology and ranks.
- `POST /api/v1/mesh/sessions/{id}/start` / `stop` — lifecycle state.
- `POST /api/v1/mesh/sessions/{id}/cancel` — cancel planned/running session.
- `GET /api/v1/mesh/credits/{account_id}` — RCC balance + recent ledger.
- `POST /api/v1/mesh/credits/preview` — pure credit preview.
- `POST /api/v1/mesh/credits/{account_id}/holds` + `/holds/{id}/release|capture` —
  idempotent balance holds.
- Admin-only: grant credits, apply reward transactions, record usage events.

## Implemented tests / evidence

- `tests/test_mesh_runtime.py` — planner, credit math, existing head-command compatibility.
- `tests/test_mesh_service.py` — owner isolation, session lifecycle, API, holds/ledger.
- `apps/cli/mesh.test.mjs` — binary discovery, private endpoint validation, argv builders,
  supervisors, share config, GGUF header parser.
- `docs/RMR_SPIKE_REPORT.md` — real two-process llama.cpp RPC loopback spike.
- Desktop bridge smoke tests verified cluster create/add/plan and local head
  start/stream-chat/stop against mock coordinator + fake llama-server.

## Current boundaries / next slices

- Coordinator launches the head from the **desktop on the head node** (local loopback
  head). Starting a cluster whose head is remote requires opening Desktop on that node.
- Workers are expected to be online and sharing before cluster creation; offline node
  tasks/failure recovery is still planned.
- Public API routing of an active owner cluster through the coordinator gateway, credit
  vesting/anti-abuse, real power telemetry collectors, and the remaining master-plan
  features are not yet implemented.
- Windows/macOS installers are not rebuilt here; source handoff folders are synced.
