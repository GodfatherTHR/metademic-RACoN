# RACoN prima.cpp + FLOPs/Watt Credits Master Plan

**Status:** Proposed implementation plan (not yet built).
**Scope:** Integrate `OpenCPIL/prima.cpp` for multi-device model-parallel serving of larger GGUF models; add a measured FLOPs-per-Watt reciprocal credit system that rewards efficient AI workstations; and sequence all remaining RACoN use-case work from `RACON-USE-CASE-IMPLEMENTATION.md` through a multi-agent delivery process.
**Source tree:** `/home/jaz/Desktop/RACON-LINUX-KIT/publish-metademic-RACoN` (current HEAD `78b7d4d`, desktop 2.1.1 / CLI 1.9.1).
**Related docs:** `/home/jaz/Desktop/RACON-LINUX-KIT/RACON-USE-CASE-IMPLEMENTATION.md`, `docs/API.md`, `docs/MOBILE_APP_PLAN.md`, `docs/ARCHITECTURE.md`, `docs/CAPACITY_AND_RUNTIME.md`, `docs/WORKER_PROTOCOL.md`, `docs/SECURITY.md`, `docs/RESEARCHMESH.md`.

---

> ## Revision 2 — Custom RACoN Mesh Runtime (primary path)
>
> **Decision:** do not depend on `prima.cpp` as the production runtime. Instead build **RACoN Mesh Runtime (RMR)**, a RACoN-native model-parallel runtime that takes prima.cpp's ideas (heterogeneous profiling, automatic layer placement, weak-node exclusion, low-memory mmap loading, prefetching/layer-split serving, rank-0 OpenAI API) and implements them on top of **llama.cpp's official RPC backend** (`ggml-rpc-server`/`rpc-server` worker ranks + `llama-server --rpc ... -sm layer -dev RPC... -ts ...`). RACoN already ships RPC-capable llama.cpp assets and has an experimental `racon/cluster/*` and `backend/racon/distributed/bridge.py` layer-RPC path that can be promoted into the coordinator-managed runtime.
>
> **Why custom instead of prima.cpp:**
> - prima.cpp is research-grade and adds new external build dependencies (HiGHS, libzmq, custom fork); Windows is unsupported, CUDA-only support is documented, and its ZMQ ring/auth model is not integrated with RACoN's signed worker plane.
> - llama.cpp RPC is already part of the llama.cpp release we pin and verify (`ggml-rpc-server` is present in the managed archives), speaks OpenAI on the head, and is exercised by existing RACoN cluster tests.
> - We need RACoN-owned control over layer planning, worker trust, model hash verification, leases, telemetry, credits, privacy tiers and cancellation. Owning the planner/supervisor lets us deliver all of those without waiting on upstream.
>
> **RMR architecture:** coordinator `MeshOrchestrator` (placement, leases, preflight, launch/health/teardown, routing) + Python/Node `MeshPlanner` (heterogeneous memory/GPU/compute/link model → deterministic layer windows per node) + worker `mesh` launcher (controls local `rpc-server` and forwards head streaming through the signed task plane) + measured telemetry → FLOPs/Watt credit ledger. `racon/cluster` existing head/supervisor code is the starting implementation to harden, not a separate product.
>
> **First spike (W0):** validate 2-node llama.cpp RPC across Linux/macOS (and Windows if available) with a real GGUF, check startup/layer split/streaming/cancel/ports/failure, and record hardware measurements. If RPC itself fails on a target platform, fall back to single-node serving on that platform with explicit error (`mesh_unsupported`) rather than silently using a weaker path.

## 0. Executive decision

1. **Build custom RACoN Mesh Runtime (RMR) on llama.cpp RPC; treat prima.cpp as a reference design, not a dependency.** The custom runtime uses the official `rpc-server` workers plus a loopback-bound `llama-server` head with layer split (`--rpc`, `-sm layer`, `-dev`, `-ts`), adding our own heterogeneous planner, weak-node exclusion, preflight, leases, model SHA verification, streaming/cancel routing and FLOPs/Watt credits. Upstream prima.cpp's ring/ZMQ/HiGHS/CUDA-only implementation is not required in the critical path; its ideas (profiling, layer windows, prefetch, selection) are incorporated natively.
2. **Two serving lanes:**
   - **Single workstation / single node:** existing llama.cpp serving path remains the default; a high-end AI workstation can serve larger models as one node and advertise its measured efficiency for higher credit weight.
   - **Owner model-parallel cluster:** a user combines their own devices into one virtual serving node; RACoN reserves nodes, launches prima ranks over a private overlay/LAN, routes chat through the rank-0 worker, and distributes earned credits by verified per-rank contribution × efficiency.
3. **Do not expose prima ZMQ ports to the public internet.** Control plane stays on RACoN's outbound, signed worker protocol (NAT-friendly); data plane runs only over LAN/WireGuard/Tailscale/private overlay with explicit preflight checks and firewall guidance.
4. **Credits use measured inputs only:** measured tokens/model FLOPs and measured power/energy where hardware sensors exist. Unmeasured values stay `None`; they never get invented or silently replaced by estimates. FLOPs/Watt is a capped, fairness-bounded multiplier—not an open-ended payout. Credits are internal non-withdrawable compute units now; fiat conversion is a future, separately gated compliance/payments feature.
5. **Delivery is contract-first and multi-agent:** freeze schemas, APIs, state machines and invariants before parallel implementation; split work by non-overlapping file ownership; run independent review/security/QA gates; ship every phase behind flags with forward-only-safe migrations and explicit acceptance gates.
6. **“No mistakes” is achieved by verification, not assumption:** a Phase 0 spike must build and run prima.cpp on real Linux/macOS/CUDA hardware before implementation commits to the runtime design. Until then, all prima performance/capability claims are upstream claims to be validated.

---

## 1. Current baseline (facts to preserve)

### 1.1 RACoN already has

- Public OpenAI-compatible surface: `/v1/chat/completions`, `/v1/completions`, `/v1/models`, `/v1/models/{id}`, `/v1/me`, streaming SSE, tools, rate limits, CORS, request IDs (`backend/racon/api/routes_engine.py`, `backend/racon/api/app.py`).
- Accounts/API keys: Google/email web accounts in PostgreSQL, one active `rk_` API key per user (DB partial unique index + transactional rotation), desktop/mobile device auth, owner identity on enrolled nodes (`web_chat_users`, `api_keys`, `nodes.owner_user_id` via `backend/racon/network/account_identity.py`).
- Worker protocol: signed Ed25519 enrollment/heartbeat/task envelopes, trust states, invites/join code, task leases, progress/report/cancel (`protocols/models.py`, `racon/coordinator/{registry,tasks,leases}.py`, `backend/racon/api/routes_worker.py`, `apps/cli/worker.mjs`).
- Single-node llama.cpp runtime with managed checksum-verified downloads (`apps/cli/llama.mjs`, `apps/cli/worker.mjs`, managed path under `<data>/tools/llama.cpp/<tag>/<platform>`), GGUF model manager/catalog (`racon/models/*`), Ollama fallback.
- Async DAG jobs, orchestration service/planner/synthesizer, deterministic scheduler objectives, admin console, web chat + RAG + voice, desktop app, CLI agent, research mesh sibling codebase (`researchmesh/`) with an isolated credit-ledger prototype.
- Experimental llama.cpp RPC cluster path behind `RACON_CLUSTER_ENABLED` (`racon/runtime/cluster.py`, `backend/racon/distributed/bridge.py`), not integrated with coordinator scheduling.

### 1.2 Missing primitives from the use-case audit

From `RACON-USE-CASE-IMPLEMENTATION.md`:

1. Reciprocal credit ledger inside RACoN; ResearchMesh's ledger is separate (`researchmesh/storage.py`, `pricing.py`) and not wired into inference.
2. Privacy tiers/owner-affinity routing (`DataClass` has only `PUBLIC`; owner fields exist but selector ignores them).
3. Verification/reputation/trust counters beyond signatures.
4. Deadlines/priority/energy-aware scheduling; power telemetry is absent.
5. Embeddings runtime/route (`TaskType.EMBEDDING` exists, handler does not; `/v1/embeddings` absent).
6. Batch inference API, model-inference benchmark harness, multimodal pass-through, ResearchMesh deployment merge, website use-case experience.

