---
name: racon-code-review
description: Risk-ordered review checklist for RACoN changes, tied to project invariants.
metadata:
  origin: racon-mcp
---

# RACoN code review skill

Use for diffs, designs, and pre-merge checks. Report findings by severity with file:line,
impact, minimal fix, and a test. Skip style nits.

## Check by risk

1. **Honesty and failure semantics.** No fabricated output, metrics, or success. Empty
   output is a failure. Missing tasks are reported. Unmeasured telemetry stays
   unmeasured. Errors are explicit and OpenAI-shaped on `/v1/*`. Restart marks in-flight
   jobs failed. Late terminal reports are idempotent. Cancellation releases leases and
   stops worker streams. First-token failure retries before content; after content starts
   the error is terminal.
2. **Plans, DAG, and placement.** Bounds still hold: 12 tasks, slug ids, instruction and
   token caps, timeouts, retries, parallel width. Model output cannot inject paths or
   commands. Cycles and unknown deps are repaired or rejected; fallback is recorded. Hard
   constraints run before score; missing values stay unmeasured. Leases reserve before
   dispatch and release on every terminal path. Global task cap enforced. Warm/cold
   first-token budgets respected. Single-task plans skip duplicate synthesis.
3. **Worker trust.** Signed enrollment, heartbeat, task, cancel, result envelopes. Result
   accepted only from the assigned node. Atomic claims, sequence-checked progress, payload
   caps. Task types allow-listed. Revocation blocks claims. Envelope expiry and
   assigned-node binding hold. No secrets in logs or errors.
4. **Auth boundaries.** `/api/v1/admin/*`, DemicDB, and world-map detail stay admin-only.
   Client tokens get 403; inference keys stay on `/v1`. Keys hashed, rate-limited,
   revocable. No secrets in browser assets. DemicDB identifiers validated from the live
   catalog; values bound; views read-only.
5. **Chat and privacy.** Conversations, memory, RAG, and keys are per-user. Personalized
   users bypass shared cache. Web/RAG-grounded answers are not long-cached. Conflict
   guardrails run. OAuth access tokens unpersisted. Fallback worker -> server model ->
   explicit error works. Cached answers stream without a misleading cache label.
6. **Frontend.** Static pages CSP-safe, no inline script/style or CDN. Admin/DemicDB
   self-contained. Existing UI preserved unless requested. Mobile, focus, contrast,
   reduced motion. Untrusted Markdown/code escaped. No heavy assets on modest hardware.
7. **Tests, docs, release.** Regression test for every bug; tests assert the invariant.
   Live/GPU tests opt-in; no developer `.env` or real data. Docs, changelog, and versions
   aligned (`racon/version.py`, `apps/cli/package.json`). Migration, worker compatibility,
   and rollback considered.

## Output

```markdown
## Verdict
Approve / request changes / needs investigation

## Findings
### High
- `path:line`: issue, impact, fix, test.
### Medium
...
### Low
...

## Checked
Invariants and areas checked with no findings.
```
