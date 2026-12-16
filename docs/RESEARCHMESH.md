> **Current status (2026-12-16):** This is a historical/optional design or measurement record and may describe earlier versions or experiments. For the current system see [`../AGENTS.md`](../AGENTS.md), [`../ARCHITECTURE.md`](../ARCHITECTURE.md), and [`../docs/README.md`](../docs/README.md).

# ResearchMesh Design

**Status:** implemented in `researchmesh/` as version 0.1.0, verified on 2026-11-16.
**Relationship to RACoN:** sibling product that reuses RACoN hardware and cryptography
modules and is intended to merge into the RACoN server later.

## 1. Purpose

ResearchMesh turns independent computers into a pool that runs containerized research
jobs. It follows the same broad shape as Salad's public compute platform:

| Salad concept | ResearchMesh implementation |
|---|---|
| Container workload | Docker task with image, command and resource limits |
| Container group | Job with one or more tasks |
| Job queue | Persistent task queue with atomic leases and retries |
| Provider app | Outbound-only Python agent that polls for work |
| Preflight | Enrollment hardware, Docker, NVIDIA runtime and disk probe |
| Long-running job handling | Heartbeat lease renewal, timeout kill, retry policy |
| CLI | `rmesh` commands over the HTTP API |

The Salad repositories were reviewed for product shape only. No code was copied.

## 2. Goals and non-goals

Goals:

- run real research containers on contributed hardware
- place work using live CPU, RAM, GPU and policy data
- make failures explicit and recoverable
- keep provider and researcher authentication separate
- provide a complete path from submission to logs to output artifacts
- remain mergeable into RACoN without a rewrite

Non-goals for 0.1:

- confidential computing or data privacy from providers
- fiat payments, withdrawals or a token
- multi-region server replication
- automatic image verification or result verification
- checkpoint and resume inside a running container
- a native provider desktop application

## 3. Component map

```
researchmesh/
  config.py              server settings, data directory, limits
  protocol.py            pydantic wire models and signing payloads
  hardware.py            RACoN probe plus Docker, multi-GPU and disk detection
  storage.py             SQLite schema, leases, lifecycle, credits, artifacts
  scheduler.py           pure fit and ranking rules
  pricing.py             deterministic credit math
  jobspec_helpers.py     small constructors for examples and tests
  cli.py                 typer commands
  server/
    app.py               FastAPI factory, bootstrap, maintenance loop
    auth.py              API keys, provider tokens, rate limiting
    routes_api.py        researcher and operator endpoints
    routes_worker.py     provider ingress
    uploads.py           streaming uploads with hashing
    dashboard.html       self-contained console
  worker/
    agent.py             enroll, heartbeat, claim, execute, report
    executor.py          Docker command builder, log pumps, output ZIP
  tests/                 39 tests including real Docker runs
```

The server may import `racon.*` and `protocols.*`. Neither may import ResearchMesh.

## 4. Data model

SQLite runs in WAL mode with per-operation connections and `BEGIN IMMEDIATE` for every
state change that couples tables.

| Table | Owns |
|---|---|
| `api_keys` | hashed key, scopes, credit balance, revocation |
| `nodes` | provider identity, hardware, policy, heartbeat, reputation counters |
| `jobs` | submission, escrow, budget spend, lifecycle state |
| `tasks` | image, command, resources, dependencies, attempts, lease, result |
| `task_logs` | ordered chunks keyed by task and a per-attempt offset |
| `artifacts` | content-addressed inputs and outputs, ownership and hash |
| `ledger` | escrow, charge, reward, platform fee, refund and grant entries |
| `events` | append-only operator and lifecycle audit trail |

Schema version is `PRAGMA user_version = 2`. `initialize()` adds `log_seq_base` to older
databases without losing data.

## 5. Lifecycle

Job states:

```
queued -> running -> completed
                  -> partial
                  -> failed
                  -> cancelling -> cancelled
```

Task states:

```
queued -> running -> completed
                  -> failed
                  -> cancelled
        ^            |
        |            v
        +-- retry or lease expiry
```

Rules:

