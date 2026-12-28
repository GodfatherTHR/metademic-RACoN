# RACoN Role Agents MCP

`@metademic/racon-mcp` is a Model Context Protocol server for RACoN. It exposes twelve
specialist RACoN roles as persistent agent sessions, plus multi-role workflows, project
resources, and optional ECC skill loading.

Message the Software Architect tool and you get a dedicated session whose system prompt is
built from the role charter, the shared RACoN brief, its bundled skill, and any configured
ECC skill and agent references. Continue the session by passing its `session_id`. Ask a
workflow to run and the server coordinates several roles, stores the team and its role
sessions, and returns a synthesized answer.

## Roles

| Tool | Role | Focus |
|---|---|---|
| `ask_software_architect` | Software Architect | System boundaries, API and protocol contracts, ADRs, trade-offs |
| `ask_backend_engineer` | Backend Engineer | FastAPI coordinator, gateway, orchestration, storage, worker ingress |
| `ask_frontend_engineer` | Frontend Engineer | Website, web chat UI, admin, DemicDB, world map, desktop UI |
| `ask_cli_agent_engineer` | CLI and Agent Engineer | `racon-cli`, TUI, workspace tools, worker loop, startup service, packaging |
| `ask_runtime_ml_engineer` | Runtime and ML Systems Engineer | llama.cpp, Ollama, mistral.rs, GGUF, model catalog, hardware telemetry |
| `ask_distributed_systems_engineer` | Distributed Systems Engineer | Task DAG, placement, leases, queues, timeouts, retries, cancellation |
| `ask_security_trust_engineer` | Security and Trust Engineer | Threat modeling, auth boundaries, worker trust, privacy, hardening |
| `ask_devops_sre_engineer` | DevOps and SRE Engineer | Docker Compose, Linux kit, systemd, backups, ingress, CI/CD, observability |
| `ask_qa_test_engineer` | QA and Test Engineer | pytest and Node tests, acceptance plans, failure injection, regression coverage |
| `ask_technical_writer` | Technical Writer | README, docs, changelog, API guides, public paper, plain human writing |
| `ask_product_research_lead` | Product and Research Lead | Roadmap, experiments, benchmarks, related work, user journeys |
| `ask_code_reviewer` | Code Reviewer | Fresh-context review of diffs and designs, findings by severity |

Every role has its own frontmatter and charter under `roles/`. The slug is stable and the
tool name is `ask_<slug>`.

## Where the agents appear in Command Code

MCP is a tool protocol, not a GUI. The RACoN server itself is headless. Command Code has
two separate surfaces that matter here:

- `/mcp` shows the connected `racon_agents` server and its tools. That is the admin
  surface for the MCP connection, not a list of live agents.
- `/agents` is the visual manager for Command Code custom agents. The export script
  creates 13 thin delegates under `.commandcode/agents/`: one `racon-<role>` agent for
  each of the 12 roles, plus `racon-team-lead` for multi-role workflows.

Each `racon-<role>` custom agent has its own first-person system prompt and a single MCP
tool. When Command Code delegates to it, the delegate calls `ask_<role>`, which starts a
new RACoN role session with the full role system prompt, or continues one when a
`session_id` is passed. `racon-team-lead` calls `run_workflow` or `collaborate` so several
RACoN role sessions work together under one `team_id`.

Running delegates appear in the Command Code TUI. Press `Ctrl+B` (or press `↓` and Enter
from an empty input) to open the **Background** panel and inspect a running delegate's
status and tool calls. The delegates use `showOutput: true`, so their final message
appears in the feed.

Two different kinds of sessions exist and are easy to confuse:

- Command Code sessions: the main conversation stored under
  `~/.commandcode/projects/<project-slug>/`. Use `/resume` to browse these.
- RACoN role sessions: created by the MCP server and stored under
  `~/.racon-mcp/sessions/` with team records under `~/.racon-mcp/teams/`. Use
  `list_sessions`, `get_session`, or the `racon://sessions/{id}` resource to inspect
  them, or pass the returned `session_id` to continue one.

Regenerate the custom-agent delegates whenever roles change:

```bash
cd apps/mcp
npm run export:agents
```

The default output is `.commandcode/agents/` at the kit root. Use
`--out /path/to/.commandcode/agents` or `RACON_COMMANDCODE_AGENTS_DIR` to target another
project, and `RACON_MCP_SERVER_NAME` if you registered the MCP server under a different
name.

A standalone web dashboard for RACoN role sessions is not built in. The Command Code
visual path is `/agents` for delegates and the Background panel for running subagents;
`list_sessions` and `get_session` expose the underlying RACoN sessions as tools.

## Tools and resources

Tools:

- `list_roles` (optional `detailed=true`): roles, tools, skills, ECC references, handoffs.
- Direct role tools: one `ask_<role>` tool per role, plus generic `message_agent` with
  `role`, `message`, optional `session_id`, `new_session`, `context`, and `model`.