### 1.3 prima.cpp facts to validate and pin

From upstream README/tree (`OpenCPIL/prima.cpp`, MIT license):

- Forks llama.cpp; builds from source (`make`, `cmake`, `gcc-9+`, `fio`, `libzmq`, `HiGHS`; optional CUDA). Runs on Linux, macOS, Android via Termux; Windows is explicitly not supported yet in the README.
- Rank 0 can run `llama-server`; worker ranks run `llama-cli` with `--world N --rank r --master <head> --next <next> --prefetch [--gpu-mem G]`; rank 0 is the OpenAI-compatible HTTP endpoint.
- Ring communication overlay via ZMQ; README mentions `--data-port` (default 9000) and `--signal-port` (default 10000).
- Auto profiling / layer distribution using HiGHS on rank 0; manual `-lw` layer windows and `-ngl` per-rank GPU layers; `profile-tool`; `--force` prefetch; `/v1/cancel`; dynamic batching (`-np`/`--cont-batching`); speculative decoding.
- Model file required on every rank; SSD recommended; mmap/lazy loading for low memory pressure; claimed model support Llama 3, Qwen 2.5/QwQ, DeepSeek R1, quantizations Q4K/Q6K/Q80/IQ1; CUDA-only GPUs per README (repository also contains ROCm/Intel/Vulkan build scripts—verify against pinned commit, do not assume).
- Upstream is research-grade; pin a commit SHA, verify builds, and do not silently auto-upgrade clusters.

---

## 2. Target architecture

```text
Web / Desktop / CLI / Mobile / API clients
                │  (HTTPS API / SSE; user auth / one rk_ key; mobile session tokens)
                ▼
        RACoN API Gateway
  (routes chat/models/jobs/clusters; owner affinity; policy; no silent fallback)
                │
        ┌───────┴──────────────────────────────────────────┐
        ▼                                                  ▼
  Model-Parallel Orchestrator                       Scheduler / Placement
  (cluster sessions, rank leases,                       (VRAM/RAM/disk/trust/
   preflight, failover, teardown)                        owner/energy/load)
        │                                                  │
        │ signed outbound worker control                   │
        ▼                                                  ▼
  Worker ingress (HTTPS, Ed25519)  ◄────────── PostgreSQL (nodes, clusters,
        │                                       sessions, telemetry, credits,
        ▼                                       ledger, audit)
  ┌────────────────────────────────────────────────────────────┐
  │ Worker node service (CLI/Desktop)                          │
  │  • single-node llama.cpp/ollama serving (existing)         │
  │  • prima.cpp launcher (opt-in)                             │
  │      rank 0: llama-server bound to 127.0.0.1:local_port    │
  │      rank r>0: llama-cli ring worker                       │
  │  • telemetry sampler: tokens, layer window, FLOPs formula, │
  │    power sensors (RAPL/NVML/ROCm/powermetrics)             │
  │  • local model store + SHA-256 verification                │
  └────────────────────────────────────────────────────────────┘
        ▲                                   ▲
        │ ZMQ data/signal ring over         │
        └── LAN / WireGuard / Tailscale ────┘
            (preflight-validated; never public internet)
```

### 2.1 Core domain objects

| Object | Meaning |
| --- | --- |
| **Workstation node** | A user-owned high-performance node (GPU/CPU/RAM/SSD) with verified hardware/profile and measured efficiency metadata. Can serve as a single node or join a cluster. |
| **Model cluster** | Named group of nodes owned by one account (v1), policy `owner_only` (default), later `trusted_group` / `public_pool`. Holds model id/hash and ring membership. |
| **Cluster member** | `(cluster_id, node_id, rank, role=head|worker, overlay_address, hardware_profile, status)`. |
| **Cluster session** | One live run of a cluster: model SHA, ranks, layer windows, ports, state, lease, health, endpoint routing, start/end timestamps. |
| **Cluster request** | One inference request routed to a ready cluster; tracks streaming, cancellation, usage, credit accounting. |
| **Usage event** | Immutable measured record for a node/rank: tokens, FLOPs formula, duration, power/energy, source, confidence, request/session ids. |
| **Credit ledger** | Double-entry PostgreSQL ledger: accounts, holds/escrow, charges, rewards, platform fee, refunds, grants, adjustments. |

---

## 3. RACoN Mesh Runtime design (custom, using llama.cpp RPC)

### 3.1 Runtime packaging and platform validation

**Phase 0 spike gate (must pass before broad implementation):**
- Validate the pinned llama.cpp release assets already used by RACoN: confirm `llama-server` + `rpc-server`/`ggml-rpc-server` exist and run on Linux x64, macOS arm64/x64, and Windows x64 where available; record versions/SHA-256 and any GPU backend (`CUDA`, `Metal`, `Vulkan`, CPU).
- Start one `rpc-server` on node B and a loopback `llama-server` on node A with `--rpc <B>:<port> -sm layer -dev RPC0 -ts <ratio>` on a small GGUF; verify startup, health, OpenAI streaming, cancellation, tool calls, model mismatch/failure, and port exposure.
- Repeat with a 2–4 node heterogeneous ring (LAN/overlay) and capture real measurements: RAM/VRAM peak, startup/load time, TTFT, tok/s, link RTT/speed, layer split, failure behavior. Publish a reproducible spike report; unsupported platforms return explicit `mesh_unsupported`.
- Do not vendor compiled binaries in git. Reuse the existing managed llama.cpp runtime (`apps/cli/llama.mjs` style, `<data>/tools/llama.cpp/<tag>/<platform>/`) and extend discovery to locate both `llama-server` and the RPC server binary (`rpc-server`/`ggml-rpc-server`).
- Keep existing user-provided llama.cpp/RPC binaries and `RACON_LLAMA_DIR`/PATH precedence. No new HiGHS/ZMQ dependency or upstream prima.cpp build is needed for the primary path.
- Capability metadata: `mesh_available`, `mesh_version`/llama tag, `rpc_endpoint`, `rpc_binary`, `overlay_address`, `cuda_available`, `gpu_name`, `gpu_vram_mb`, `compute_capability` (optional), `model_hash_support`.
- `racon/cluster/*` (`config`, `planner`, `head`, `supervisor`, `probe`, `throughput`, `rpc_worker`) is the seed for RMR: promote it under coordinator control, replace static `cluster.json` management with DB-backed owner clusters/sessions, and keep it feature-flagged (`RACON_MESH_ENABLED=false` by default).

### 3.2 Worker capabilities and model checks

Extend worker heartbeat/enrollment capability payload (signed envelope compatible—new optional fields only):
```json
{
  "features": ["streaming_chat", "prima_distributed", "prima_cuda", "power_telemetry"],
  "prima": {
    "version": "pinned-commit",
    "available": true,
    "variant": "cuda",
    "data_port_range": [19000, 19099],
    "signal_port_range": [19100, 19199],
    "overlay_address": "100.64.x.y",
    "disk_read_mbps": null
  },
  "hardware_profile": {
    "cpu_cores": 16, "ram_total_mb": 65536, "gpu_vram_mb": 24576,
    "cuda": true, "measured_efficiency_flops_per_watt": null
  }
}
```

- Model files: coordinator passes model SHA-256 + size + path policy. Each rank verifies local GGUF SHA-256 and size before marking ready. Never launch a rank with a mismatched/missing model; fail preflight explicitly.
- Model compatibility: add a `mesh_compatible` flag/metadata for catalog entries (architecture supported by the pinned llama.cpp runtime; GGUF format; minimum RAM/VRAM; approximate layers/active params needed for the FLOPs formula). Unknown architecture → reject launch with actionable message.
- Disk and RAM: require free disk >= model size (+ temporary/OS headroom), available RAM/VRAM thresholds; let prima profile and choose layer split, with optional manual `-lw/-ngl` override for advanced users.