- a task becomes runnable when every dependency is `completed`
- claim is atomic and only succeeds when the provider fits
- a running task has a lease; heartbeats extend it by 120 seconds
- lease expiry requeues while attempts remain, then fails the task
- a terminal failure or operator cancellation cancels all downstream tasks
- a job is finalized only when no task is queued or running
- finalization refunds `max_credits - credits_spent` exactly once
- result submission is idempotent; a duplicate result never charges twice

## 6. Scheduling

`check_fit` rejects a provider when:

- it is not approved
- its heartbeat is older than the configured timeout
- Docker was not available at enrollment
- requested CPU exceeds 90 percent of its cores minus running reservations
- requested RAM exceeds live available RAM minus running reservations
- requested GPUs exceed free GPUs, or the NVIDIA runtime is absent
- requested VRAM exceeds the reported device memory
- the task needs bridge networking but provider policy forbids it

Eligible tasks are ordered by job priority descending, then task creation time. The first
task that fits is claimed. This keeps placement deterministic and easy to audit.

## 7. Credits

`pricing.task_cost` bills measured server-side runtime with a one-second floor:

```
cost = minutes * (cpu_cores * 0.01 + ram_gb * 0.002 + gpu_count * 0.12)
```

Submission escrows the full job budget. Each reported attempt is charged, capped by the
remaining budget. The provider receives 75 percent and the platform records 25 percent.
Unused escrow is refunded at job finalization.

No component estimates tokens, GPU load or throughput. Runtime is measured by the server
between claim and result. A lease-expiry failure is not charged because the server has no
proof of execution.

## 8. Wire protocol and trust

Enrollment:

1. provider creates an Ed25519 key pair locally
2. provider sends name, public key, invite, capabilities and a signature
3. server verifies the signature and invite
4. server issues `node-<hash>` and a random `rnode_` bearer token
5. token is stored as SHA-256; only the provider holds the secret

Every heartbeat and result carries a signature over canonical JSON with the signature
field removed. Task assignments are signed by the coordinator and verified by the agent
before any container starts.

API keys use the `rm_` prefix, are stored as SHA-256 digests and carry scopes:

- `submit`: create jobs and upload artifacts
- `read`: read jobs, tasks, logs, nodes and owned artifacts
- `admin`: everything, including keys, grants, approval and invite rotation

Authentication is dependency-based. Every `/api/v1` route selects a scope explicitly.

## 9. Container execution

The executor builds an argument list, never a shell string:

```
docker run --rm --init
  --name rmesh-<task>-<attempt>
  --security-opt no-new-privileges
  --cap-drop ALL --cap-add CHOWN --cap-add SETUID --cap-add SETGID
  --cap-add DAC_OVERRIDE --cap-add FOWNER
  --pids-limit 512
  --cpus <requested> --memory <mb>m --memory-swap <mb>m
  --network none|bridge
  --gpus device=0,...              (only when requested)
  --mount input:/workspace/input:ro
  --mount output:/workspace/<output_path>
  -e RMESH_TASK_ID=... -e RMESH_JOB_ID=...
  <image> <command...>
```

On POSIX the container runs as the provider's UID/GID by default so output cleanup works.
`RESEARCHMESH_ALLOW_ROOT=1` disables that for images that require root.

Logs are pumped from stdout and stderr, queued, batched and POSTed with retry. Output is a
ZIP of regular files under the output directory; symlinks are skipped. The ZIP is uploaded
before the signed result, and only attached to the job when the result succeeds.

A timeout or cancellation runs `docker kill -s KILL` then `docker rm -f`. On agent startup,
containers with the `researchmesh.task` label are removed to clear orphans from a crash.

## 10. API

Researcher:

- `POST /api/v1/jobs`
- `GET /api/v1/jobs`, `GET /api/v1/jobs/{id}`
- `POST /api/v1/jobs/{id}/cancel`
- `GET /api/v1/tasks/{id}`, `GET /api/v1/tasks/{id}/logs`
- `POST /api/v1/artifacts`, `GET /api/v1/artifacts/{id}`
- `GET /api/v1/nodes`, `GET /api/v1/info`

