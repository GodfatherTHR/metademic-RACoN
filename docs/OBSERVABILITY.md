> **Current status (2026-12-16):** This is a historical/optional design or measurement record and may describe earlier versions or experiments. For the current system see [`../AGENTS.md`](../AGENTS.md), [`../ARCHITECTURE.md`](../ARCHITECTURE.md), and [`../docs/README.md`](../docs/README.md).

# Observability

RACoN exposes a Prometheus text endpoint and keeps the existing routing event log.

## Endpoints

| Endpoint | Access | Purpose |
|---|---|---|
| `GET /api/v1/admin/metrics` | Admin token | Primary scrape target |
| `GET /metrics` | Loopback, admin bearer token, or `RACON_METRICS_PUBLIC=true` | Convenience scrape target |
| `GET /api/v1/admin/events` | Admin token | Routing event history |
| `GET /api/v1/admin/nodes` | Admin token | Per-node idle, models, warm models, slots |
| `GET /api/v1/admin/tasks` | Admin token | In-memory task queue and state |

`/metrics` returns `text/plain; version=0.0.4`. Values are process-local and reset on
restart. Prometheus or another scraper owns the history.

## Scrape configuration

```yaml
scrape_configs:
  - job_name: racon
    metrics_path: /api/v1/admin/metrics
    authorization:
      credentials: <admin token>
    static_configs:
      - targets: ["racon-host:8765"]
```

For a loopback-only sidecar, scrape `http://127.0.0.1:8765/metrics` without a token.

## Series

### Counters and histograms

| Series | Type | Labels | Meaning |
|---|---|---|---|
| `racon_tasks_total` | counter | `worker`, `status` | Terminal scheduler tasks |
| `racon_task_duration_seconds` | histogram | `worker` | Task wall-clock duration |
| `racon_task_ttft_seconds` | histogram | `worker` | Time to first token for streamed tasks |
| `racon_router_decisions_total` | counter | `mode`, `source` | Agentic routing decisions |
| `racon_router_cache_total` | counter | `result` (`hit` or `miss`) | Router decision cache |
| `racon_router_gate_skips_total` | counter | none | Simple chats answered without a router call |
| `racon_model_swaps_total` | counter | `scope` | Reserved for local model swaps |
| `racon_supervisor_restarts_total` | counter | `scope` | Reserved for supervisor restarts |
| `racon_cancellations_total` | counter | `stage` | Job or task cancellations |
| `racon_heartbeat_rejected_total` | counter | none | Oversized heartbeats rejected with 413 |

### Gauges rebuilt at scrape

| Series | Labels | Meaning |
|---|---|---|
| `racon_worker_idle_pct` | `node_id` | Average measured free CPU, RAM and GPU |
| `racon_worker_active_tasks` | `node_id` | Assigned or running tasks |
| `racon_worker_queue_depth` | `node_id` | Assigned but not yet claimed or finished |
| `racon_worker_slots` | `node_id` | Concurrent slots advertised by the worker |
| `racon_worker_loaded_model` | `node_id`, `model` | 1 when the model is resident |
| `racon_worker_supervisor_restarts` | `node_id` | Restarts reported by the worker |
| `racon_worker_model_swaps` | `node_id` | Model swaps reported by the worker |
| `racon_leases_active` | `node_id` | Slots currently reserved by the lease ledger |
| `racon_global_tasks_in_flight` | none | Tasks holding the global concurrency cap |
| `racon_global_task_limit` | none | Configured global cap |
| `racon_jobs_running` | none | Orchestration jobs currently running |

## Useful queries

```promql
# Cluster queue depth
sum(racon_worker_queue_depth)

# Workers with no idle signal
count(racon_worker_idle_pct) by (node_id) == 0

# p95 task duration over 10 minutes
histogram_quantile(0.95, sum(rate(racon_task_duration_seconds_bucket[10m])) by (le))

# Warm-model coverage
sum(racon_worker_loaded_model) / count(racon_worker_slots)

# Router cache efficiency
sum(rate(racon_router_cache_total{result="hit"}[5m]))
/
sum(rate(racon_router_cache_total[5m]))
```

## Alerts

`docs/observability/prometheus-alerts.yml` contains a starter rule set. It covers sustained
queue depth, task latency, TTFT, model swap churn, supervisor restarts, and a cluster with no
measured workers.

`docs/observability/grafana-dashboard.json` is a small dashboard over the same series. Import
it into Grafana and select the Prometheus data source that scrapes RACoN.
