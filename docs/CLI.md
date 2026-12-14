# RACoN terminal CLI

Requires Node.js 22 or newer and npm. Install directly from the project website:

```sh
npm install -g https://racon.metademic.org/downloads/metademic-racon-1.5.2.tgz
racon-cli
```

The npm registry name is `@metademic/racon`. The unscoped `racon` package belongs to another
project. Use `racon-cli` in your terminal; the desktop launcher and Python administration CLI
are unchanged.

## Interactive agent

`racon-cli` starts a full terminal UI in network mode:

- Streaming transcript with user, assistant, status, tool, and task output.
- Anchored multiline composer with history, cursor movement, and bracketed paste.
- Markdown rendering, fenced-code highlighting, and inline diffs for edits.
- Live task panel for distributed jobs and reported token usage in the status bar.
- `Ctrl+O` opens the key, command, tool, and view help.

Local tools are on by default in network mode. A build request can create real files in the
current folder after you approve each write or command. Reads are automatic inside the
workspace. Tools cannot escape the workspace root.

```
racon-cli --workspace F:\projects\todo
racon-cli --no-tools
racon-cli --plain
racon-cli --local
racon-cli --ascii
racon-cli --view dashboard
```

- `--workspace DIR` sets the tool root. Default is the current folder.
- `--no-tools` disables local file and command tools.
- `--plain` uses the simple readline chat. Local tools are unavailable in plain mode.
- `--local` reuses a running desktop engine and disables tools by default.
- `--tui` forces the full terminal UI when output is not detected as a TTY.
- `--ascii` uses ASCII-only borders and symbols for legacy terminals.
- `--view` opens chat, dashboard, models, workers, or service view first.

The full UI renders assistant markdown, highlights fenced code, shows inline diffs
for edits, and prints tool output as compact blocks. The transcript stays anchored
to the newest output; PgUp/PgDn, the mouse wheel, Ctrl+B/Ctrl+F, and Shift or Ctrl
with the arrow keys scroll back, and Ctrl+End or Ctrl+G returns to the live view.

## Views

The header carries a tab bar; click a tab or press `Ctrl+N` / `Ctrl+P` to cycle. Each view
refreshes every six seconds and on `r`.

| View | Contents |
|---|---|
| chat | The agent transcript and composer |
| dashboard | Server health, uptime, database, worker and scheduler counts, last routing event |
| models | The endpoint's model list; `Enter` selects the model for chat |
| workers | Enrolled nodes with CPU, RAM, heartbeat age, trust state, and model counts |
| service | Startup worker state, enrollment, engine, task counters, and install/start/stop actions |

The dashboard and worker views use the operator API at `/api/v1/admin/*`. Set
`RACON_ADMIN_TOKEN` (or `AUTH_TOKEN`) to authorize them; without a token the CLI shows what
the public `/health` and `/worker/health` endpoints report.

## Copying text

- Drag over the transcript: the selection is highlighted and copied on release.
- `Ctrl+Y` copies the last assistant answer; `/copy` does the same.
- `/mouse off` releases the mouse so the terminal can select text natively; use PgUp/PgDn,
  Ctrl+B/Ctrl+F, or Shift/Ctrl+arrows to scroll while mouse capture is off.
- The clipboard uses `clip` on Windows, `pbcopy` on macOS, and `wl-copy`/`xclip`/`xsel` on
  Linux. If no clipboard tool is available the CLI falls back to the OSC 52 escape.

## Worker mode and startup service