### 3.3 RMR cluster launch, ports and process lifecycle

Use NAT-friendly control + private overlay data plane (adapted from existing `racon/cluster/head.py`/`supervisor.py` and hardened):

1. **Preflight** (per selected node, before starting): llama/RPC binary version/checksum; model GGUF SHA-256 + size; memory/VRAM/disk thresholds; RPC endpoint/overlay address derived from configured interface (`RACON_OVERLAY_INTERFACE`, e.g., `tailscale0`/`wg0`; reject public/unroutable addresses unless explicit `allow_lan`); port free; pairwise TCP reachability/latency between worker RPC endpoints and head; optional GPU/probe check (`llama-cli --list-devices` / hardware probe); firewall guidance.
2. **Reserve** nodes via coordinator leases; reject a node already used by another session; enforce owner/trust policy.
3. **Start worker `rpc-server` processes** (ranks 1..N-1) on each selected node, bound to the private overlay/interface address, with a validated port range, thread limit and optional cache flag (`-c` memory-cache default off per existing RACoN policy), via a signed `mesh_rank` task. Capture logs; confirm the port is listening and report `READY`.
4. **Start the head** (rank 0) with loopback-bound `llama-server`:
   ```text
   llama-server -m <model_path> --alias <cluster_alias> --host 127.0.0.1 --port <loopback_port> \
     -ngl <worker_layers + optional head gpu layers> -c <context> -t <threads> \
     --no-webui --jinja --api-key <ephemeral-internal-key> \
     --rpc <rpc1>,<rpc2>,... -sm layer -dev RPC0,RPC1,... -ts <ratio1>,<ratio2>,...
   ```
   Worker list/order/`-ts` layer ratios come from RMR's deterministic planner (derived from existing `racon/cluster/planner.py` + measured profile), not external HiGHS. Optional manual `-lw`-style layer override maps to validated RPC ratios. If all layers fit on the head, skip RPC splitting (single-node lane).
5. **Readiness:** poll loopback `/health` on the head worker with stall detection based on log growth/load progress (existing `HeadServer._wait_ready` pattern); verify every selected `rpc-server` process stays alive; if a worker cannot be reached/slow, fail explicitly or re-plan with remaining healthy nodes only under an explicit policy (never hide a dropped node).
6. **Serving:** head worker claims a `mesh_chat`/`model_parallel_chat` task (or cluster request), calls local `http://127.0.0.1:<loopback_port>/v1/chat/completions` with the validated OpenAI payload, streams SSE deltas through the existing task progress plane/coordinator gateway to the client. No inbound public port on the head.
7. **Cancellation:** client disconnect/stop → coordinator cancels request → head worker aborts local HTTP/SSE; if unresponsive, terminate the session per policy; queue cancellation to worker control tasks; all progress/report paths idempotent.
8. **Teardown:** stop head then worker rpc-server processes, release leases, persist session logs tail/usage/credit events, clear endpoints. Lease expiry on any rank triggers failure/teardown. Orphan worker processes are killed on restart/re-enroll.
9. **Supervision/limits:** dedicated process group/cgroup where possible; cap memory/CPU/GPU/disk/threads; never run as root (except documented power helper); no arbitrary shell/env injection from API; RPC/HTTP ports validated and bound to private/loopback addresses only.

### 3.4 Worker code seam

Recommended new module `apps/cli/prima.mjs` (mirrors `apps/cli/llama.mjs`) plus coordinator runtime adapter in `racon/runtime/prima.py` (or `backend/racon/runtime/prima/`):
- discover/install/pin runtime, detect CUDA variant, return `llama-server`/`llama-cli` paths;
- build launch specs (command args, env, ports, ring peers) from a coordinator-approved plan;
- spawn/supervise processes, readiness probe, cancellation, log ring buffer;
- adapter in worker task runner for new task type(s) (see §4);
- tests using fake `llama-server`/`llama-cli` binaries (no GPU required).

---

## 4. Distributed orchestration design

### 4.1 Cluster policy and ownership

- **v1 default:** `owner_only` clusters. Every member node must have `nodes.owner_user_id == requester_user_id` (linked via the existing account owner flow) unless an admin explicitly invites/assigns nodes. This prevents accidental cross-owner activation leakage on untrusted networks.
- **Later policies:** `trusted_group` (explicit allowlisted member accounts/nodes), `public_pool` (operator-consented nodes, privacy/data-class rules apply).
- Cluster requests requiring private data never fall back to public/single-node workers. If no owner cluster is ready, return explicit error (`no_cluster_ready` / `cluster_unavailable`).

### 4.2 Placement and topology

Scheduler constraints:
- owner policy match; node trust `approved` and online; `prima_distributed` + variant compatible with model;
- model file verified on node; free RAM/VRAM/disk thresholds;
- overlay reachability between candidate peers; optional latency/bandwidth probe; port availability;
- reserve slots/leases for the whole session; reject if node busy or already in another cluster.

Rank ordering:
- Rank 0 = head chosen by best combination of connectivity, local API capability, and memory/GPU; remaining ranks ordered deterministically for ring stability (e.g., by overlay RTT/ID) with a stable plan stored in the session record.
- Upstream auto-profiling may remove weak nodes. The orchestrator stores the requested topology and waits for readiness; if upstream drops a node, either re-form a fresh session with the remaining healthy set (explicit policy) or fail with a clear diagnostic—never claim the original N-node topology is healthy.

### 4.3 Session state machine

```text
REQUESTED → PREFLIGHT → RESERVED → PROVISIONING_MODEL → STARTING_WORKERS
  → STARTING_HEAD → READY → SERVING → DRAINING → STOPPING → STOPPED
                     │          │
                     └──────────┴──► FAILED (reason, per-rank detail) → STOPPING
```

- Transitions are persisted with timestamps/actor (`user|scheduler|worker|watchdog`).
- Heartbeats from each node while in a session; coordinator lease TTL (e.g., 30–60s, renewed every heartbeat); stale rank → `FAILED` + teardown; session start deadline; max session TTL/idle timeout configurable.
- One active serving session per cluster initially; explicit restart creates a new session id; no overlapping ports.

### 4.4 Protocol additions (backward compatible)

- Preserve existing `EnrollmentRequest.payload_bytes` behavior: new capability fields only in optional fields included when present, as prior features were handled.
- Add signed cluster control messages or task types:
  - `cluster_preflight` (input: model hash/metadata, peer addresses/ports, policy; output: verified node capabilities)
  - `cluster_rank` (long-lived task: role, rank, world, master, next, model path/hash, ports, limits; progress events: starting/ready/health/error/stopped)
  - `cluster_chat` / `model_parallel_chat` (request id, messages/options, max tokens; progress deltas; result)
  - `cluster_cancel` / control command on heartbeat (`cancel:<session_id>`), mirroring existing task cancel conventions.
- New optional fields/feature flags must not break older workers/coordinators: older workers simply never advertise `prima`; older coordinators ignore unknown task types cleanly. Add protocol version negotiation/feature gates.
- Worker result/progress envelopes remain signed/integrity-checked; validate session/rank/request ownership and replay prevention (nonce/expiry) as with existing tasks.

### 4.5 Gateway/API routing

- Register ready cluster sessions as model endpoints in `GET /v1/models`, e.g.:
  - `racon-cluster:<cluster_id>` (owner-selected cluster)
  - `racon-mp:<model_id>@<cluster_id>` (explicit)
  - optionally `racon` auto-routing can select a ready cluster for large-model requests when policy allows; explicit cluster model ids never silently fall back.
- `/v1/chat/completions` and `/v1/completions` recognize cluster ids through the network gateway; stream SSE/tool chunks identically to single-worker path; expose `racon` metadata (`mode: "model_parallel"`, cluster id, rank count, model, duration) without leaking owner/private network addresses.
- Public API request routing to a cluster requires the requester account (or bearer API key owner) to be authorized by cluster policy; owner-only clusters are not exposed to other accounts.
- Deadlines/priority fields should be designed now (optional request fields) so scheduler integration does not require a later API break (see §8 Phase D4).