- `start_session` (`role`, optional `title`, `model`): create an empty persistent session.
- `list_sessions`, `get_session`: inspect stored sessions and transcripts.
- `list_workflows` (`detailed=true`): built-in multi-role workflows.
- `run_workflow` (`workflow`, `task`, optional `context`, `team_id`, `include_diff`, `model`).
- `collaborate` (`task`, `roles`, `mode`, optional `synthesizer`, `context`, `team_id`,
  `include_diff`, `model`).

Resources:

- `racon://project/brief`: shared context injected into every role.
- `racon://roles` and `racon://roles/{slug}`: role list, charter, loaded skills, composed
  system prompt.
- `racon://workflows`: built-in workflow definitions.
- `racon://skills`: bundled skills and detected ECC roots.
- `racon://sessions/{session_id}`: stored transcript.

Prompts:

- `racon_team_guide`: quick guide to roles, tools, and workflows.
- `racon_role_prompt`: show the composed system prompt a role session receives.

## Quick start

Requirements: Node.js 22.19 or newer. The server uses the RACoN OpenAI-compatible API, so
you need a RACoN inference key, a limited client token from an existing RACoN config, or
any OpenAI-compatible endpoint.

```bash
cd apps/mcp
npm install
node src/server.mjs --list-roles
node src/server.mjs --doctor
```

Credential resolution, in order:

1. `RACON_MCP_API_KEY`, then `RACON_API_KEY`, then `RACON_CLIENT_TOKEN`.
2. Saved RACoN CLI credentials in the RACoN data directory: `cli-auth.json` (from
   `racon-cli login`), `client.json`, then `gateway.json`.
3. A loopback endpoint can run without a key (for example a local Ollama server).

The base URL defaults to `https://racon.metademic.org`. Use `RACON_MCP_BASE_URL` for a
local coordinator or another OpenAI-compatible server. Remote URLs must be HTTPS; set
`RACON_MCP_ALLOW_HTTP=1` only for a trusted private network.

Local OpenAI-compatible example:

```bash
RACON_MCP_BASE_URL=http://127.0.0.1:11434/v1 \
RACON_MCP_MODEL=qwen2.5:0.5b \
node src/server.mjs --doctor
```

The default model is `racon-single`, which keeps a role session on one worker and avoids
unexpected task decomposition. Tool-carrying requests already stay on one worker in the
RACoN gateway.

### Add to Command Code

```bash
cmd mcp add --scope user racon_agents -- node /absolute/path/to/publish-metademic-RACoN/apps/mcp/src/server.mjs
```

With explicit workspace and environment:

```bash
cmd mcp add --scope user \
  --env RACON_MCP_WORKSPACE=/absolute/path/to/publish-metademic-RACoN \
  racon_agents -- node /absolute/path/to/publish-metademic-RACoN/apps/mcp/src/server.mjs
```

All `cmd mcp add` options must come before the server name; `--` separates the name from
the local command. Tools appear as `mcp__racon_agents__ask_software_architect` and so on.
Verify with `cmd mcp list` and `/mcp`.

Project-scoped `.mcp.json` example:

```json
{
  "mcpServers": {
    "racon_agents": {
      "transport": "stdio",
      "command": "node",
      "args": ["apps/mcp/src/server.mjs"],
      "env": {
        "RACON_MCP_WORKSPACE": "."
      }
    }
  }
}
```

Claude Desktop or another stdio client:

```json
{
  "mcpServers": {
    "racon_agents": {
      "command": "node",
      "args": ["/absolute/path/to/publish-metademic-RACoN/apps/mcp/src/server.mjs"],
      "env": {
        "RACON_MCP_WORKSPACE": "/absolute/path/to/publish-metademic-RACoN"
      }
    }
  }
}
```

## Using the roles

Start a new Software Architect session:

```json
{
  "tool": "ask_software_architect",
  "arguments": {
    "message": "Design a new scheduler objective for queue wait time. Keep the coordinator API stable."
  }
}
```

Continue it later:

```json
{
  "tool": "ask_software_architect",
  "arguments": {
    "session_id": "sess_...",
    "message": "Turn that into an ADR with concrete file changes and tests."
  }
}
```

The tool result includes the reply, `session_id`, role, model, tools used, usage if the
provider reported it, and warnings. Session transcripts are stored under
`~/.racon-mcp/sessions/` by default; team records go under `~/.racon-mcp/teams/`. Set
`RACON_MCP_HOME` to move them. Session files contain prompts and replies, never API keys,
and are trimmed to bounded history.

Start a role session without a message:

```json
{
  "tool": "start_session",
  "arguments": { "role": "backend_engineer", "title": "Lease review" }
}
```

## Multi-role workflows

