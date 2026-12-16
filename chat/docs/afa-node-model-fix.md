> **Current status (2026-12-16):** Historical troubleshooting note for a specific worker
> model mismatch. For current CLI worker/model setup see [`../../docs/CLI.md`](../../docs/CLI.md),
> [`../../AGENTS.md`](../../AGENTS.md), and [`../../docs/ZERO_CONFIG.md`](../../docs/ZERO_CONFIG.md).

# Fix the model on node-afa51a3001a0 (your PC)

## Why it's empty
The worker advertises whatever `GET http://127.0.0.1:11434/api/tags` returns on
that PC, names verbatim. It currently advertises `Llama-3.2-1B-Instruct-Q4_K_M`,
which Ollama accepts but generates nothing for (done in ~9s, zero tokens) — that
name is a raw GGUF with no chat template, so Ollama renders an empty prompt.

## Fix (run on that PC)

### Option A — pull the official model (recommended)
```powershell
ollama pull llama3.2:1b-instruct-q4_K_M
ollama list
```
Restart the worker so it re-advertises:
```powershell
racon-cli service stop
racon-cli service start
```
If you installed via npm instead:
```powershell
# stop the currently running worker, then start it again (same terminal/service)
```

### Option B — keep your GGUF, import it properly
Create `Modelfile` next to the GGUF:
```
FROM ./Llama-3.2-1B-Instruct-Q4_K_M.gguf
TEMPLATE """{{ if .System }}<|start_header_id|>system<|end_header_id|>
{{ .System }}<|eot_id|>{{ end }}{{ if .Prompt }}<|start_header_id|>user<|end_header_id|>
{{ .Prompt }}<|eot_id|>{{ end }}<|start_header_id|>assistant<|end_header_id|>
{{ .Response }}<|eot_id|>"""
PARAMETER stop "<|start_header_id|>"
PARAMETER stop "<|end_header_id|>"
PARAMETER stop "<|eot_id|>"
```
```powershell
ollama create llama3.2:1b-instruct-q4_K_M -f Modelfile
```

## Verify on that PC
```powershell
ollama run llama3.2:1b-instruct-q4_K_M "Reply with exactly: hello"
```
You should see `hello` stream back. Then check the chat:
- https://racon.metademic.org/chat — the node should answer prompts directly
  (no waiting, no fallback), and the sidebar should show it free.

## Notes
- Do NOT advertise the Gemma *Thinking* GGUF as the primary model: the chat
  hides thinking and prefers direct-answer models, so it will pick the Llama
  once it works. The Gemma can stay installed; it just won't be chosen first.
- The worker re-advertises its model list on every heartbeat (~5–7s), so no
  coordinator restart is needed after the fix.
- If `ollama list` still shows only the raw GGUF name, the pull/create didn't
  register — re-run it and check Ollama is the one answering on :11434
  (`curl http://127.0.0.1:11434/api/tags`).