### 4.6 Failure matrix

| Failure | Detection | Response |
| --- | --- | --- |
| Worker rank disconnects mid-token | rank heartbeat/exit + head/session health + request lease | fail request with explicit error; capture logs; tear down session; optional auto-reform only if policy allows and new session id |
| Rank 0 (head) dies | head task exit/health probe | terminate workers, fail active requests, release leases, mark cluster FAILED (no silent single-node fallback) |
| Slow node / prefetch stall | startup/readiness timeout or slow progress; upstream may drop node | preflight profiling + timeout; store diagnostics; operator can re-form with fewer nodes or manual `-lw/-ngl` |
| ZMQ port blocked / NAT | preflight TCP probe / startup failure | reject before launch with peer-specific port/overlay guidance; never expose public ports automatically |
| Model missing/mismatch | SHA/size verification | fail preflight with node/model detail; do not start partial cluster |
| Coordinator restarts | persisted sessions + leases; workers reconnect/re-enroll | recover state: READY/SERVING sessions without valid leases transition to FAILED/cleanup; workers terminate orphan children; no duplicate sessions |
| Duplicate/late result/progress | idempotency keys/task ids/sequence numbers | ignore duplicates; never double-charge/reward |
| Cancel during startup/stream | session/request cancel command | kill/stop processes; refund holds; mark CANCELLED; idempotent |
| Version mismatch | capability/version handshake | reject cluster with explicit version mismatch; single-node path unaffected |

---

## 5. FLOPs per Watt credit system

### 5.1 Principles

- Credits are a **coordination/contribution unit**, not money. No cash-out is enabled until a separate legal/compliance/payments decision and feature gate.
- Every credit event derives from **measured or verified inputs** with metadata (`source`, `confidence`, `formula_version`). Missing measurement → `None`; never fabricate power/efficiency/flops.
- High-efficiency AI workstations earn **more credits per unit of useful work** than inefficient low-end workers because the efficiency multiplier favors FLOPs/Watt, but the multiplier is bounded and transparent so low-resource participants can still participate (paper governance guardrail).
- Accounting is double-entry, idempotent, auditable, and non-negative for spendable balances; pending rewards can be vested.

### 5.2 Metering inputs

**Useful compute (FLOPs):**
- Model metadata from GGUF/config: architecture, total params, active params (for MoE), layer count, layer weights/param distribution if available.
- Token counts from rank-0 server `usage` (prompt + completion tokens; never estimate if absent unless model formula explicitly marks approximate? Policy: require reported token counts for reward; otherwise reward `None`/pending).
- Formula (versioned):
  - Dense model: `useful_flops ≈ 2 * active_params * (prompt_tokens + completion_tokens)`; optionally add attention-term correction if model metadata provides context/hidden size; record `formula_version`.
  - MoE: use active params per token; never multiply total params by tokens.
  - Multi-rank: each rank's assigned layer window (`-lw`/profiled windows) determines fraction of model layers/params it computed: `rank_flops = useful_flops * rank_param_fraction`; if layer windows unavailable/unknown, mark rank split unknown and do not invent splits. Sum of rank fractions must equal 1 within tolerance.
- Prefill vs decode may be recorded separately; combined useful FLOPs remains auditable.

**Power / energy (Watts):**
- Sample real power during the actual task window from platform sources:
  - Linux CPU: Intel RAPL / AMD `amd_energy`/RAPL sysfs domains; package + DRAM where available.
  - GPU: NVIDIA NVML (`nvmlDeviceGetPowerUsage`), ROCm SMI if supported; Apple powermetrics (`powermetrics` requires elevated privileges, helper with explicit consent) or documented "unavailable".
  - Do not count idle baseline as work; record both device power and scope (package/GPU/whole-machine) and `energy_wh = mean_watts * duration_hours` (or integrated energy delta from sensors).
- If no sensor/permission: `avg_power_w=None`, `energy_wh=None`, `flops_per_watt=None`, `efficiency_multiplier` uses baseline **1.0** (policy documented), and environmental reporting says unknown. Never derive fake watts from TDP unless operator explicitly labels a static model estimate and it is not used for bonus credit (decide: not used for bonus).
- Sensor drift/anomaly checks; cap absurd values; record sampling interval/count.

### 5.3 Credit formula (initial configurable model)

For each accepted unit of work (request/task/session) per node/rank:

```text
useful_flops = formula_version * model_metadata * reported_tokens
if useful_flops is None or tokens missing: no reward (pending/unknown)
base_credits = useful_flops / 1e12 * BASE_RATE          # normalised to TFLOP units
if measured_flops_per_watt is not None:
    eff_ratio = measured_flops_per_watt / REFERENCE_FLOPS_PER_WATT
    efficiency_multiplier = clamp(eff_ratio ** 0.5, MIN_MULT=0.5, MAX_MULT=3.0)
else:
    efficiency_multiplier = 1.0   # no fake bonus
reward_pending = base_credits * efficiency_multiplier
# global/account/task caps, daily caps, anomaly overrides applied here
```

- `BASE_RATE`, `REFERENCE_FLOPS_PER_WATT`, `MIN_MULT`, `MAX_MULT`, caps and platform fee are config values, calibrated from Phase 0/benchmark data and documented in the admin UI; no magic hidden numbers.
- Workstation example: an efficient GPU workstation measured at a high FLOPs/Watt gets multiplier >1 (up to cap) for the same useful work compared to a low-efficiency node; raw speed already yields more work/tokens per hour, efficiency adds a fair bonus. A slow-but-efficient CPU node still earns baseline credits, not zero.
- Multi-rank cluster: each rank receives its measured share (`rank_flops` × its efficiency multiplier), minus a transparent coordinator/platform fee (configurable, e.g., 0–25%; decide with product); requester pays the total escrowed charge.
- Vesting/probation: new nodes' rewards pending for a configurable period; anti-fraud review can hold/adjust with audit entries. Self-consumption (same account consuming its own cluster) may be net-zero or fee-only to prevent circular credit farming; decide policy.

### 5.4 Ledger and lifecycle

Double-entry PostgreSQL ledger (single currency `RCC`):
- `credit_accounts(user_id, balance_available, balance_pending, lifetime_earned, lifetime_spent, updated_at)`
- `credit_ledger_entries(id, account_id, entry_type [grant, hold, charge, reward_pending, reward_vest, fee, refund, adjustment], amount, currency, ref_type, ref_id, idempotency_key UNIQUE, metadata_json, created_at, created_by)` — append-only; balances updated in same transaction via row locks; every entry linked to counterpart/platform account.
- `credit_holds(id, user_id, ref_type, ref_id, amount, state [held, captured, released], expires_at)` for request escrow.
- Flow for an inference request:
  1. Estimate max charge from model/token budget; if not free/grant, place hold/escrow atomically (insufficient balance → `402`/policy error).
  2. On accepted completion: capture charge from requester; allocate reward pending to each contributor rank per usage events; platform fee entry; release unused hold.
  3. On failure/cancel before work accepted: release hold/refund; no reward.
  4. After vesting/validation: move pending reward to available.
- Idempotency: each request/task/rank/result has deterministic idempotency key; duplicate worker reports/late retries produce exactly one ledger transaction.
- Admin APIs/UI for balances, ledger, grants, adjustments, holds, anomaly flags; user account summary; audit log immutable.

### 5.5 Anti-fraud, anti-Sybil, and future cash-out

- **Hardware/telemetry trust:** benchmark/probe calibration, cross-check claimed model metadata vs GGUF hash, GPU/power sensor presence, node fingerprint, IP/device diversity; mark unverified sensors and cap bonus until verified.
- **Contribution integrity:** signed results/tasks already; require server-issued workload challenges for benchmark probes; spot checks/sampled re-execution for suspicious nodes; model hash enforcement; rate-of-credit anomaly detection; new-node probation; self-dealing detection; cluster reward split reconciliation.
- **Sybil:** account ownership (one `rk_` key per user), device/email/Google/Apple identity (mobile sessions), rate limits, no credit for zero-work/failed tasks, minimum work thresholds, pending vesting, appeal/admin review.
- **Future money conversion:** strictly separate phase after product/legal sign-off:
  - internal credits remain non-transferable first; later an operator/treasury conversion policy with KYC/AML, sanctions, tax reporting, payment processor integration, fraud/chargeback handling, jurisdiction gating, and audited withdrawal ledger.
  - Ledger schema should include external-settlement reference fields but no withdrawal endpoints until compliance gate is met. Never advertise cash-out as available now.

