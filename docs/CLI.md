# RACoN terminal CLI (Current — 1.8.2)

**Updated:** 2026-12-16
**Research collaborators:** start with [`../AGENTS.md`](../AGENTS.md) and
[`../COLLABORATOR.md`](../COLLABORATOR.md). No credentials are included or needed for
code/tests research; local CLI tests use fixtures, not live tokens.

`racon-cli` is the RACoN terminal coding agent, OpenAI-compatible inference client, and
distributed worker. Requires **Node.js 22.19 or newer**; no Python installation is needed.
The agent runtime embeds [pi](https://github.com/earendil-works/pi) via
`@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`.

## Install

macOS / Linux (installs the CLI, selects a serving model, and enables the startup worker):

```sh
curl -fsSLO https://racon.metademic.org/downloads/install-cli.sh
bash install-cli.sh
```

Windows PowerShell:

```powershell
Invoke-WebRequest https://racon.metademic.org/downloads/install-cli.ps1 -OutFile install-cli.ps1
.\install-cli.ps1
```

npm global install (the postinstall hook installs and starts the per-user worker service):

```sh
npm install -g @metademic/racon
racon-cli setup      # download/select a serving model and finish setup
```

Homebrew (formula is in the repository at `packaging/homebrew/racon-cli.rb`):

```sh
brew install --formula packaging/homebrew/racon-cli.rb
racon-cli login
racon-cli setup
```

The npm registry name is `@metademic/racon`; use `racon-cli` in your terminal.

## Connect with an API key (or Google account)

1. Sign in at <https://racon.metademic.org/chat/profile> (email/password or Google).
2. Create an API key under **Profile → API keys**.
3. Paste it into the CLI:

```sh
racon-cli login
```

`login` reads the key without echoing it, verifies it against the network, and saves it to
`cli-auth.json` in the RACoN data directory. Piped input works too:
`printf '%s\n' rk_... | racon-cli login`.

Policies enforced in PostgreSQL and the coordinator:

- **One person, one key:** creating a new key revokes the previous active key.
- **One device at a time:** while a device is running a request with a key, another device
  using the same key receives `409 key_in_use`. The lock releases when the request ends.
- Keys are stored as SHA-256 hashes in the `api_keys` table; the plaintext `rk_...` token is
  shown once. `racon-cli logout` removes the saved key. Revoking it in the profile disconnects
  the CLI immediately.

## Interactive agent

`racon-cli` starts the full terminal UI in network mode:

- Pi agent runtime with tool loops, streaming transcript, token usage, and cancel/abort.
- Anchored multiline composer with history, cursor movement, and bracketed paste.
- Markdown rendering, fenced-code highlighting, and inline diffs for edits.
- Live DAG task panel for `/task` jobs.
- `Ctrl+O` opens keys, commands, tools, and views.

Local tools are on by default in network mode. Build requests create real files only after
approval; reads are automatic inside the workspace and tools cannot escape the workspace root.

```sh
racon-cli --workspace F:\projects\todo
racon-cli --no-tools
racon-cli --plain
racon-cli --local
racon-cli --ascii
racon-cli --view dashboard
```

- `--workspace DIR` sets the workspace/tool root. Default is the current folder.
- `--no-tools` disables local file and command tools.
- `--plain` uses the readline chat (no local tools).
- `--local` reuses a running RACoN Desktop engine and disables tools by default.
- `--tui` forces the TUI when stdout is not a TTY; `--ascii` uses ASCII borders.
- `--view` opens chat, dashboard, models, workers, or service first.

## Model download and serving selection

Models downloaded for this PC live in the RACoN data directory (`models/`, or
`RACON_MODEL_DIR`). Catalog downloads are HTTPS-only, streamed with progress, verified by
SHA-256 when the catalog pins one, and written atomically. Ollama tags are pulled through the
local Ollama daemon when present.

```sh
racon-cli models                     # list models available on the selected endpoint
racon-cli models catalog             # Model Hub catalog with [installed] / [serving]
racon-cli models pull <catalog-id>   # download/verify and select the model for serving
racon-cli models serving             # local models, current serving selection, runtime status
racon-cli models serve               # interactive serving-model picker (terminal)
racon-cli models serve <model-id>    # choose which local model(s) the worker advertises
racon-cli models serve --all         # clear the filter and serve every available model
racon-cli models list-local          # local GGUF + voice (STT/TTS) models
racon-cli models import <path.gguf>  # import a local GGUF and select it for serving
racon-cli models remove <model-id>   # delete a local GGUF/voice model
racon-cli voice setup                # install Python voice runtime (faster-whisper + neutts)
racon-cli voice status               # voice runtime + downloaded voice models
racon-cli models pull faster-whisper-small     # STT for web-chat voice input
racon-cli models pull neutts-mini-1            # TTS; requires HF_TOKEN + accepted HF license
racon-cli models serve faster-whisper-small neutts-mini-1
```

**Change the serving model at any time:** run `racon-cli models serve` for an interactive
picker, or `racon-cli models serve <model-id>`. Use `racon-cli models serve --all` to clear
the filter and advertise every locally available model. `racon-cli models import <path.gguf>`
copies the file into the worker model directory, selects it for serving, and restarts the
worker service if it is installed.

`models pull` and `models import` write the selection to `worker-config.json`
(`serving_models`) and restart the worker service when it is installed.
`RACON_WORKER_MODELS=a,b` overrides the selection for one run. If `serving_models` is empty
the worker advertises all models its engine discovers.

### Voice models (web-chat STT/TTS)

Voice models live in `<model-dir>/<model-id>/` and are served through the worker's Python
voice runtime (`apps/cli/scripts/voice_runtime.py`):

- `faster-whisper-small` (public): `racon-cli models pull faster-whisper-small`
- `neutts-mini-1` (HF-gated): accept the license at
  `https://huggingface.co/neuphonic/neutts-mini-1`, export `HF_TOKEN`, then
  `racon-cli models pull neutts-mini-1`

`racon-cli voice setup` is the one-command setup and requires no system Python: it downloads
portable `uv` and managed Python 3.12 into the RACoN data dir, installs `faster-whisper`,
`neutts`, and `soundfile` into a built-in voice venv, downloads both voice models, adds
them to the worker's serving selection, and restarts the worker service when installed.
For gated `neutts-mini-1`, accept the HF license first and paste a read token when prompted
(or set `HF_TOKEN`). `models pull` still invokes runtime setup automatically unless
`RACON_VOICE_SKIP_SETUP=1`. Set `RACON_VOICE_PYTHON` to use a custom interpreter/venv;
`RACON_VOICE_USE_SYSTEM_PYTHON=1` forces the legacy system-Python venv path.
Serving voice models advertises `voice_stt` / `voice_tts` features so the coordinator routes
web-chat voice tasks to active voice-capable workers; the chat server falls back to its own
local models when no voice worker is active/free. Voice models are excluded from chat/OpenAI
model listings.

## Setup and startup worker service

One command prepares the machine and enables the sign-in service:

```sh
racon-cli setup                            # interactive menu in a terminal
racon-cli setup --import ./my-model.gguf   # import a local GGUF and serve it
racon-cli setup --serve-model SmolLM2-360M-Instruct-Q4_K_M
racon-cli setup --yes                      # non-interactive automatic selection
racon-cli setup --no-service               # skip startup service installation
```

**Built-in llama.cpp runtime (CLI 1.9.0+):** if no `llama-server` is installed, RACoN
automatically downloads the pinned official CPU `llama.cpp` release for the current platform
(Windows x64/arm64, Linux x64, macOS arm64/x64), verifies its SHA-256, and extracts it to
`<RACoN data dir>/tools/llama.cpp/<release>/<platform>/`. It is triggered automatically by
`setup`/`setup --import`, `models import`, `models pull` (for GGUF entries), `models serve`,
and worker startup when a local GGUF exists. Existing `llama-server` installations (PATH,
`RACON_LLAMA_SERVER`, common home dirs) still take precedence. Set
`RACON_LLAMA_SKIP_DOWNLOAD=1` (or `RACON_LLAMA_AUTO_INSTALL=0`) to disable automatic
download, or `RACON_LLAMA_RELEASE_BASE` to use a mirror.

When both Ollama and a local GGUF exist, setup prefers a model the current runtime can
actually serve; if the built-in runtime is disabled/unavailable, GGUF entries remain marked
`needs llama.cpp` until a runtime is installed. Selecting a GGUF that was discovered outside
the worker model directory links (or copies on Windows) it into the canonical model dir so
the background worker service can find it.

In a terminal, `setup` shows a menu to choose an installed local model, **import a local GGUF
file**, download from the Model Hub, keep the current serving selection, or skip model setup.
Afterwards it installs/starts the startup worker service and prints the exact commands to
change or import models later. `--import PATH` makes the import flow scriptable with or
without a TTY. When stdin is not a TTY or `--yes` is passed, setup keeps the automatic
behavior: reuse an existing local/Ollama model, otherwise download the smallest fast
CPU-friendly catalog model. It works even without a pasted API key because model downloads
use public HTTPS URLs.

Service commands:

```sh
racon-cli service install     # install + start the startup service
racon-cli service status      # installed, running, node, engine, counters
racon-cli service start | stop | restart | uninstall
racon-cli worker              # run the worker in the foreground
racon-cli worker --status     # JSON status file
```

Platform details:

- **Windows:** hidden launcher in the per-user Startup folder (`RACoN CLI Worker.vbs`).
- **Linux:** systemd user unit `racon-cli-worker.service` (enabled at login; asks for linger).
- **macOS:** launch agent `org.metademic.racon.worker` (RunAtLoad + KeepAlive; modern
  `launchctl bootstrap` with legacy fallback).
- **Termux:** wake-lock + nohup launcher.

The worker enrolls with the coordinator, heartbeats hardware telemetry, advertises only the
selected serving models, claims signed tasks, streams progress, and returns signed results.
Logs go to `worker-service.log` in the RACoN data directory.

## `/task` distributed DAG

`/task <prompt>` sends the request through the coordinator’s planner instead of the single-node
agent loop:

- The planner produces a validated DAG (unknown dependencies and cycles are repaired safely;
  invalid plans fall back to one honest task).
- Independent tasks run in parallel waves up to `max_parallel_tasks`; dependencies wait for
  completed outputs and failed dependencies are reported explicitly.
- Each task is retried on a different worker when possible (default retry budget 1, 600s task
  timeout) and report delivery is idempotent even if a task was cancelled.
- The gateway streams keepalive frames during long planning/execution and forwards `plan`,
  `task_started`, `task_done`, `task_delta`, synthesis and terminal events. The TUI renders the
  task panel live; `Ctrl+C` cancels the job and dispatches cancellation to workers.
- For implicit `racon-task`, the gateway prefers compact capable worker models (for example
  `qwen2.5:0.5b`) on the least-loaded node instead of slow 4B+ models. Use
  `racon-task:<model>` to force a specific worker model.

## Views

`Ctrl+N` / `Ctrl+P` cycles views; `r` refreshes. The dashboard/worker views use
`/api/v1/admin/*` when `RACON_ADMIN_TOKEN` or `AUTH_TOKEN` is set.

| View | Contents |
|---|---|
| chat | Agent transcript and composer |
| dashboard | Server health, database, workers, scheduler, last routing event |
| models | Endpoint models, current serving selection, local/catalog counts |
| workers | Enrolled nodes, hardware, heartbeat, model counts |
| service | Startup worker state, enrollment, engine, task counters, actions |

## Keys, commands, tools

| Key | Action |
|---|---|
| Enter / Ctrl+J | Send / insert newline |
| Ctrl+C | Cancel request, clear composer, or exit |
| Ctrl+O | Open/close help |
| Ctrl+Y | Copy last assistant answer |
| Ctrl+N / Ctrl+P | Next / previous view |

Commands: `/help`, `/status`, `/clear`, `/reset`, `/model <id>`, `/tools on|off`,
`/task <prompt>`, `/models`, `/workers`, `/service`, `/copy`, `/mouse on|off`, `/exit`.

Tools: `list_files`, `read_file`, `search_files`, `write_file`, `edit_file`, `run_command`.
Writes, edits, and commands require approval (`y` once, `a` always for the session, `n` deny).
Reads are automatic inside the workspace; path escapes are blocked.

## One-shot and connection settings

```sh
racon-cli ask "Summarize how RACoN works"
racon-cli ask --model racon-single "What is GGUF?"
racon-cli models
racon-cli login
racon-cli logout
```

Network mode tries `cli-auth.json` first (written by `login`), then `client.json`, then
`gateway.json` in the RACoN data directory. Environment overrides: `RACON_API_KEY` /
`RACON_CLIENT_TOKEN`, `RACON_GATEWAY_URL` / `RACON_API_BASE`, `RACON_DATA_DIR`,
`RACON_MODEL_DIR`, `RACON_COORDINATOR_URL`, `RACON_JOIN_CODE`, `RACON_WORKER_ENGINE_URL`,
`RACON_WORKER_MODELS`, `RACON_ADMIN_TOKEN` / `AUTH_TOKEN`. Remote URLs require HTTPS;
`--allow-http` is only for trusted private networks. Never pass secrets as command arguments.

## Release the npm package and website tarball

From the repository root:

```sh
npm --prefix apps/cli test
npm pack ./apps/cli --pack-destination downloads
npm publish ./apps/cli --access public
```

This produces `downloads/metademic-racon-<version>.tgz` (1.8.2 currently). Update the Homebrew
formula SHA-256 and the website CLI install command when the version bumps. Verify the tarball
installs cleanly before publishing. Never include `chat.env`, `client.json`, or API keys in the
package. Publishing to npm requires access to the `@metademic` scope plus either account 2FA
or a granular access token with read/write publish scope and **Bypass 2FA** enabled.