Built-in workflows:

| Workflow | Sequence |
|---|---|
| `software_design` | Architect drafts, backend, distributed systems, security, and QA review in parallel, architect synthesizes |
| `code_review` | Code reviewer, security, and QA review in parallel, reviewer synthesizes. Includes the current git diff by default |
| `release_readiness` | DevOps, QA, security, and docs check readiness, DevOps synthesizes |
| `research_brief` | Research lead drafts, architect and writer review, research lead synthesizes |
| `feature_delivery` | Architect design, engineering impact review, QA plan, security review, code review, final architect synthesis |

Example:

```json
{
  "tool": "run_workflow",
  "arguments": {
    "workflow": "software_design",
    "task": "Add a per-model concurrent request cap to the scheduler.",
    "context": "Current lease ledger and selector weights are in racon/coordinator/leases.py and backend/racon/orchestration/selector.py."
  }
}
```

Custom collaboration:

```json
{
  "tool": "collaborate",
  "arguments": {
    "task": "Review the proposed web chat cache guardrail change.",
    "roles": ["frontend_engineer", "backend_engineer", "security_trust_engineer"],
    "mode": "roundtable",
    "synthesizer": "software_architect"
  }
}
```

Modes:

- `pipeline`: roles run in order and each sees the prior outputs.
- `roundtable`: roles answer independently in parallel. Add `synthesizer` to merge, or get
  the combined responses.
- `review`: first role drafts, remaining roles critique in parallel, first role (or
  `synthesizer`) revises.

Every workflow returns a `team_id`, the role session ids, per-step results, and the final
answer. Pass the same `team_id` on a later run to reuse those role sessions. `include_diff`
adds the current workspace git diff to the context.

Workflows make several model calls. `feature_delivery` is the largest at 10 calls across
6 steps. Use `software_design` or a small `collaborate` role list for faster turns.

## ECC integration

The server is compatible with ECC-style agents and skills:

- Roles declare `eccSkills` and `eccAgents` in frontmatter.
- Set `RACON_MCP_ECC_ROOT` to an ECC checkout or a skills directory (for example
  `~/ECC` or `~/.claude`). Multiple roots can be separated with the OS path separator or
  commas.
- The loader searches `<root>/skills/<name>/SKILL.md` and `<root>/<name>/SKILL.md` for
  skills, and `<root>/agents/<name>.md` for ECC agents.
- Loaded ECC content is appended to the role system prompt under `Loaded skills` and
  `Loaded ECC agent references`, capped by `RACON_MCP_ECC_CONTEXT_MAX_CHARS` (default
  5000). ECC content is guidance; the role charter and RACoN brief still lead.
- Default roots include `~/.claude`, `~/.agents`, `~/ECC`, and `<workspace>/.ecc` when
  they exist. An explicit `RACON_MCP_ECC_ROOT` is preferred. Missing referenced ECC skills
  are reported only when ECC is active or a root was explicitly configured.

The bundled `skills/racon-team-session/SKILL.md` is an ECC-compatible skill that explains
the MCP to an agent. Copy it into your ECC or Claude skills directory if you want it
discoverable, or inject it through a role's `skills` list.

## Workspace tools and safety

Read-only tools are enabled by default for roles that request them:

- `list_files`, `read_file`, `search_files`, `git_status`, `git_diff`.

Write and command tools are off unless explicitly enabled:

- `RACON_MCP_ALLOW_WRITE=1` enables `write_file` and `edit_file` for roles that request
  them.
- `RACON_MCP_ALLOW_COMMANDS=1` enables `run_command` for roles that request it.
- `RACON_MCP_ENABLE_TOOLS=0` disables all workspace tools and leaves role sessions as
  text-only conversations.

The tool registry:

- Restricts every path to the workspace root, including symlink checks.
- Blocks protected credential paths (`.env`, `.env.*` except `.example`, `chat.env`,
  `racon.env`, `client.json`, `gateway.json`, `cli-auth.json`, `device-id`, private keys,
  `cert.pem`, tunnel JSON) from read and write.
- Skips `.git`, `node_modules`, virtualenvs, build output, caches, and other ignored
  directories during listing and search.
- Truncates file content, search results, diffs, and command output.
- Strips environment variables matching token, secret, password, API key, credential,
  cookie, or private key patterns before running a command.

