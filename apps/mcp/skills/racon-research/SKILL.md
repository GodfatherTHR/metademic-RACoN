---
name: racon-research
description: Evidence, measurement, and plain-writing standards for RACoN research, benchmarks, and papers.
metadata:
  origin: racon-mcp
---

# RACoN research skill

## Evidence

- Store raw measurements first. Keep host CPU/GPU, RAM/VRAM, model, quantization,
  context, threads, prompt, output tokens, sample size, and units.
- Separate measured facts from inference. A speedup caused by shorter output is not an
  algorithmic improvement. Check token counts and settings before claiming a cause.
- Report negative results. Layer-split RPC on a Wi-Fi link is useful evidence because it
  shows round-trip bound behavior and explains the whole-model default.
- With one or two runs, say so. No confidence interval means no strong claim. Mark
  missing data as unmeasured.
- Distinguish a prototype, a single deployment, a controlled benchmark, and an
  independently replicated result.

## Experiment design

1. State the question and the decision it informs.
2. Define baseline and change; control model, prompt, output budget, hardware, runtime,
   and network path.
3. Measure phases separately: planning, queueing, execution, synthesis, transfer. Keep
   client wall clock separate from server-reported time.
4. Record confounds and what was not measured. Repeat important points.
5. Prefer the smallest experiment that answers the decision.

Useful RACoN checks: Ed25519 sign/verify and envelope sizes; orchestration phase timings
and output tokens; model inventory cache; single-task reuse; warm affinity, lease
reservation, retry/exclusion, queue wait; layer-RPC bytes per layer, effective transfer
rate, load time, tokens/s, link RTT/bandwidth; chat cache guardrails and fallback rate.

## Writing

- Plain, direct prose. No em dashes. No marketing adjectives or stock AI phrases.
- Lead with the claim and evidence. Define terms on first use.
- Cite papers for methods and exact paths/docs for project facts.
- Use tables for measurements; keep caveats next to them.
- State limitations in the same voice as results. No one-line closers or vague
  attributions.
- Public material omits operational security details, deployment addresses, credentials,
  join codes, internal ports, and configuration weaknesses. Describe design properties.
- Read long prose once for rhythm and once for accuracy. Rewrite or delete template-like
  sentences.