---

## 6. Data model and API contracts (proposed)

### 6.1 PostgreSQL tables (coordinator DB; SQLAlchemy + additive migrations, SQLite-compatible where tests need it)

- `model_clusters`: id, owner_user_id, name, policy (`owner_only|trusted_group|public_pool`), model_id, model_sha256, model_size_bytes, state, settings_json, created_at, updated_at.
- `model_cluster_members`: id, cluster_id, node_id, rank, role (`head|worker`), overlay_address, prima_variant, status, hardware_snapshot_json, joined_at; unique `(cluster_id,node_id)` and `(cluster_id,rank)` active.
- `model_cluster_sessions`: id, cluster_id, model_id/model_sha256, state, topology_json, layer_windows_json, ports_json, requested_by, lease_expires_at, started_at, ready_at, ended_at, error_code/message, usage_summary_json.
- `model_cluster_ranks`: session_id, node_id, rank, pid, overlay_address, ports, state, readiness_at, layer_window, ngl, last_heartbeat_at, error.
- `node_hardware_profiles` (or extend `nodes` nullable columns): node_id, cpu_model/cores, ram_total_mb, gpu_name/vram_mb, cuda, prima_version/variant, disk_read_mbps, measured_flops_per_watt, power_sensor_sources_json, benchmarked_at.
- `compute_usage_events`: id, session_id/request_id/task_id, node_id, rank, model_sha256, prompt_tokens, completion_tokens, useful_flops, formula_version, duration_ms, avg_power_w, energy_wh, power_source, flops_per_watt, efficiency_multiplier, source (`measured|reported|unknown`), created_at; unique idempotency key.
- `credit_accounts`, `credit_ledger_entries`, `credit_holds`, `credit_anomaly_flags` (see §5.4).
- Keep existing nodes/api_keys/worker tables intact; add nullable fields only; new tables backward compatible; migrations run at coordinator init and documented in `db/schema-postgres.sql`/migration scripts; no destructive changes.

### 6.2 API endpoints (v1)

**Account/cluster management (authenticated web/mobile session or admin as appropriate):**
- `POST /api/v1/clusters` `{name, model_id, model_sha256, policy}` → create owner cluster.
- `GET /api/v1/clusters`, `GET /api/v1/clusters/{id}`
- `POST /api/v1/clusters/{id}/nodes` `{node_ids:[...]}` (owner check; validate nodes)
- `POST /api/v1/clusters/{id}/start` (optional manual `layer_windows`, `ngl`, timeout) → session id/state
- `POST /api/v1/clusters/{id}/stop` / `POST /api/v1/clusters/{id}/sessions/{sid}/cancel`
- `GET /api/v1/clusters/{id}/sessions/{sid}` (state, ranks, errors, metrics; no raw secrets)
- `GET /api/v1/nodes/{id}/hardware-profile` / `POST /api/v1/nodes/{id}/benchmark` (calibration; admin/owner).

**Inference routing:**
- `/v1/models` adds cluster endpoints (`racon-cluster:<id>`, `racon-mp:<model>@<cluster>`), with capability metadata (`model_parallel`, `ranks`, `state`).
- `/v1/chat/completions` / `/v1/completions` accept cluster model id; owner-only policy enforced; errors explicit (`cluster_not_ready`, `cluster_policy_denied`, `no_cluster_worker`, `cluster_model_mismatch`).

**Worker control:** signed messages/tasks described in §4.4; existing `/enroll`, `/heartbeat`, `/tasks/*` remain; add optional capability fields and new task types.

**Credits:**
- `GET /api/v1/account/credits` (available/pending/lifetime, recent ledger)
- `GET /api/v1/account/usage` (per model/node/period, measured/unknown)
- Admin: `GET /api/v1/admin/credits/accounts`, `GET /api/v1/admin/credits/ledger`, `POST /api/v1/admin/credits/grant|adjust`, `POST /api/v1/admin/credits/anomaly/{id}/resolve` (admin token only).

All routes obey existing auth boundaries: `rk_` inference only; web/account sessions for owner actions; admin token for operator adjustments; no connection secrets in responses/logs.

### 6.3 Worker/API observability

Structured logs with request/session/cluster/rank ids; admin cluster page showing state, rank health, model hash, ports (redacted from public), errors, usage/credits; metrics counters for cluster start success/failure, time-to-ready, rank drops, credit ledger operations; no secrets in logs.

---

## 7. Master plan — all implementation workstreams

Each workstream has one owner role, non-overlapping files, contract tests and a feature flag; integration checkpoints follow dependency order. Use `RACON_MODEL_PARALLEL_ENABLED` (default off) and `RACON_CREDITS_ENABLED` (default off/observe-only first) to ship safely.

### W0 — Baseline, contracts, spike (must complete first)

**Owner:** software-architect + runtime-ml-engineer + qa-test-engineer.
- Freeze invariants from use-case doc; baseline test run; create contract docs/interfaces: cluster domain model, worker protocol additions, DB DDL draft, API schemas, credit formula/telemetry schema, state diagrams.
- Run the **RMR Phase 0 spike** using existing pinned llama.cpp RPC binaries (2-node `rpc-server` + `llama-server --rpc -sm layer -dev -ts` over LAN/overlay; small GGUF; verify streaming/cancel/tools/ports/failure; capture hardware/profile/power sensor availability). Record actual test evidence; if RPC fails on a platform, document explicit `mesh_unsupported` and fallback.
- Extend existing `racon/cluster/{head,supervisor,planner}.py` contracts into RMR; define fake `rpc-server`/`llama-server` fixtures and fake power telemetry.
- Deliverable: contract ADRs + spike report + failing test fixtures for fake mesh runtime and fake telemetry.
- Exit gate: prototype evidence; contracts reviewed by architect/security/QA; no code depends on unverified runtime assumptions.

### W1 — Privacy tiers, owner affinity, trusted pools (from use-case doc P1-A)

**Owner:** distributed-systems-engineer + backend-engineer + security.
- Extend `DataClass` safely (optional signed payload fields, no breaking old signatures) with `PRIVATE`/`SENSITIVE`; owner-affinity routing using `nodes.owner_user_id`; trusted pool marker; enforce in gateway/selector/orchestrator/web chat; no silent fallback for private requests; explicit 503 errors; admin visibility; tests.
- Cluster v1 defaults to owner-only; W1 primitives power `owner_only` policy enforcement.

### W2 — Worker capability + workstation identity + power telemetry

**Owner:** runtime-ml-engineer + distributed-systems-engineer + backend-engineer.
- Capability advertisement (prima/CUDA/overlay/power sensors); workstation registration metadata; hardware profile persistence; power sampler module with source provenance; benchmark/calibration command; optional helper for powermetrics/permissions; telemetry ingestion to DB; missing sensor = None.
- Add hardware classification (“workstation” vs ordinary worker) based on measured/profile data with policy transparency; node benchmark task type.

### W3 — Reciprocal credit ledger (from use-case doc P1-B)

**Owner:** backend-engineer + product-research-lead + security.
- Implement PostgreSQL accounts/ledger/holds/usage events with idempotency and double-entry transactions; wire request escrow/capture/reward/refund into inference and cluster completion paths; grants, admin adjustments, balance/usage APIs; observe-only shadow mode first (compute entries without blocking requests), then enforce.
- Anti-gaming/vesting/caps/anomaly flags; no cash-out endpoints; document future compliance boundary.
- Tests: duplicate results, retries, cancel/refund, concurrent requests, insufficient balance, precision/units, no fabricated metrics.

### W4 — RACoN Mesh Runtime (RMR) runtime integration

