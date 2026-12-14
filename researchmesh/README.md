# ResearchMesh

ResearchMesh is a self-hosted compute-sharing network for research workloads. Researchers
submit containerized jobs (training, simulation, data processing, rendering, benchmarks),
providers contribute CPU, RAM and GPUs through an outbound-only agent, and a central server
schedules work, streams logs, stores artifacts and settles a credit ledger.

It lives in its own package because it is a sibling product to RACoN. It reuses RACoN's
hardware probe and Ed25519 protocol primitives today and is structured so it can be merged
into the RACoN server later without rewriting the core.

## What is implemented

- Container jobs with CPU, RAM, GPU, PID and wall-clock limits
- Multi-task jobs with dependencies (a DAG), retries and downstream cancellation
- Automatic handoff of upstream output artifacts to downstream tasks
- Provider enrollment by invite, approval and revocation
- Ed25519-signed enrollment, heartbeats, task assignments and results
- Atomic task leasing so two providers cannot claim the same task
- Lease expiry and requeue when a provider disappears
- Batched log streaming with per-task size caps
- Content-addressed artifact storage with SHA-256 verification and ownership checks
- Escrowed credit budgets, provider rewards, platform fees and refunds
- API keys (`rm_`) with `submit`, `read` and `admin` scopes, stored as SHA-256 digests
- A live web console for jobs, providers, logs, artifacts and submissions
- A CLI for the server, providers, jobs, nodes, keys and artifacts
- SQLite persistence with WAL, transactions and a schema migration

## Architecture

```
Researcher CLI / web console
          |
          |  HTTPS + API key (rm_...)
          v
ResearchMesh server (FastAPI, SQLite, artifact store)
          |
          |  Providers poll outbound: claim, heartbeat, logs, artifact, result
          v
Provider agent (one per machine)
          |
          |  docker run with limits and isolated mounts
          v
Task container
```

RACoN modules reused directly:

| Need | Module |
|---|---|
| CPU, RAM, OS and primary GPU probe | `racon.hardware.discover_hardware` |
| Ed25519 keys, signing, canonical JSON | `protocols.crypto` |

ResearchMesh adds multi-GPU counting, Docker and NVIDIA runtime detection, disk checks,
container execution, scheduling and the marketplace layer.

## Quickstart

Requirements: Python 3.10+, Docker Engine or Docker Desktop. For GPU jobs, an NVIDIA GPU
plus the NVIDIA container runtime.

From the repository root:

```powershell
# 1. Install the project (the existing virtualenv is fine)
.\.venv\Scripts\python.exe -m pip install -e .

# 2. Start the server
.\.venv\Scripts\python.exe -m researchmesh server --host 0.0.0.0 --port 8766
```

The server prints:

- the admin API key (also written to `<data-dir>/admin_key.txt`)
- the provider invite code (also written to `<data-dir>/invite_code.txt`)
- the console URL: `http://127.0.0.1:8766/dashboard`

Open the console and paste the admin key. It is stored in the browser's local storage.

### Add a provider

On the provider machine, from the repository root:

```powershell
.\.venv\Scripts\python.exe -m researchmesh provider enroll `
  --server http://<server-host>:8766 `
  --invite <invite-code> `
  --name "Lab workstation"

.\.venv\Scripts\python.exe -m researchmesh provider run
```

The provider must have Docker running. Enrollment records the current hardware, Docker
version, NVIDIA runtime and free disk. Re-run `provider enroll` after adding a GPU or
changing Docker availability so the scheduler sees the new capabilities.

Use `--no-auto-approve` on the server if providers must be approved manually. The console
and `rmesh nodes approve <id>` handle approval.

### Submit a job

```powershell
.\.venv\Scripts\python.exe -m researchmesh job submit `
  --server http://127.0.0.1:8766 `
  --token <admin-or-researcher-key> `
  --name "hello container" `
  --image python:3.11-slim `
  --command "python -c \"print('hello from ResearchMesh')\"" `
  --max-credits 5
