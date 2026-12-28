#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { APP_DIR, loadConfig, loadDotenv } from './config.mjs';
import { loadRoles } from './roles.mjs';
import { createSkillLoader } from './skills.mjs';
import { createApp } from './app.mjs';
import { createMcpServer } from './server_core.mjs';
import { APP_NAME, APP_VERSION } from './constants.mjs';
import { formatRoleList, formatWorkflowList } from './prompts.mjs';
import { WORKFLOWS } from './workflows.mjs';

const HELP = `RACoN role-agent MCP server

Usage:
  racon-mcp                      Run the MCP stdio server
  racon-mcp --list-roles         Print available roles
  racon-mcp --list-workflows     Print built-in multi-role workflows
  racon-mcp --doctor             Print workspace, role, skill, credential, and API diagnostics
  racon-mcp --version            Print version
  racon-mcp --help               Show this help

Environment:
  RACON_MCP_WORKSPACE            RACoN repository root (auto-detected by default)
  RACON_MCP_HOME                 Session/team storage directory (default ~/.racon-mcp)
  RACON_MCP_BASE_URL             OpenAI-compatible API base (default https://racon.metademic.org)
  RACON_MCP_API_KEY              Inference key (falls back to RACON_API_KEY and racon-cli credentials)
  RACON_MCP_MODEL                Default model (default racon-single)
  RACON_MCP_ECC_ROOT             ECC checkout or skills directory for optional ECC agents/skills
  RACON_MCP_ENABLE_TOOLS         Enable read-only workspace tools (default 1)
  RACON_MCP_ALLOW_WRITE          Enable write_file/edit_file for roles that request them (default 0)
  RACON_MCP_ALLOW_COMMANDS       Enable run_command for roles that request it (default 0)
  RACON_MCP_ALLOW_HTTP           Allow plain HTTP to a non-loopback API (default 0)
  RACON_MCP_DEBUG                Log diagnostics to stderr (default 0)
`;

function stderr(line) {
  process.stderr.write(`${line}\n`);
}

function redact(value, token) {
  const text = String(value ?? '');
  if (!token || token.length < 6) return text;
  return text.split(token).join('[redacted]');
}

async function apiProbe(connection) {
  if (!connection.apiKey && !connection.local) {
    return 'skipped (no API key or loopback endpoint)';
  }
  const headers = { Accept: 'application/json' };
  if (connection.apiKey) headers.Authorization = `Bearer ${connection.apiKey}`;
  if (connection.deviceId) headers['X-RACoN-Device'] = connection.deviceId;
  try {
    const response = await fetch(connection.modelsEndpoint, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(6000)
    });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      return `HTTP ${response.status} ${redact(body.slice(0, 160), connection.apiKey)}`.trim();
    }
    const payload = await response.json().catch(() => null);
    const count = Array.isArray(payload?.data) ? payload.data.length : null;
    return count === null ? 'reachable (model list shape unknown)' : `reachable (${count} models listed)`;
  } catch (error) {
    return `failed: ${error?.message || error}`;
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(HELP);
    return;
  }
  if (args.includes('--version')) {
    process.stdout.write(`${APP_VERSION}\n`);
    return;
  }

  loadDotenv([`${APP_DIR}/.env`, `${process.cwd()}/.env`], process.env);
  const config = loadConfig(process.env);

  if (args.includes('--list-roles')) {
    const registry = await loadRoles(config.rolesDir);
    const loader = createSkillLoader(config);
    const detailed = args.includes('--detailed');
    let text = formatRoleList(registry, { detailed });
    if (!detailed) {
      text += `\n\nWorkspace: ${config.workspace}\nRoles dir: ${config.rolesDir}\nSkills dir: ${config.skillsDir}`;
      text += `\nECC roots: ${loader.eccRoots.length ? loader.eccRoots.join(', ') : '(none detected)'}`;
    }
    process.stdout.write(`${text}\n`);
    return;
  }

  if (args.includes('--list-workflows')) {
    process.stdout.write(`${formatWorkflowList(WORKFLOWS)}\n`);
    return;
  }

  if (args.includes('--doctor')) {
    const lines = [];
    lines.push(`${APP_NAME} ${APP_VERSION} doctor`);
    lines.push(`node: ${process.version}`);
    lines.push(`workspace: ${config.workspace}`);
    lines.push(`roles dir: ${config.rolesDir}`);
    lines.push(`skills dir: ${config.skillsDir}`);
    lines.push(`context file: ${config.contextFile}`);
    lines.push(`home: ${config.home}`);
    lines.push(`model: ${config.model}`);
    lines.push(`max tokens: ${config.maxTokens}`);
    lines.push(
      `tools: read=${config.enableTools ? 'on' : 'off'} write=${config.allowWrite ? 'on' : 'off'} commands=${config.allowCommands ? 'on' : 'off'}`
    );
    lines.push(`ECC roots: ${config.eccRoots.length ? config.eccRoots.join(', ') : '(none detected)'}`);
    if (config.eccExplicit.length) lines.push(`ECC explicit: ${config.eccExplicit.join(', ')}`);
    for (const missing of config.eccMissing) lines.push(`ECC missing: ${missing}`);
    lines.push(`API base: ${config.connection.baseUrl}`);
    lines.push(`API endpoint: ${config.connection.endpoint}`);
    lines.push(`credential source: ${config.connection.tokenSource}`);
    lines.push(`device id: ${config.connection.deviceId ? 'set' : 'missing'}`);

    try {
      const app = await createApp(config);
      lines.push(`roles: ${app.registry.list.length} (${app.registry.list.map(role => role.slug).join(', ')})`);
      lines.push(`workflows: ${Object.keys(WORKFLOWS).join(', ')}`);
      const bundled = await app.skillLoader.listBundledSkills();
      lines.push(`bundled skills: ${bundled.map(skill => skill.name).join(', ') || '(none)'}`);
      lines.push(`ECC active: ${app.skillLoader.hasEcc ? 'yes' : 'no'}`);
      for (const role of app.registry.list) {
        const ctx = app.roleContexts.get(role.slug);
        if (ctx.bundle.missing.length) {
          lines.push(`role ${role.slug} missing: ${ctx.bundle.missing.join(', ')}`);
        }
        lines.push(`role ${role.slug}: tools=[${ctx.tools.enabled.join(',')}] denied=[${ctx.tools.denied.join(',')}] prompt_chars=${ctx.systemPrompt.length}`);
      }
      for (const warning of app.warnings) lines.push(`warning: ${warning}`);
      lines.push(`API check: ${await apiProbe(config.connection)}`);
    } catch (error) {
      lines.push(`error: ${error?.message || error}`);
      process.stdout.write(`${lines.join('\n')}\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${lines.join('\n')}\n`);
    return;
  }

  const app = await createApp(config);
  const log = message => {
    if (config.debug) stderr(`[racon-mcp] ${message}`);
  };
  for (const warning of app.warnings) log(`warning: ${warning}`);
  const server = createMcpServer(app, { log });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log(`ready: ${app.registry.list.length} roles, workspace ${config.workspace}`);

  const shutdown = async () => {
    try {
      await server.close();
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function invokedDirectly() {
  try {
    return process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().catch(error => {
    stderr(`racon-mcp fatal: ${error?.stack || error?.message || error}`);
    process.exit(1);
  });
}

export { main };