**Owner:** runtime-ml-engineer + devops-sre-engineer.
- Promote/harden `racon/cluster/{config,planner,head,supervisor,probe,throughput,rpc_worker}.py` into coordinator-managed RMR: extend managed llama.cpp runtime discovery to locate `rpc-server`/`ggml-rpc-server` + `llama-server`, validate versions/checksums, and expose capability/preflight checks.
- Add worker-side `mesh` launcher/supervisor (new Node module `apps/cli/mesh.mjs` + Python adapter parity as needed): launch `rpc-server` ranks bound to overlay/private address, launch loopback head `llama-server --rpc ... -sm layer -dev ... -ts ...`, readiness/log monitoring, cancellation, teardown, orphan cleanup, model hash verification, fake-binary tests.
- Expose runtime/mesh status in desktop/CLI; explicit `mesh_unsupported` fallback on unsupported platforms; feature flag `RACON_MESH_ENABLED=false` default.
- Coordinate with W5 on task/control contracts and W3 on telemetry events.

### W5 — Model-parallel cluster orchestration and routing

**Owner:** distributed-systems-engineer + backend-engineer + runtime-ml-engineer.
- DB models/migrations; cluster/session/rank state machine; scheduler placement constraints; leases/heartbeats/timeout/recovery; gateway routing/streaming/cancel/no-fallback rules; cluster APIs; admin/CLI controls.
- Implement signed task/control types and backward-compatible protocol tests; NAT/overlay preflight; failure injection tests.
- Deliverable: owner can create/start/stop a 2-node cluster and chat through RACoN API end-to-end with fake runtime, then real lab hardware.

### W6 — Desktop/CLI/web cluster + credits UX

**Owner:** frontend-engineer + cli-agent-engineer + technical-writer.
- Desktop/CLI: workstation setup wizard, cluster create/member/start/status/stop, rank health, model download/cache verification, hardware profile and efficiency display; explicit Windows unsupported explanation; API docs updates.
- Web chat/profile: cluster selection if authorized; credits balance/usage page; admin cluster/ledger views; no fake metrics.
- Ensure existing desktop 2.1.1 update popup/auth/settings remain intact; tests/build handoffs updated.

### W7 — Embeddings (use-case U4)

**Owner:** runtime-ml-engineer + backend-engineer + frontend-engineer.
- Worker/local embedding execution (`nomic-embed-text-v1.5-Q4_K_M` or validated model), `/v1/embeddings` OpenAI-compatible batch input, network routing and credits metering, tests, docs, API guide update.

### W8 — Batch inference API (U1)

**Owner:** backend-engineer + cli-agent-engineer + qa.
- Batch submit/status/export/cancel contracts over async jobs, priority/idempotency/limits, CLI/script, docs/API tests; credit holds/capture integration.

### W9 — Inference benchmark harness + calibration (U8)

**Owner:** qa-test-engineer + runtime-ml-engineer + product.
- Model-inference benchmark suite (TTFT, tok/s, p95, success, runtime/model/host metadata, power/efficiency if measured), stored reproducible runs; calibrate credit ref values; CLI/reports; no fabricated metrics.

### W10 — Deadlines, priority, energy-aware scheduling, verification/trust counters (P1-C/D)

**Owner:** distributed-systems-engineer + backend-engineer.
- Optional priority/deadline fields in jobs/gateway/cluster requests; scheduler feasibility and explicit deadline miss errors; persisted trust/reliability counters; deterministic verification checks (benchmark probe, shard verification, embedding similarity); optional sampled re-execution for suspicious rewards; audit records.

### W11 — ResearchMesh unify / merge (U9, U10)

**Owner:** backend-engineer + devops + product.
- Deploy ResearchMesh alongside/in coordinator; unify accounts/owner identity/API auth; port/merge ledger semantics with W3 (single ledger source of truth, no double accounting); container job/sweep tooling; compose/docs/tests; decide sidecar vs mounted routers per ADR before coding.

### W12 — Remaining use-case enablement (P2-E/F, multimodal, meeting pipeline)

**Owner:** runtime-ml-engineer/backend/frontend per case.
- Meeting transcription pipeline (upload/chunk/STT/summarize, limits), multimodal pass-through fix in CLI worker if vision in scope (preserve image parts; verify runtime), private assistant hardening/owner-affinity defaults, OCR explicitly out or scoped, audit/report use-case statuses honestly.
- Website use-cases experience from `RACON-USE-CASE-IMPLEMENTATION.md` §8: data-driven 24 cases, `/use-cases`, landing cards, CSP-safe vanilla JS, motion/one WebGL element with static fallback, Dockerfile/nginx updates, docs; only mark features live after code evidence.

### W13 — Hardening, pilot, release

**Owner:** security + qa + devops + architect + writer.
- Security audit (ports/overlay/auth/secrets/SSRF/tenancy/credit fraud), load/soak/failure injection, migration/rollback rehearsal, staged feature-flag rollout, pilot on real owner workstations + multi-node lab, governance/AUP/consent wording, docs/runbooks, release notes/manifest/website.

### Dependency graph

```text
W0 (contracts + spike)
 ├─► W1 privacy/owner affinity ───────────────┐
 ├─► W2 capabilities/hardware/power ──┐        │
 ├─► W4 prima runtime ────────────────┼─► W5 cluster orchestration ─► W6 UX/docs
 │                                    │        │
 └─► W3 credits ledger (shadow) ──────┴─► usage/credits wiring ──────┘
 ├─► W7 embeddings ─► W8 batch ─► W10 deadlines/quality
 ├─► W9 benchmarks/calibration ─► credit reference values
 └─► W11 ResearchMesh merge (after W3 contract)
 W12/W13 run after required primitives + continuous security/QA gates
```

---

## 8. Multi-agent execution strategy

### 8.1 Roles and file ownership

| Role | Owns | Must not touch |
| --- | --- | --- |
| **Software Architect** | ADRs, contracts, schema/state-machine/API review, merge arbitration | implementation files unless explicitly assigned |
| **Runtime/ML Engineer** | `apps/cli/prima.mjs`, runtime adapters, model manager, hardware/power probes, fake runtime fixtures | coordinator DB/routes (except PRs agreed with backend) |
| **Distributed Systems Engineer** | `racon/coordinator/*`, cluster orchestrator/state machine, leases, placement, protocol schemas, gateway routing | runtime launcher internals |
| **Backend Engineer** | PostgreSQL/SQLAlchemy models/migrations, cluster/credit APIs, ledger transactions, admin/account routes | CLI process code, website JS |
| **Product/Research Lead** | credit formula policy, UX copy, governance, acceptance criteria, prioritization | code merge ownership |
| **Frontend/CLI Agent Engineers** | desktop/CLI/web cluster + credits/use-case UI, docs links | backend schema without PR |
| **Security/Trust Engineer** | threat model, overlay/auth design, credit anti-fraud audit, security tests | product formula ownership |
| **QA/Test Engineer** | test fixtures/simulators/matrix, failure injection, CI gates | feature implementation |
| **DevOps/SRE Engineer** | build/pin/prebuilt artifact pipeline, compose/systemd, deploy/verify/rollback | application logic |
| **Technical Writer** | docs/runbooks/API/website content from verified code | unverified claims |

### 8.2 Contract-first parallel workflow

1. Architect + product + security draft a **contract pack** per phase: DB DDL/ORM, signed protocol payloads, OpenAPI request/response, state machine, credit formula + precision, feature flags, acceptance tests. Freeze v1 after review.
2. Backend freezes migrations + API stubs; runtime/CLI implements against fake coordinator/contract fixtures; QA builds fakes concurrently; frontend builds against typed mock responses.
3. Parallel implementation waves use separate git worktrees/branches; each workstream only modifies owned paths; shared files (`protocols/models.py`, `storage/models.py`, `routes_engine.py`, `gateway.py`) require architect-approved PR order, never simultaneous edits.
4. Integration checkpoints: merge in dependency order (contracts → storage → worker/runtime → orchestrator/gateway → UI/docs), run contract + regression + security tests, then enable feature flag in staging.
5. Independent `racon-code-reviewer` / security / QA review before each phase exit; no self-approval; review checks invariants and no fabricated telemetry.
6. “No mistakes” protocol: red/green tests before implementation, deterministic simulators, real-hardware spike gates, shadow-mode credits, rollback flags, migration rehearsal, and staged rollout. Any assumption about upstream prima.cpp must be backed by a test/log, not README alone.

