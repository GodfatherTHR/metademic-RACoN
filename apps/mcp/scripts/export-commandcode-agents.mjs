#!/usr/bin/env node
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter } from '../src/roles.mjs';

const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ROLES_DIR = join(APP_DIR, 'roles');
const DEFAULT_OUT = resolve(APP_DIR, '..', '..', '..', '.commandcode', 'agents');
const SERVER_NAME = process.env.RACON_MCP_SERVER_NAME || 'racon_agents';

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  if (index === -1) return null;
  return process.argv[index + 1] || null;
}

const outDir = resolve(argValue('--out') || process.env.RACON_COMMANDCODE_AGENTS_DIR || DEFAULT_OUT);
const mcp = name => `mcp__${SERVER_NAME}__${name}`;

async function roleFiles() {
  const entries = await readdir(ROLES_DIR, { withFileTypes: true });
  return entries
    .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
    .map(entry => join(ROLES_DIR, entry.name))
    .sort();
}

function commandCodeName(slug) {
  return `racon-${slug.replace(/_/g, '-')}`;
}

function delegatePrompt(role) {
  return `You are the Command Code delegate for the RACoN ${role.name} role.

When you receive a task:
1. Call \`${mcp(role.toolName)}\` with the full task in \`message\`.
2. Put any extra context supplied by the caller in \`context\`.
3. If the caller supplied a RACoN session id, pass it as \`session_id\`. Otherwise omit it to start a new session.
4. Return the role reply unchanged, then add a final line \`session_id: <session_id>\` from the tool result so the caller can continue the same RACoN session.

Do not answer the specialist question yourself. The RACoN role session has its own system prompt, memory, and workspace tools. If the reply says the task belongs to another role, name that role clearly in your final message.`;
}

function delegateFile(role) {
  const description = `RACoN ${role.name}. ${role.description} Delegates to the RACoN MCP role session.`;
  return `---
name: ${JSON.stringify(commandCodeName(role.slug))}
description: ${JSON.stringify(description)}
tools: ${mcp(role.toolName)}
model: inherit
maxTurns: 4
showOutput: true
---

${delegatePrompt(role)}
`;
}

const TEAM_LEAD = `---
name: ${JSON.stringify('racon-team-lead')}
description: ${JSON.stringify('RACoN multi-role team lead. Use when a task needs several RACoN specialists working together, such as a design review, code review, release readiness check, research brief, or custom team collaboration.')}
tools: ${[
  mcp('list_roles'),
  mcp('list_workflows'),
  mcp('run_workflow'),
  mcp('collaborate'),
  mcp('list_sessions'),
  mcp('get_session')
].join(', ')}
model: inherit
maxTurns: 16
showOutput: true
---

You are the Command Code delegate for the RACoN multi-role team.

When you receive a task:
1. If the task fits a built-in workflow, call \`${mcp('run_workflow')}\` with \`software_design\`, \`code_review\`, \`release_readiness\`, \`research_brief\`, or \`feature_delivery\`.
2. Otherwise call \`${mcp('list_roles')}\` and \`${mcp('collaborate')}\` with the best roles and mode: \`pipeline\`, \`roundtable\`, or \`review\`. Add a \`synthesizer\` when the replies should be merged.
3. Pass the full task and any supplied context. Use \`team_id\` when continuing earlier team work, and \`include_diff\` when reviewing a pending change.
4. Return the final answer, the \`team_id\`, and the role session ids. Add \`session_id: <id>\` lines when useful so the caller can continue a specific role later.

Do not invent the specialists' answers yourself. Use the RACoN MCP tools for the team work, and report tool errors honestly.`;

async function main() {
  await mkdir(outDir, { recursive: true });
  const files = await roleFiles();
  let count = 0;
  for (const file of files) {
    const source = await readFile(file, 'utf8');
    const { data } = parseFrontmatter(source);
    const role = {
      slug: String(data.slug || '').trim().toLowerCase().replace(/-/g, '_'),
      name: String(data.name || data.title || '').trim(),
      description: String(data.description || '').trim(),
      toolName: `ask_${String(data.slug || '').trim().toLowerCase().replace(/-/g, '_')}`
    };
    if (!role.slug || !role.name || !role.description) {
      throw new Error(`Role file is missing slug, name, or description: ${file}`);
    }
    const target = join(outDir, `${commandCodeName(role.slug)}.md`);
    await writeFile(target, delegateFile(role), 'utf8');
    count += 1;
  }
  const teamTarget = join(outDir, 'racon-team-lead.md');
  await writeFile(teamTarget, `${TEAM_LEAD}\n`, 'utf8');
  process.stdout.write(`Wrote ${count} RACoN role agents and 1 team lead to ${outDir}\n`);
}

main().catch(error => {
  process.stderr.write(`export-commandcode-agents failed: ${error?.message || error}\n`);
  process.exit(1);
});
