> **Current status (2026-12-16):** This is a historical/optional design or measurement record and may describe earlier versions or experiments. For the current system see [`../AGENTS.md`](../AGENTS.md), [`../ARCHITECTURE.md`](../ARCHITECTURE.md), and [`../docs/README.md`](../docs/README.md).

# Unified layer-RPC bridge

RACoN has two distribution planes:

- Task distribution sends signed envelopes to independent workers.
- Layer distribution splits one GGUF across worker `rpc-server` processes.

Before this bridge, the layer plane had its own discovery path, its own admin listener, and
no lifecycle inside the unified coordinator. The bridge makes one coordinator own both:

- the same `NodeRegistry` and heartbeat liveness feed the task scheduler and the RPC
  supervisor;
- the head model is registered in the normal engine catalog as the `cluster` runtime;
- `POST /v1/chat/completions`, the deterministic dispatcher and the agentic dispatcher all
  serve the cluster model without a second transport;
- multi-step work still uses the DAG planner and signed task envelopes.

The RPC framing itself remains separate. llama.cpp RPC is a tensor transport, not a task
protocol. The bridge unifies the control plane and the serving surface, not the wire format.

## Activation

The bridge is opt-in:

```dotenv
RACON_CLUSTER_ENABLED=true
RACON_CLUSTER_MODEL_PATH=D:\models\large-model.gguf
RACON_CLUSTER_MODEL_ALIAS=racon-cluster
```

You can also point at an existing cluster file:

```dotenv
RACON_CLUSTER_CONFIG=C:\Users\<you>\AppData\Local\RACoN\racon\cluster\cluster.json
```

`RACON_CLUSTER_MODEL_ALIAS` and `RACON_CLUSTER_HEAD_PORT` override the file. When
`RACON_CLUSTER_USE_IDLE_NODES=true`, the bridge forces `worker_layer_policy="always"` so
idle nodes are used even when the head can hold the model alone.

## What starts

1. The coordinator reads the same approved nodes the scheduler uses.
2. Nodes that advertised `capabilities.rpc_endpoint` and heartbeated within 30 seconds are
   passed to `ClusterSupervisor.update_workers`.
3. `ClusterSupervisor.reconcile` measures devices, plans layers, and starts `llama-server`
   with the RPC device list.
4. After `/health` succeeds, the bridge registers `ClusterRuntime` under the alias.
5. The alias appears in `/v1/models` and in the local worker telemetry used by both
   planners.

The head runs on loopback. Only the coordinator HTTP API is exposed. Workers remain
outbound-only on the task plane and expose only their `rpc-server` port on the private
network.

## Status and controls

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/v1/admin/distributed` | State, alias, head URL, workers, plan, last load |
| `POST` | `/api/v1/admin/distributed/reconcile` | Run one discovery and reconcile pass |
| `POST` | `/api/v1/admin/distributed/start` | Start the bridge if enabled |
| `POST` | `/api/v1/admin/distributed/stop` | Stop the head and unregister the runtime |

## Failure behavior

- If the head fails to start, the bridge reports `error`, keeps retrying on the reconcile
  interval, and does not register the alias. The normal local llama.cpp runtime is untouched.
- If a worker drops, the supervisor replans and restarts the head with the remaining
  workers, or head-only when no measured worker is usable.
- A stalled tensor transfer is aborted by the supervisor's log-growth watchdog, then retried
  head-only with the slow worker disabled for the session.
- Stopping the bridge unregisters the alias and stops the head process.

## Performance honesty

A split is not automatically faster. The measured result on the existing test link was about
0.9 tokens per second split versus 9.9 tokens per second head-only, with roughly 1.3 MiB/s of
RPC transfer. The bridge is for memory feasibility and for using otherwise idle nodes. Keep
`RACON_CLUSTER_ENABLED=false` when the model fits one machine and latency matters.

## Tests

`tests/test_distributed_bridge.py` covers registry discovery, runtime registration, head
failure isolation, and OpenAI SSE parsing with a mocked transport. Real RPC execution remains
marked `live_runtime` and `live_gpu`; it is not part of the default suite.