Operator (`admin`):

- `/api/v1/admin/keys` create, list, revoke, grant
- `/api/v1/admin/nodes/{id}` approve or revoke
- `/api/v1/admin/stats`, `/ledger`, `/events`
- `/api/v1/admin/invite` read and rotate

Provider:

- `GET /worker/v1/discover`
- `POST /worker/v1/enroll`
- `POST /worker/v1/heartbeat`
- `POST /worker/v1/tasks/claim`
- `POST /worker/v1/tasks/{id}/logs`
- `POST /worker/v1/tasks/{id}/artifact`
- `GET /worker/v1/artifacts/{id}`
- `POST /worker/v1/tasks/{id}/result`

Errors use one envelope:

```json
{"error": {"code": "insufficient_credits", "message": "...", "details": {}}}
```

## 11. Failure behaviour

| Condition | Behaviour |
|---|---|
| Provider heartbeat stale | no new claims; running task lease runs down |
| Agent crashes | lease expires, task requeues while attempts remain |
| Container timeout | killed, result failed, runtime charged |
| Job cancelled | queued tasks cancelled, running task gets a heartbeat cancel command |
| Dependency fails | downstream tasks cancelled with `upstream task failed` |
| Budget exhausted | queued tasks cancelled, running task gets a cancel command |
| Artifact hash mismatch | upload rejected, task keeps running |
| Result signature invalid | rejected with 401, task lease expires and requeues |
| Provider revoked | heartbeat and claim return 403 immediately |
| Server restart | SQLite and coordinator key persist; providers resume heartbeats |
| Duplicate result | accepted idempotently with zero additional charge |

## 12. Verification evidence

Commands executed:

```powershell
.\.venv\Scripts\python.exe -m pytest researchmesh/tests -v
.\.venv\Scripts\python.exe -m researchmesh server --host 127.0.0.1 --port 8899
.\.venv\Scripts\python.exe -m researchmesh provider enroll ...
.\.venv\Scripts\python.exe -m researchmesh provider run ...
.\.venv\Scripts\python.exe -m researchmesh job submit --spec ...
```

Results:

- 39 tests passed
- real container artifact job passed
- real container timeout kill passed
- live job `job_7a5998074e5871db` completed in 8.1 seconds
- output ZIP contained `result.txt` with `researchmesh-e2e-ok`
- provider reward, platform fee, charge and refund appeared in the ledger
- server and agent restarted against the same data directory and kept the same identities
- live pipeline `job_a7e3cd9b607e478a` completed both tasks: `prepare` produced a ZIP,
  `analyse` received it in `/workspace/input`, extracted it and printed the CSV, and both
  artifacts downloaded correctly
- an earlier pipeline run exposed the missing download authorization for automatically
  injected upstream artifacts; the task now persists its effective input list at claim time
  and a regression test covers the download

Not verified on this machine:

- a live NVIDIA GPU job, because the host has no `nvidia-smi` device
- Linux execution, although the code paths are shared and POSIX ownership is implemented

## 13. Roadmap

1. Provider capability refresh without re-enrollment
2. Optional image allowlist and digest pinning
3. Output verification and provider reputation weighting
4. Multiple concurrent tasks per provider with per-slot heartbeats
5. PostgreSQL store and shared rate limiting for multi-replica servers
6. Checkpoint-aware retries for long training jobs
7. Billing and payout integration
8. Native provider tray application
9. Mount ResearchMesh routers inside the RACoN container and unify identities

## 14. Merge notes

- Move `researchmesh/` under `racon/research/` or keep it as a first-class package.
- Register `routes_api` and `routes_worker` on the RACoN FastAPI app under their existing
  prefixes. They do not depend on import-time global state; everything lives on
  `app.state.runtime`.
- Keep `protocols.crypto` as the only signing implementation.
- Reuse `racon.hardware` and add ResearchMesh's Docker and multi-GPU fields as an extension,
  not a second probe.
- The database is intentionally separate (`researchmesh.db`) so the first deployment can
  run beside RACoN without touching its schema.
