# ResearchMesh (Current Status)

**Updated:** 2026-12-16 — sibling research service, version 0.1.0

ResearchMesh is a separate, self-contained compute-sharing service for research workloads
(containerized jobs, DAG dependencies, artifacts, logs, credit ledger, provider agents).
It is **not part of the deployed RACoN coordinator/chat stack**; it lives in its own package
and SQLite database, reusing RACoN’s hardware probe and Ed25519 protocol primitives.

## Current capabilities

- Container jobs with CPU/RAM/GPU/PID/wall-clock limits and DAG dependencies/retries.
- Provider enrollment by invite/approval/revocation with signed Ed25519 heartbeats/tasks/results.
- Atomic task leasing, expiry/requeue, batched log streaming, content-addressed artifacts.
- Escrowed credit budgets/rewards/fees/refunds; `rm_` API keys hashed with scopes.
- FastAPI server + web console (`researchmesh/server/`) and CLI/server/provider modules.

## Quick start (local research)

```bash
python -m pip install -e ".[dev]"
python -m researchmesh server --host 127.0.0.1 --port 8766
python -m researchmesh provider enroll --server http://127.0.0.1:8766 --invite <code> --name "Lab"
python -m researchmesh provider run
python -m researchmesh job submit --server http://127.0.0.1:8766 --token <key> \
  --name "hello" --image python:3.11-slim --command "python -c \"print('hello')\"" --max-credits 5
```

The server prints its admin key/invite/console URL (localhost research only); never commit
generated keys. Existing examples live in `researchmesh/examples/`. See
[`../AGENTS.md`](../AGENTS.md) for RACoN core and [`../docs/README.md`](../docs/README.md)
for current RACoN docs.