### 8.3 Suggested agent handoff prompts/tasks

- **Architect first:** produce contract pack (this plan → ADR/schema/OpenAPI/protocol draft) and review spike report.
- **Parallel Wave 1:** runtime spike/packaging (W4) + backend ledger (W3 shadow) + privacy/owner affinity (W1) + QA fake fixtures (W0/QA); security reviews threat model in parallel.
- **Parallel Wave 2:** cluster orchestration/routing (W5) + worker capabilities/telemetry (W2) + credits wiring (W3) + CLI/desktop UI (W6).
- **Parallel Wave 3:** embeddings/batch/benchmarks (W7–W9) + deadlines/verification (W10) + ResearchMesh decision/merge (W11) + website/use-cases (W12).
- **Final wave:** pilot/hardening/release (W13); architect/security/QA sign-off; deploy notes.

---

## 9. Testing and verification plan

### 9.1 Test layers

1. **Unit/contract:** protocol payload compatibility, state machine transitions, placement constraints, credit formula units/precision/clamps, power sampler parsing, GGUF hash checks, ledger entries (double-entry invariants).
2. **Simulator/fakes (no GPU needed):**
   - fake `llama-server`/`llama-cli` binaries implementing OpenAI chat/stream/health/cancel and ring handshake fixture;
   - synthetic worker simulator with heterogeneous RAM/VRAM/GPU/CUDA/overlay/ports; tests launch order, preflight failures, weak-node removal, rank crash, blocked port, model mismatch;
   - fake power sensor fixtures with measured/denied/invalid/anomalous readings; assert `None` preserved when missing.
3. **Integration (backend + TestClient):** cluster CRUD/start/stop/status auth/policy, gateway routing/stream/cancel/tools, no silent fallback for owner-only/private clusters, duplicate control messages idempotent, coordinator restart cleanup, credit shadow/ledger transactions, one-key policy untouched, existing `/v1`/auth/desktop/CLI tests green.
4. **Ledger property/concurrency tests:** concurrent charges/holds, duplicate late reports, retry/cancel/refund, insufficient balance, fee/reward split sum zero, precision/rounding policy, unique idempotency keys, row-lock contention, no negative spendable balance.
5. **Real-hardware acceptance lab:** 2–4 Linux/macOS nodes with CUDA/CPU; same LAN/Tailscale overlay; small GGUF then large Qwen/DeepSeek model; verify TTFT/tokens/s, memory pressure, model hash, streaming/tools/cancel, rank failure/restart, measured FLOPs/Watt and credit results; keep results as reproducible artifacts (no invented numbers).
6. **Security tests:** ZMQ/HTTP not publicly exposed; request/port/command validation; owner isolation; token/auth boundaries; SSRF/path traversal; ledger tamper/replay; anomaly detection; secret redaction.
7. **Regression gates:** existing Python test subset from use-case doc + new tests; `apps/cli` Node tests; desktop typecheck/build; `verify.sh`/deploy verify; API compatibility checks; migration up/down rehearsal; feature flags disabled default.

### 9.2 Phase acceptance gates

- **W0:** spike report + contract pack approved; fake fixtures fail as expected.
- **W1/W2:** privacy/owner tests, no-silent-fallback; capabilities/power telemetry tests with missing sensors.
- **W3:** shadow ledger produces auditable entries with zero enforcement; idempotency/concurrency tests; no fiat endpoints.
- **W4:** fake runtime launch/supervision/cancel tests; real 2-node lab readiness; Windows unsupported fallback explicit.
- **W5:** full cluster lifecycle with simulators; failure injection matrix passed; API routing tests; coordinator restart recovery.
- **W6–W12:** feature-specific tests + regression suite + UX/CSP/a11y checks where applicable.
- **W13:** security/QA sign-off, pilot evidence, migration/rollback, flags off by default and staged enablement; docs truthful.

---

## 10. Milestones and definition of done

### Milestone M1 — Contracts + runtime spike (W0)
- [x] partial: RACoN Mesh Runtime foundation modules, DB tables, API endpoints, worker RPC command builders and unit/API tests implemented.
- [ ] real 2-node llama.cpp RPC spike over LAN/Tailscale using managed `ggml-rpc-server` + `llama-server` with a real GGUF; capture measurements and failure behavior.
- [ ] contract pack for clusters/protocol/credits/DB/API; fake process fixtures in place. (Planner/credit contracts and tests started.)

### Milestone M2 — Foundation (W1 + W2 + W3 shadow)
- [ ] privacy tiers/owner affinity enforced with explicit errors; workstation/hardware/power telemetry (measured vs None).
- [ ] credit ledger in observe-only/shadow mode; ledger tests/idempotency; admin/account read APIs.

### Milestone M3 — Model-parallel lane (W4 + W5 + W6)
- [ ] opt-in RACoN Mesh Runtime process supervisor + owner cluster start/stop tasks; 2-node lab chat via RACoN API streaming/tools/cancel; failure/teardown/restart behavior verified.
- [ ] owner-only cluster never falls back silently; Windows explicit unsupported/fallback; no public RPC exposure.
- [ ] measured usage feeds shadow credits; desktop/CLI/UI controls; docs/API updated.

### Milestone M4 — Credits live + use-case primitives (W3 enforce + W7–W11)
- [ ] credits enforce/charge/reward with vesting/caps/anomaly controls; workstation FLOPs/Watt bonus verified with real sensor data; no cash-out.
- [ ] embeddings `/v1/embeddings`, batch API, benchmark harness, deadlines/priority, verification/trust, ResearchMesh unified decision implemented per ADR.
- [ ] use-case statuses updated with evidence; no overclaiming.

### Milestone M5 — Product surfaces + launch hardening (W12 + W13)
- [ ] website `/use-cases` + landing updates CSP-safe; cluster/credits dashboard/admin; meeting/multimodal scope decided/implemented or explicitly deferred.
- [ ] full security/QA/pilot/rollback gates; staged feature flags; release docs/runbooks; final acceptance review.

### Definition of done for mesh + credit feature
- [ ] Owner can register a workstation, create an owner-only cluster, launch a large GGUF across ≥2 devices, stream chat via RACoN `/v1` with tools/cancel, and see cluster/rank health in UI/CLI.
- [ ] Model hash/arch/platform/preflight enforced; unsupported OS/GPU/model fails with explicit actionable errors; no public RPC ports.
- [ ] Usage events contain measured tokens/FLOPs/power with provenance; missing sensors remain None; credits computed by versioned formula, capped, idempotent, auditable; one-active-key/auth invariants preserved.
- [ ] Existing single-node serving still works unchanged when flags are off; all existing regression suites + new tests pass; pilot evidence and docs committed.

---

## 11. Open decisions requiring operator/product approval before build

