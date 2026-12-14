# RACoN CLI

A terminal agent and inference client for the RACoN network and RACoN Desktop. Requires
Node.js 22 or newer; no Python installation is needed for network mode.

```sh
npm install -g https://racon.metademic.org/downloads/metademic-racon-1.5.2.tgz
racon-cli
```

The registry package name is `@metademic/racon`. Once published to npm,
`npm install -g @metademic/racon` also works.

## Interactive agent

`racon-cli` opens a full terminal UI with a streaming transcript, multiline composer,
scrollback, slash menu, live task panel, and status bar. `Ctrl+O` shows every key and command.

Network mode enables local tools. Build requests can create real files in the workspace after
approval:

```sh
racon-cli --workspace F:\projects\todo
racon-cli --no-tools
racon-cli --plain
racon-cli --local
```

Tools: `list_files`, `read_file`, `search_files`, `write_file`, `edit_file`, `run_command`.
Reads are automatic inside the workspace. Writes, edits, and commands require `y` once, `a`
for the rest of the session, or `n` to deny. The workspace guard rejects path escapes.

Commands: `/help`, `/status`, `/clear`, `/reset`, `/model <id>`, `/tools on|off`,
`/task <prompt>`, `/exit`.

`/task` sends the prompt to the distributed worker planner. The normal agent path keeps
file work on the machine that runs the CLI.

## One-shot and models

```sh
racon-cli ask "Explain how RACoN routes requests."
racon-cli ask --model racon-single "What is GGUF?"
racon-cli models
racon-cli models --local
```

`ask` streams one answer to stdout, accepts piped input, and does not use local tools.

## Network and local mode

Network mode reuses the desktop's `gateway.json` or `client.json`. For a CLI-only
installation, set `RACON_API_KEY` to an inference key. Set `RACON_GATEWAY_URL` or pass
`--url` for a private deployment. Remote HTTP is rejected unless you pass `--allow-http` for
a trusted private network.

`--local` uses a running RACoN Desktop engine with CLI discovery support. Install a local
model in Desktop first. Local mode disables tools by default and never retries a prompt on
the network.