The CLI can turn this PC into a RACoN worker node with its own Ed25519 identity (separate
from the desktop app's provider agent). It enrolls with the coordinator, advertises the
models served by local Ollama (or `--engine URL`), heartbeats hardware telemetry, claims
signed tasks, streams progress, and returns signed results.

```sh
racon-cli worker                       # foreground worker in this terminal
racon-cli worker --coordinator http://100.x.y.z:8765 --join-code RCN-PUBLIC-JOIN
racon-cli worker --engine http://127.0.0.1:11434
racon-cli worker --status              # JSON status file

racon-cli service install              # start the worker hidden at sign-in
racon-cli service status               # installed, running, node, engine, counters
racon-cli service start | stop
racon-cli service uninstall
```

`service install` writes a hidden launcher to the Windows StartUp folder (or a systemd user
unit on Linux, a launch agent on macOS) and starts the worker immediately. The worker keeps
running when the terminal closes and reconnects after sign-in. Logs go to
`worker-service.log` under the RACoN data directory.

The worker prefers a reachable coordinator on `127.0.0.1:8765`, then the desktop client
config, then `https://racon.metademic.org`. Worker ingress is tailnet-only on the public
deployment, so use `--coordinator` or `RACON_COORDINATOR_URL` for a remote coordinator.

## Keys and commands

| Key | Action |
|---|---|
| Enter | Send |
| Ctrl+J | Insert a newline |
| Up / Down | History, or move between lines |
| PgUp / PgDn | Scroll the transcript |
| Mouse wheel | Scroll the transcript |
| Shift+Up / Shift+Down | Scroll one line |
| Ctrl+Up / Ctrl+Down | Scroll five lines |
| Ctrl+B / Ctrl+F | Scroll five lines |
| Ctrl+G / Ctrl+End | Jump to the latest message |
| Ctrl+O | Open or close help |
| Ctrl+L | Clear the transcript view |
| Ctrl+T | Expand or collapse tool output |
| Ctrl+N / Ctrl+P | Next / previous view |
| Ctrl+Y | Copy the last assistant answer |
| Ctrl+C | Cancel the request, clear the composer, or exit |
| Ctrl+D | Exit when the composer is empty |
| Tab | Complete a slash command |

| Command | Action |
|---|---|
| `/help` | Show keys, tools, commands, and views |
| `/dashboard` | Open the live system dashboard |
| `/models` | Browse and select models |
| `/workers` | Inspect enrolled worker nodes |
| `/service` | Manage the startup worker service |
| `/chat` | Return to the chat view |
| `/copy` | Copy the last assistant answer |
| `/mouse on\|off` | Toggle in-app mouse capture |
| `/status` | Show mode, model, workspace, tools, and message count |
| `/clear` | Clear the transcript view |
| `/reset` | Clear conversation history |
| `/model <id>` | Switch model |
| `/tools on\|off` | Toggle local tools |
| `/task <prompt>` | Send through the distributed worker planner |
| `/exit` | Quit |

## Tools and approvals

The agent can call these tools:

- `list_files` and `search_files`
- `read_file`
- `write_file` and `edit_file`
- `run_command`

Writes, edits, and commands display a preview and wait for `y` (once), `a` (always for this
session), or `n` (deny). A denied tool is reported back to the model as a denial; it is not
retried automatically. Commands run inside the workspace with a 120 second timeout and
bounded output capture.

`/task` sends a request to the distributed planner instead of the local agent loop. It is
useful for long research or report work that should be split across worker nodes.

## One-shot and model listing

```sh
racon-cli ask "Summarize how RACoN works"
racon-cli ask --model racon-single "What is GGUF?"
racon-cli models
racon-cli models --local
```

`ask` streams one answer to stdout and does not use local tools. With no prompt argument it
reads stdin. `models` lists the IDs available on the selected endpoint.

## Connection settings

Network mode reuses a configured desktop `gateway.json` or `client.json`. For a CLI-only
installation, set `RACON_API_KEY` to an operator-issued inference key. Set
`RACON_GATEWAY_URL` or pass `--url` for another deployment. Stored keys are only used with
their configured URL. Never pass a secret as a command line argument.

Remote URLs require HTTPS. `--allow-http` is only for a trusted private network. Local mode
requires a loopback engine and a build with CLI discovery support. The CLI does not start or
stop the desktop engine, and conversation histories are separate.

The CLI also reads a workspace `.env` once at startup. Relevant values:

| Variable | Purpose |
|---|---|
| `RACON_CLIENT_TOKEN`, `RACON_API_KEY` | Inference credentials |
| `RACON_GATEWAY_URL`, `RACON_API_BASE` | Endpoint override |
| `RACON_ADMIN_TOKEN`, `AUTH_TOKEN` | Operator API for the dashboard and worker views |
| `RACON_COORDINATOR_URL`, `RACON_JOIN_CODE` | Worker enrollment |
| `RACON_WORKER_ENGINE_URL`, `OLLAMA_URL` | Worker inference engine |
| `RACON_DATA_DIR` | Data directory for the identity and worker status |

Never pass a secret as a command-line argument.

## Release the npm package

From the repository root:

```sh
npm --prefix apps/cli test
npm pack ./apps/cli --dry-run
npm pack ./apps/cli
npm publish ./apps/cli --access public
```

Publishing to the registry requires an authenticated account with publish access to
`@metademic`. To publish a website download, place the packed
`metademic-racon-<version>.tgz` in `dist/website_downloads` and update the CLI install URL in
`website/index.html`. Verify the tarball can be installed before deploying the page. The
tarball contains only the CLI, package metadata, README and license; never stage an installer
config or API key in it.