1. **Cluster membership v1:** strictly owner-owned nodes only, or allow explicit trusted-group invites in v1? (Recommendation: owner-only v1; add trusted groups once privacy tiers/allowlists are proven.)
2. **Runtime distribution:** build-from-source on each node vs signed prebuilt artifacts hosted by RACoN; acceptable license/NOTICE and update cadence. Also confirm GPU build variants to support beyond CUDA (ROCm/Intel/Vulkan scripts exist upstream; validate and scope).
3. **Network transport:** require Tailscale/WireGuard/LAN for prima ring in v1 (no public ports), or invest in an authenticated tunnel/wrapper? (Recommendation: private overlay only v1; never expose ZMQ publicly.)
4. **Credit unit/formula parameters:** base rate, reference FLOPs/Watt, multiplier exponent/clamp, daily/task caps, platform fee %, vesting period, self-consumption policy, whether low-efficiency nodes receive baseline only or small bonus. Must be documented and configurable.
5. **Power measurement policy:** allowed sensor sources/privileged helpers (RAPL/NVML/ROCm/powermetrics), sampling overhead, consent text, what counts as verified vs self-reported. Never use unverified static TDP as bonus.
6. **Future real-money conversion:** jurisdiction/legal/KYC/tax/payment rails; keep as a separate gated phase with no withdrawal endpoints until approved.
7. **AI workstation tier definition:** thresholds/classification (GPU VRAM, RAM, FLOPs/Watt score), privileges (priority lane? model limits? owner-only serving?), and whether workstation owners can opt into public-pool serving.
8. **Model licensing & redistribution:** large GGUF licensing, Hugging Face auth/terms, upstream prima.cpp MIT/llama.cpp notices, model cache storage on each rank.
9. **ResearchMesh strategy:** merge routers into coordinator vs sidecar deployment with unified identity/ledger; avoid two independent credit ledgers.
10. **Privacy of model parallelism:** whether activations/KV flow to other users' nodes in future public pools (requires trust/confidential-computing decision; owner-only avoids cross-tenant exposure in v1).

---

## 12. Immediate next step

The Revision 2 foundation is already implemented (see section 14). Continue with:
1. worker process supervisor + signed mesh task handlers and session start/stop/preflight orchestration;
2. a real 2-node llama.cpp RPC lab spike and measurements report;
3. desktop/CLI controls and account-session auth for cluster APIs;
4. credits vesting/holds/anti-abuse and FLOPs/Watt telemetry collectors.

*This plan is intentionally a living engineering document; update it as spike evidence and pilot measurements replace upstream assumptions.*

## 14. Implementation status — Revision 2 started

**Implemented foundation (feature-flagged, additive; existing architecture unchanged):**

- `racon/mesh/planner.py` — deterministic heterogeneous layer planner: memory caps, compute scores, link latency/bandwidth caps, weak-node drop reasons, manual layer overrides, contiguous coverage validation, and compatibility with existing `racon.cluster.head.build_head_command` (`device_order`, `assignments`, `layers_for`, `worker_ratios`).
- `racon/mesh/credits.py` — versioned FLOPs proxy (`2 * active_params * tokens`), rank layer-fraction splitting, measured FLOPs/Watt efficiency multiplier with caps, missing-measurement handling (never fabricates), pending reward records and balanced double-entry reward transaction builder (requester charge, contributor pending rewards, platform fee).
- `apps/cli/mesh.mjs` — worker-side llama.cpp RPC discovery (`rpc-server`/`ggml-rpc-server` sibling/managed/PATH), private-only endpoint validation, `rpc-server` and loopback `llama-server --rpc -sm layer -dev -ts` command builders, opt-in capability payload (`RACON_MESH_ENABLED=1`, `RACON_MESH_RPC_ENDPOINT`); wired into `apps/cli/worker.mjs` enrollment features/capabilities as `mesh_rpc` + private `rpc_endpoint` only when enabled and available.
- Coordinator storage (`backend/racon/storage/models.py`): additive tables `mesh_clusters`, `mesh_cluster_members`, `mesh_sessions`, `mesh_ranks`, `mesh_usage_events`, `credit_accounts`, `credit_ledger_entries`, `credit_holds` (create_all; no changes to existing tables).
- Coordinator service (`backend/racon/mesh/service.py`) and API (`backend/racon/api/routes_mesh.py`): owner-verified cluster/member CRUD, deterministic planned sessions with rank layer windows, session cancel, credit grants, idempotent reward transactions with shadow/enforced balance mode, usage event recording, pure planner/credit preview endpoints. State-changing cluster/credit endpoints require `RACON_MESH_ENABLED=true`; status/plan/preview remain available for UI dry-runs.
- `apps/cli/mesh.mjs` process supervision: `createRpcServerSupervisor` (private bind, port readiness, early-exit/timeout handling, stop) and `createMeshHeadSupervisor` (loopback-only, health polling, API-key redaction, stop), with unit tests.
- Credit holds: idempotent `hold_credits`, `release_hold`, `capture_hold` with balance reservation and balanced ledger capture transactions (`tests/test_mesh_service.py`, HTTP hold endpoints).
- Real RPC spike (loopback, two processes): SmolLM2-360M (32 layers), llama.cpp b13723 + `ggml-rpc-server`, 16 layers offloaded to RPC0; chat returned `RMR_OK` (39 prompt / 5 completion tokens, 39.26 prompt tok/s, 16.16 gen tok/s). Evidence and limitations: `docs/RMR_SPIKE_REPORT.md`.
- Tests: `tests/test_mesh_runtime.py`, `tests/test_mesh_service.py`, `apps/cli/mesh.test.mjs` (planner, credits, API, ledger idempotency/holds, worker command/supervisor safety). Existing cluster/API/worker suites pass unchanged.

**Implemented UI + deployment slice (Revision 2):**

- **Worker single-node sharing:** `mesh.json` share config (`saveMeshShareConfig`/`readMeshShareConfig`), auto private LAN/Tailscale host detection, GGUF header metadata parser (`inspectGgufMetadata`), and worker startup supervision of `rpc-server`; worker advertises `mesh_rpc` + private `rpc_endpoint` in enrollment when sharing is active; clean teardown on shutdown.
- **Desktop Mesh page (`apps/desktop/src/pages/Mesh.tsx`):** one-switch “Share this computer”, account gate with Google sign-in, local model picker with layer/context metadata, owned-node device picker, head selection, split mode, exact layer map visualization, planned-session start/stop, live local-head card, **Chat with this mesh**, existing cluster list, progress/messages, advanced host/port settings.
- **Desktop bridge (`racon_bridge.mjs`):** `meshStatus`, `meshShare`, `meshClusterCreate/AddMember/RemoveMember/Plan/Sessions`, `meshSessionStart/Stop`; detached loopback mesh head launch with health polling, private state file, graceful stop; `racon-mesh` model added to Chat models and chat streaming routed through local head; `mesh.mjs` added to desktop runtime staging and package files; Windows/macOS handoff source copies synced.
- **Coordinator session lifecycle:** `GET /clusters/{id}/sessions`, `POST /sessions/{id}/start`, `POST /sessions/{id}/stop` (+ error state recording); tests for lifecycle and API.
- **New website UI:** `/mesh.html` dedicated Mesh page with interactive layer-split planner, two-mode cards, security/credit notes and start guide; homepage `#mesh` section + nav/platforms row; `/api.html` Mesh Runtime API section; new Mesh CSS/JS. Live `racon-site` rebuilt and serving `/mesh.html` + `/mesh.js`.
- **Live coordinator deployment:** Mesh backend + tables deployed to `racn-coordinator` with `RACON_MESH_ENABLED=true`; PostgreSQL Mesh/credit tables created; rollback tag `racon-server:rollback-mesh` retained; public `https://racon.metademic.org/api/v1/mesh/status` verified enabled via Node fetch.
- **Verification:** desktop typecheck + Vite production build; bridge mock-coordinator smoke (status/create/add/plan) and fake-llama-server smoke (local head start → streaming `racon-mesh` chat → stop); 26 mesh Python tests; 22 CLI/mesh/worker/package Node tests; existing cluster/API tests unchanged.

**Next connected slices (not yet implemented):**
1. Signed worker task handlers for coordinator-driven rank/head control on remote head nodes, orphan cleanup, and automatic failure/reconciliation/lease enforcement.
2. Cross-host 2-node llama.cpp RPC spike over LAN/Tailscale with a real GGUF; capture link metrics, TTFT/tok/s and failure/restart/cancel matrix.
3. Account-session auth for owner cluster APIs (currently admin/client token API with owner-scoped payloads), desktop/CLI cluster management polish.
4. Credit vesting/anti-abuse enforcement and ledger admin/audit views; FLOPs/Watt telemetry collectors (NVML/RAPL/Apple power) with explicit `power_source`; end-to-end usage-to-credit wiring.
5. Remaining master-plan phases: embeddings/batch/deadlines, ResearchMesh merge, benchmarks, multimodal, use-case status evidence, and mobile surfaces.
