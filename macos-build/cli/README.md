# RACoN CLI (Current — 1.8.2)

**Updated:** 2026-12-16
For research agents: [`../../AGENTS.md`](../../AGENTS.md), [`../../COLLABORATOR.md`](../../COLLABORATOR.md),
and [`../../docs/CLI.md`](../../docs/CLI.md). Tests use local HTTP fixtures; no live
credentials are included or needed for research/local tests.

Terminal coding agent (powered by the [pi](https://github.com/earendil-works/pi) agent runtime),
OpenAI-compatible inference client, and distributed worker for RACoN. Requires Node.js 22.19
or newer; no Python is needed.

## Install

macOS / Linux:

```sh
curl -fsSLO https://racon.metademic.org/downloads/install-cli.sh
bash install-cli.sh
```

Windows PowerShell:

```powershell
Invoke-WebRequest https://racon.metademic.org/downloads/install-cli.ps1 -OutFile install-cli.ps1
.\install-cli.ps1
```

npm / Homebrew:

```sh
npm install -g @metademic/racon
racon-cli setup
# or: brew install --formula packaging/homebrew/racon-cli.rb
```

The installers select a serving model and enable the startup worker service. A global npm
install also runs a safe postinstall hook that registers the per-user startup service.

## API key

Create an API key at <https://racon.metademic.org/chat/profile> (**Profile → API keys**), then:

```sh
racon-cli login     # paste the rk_... key (hidden input)
racon-cli logout    # remove the saved key
```

One active key per account; only one device can run a request with a key at a time. New key
creation revokes the previous key, and revoking a key disconnects the CLI immediately.

## Agent, models, and `/task`

```sh
racon-cli                         # interactive TUI (pi agent + local tools)
racon-cli --no-tools              # text-only agent
racon-cli --plain                 # readline chat
racon-cli ask "Explain RACoN"     # one-shot streaming answer
racon-cli models catalog          # model hub with [installed]/[serving]
racon-cli models pull <id>        # download, verify SHA-256, select serving model
racon-cli models serving          # local models + serving/runtime status
racon-cli models serve            # interactive serving-model picker (TTY)
racon-cli models serve <id>       # choose what this worker serves
racon-cli models import <file>    # import local GGUF + serve it
racon-cli models pull faster-whisper-small   # STT model for web-chat voice input
racon-cli models pull neutts-mini-1          # TTS model (HF_TOKEN + accepted license)
racon-cli voice setup             # install the Python voice runtime (faster-whisper/neutts)
racon-cli voice status            # show voice runtime + downloaded voice models
racon-cli mesh status             # local Mesh sharing, RPC runtime, head, coordinator state
racon-cli mesh share on           # share this PC as a private mesh RPC worker
racon-cli mesh share off          # stop mesh sharing on this PC
racon-cli mesh nodes              # list verified nodes owned by your account
racon-cli mesh clusters           # list your mesh clusters
racon-cli models serve faster-whisper-small neutts-mini-1
racon-cli setup                   # interactive model menu + startup worker
racon-cli setup --import <file>   # import a local GGUF during setup
racon-cli /task <prompt>          # inside TUI: distributed DAG across workers
```

## Change the serving model

Run `racon-cli models serve` for an interactive picker, or pass an id directly:

```sh
racon-cli models serve <model-id>
racon-cli models serve --all
racon-cli setup          # also lets you pick/import/download a model
```

`racon-cli setup` in a terminal now offers: use an installed local model, **import a local
GGUF file**, download from the Model Hub, keep the current selection, or skip model setup.
Non-interactive runs (`--yes`, installers) keep the automatic selection behavior.

## Voice models (web-chat STT/TTS)

Workers can serve the two voice models used by RACoN web chat voice input/output:
**`faster-whisper-small`** (STT) and **`neutts-mini-1`** (TTS). Selecting them advertises
`voice_stt` / `voice_tts` features and the model IDs on enrollment; the coordinator routes
voice tasks to an active free voice worker and falls back to the RACoN chat server when none
is available.

```sh
racon-cli voice setup     # portable Python + packages + both models + serving + worker restart
racon-cli voice status
```

`voice setup` is self-contained and needs **no system Python**: it downloads portable `uv`,
installs managed Python 3.12 + `faster-whisper`/`neutts`/`soundfile` under the RACoN data
dir, downloads both voice models (`faster-whisper-small` public, `neutts-mini-1` gated),
adds them to the worker's serving selection, and restarts the worker service if installed.
For NeuTTS Mini 1, accept its Hugging Face license first and paste a read token when
prompted (or set `HF_TOKEN` in the environment). Its CPU runtime needs AVX2 on Intel/AMD.

`RACON_VOICE_PYTHON` overrides the interpreter; `RACON_VOICE_USE_SYSTEM_PYTHON=1` forces
the old system-Python venv path. `models pull` still works separately and auto-prepares
the runtime unless `RACON_VOICE_SKIP_SETUP=1`. Voice models are stored in
`<model-dir>/<model-id>/` and are excluded from chat/OpenAI model lists.

Tools: `list_files`, `read_file`, `search_files`, `write_file`, `edit_file`, `run_command`.
Writes/edits/commands require approval; reads are automatic inside the workspace. `/task`
uses the coordinator DAG planner with live plan/task events, retries, and cancellation.

## Worker service

```sh
racon-cli service install
racon-cli service status
racon-cli service start|stop|restart|uninstall
racon-cli worker --status
```

The service starts the worker at login/internet-on on Windows (Startup folder), Linux (systemd
user unit), macOS (launch agent), and Termux (wake-lock). It advertises the selected serving
models from `worker-config.json`; `RACON_WORKER_MODELS` can override for one run.

## Connection

Credentials resolve in order: `cli-auth.json` (from `login`), `client.json`, `gateway.json`,
or `RACON_API_KEY` / `RACON_CLIENT_TOKEN`. Remote URLs require HTTPS unless `--allow-http` is
passed for a trusted private network. See `docs/CLI.md` for the full command and environment
reference.