Roles without workspace tools still receive the shared brief and their skill. The brief
points them to the files they should read via their tools when available.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `RACON_MCP_WORKSPACE` | auto-detected RACoN source root | Workspace for tools and prompts |
| `RACON_MCP_HOME` | `~/.racon-mcp` | Session and team storage |
| `RACON_MCP_BASE_URL` | `https://racon.metademic.org` | OpenAI-compatible API base |
| `RACON_MCP_API_KEY` | saved CLI credentials | Inference key |
| `RACON_MCP_MODEL` | `racon-single` | Default model |
| `RACON_MCP_MAX_TOKENS` | `2048` | Output budget per model call |
| `RACON_MCP_TIMEOUT_MS` | `180000` | Request timeout |
| `RACON_MCP_ALLOW_HTTP` | `0` | Allow plain HTTP to non-loopback hosts |
| `RACON_MCP_ECC_ROOT` | detected roots | ECC checkout or skills directory |
| `RACON_MCP_ENABLE_TOOLS` | `1` | Enable read-only workspace tools |
| `RACON_MCP_ALLOW_WRITE` | `0` | Enable write and edit tools |
| `RACON_MCP_ALLOW_COMMANDS` | `0` | Enable shell command tool |
| `RACON_MCP_MAX_TOOL_ROUNDS` | `6` | Tool loop rounds per mode turn |
| `RACON_MCP_HISTORY_MESSAGES` | `16` | History messages sent to the model |
| `RACON_MCP_HISTORY_CHARS` | `8000` | History character budget sent to the model |
| `RACON_MCP_SESSION_MAX_MESSAGES` | `80` | Stored messages per session |
| `RACON_MCP_SKILL_MAX_CHARS` | `3200` | Max characters per loaded skill |
| `RACON_MCP_ECC_CONTEXT_MAX_CHARS` | `5000` | Total ECC content cap per role |
| `RACON_MCP_MAX_WORKFLOW_OUTPUT_CHARS` | `8000` | Per-role output budget passed to later steps |
| `RACON_MCP_MAX_DIFF_CHARS` | `40000` | Git diff budget |
| `RACON_MCP_DEBUG` | `0` | Log diagnostics to stderr |

Copy `.env.example` to `.env` if you prefer file-based configuration. The server loads
`apps/mcp/.env` and `./.env` without overriding variables already set in the environment.

### Context budget

The default system prompt is roughly 13k characters (about 3k tokens) including the role
charter, shared brief, one skill, and tool policy. History is capped at 8k characters and
output at 2048 tokens. That fits a 32k worker comfortably and most 8k workers with short
sessions. For smaller context workers, lower `RACON_MCP_MAX_TOKENS` (for example 1024) and
`RACON_MCP_HISTORY_CHARS` (for example 4000), or use `RACON_MCP_ENABLE_TOOLS=0` with a
shorter role skill list.

## Architecture

```
src/
  server.mjs        stdio entrypoint, --list-roles, --list-workflows, --doctor
  server_core.mjs   MCP tools, resources, prompts, request handling
  app.mjs           role, skill, brief, tools, session wiring
  config.mjs        env, dotenv, workspace, credentials, device id, ECC roots
  roles.mjs         role frontmatter parser and registry
  skills.mjs        bundled and ECC skill/agent loader
  prompts.mjs       system prompt, workflow prompt, markdown formatting
  sessions.mjs      JSON session and team store with locks and trimming
  provider.mjs      OpenAI-compatible client, retries, tool loop
  workspace_tools.mjs  guarded repo tools and git helpers
  workflows.mjs     built-in workflows, pipeline/roundtable/review engine
roles/              one Markdown role per specialist
skills/             bundled RACoN SKILL.md files
context/            shared RACoN brief
test/               Node test runner suite and fake OpenAI server
```

A model request is a non-streaming `POST /v1/chat/completions` with `stream: false`. The
server sends the role system prompt, bounded history, and the new turn. If the model
returns tool calls, the server executes them in the workspace, appends the tool results,
and repeats up to the tool round limit. If the provider rejects the tool schema on the
first round, the server retries once without tools and records a warning. Provider
responses with absent or all-zero usage are treated as unreported, not as zero cost.

## Testing

```bash
npm test
```

The suite uses a fake local OpenAI-compatible server and temporary workspaces. It covers
role loading and resolution, skill and ECC loading, session and team persistence, path and
credential guards, git tools, provider headers and errors, retries, the tool loop, tool
fallbacks, workflow modes, MCP tool and resource registration, the real MCP protocol over
in-memory transport, and the real stdio server process.

## Limitations

- Role answer quality depends on the worker model behind `RACON_MCP_MODEL`. Small models
  may ignore parts of a long role charter.
- MCP responses are non-streaming. A long role answer arrives as one tool result.
- Tool calling depends on the selected model and worker runtime. The server falls back to
  text only when the provider rejects the tool schema, but a model that never emits tool
  calls will not read files on its own.
- Multi-role workflows multiply model calls and latency. They are useful for design and
  review passes, not for every question.
- Role and skill files are loaded once at server startup. Restart the MCP server after
  editing them.
- You are responsible for the RACoN API key, workspace, and session directory. Protect the
  MCP client configuration and do not commit `.env` or saved credentials.

## License

Apache-2.0, matching the RACoN repository.