```

Or submit a full DAG:

```powershell
.\.venv\Scripts\python.exe -m researchmesh job submit --spec researchmesh/examples/pipeline_job.json
```

Then:

```powershell
.\.venv\Scripts\python.exe -m researchmesh job status <job-id>
.\.venv\Scripts\python.exe -m researchmesh job logs <task-id> --follow
.\.venv\Scripts\python.exe -m researchmesh job download <job-id> --out .\results
```

Container work happens in `/workspace`:

- `/workspace/input` is read-only and contains downloaded input artifacts
- `/workspace/output` is writable and becomes the output ZIP (configurable with `output_path`)
- `RMESH_INPUT_DIR`, `RMESH_OUTPUT_DIR`, `RMESH_TASK_ID` and `RMESH_JOB_ID` are injected

## Job specification

See `researchmesh/examples/hello_job.json` and `researchmesh/examples/pipeline_job.json`.

```json
{
  "name": "pipeline",
  "max_credits": 5.0,
  "priority": 0,
  "tasks": [
    {
      "name": "prepare",
      "image": "python:3.11-slim",
      "command": ["python", "-c", "print('prepare')"],
      "resources": {
        "cpu_cores": 1.0,
        "ram_mb": 1024,
        "gpu_count": 0,
        "gpu_vram_mb": 0,
        "network": "none"
      },
      "timeout_s": 600,
      "max_attempts": 1,
      "retry_on_failure": false,
      "depends_on": [],
      "inputs": [],
      "output_path": "output"
    }
  ]
}
```

Rules enforced by the server:

- task names are unique and form an acyclic graph
- `output_path` is a single directory name, never a path
- input artifacts must be uploaded first and referenced by `art_...` id
- `network` is `none` or `bridge`
- a job's `max_credits` must be covered by the key's credit balance

Completed upstream artifacts are automatically added to each downstream task's inputs and
appear in `/workspace/input`.

## Credits

Escrow and settlement are deterministic:

1. Submitting a job deducts `max_credits` from the API key balance.
2. Completed, failed and cancelled tasks are charged for their measured server-side runtime.
3. The provider earns 75 percent of the charge, the platform records 25 percent.
4. When the job reaches a terminal state, unused escrow is refunded to the key.

Rates are per minute:

| Resource | Credits per unit-minute |
|---|---|
| CPU core | 0.0100 |
| GB RAM | 0.0020 |
| GPU | 0.1200 |

Credits are not money. There is no withdrawal or payment integration. The ledger is an
audit trail for a network that could later attach billing.

## API surface

Researchers use `Authorization: Bearer rm_...`.

| Method | Path | Scope | Purpose |
|---|---|---|---|
| POST | `/api/v1/jobs` | submit | Submit a JobSpec |
| GET | `/api/v1/jobs` | read | List visible jobs |
| GET | `/api/v1/jobs/{id}` | read | Job, tasks and artifacts |
| POST | `/api/v1/jobs/{id}/cancel` | submit | Cancel queued tasks, signal running ones |
| GET | `/api/v1/tasks/{id}` | read | Task detail |
| GET | `/api/v1/tasks/{id}/logs` | read | Incremental log chunks |
| POST | `/api/v1/artifacts` | submit | Upload an input artifact |
| GET | `/api/v1/artifacts/{id}` | read | Download an owned artifact |
| GET | `/api/v1/nodes` | read | Visible providers and live state |
| GET | `/api/v1/info` | read | Pricing, limits and key balance |

Operators use the `admin` scope for `/api/v1/admin/*`: keys, grants, provider approval,
invite rotation, stats, ledger and events.

Providers use `Authorization: Bearer rnode_...` on `/worker/v1/*`: enroll, heartbeat,
claim, logs, artifact upload/download and result.

`GET /health` and `GET /dashboard` are public. The dashboard is static HTML and asks for an
API key; it does not embed one.

## Configuration

Environment variables use the `RESEARCHMESH_` prefix. Common settings:

| Variable | Default | Meaning |
|---|---|---|
| `RESEARCHMESH_DATA_DIR` | platform data dir | Server and worker state |
| `RESEARCHMESH_PORT` | `8766` | Server port |
| `RESEARCHMESH_INVITE_CODE` | generated | Fixed provider invite |
| `RESEARCHMESH_AUTO_APPROVE_WORKERS` | `true` | Approve valid invites automatically |
| `RESEARCHMESH_INITIAL_ADMIN_CREDITS` | `1000` | Seed credits for the bootstrap key |
| `RESEARCHMESH_MAX_ARTIFACT_BYTES` | `536870912` | Upload cap |
| `RESEARCHMESH_MAX_TASK_LOG_BYTES` | `2000000` | Per-task log cap |
| `RESEARCHMESH_PLATFORM_FEE_PCT` | `25` | Platform share |
| `RESEARCHMESH_LOG_LEVEL` | `INFO` | CLI and agent log level |
| `RESEARCHMESH_ALLOW_ROOT` | off | Allow root containers on POSIX (not recommended) |

The default data directory is `%LOCALAPPDATA%\RACoN\ResearchMesh` on Windows and
`~/.local/share/ResearchMesh` on Linux.

## Verification

Executed on 2026-11-16 on Windows with Python 3.12.3 and Docker Desktop 28.3.2:

- 39 ResearchMesh tests passed (`python -m pytest researchmesh/tests -v`)
- Two tests started real containers: a Python job that produced an artifact and a job that
  was killed at its timeout
- A live three-process run (server, provider agent, CLI) completed job
  `job_7a5998074e5871db` in 8.1 seconds:
  - task completed with exit code 0
  - log line `container-ran` captured
  - downloaded ZIP contained `result.txt` with `researchmesh-e2e-ok`
  - charged 0.0016 credits, provider reward 0.0012, platform fee 0.0004,
    escrow refund 4.9984
- A second live run completed the two-stage pipeline
  `job_a7e3cd9b607e478a` after restarting the server and agent against the same data
  directory:
  - `prepare` produced `prepare-output.zip`
  - `analyse` received it in `/workspace/input`, extracted it, and printed the CSV
  - both tasks completed with exit code 0 and both output ZIPs were downloaded and
    inspected

This machine has the NVIDIA container runtime configured but no `nvidia-smi` device, so a
real GPU job was not run. GPU detection, scheduling filters and the `--gpus` command path
are covered by unit tests, not by a live GPU execution.

## Security boundaries and honest limitations

- Provider machines run untrusted containers. Isolation uses Docker with all capabilities
  dropped except the common filesystem ones, `no-new-privileges`, PID, CPU and memory
  limits, no host mounts, a read-only input mount and `--network none` by default. This is
  not a hardened multi-tenant sandbox. Use dedicated provider machines.
- Providers can inspect workload data and environment variables. There is no confidential
  computing. Submit sensitive data only to providers you trust.
- Images are not allowlisted or digest-pinned. An operator can add policy later.
- Task execution is at-least-once across lease expiry. A provider that loses connectivity
  may finish work the server has already requeued. Jobs should be idempotent or write
  deterministic outputs.
- Results are signed but not independently verified. A malicious provider can lie about
  success. Reputation and output verification are roadmap items.
- Credits are an internal unit, not currency.
- SQLite and the in-memory rate limiter assume one server process. Use PostgreSQL and a
  shared limiter before scaling out.
- TLS is not built in. Put the server behind a reverse proxy or a private network such as
  Tailscale.

## Merging into RACoN later

The boundary is deliberate:

- `researchmesh/` imports `racon.hardware` and `protocols.crypto`, never the reverse
- the server is a FastAPI factory, so its routers can be mounted into the RACoN container
- node identities and message signing already use the same primitives as RACoN
- the package can move under `racon/research/` and keep the same tables and APIs
- the console can stay a separate route or be embedded in the RACoN admin UI

See `docs/RESEARCHMESH.md` for the design, schema, lifecycle and failure behaviour.
