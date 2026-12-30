# RACoN Mesh Runtime (RMR) — Local RPC Layer-Split Spike

**Scope:** validate that the existing llama.cpp RPC layer-split execution primitive works for RMR before building the coordinator/worker orchestration around it.

## Environment

- Host: Linux x86_64, loopback (127.0.0.1), CPU-only
- llama.cpp: `version: 1.2.0-dev (build 13723, commit a08d6ab72)`
- Binaries: `llama-server` and `ggml-rpc-server` from `llama-b13723-bin-ubuntu-x64.tar.gz` (the same release family used by RACoN's managed runtime)
- Model: `SmolLM2-360M-Instruct-Q4_K_M.gguf`
  - Size: 270,590,880 bytes
  - SHA-256: `2fa3f013dcdd7b99f9b237717fa0b12d75bbb89984cc1274be1471a465bac9c2`
  - GGUF metadata: architecture `llama`, 32 transformer blocks, context length 8192, embedding length 960

## Commands exercised

Worker rank (process B):

```sh
ggml-rpc-server -H 127.0.0.1 -p 50061 -t 2
```

Head (process A, loopback-bound):

```sh
llama-server -m /home/jaz/.local/share/RACoN/models/SmolLM2-360M-Instruct-Q4_K_M.gguf \
  --alias rmr-spike --host 127.0.0.1 --port 18081 \
  -ngl 16 -c 1024 -t 2 --no-webui --jinja --api-key spike-key \
  --rpc 127.0.0.1:50061 -sm layer -dev RPC0 -ts 1.0
```

## Result

- Head reached healthy state (`/health`) with 16 of 32 layers offloaded to `RPC0` and the remaining 16 on the head CPU.
- `POST /v1/chat/completions` returned successful content `RMR_OK`.
- Reported usage/timings:
  - prompt_tokens: 39
  - completion_tokens: 5
  - prompt: 993.39 ms / 39 tokens = **39.26 tokens/s**
  - generation: 247.60 ms / 5 tokens = **16.16 tokens/s**
- `ggml-rpc-server` accepted repeated client connections during model load and inference (confirmed in its log), so RPC layer execution was actually exercised, not bypassed.

## Observations / follow-ups

- **Teardown ordering matters:** killing `ggml-rpc-server` before `llama-server` produced a `Remote RPC server crashed or returned malformed response` message while the head cleaned up. The supervisor flow must stop the head first, then worker RPC ranks (implemented in the RMR launch protocol and documented in the master plan).
- This was a **single-host loopback, two-process** test. It validates the execution primitive and command geometry, not real cross-device network performance.
- Not yet exercised in this spike: streaming/tools/cancel, multi-rank `RPC0,RPC1` ratios, cross-host LAN/Tailscale links, GPU backends, failure injection, measured GPU power, and owner-cluster orchestration end-to-end.
- Next lab step: repeat across two physical/overlay nodes with a real GGUF, capture link speed/latency and TTFT/tok/s, then run failure/restart/cancel matrix.

## Code aligned to this spike

- `racon/mesh/planner.py` produces the `worker_layers`, worker order and `-ts` ratios consumed by the head command.
- `racon/cluster/head.py::build_head_command` already builds the same `--rpc`, `-sm layer`, `-dev RPC*`, `-ts` geometry from a compatible plan object.
- `apps/cli/mesh.mjs` builds validated `rpc-server`/loopback `llama-server` argv, discovers both binaries, and now includes `createRpcServerSupervisor` / `createMeshHeadSupervisor` with port/health waits, early-exit failures, teardown and API-key redaction.
