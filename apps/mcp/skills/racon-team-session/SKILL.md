---
name: racon-team-session
description: "How to use the RACoN role-agent MCP server: role sessions, handoffs, and multi-role workflows."
metadata:
  origin: racon-mcp
---

# RACoN team session skill

Use the `racon-mcp` server from Command Code, Claude Code, or another MCP client. Each
RACoN specialist role is a separate persistent session with its own system prompt.

## Starting and continuing

- Call `ask_software_architect` (or another `ask_<role>`) with a clear message to start a
  dedicated session for that role.
- Call it again with the returned `session_id` to continue the same conversation.
- Use `start_session` to create an empty session first, or `message_agent` as the generic
  form (`role`, `message`, optional `session_id`).
- `list_sessions` and `get_session` inspect stored sessions. Sessions survive restarts.

## Multi-role work

- `run_workflow`: built-in flows.
  - `software_design`: architect drafts, backend/scheduler/security/QA review, architect
    synthesizes.
  - `code_review`: reviewer, security, QA review, reviewer synthesizes.
  - `release_readiness`: DevOps, QA, security, docs check, DevOps synthesizes.
  - `research_brief`: research lead drafts, architect and writer review, research lead
    synthesizes.
  - `feature_delivery`: architect, engineering impact review, QA, security, code review,
    final architect synthesis.
- `collaborate`: custom roles with `mode` `pipeline`, `roundtable`, or `review`; add a
  `synthesizer` to merge. Pass `team_id` to reuse the same role sessions across runs.
- Workflows return a team id and session ids; continue with any participant afterwards.

## Working rules

- Give roles the task plus relevant context, paths, error text, or diff. Roles can read
  the workspace when the server enables read tools. Never paste secrets.
- Read response metadata: `session_id`, `tools_used`, `warnings`, `usage`. Unreported
  usage is unknown, not zero.
- If a role says the task is outside its domain, pass it to the role it names.
- For code changes, use the owning engineering role, then `code_review` or
  `ask_code_reviewer`, and run the repository tests yourself.
- ECC integration: set `RACON_MCP_ECC_ROOT` to an ECC checkout or skills directory. Roles
  declare optional ECC skills and agents that load alongside the bundled RACoN skills.
