import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { DEFAULT_BASE_URL, DEFAULT_MODEL } from './constants.mjs';

export const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function text(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

export function parseBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

export function parseInteger(value, fallback, min = 1, max = 1_000_000) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function parseDotenv(content) {
  const values = {};
  for (const rawLine of String(content ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[match[1]] = value;
  }
  return values;
}

export function loadDotenv(paths, env = process.env) {
  for (const path of paths) {
    if (!path || !existsSync(path)) continue;
    let values;
    try {
      values = parseDotenv(readFileSync(path, 'utf8'));
    } catch {
      continue;
    }
    for (const [key, value] of Object.entries(values)) {
      if (env[key] === undefined) env[key] = value;
    }
  }
  return env;
}

export function raconDataDirs(env = process.env) {
  const home = homedir();
  const root =
    process.platform === 'win32'
      ? env.LOCALAPPDATA || join(home, 'AppData', 'Local')
      : process.platform === 'darwin'
        ? join(home, 'Library', 'Application Support')
        : env.XDG_DATA_HOME || join(home, '.local', 'share');
  const defaults =
    process.platform === 'win32'
      ? [join(root, 'RACoN', 'RACoN'), join(root, 'RACoN', 'racon'), join(root, 'RACoN')]
      : [join(root, 'RACoN'), join(root, 'racon')];
  return [...new Set([text(env.RACON_DATA_DIR), ...defaults].filter(Boolean))];
}

function readJsonFile(path) {
  try {
    const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

export function looksLikeRepo(dir) {
  return (
    existsSync(join(dir, 'AGENTS.md')) &&
    existsSync(join(dir, 'ARCHITECTURE.md')) &&
    existsSync(join(dir, 'backend', 'racon')) &&
    existsSync(join(dir, 'racon'))
  );
}

export function findRepoRoot(env = process.env) {
  const explicit = text(env.RACON_MCP_WORKSPACE);
  if (explicit) return resolve(explicit);
  const candidates = [
    process.cwd(),
    join(process.cwd(), 'publish-metademic-RACoN'),
    resolve(APP_DIR, '..', '..'),
    resolve(APP_DIR, '..', '..', '..')
  ];
  for (const candidate of [...new Set(candidates)]) {
    try {
      if (looksLikeRepo(candidate)) return resolve(candidate);
    } catch {
      // ignore
    }
  }
  return resolve(APP_DIR, '..', '..');
}

function splitRoots(value) {
  if (!value) return [];
  return String(value)
    .split(new RegExp(`[${delimiter === ';' ? ';' : ':'},]`))
    .map(item => item.trim())
    .filter(Boolean)
    .map(item => resolve(item.replace(/^~(?=$|[\\/])/, homedir())));
}

export function findEccRoots(env = process.env, workspace = process.cwd()) {
  const explicit = splitRoots(text(env.RACON_MCP_ECC_ROOT));
  const defaults = [
    join(homedir(), '.claude'),
    join(homedir(), '.agents'),
    join(homedir(), 'ECC'),
    join(workspace, '.ecc')
  ].map(item => resolve(item));
  const roots = [];
  const missing = [];
  for (const candidate of [...explicit, ...defaults]) {
    if (!roots.includes(candidate) && existsSync(candidate)) roots.push(candidate);
  }
  for (const candidate of explicit) {
    if (!existsSync(candidate)) missing.push(candidate);
  }
  return { roots, explicit, missing };
}

export function readDeviceId(env = process.env, override = '') {
  if (override) return override;
  const dirs = raconDataDirs(env);
  for (const dir of dirs) {
    try {
      const saved = readFileSync(join(dir, 'device-id'), 'utf8').trim();
      if (saved && saved.length <= 128) return saved;
    } catch {
      // try next
    }
  }
  const id = randomUUID();
  try {
    mkdirSync(dirs[0], { recursive: true });
    writeFileSync(join(dirs[0], 'device-id'), `${id}\n`, { mode: 0o600 });
  } catch {
    // A read-only home is fine; the id still works for this process.
  }
  return id;
}

function isLoopbackHost(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

export function normalizeApiBase(value, allowHttp = false) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid RACoN API URL: ${value}`);
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid RACoN API URL. Use an http(s) URL without credentials, query, or fragment.');
  }
  const local = isLoopbackHost(url.hostname);
  if (!local && url.protocol !== 'https:' && !allowHttp) {
    throw new Error('Remote RACoN API URLs require HTTPS. Set RACON_MCP_ALLOW_HTTP=1 only for a trusted private network.');
  }
  let pathname = url.pathname.replace(/\/+$/, '');
  for (const suffix of ['/chat/completions', '/v1/models']) {
    if (pathname.endsWith(suffix)) pathname = pathname.slice(0, -suffix.length);
  }
  if (pathname.endsWith('/v1')) pathname = pathname.slice(0, -'/v1'.length);
  pathname = pathname.replace(/\/+$/, '');
  const baseUrl = `${url.protocol}//${url.host}${pathname}`;
  return {
    baseUrl,
    endpoint: `${baseUrl}/v1/chat/completions`,
    modelsEndpoint: `${baseUrl}/v1/models`,
    host: url.hostname,
    local
  };
}

function storedConnections(env) {
  const found = [];
  for (const dir of raconDataDirs(env)) {
    const cliAuth = readJsonFile(join(dir, 'cli-auth.json'));
    const cliUrl = text(cliAuth.url);
    const cliToken = text(cliAuth.api_key);
    if (cliUrl && cliToken) {
      found.push({ base: cliUrl, token: cliToken, source: 'cli-auth.json', path: join(dir, 'cli-auth.json') });
    }
    const client = readJsonFile(join(dir, 'client.json'));
    const clientBase = text(client.api_base, client.server_url, client.base_url);
    const clientToken = text(client.auth_token, client.client_token, client.token);
    if (clientBase && clientToken) {
      found.push({ base: clientBase, token: clientToken, source: 'client.json', path: join(dir, 'client.json') });
    }
    const gateway = readJsonFile(join(dir, 'gateway.json'));
    const gatewayBase = text(gateway.url);
    const gatewayToken = text(gateway.api_key);
    if (gatewayBase && gatewayToken) {
      found.push({ base: gatewayBase, token: gatewayToken, source: 'gateway.json', path: join(dir, 'gateway.json') });
    }
  }
  return found;
}

function safeNormalize(value, allowHttp) {
  try {
    return normalizeApiBase(value, allowHttp);
  } catch {
    return null;
  }
}

export function resolveConnection(env = process.env, overrides = {}, allowHttp = false) {
  const explicitBase = text(
    overrides.baseUrl,
    env.RACON_MCP_BASE_URL,
    env.RACON_GATEWAY_URL,
    env.RACON_API_BASE,
    env.RACON_PUBLIC_URL
  );
  const explicitToken = text(
    overrides.apiKey,
    env.RACON_MCP_API_KEY,
    env.RACON_API_KEY,
    env.RACON_CLIENT_TOKEN
  );
  let base = explicitBase;
  let token = explicitToken;
  let tokenSource = explicitToken ? (overrides.apiKey ? 'override' : 'environment') : '';
  let credentialPath = '';

  if (!token || !base) {
    const stored = storedConnections(env);
    const normalizedExplicit = base ? safeNormalize(base, allowHttp) : null;
    for (const entry of stored) {
      const normalizedStored = safeNormalize(entry.base, allowHttp);
      if (!normalizedStored) continue;
      if (normalizedExplicit && normalizedStored.baseUrl !== normalizedExplicit.baseUrl) continue;
      if (!token) {
        token = entry.token;
        tokenSource = entry.source;
        credentialPath = entry.path;
      }
      if (!base) base = entry.base;
      break;
    }
  }

  const normalized = normalizeApiBase(base || DEFAULT_BASE_URL, allowHttp);
  const deviceId = readDeviceId(env, overrides.deviceId);
  return {
    ...normalized,
    apiKey: token,
    tokenSource: tokenSource || (normalized.local ? 'none (loopback)' : 'missing'),
    credentialPath,
    deviceId
  };
}

export function loadConfig(env = process.env, overrides = {}) {
  const workspace = resolve(overrides.workspace || findRepoRoot(env));
  const home = resolve(overrides.home || text(env.RACON_MCP_HOME) || join(homedir(), '.racon-mcp'));
  const ecc = Array.isArray(overrides.eccRoots)
    ? { roots: overrides.eccRoots.map(item => resolve(item)), explicit: overrides.eccRoots, missing: [] }
    : findEccRoots(env, workspace);
  const allowHttp = overrides.allowHttp ?? parseBool(env.RACON_MCP_ALLOW_HTTP, false);
  const enableTools = overrides.enableTools ?? parseBool(env.RACON_MCP_ENABLE_TOOLS ?? env.RACON_MCP_TOOLS, true);
  const allowWrite = overrides.allowWrite ?? parseBool(env.RACON_MCP_ALLOW_WRITE, false);
  const allowCommands = overrides.allowCommands ?? parseBool(env.RACON_MCP_ALLOW_COMMANDS, false);

  return {
    appDir: APP_DIR,
    repoRoot: workspace,
    workspace,
    home,
    sessionsDir: join(home, 'sessions'),
    teamsDir: join(home, 'teams'),
    rolesDir: resolve(overrides.rolesDir || text(env.RACON_MCP_ROLES_DIR) || join(APP_DIR, 'roles')),
    skillsDir: resolve(overrides.skillsDir || text(env.RACON_MCP_SKILLS_DIR) || join(APP_DIR, 'skills')),
    contextFile: resolve(overrides.contextFile || text(env.RACON_MCP_CONTEXT_FILE) || join(APP_DIR, 'context', 'racon-brief.md')),
    eccRoots: ecc.roots,
    eccExplicit: ecc.explicit,
    eccMissing: ecc.missing,
    model: text(overrides.model, env.RACON_MCP_MODEL) || DEFAULT_MODEL,
    maxTokens: overrides.maxTokens ?? parseInteger(env.RACON_MCP_MAX_TOKENS, 2048, 1, 8192),
    timeoutMs: overrides.timeoutMs ?? parseInteger(env.RACON_MCP_TIMEOUT_MS, 180_000, 5_000, 900_000),
    allowHttp,
    enableTools,
    allowWrite,
    allowCommands,
    maxToolRounds: overrides.maxToolRounds ?? parseInteger(env.RACON_MCP_MAX_TOOL_ROUNDS, 6, 0, 20),
    maxToolResultChars: parseInteger(env.RACON_MCP_MAX_TOOL_RESULT_CHARS, 12_000, 500, 60_000),
    historyMessages: parseInteger(env.RACON_MCP_HISTORY_MESSAGES, 16, 1, 200),
    historyChars: parseInteger(env.RACON_MCP_HISTORY_CHARS, 8_000, 2_000, 1_000_000),
    sessionMaxMessages: parseInteger(env.RACON_MCP_SESSION_MAX_MESSAGES, 80, 2, 1_000),
    sessionMaxChars: parseInteger(env.RACON_MCP_SESSION_MAX_CHARS, 200_000, 4_000, 5_000_000),
    skillMaxChars: parseInteger(env.RACON_MCP_SKILL_MAX_CHARS, 3_200, 500, 30_000),
    eccMaxChars: parseInteger(env.RACON_MCP_ECC_CONTEXT_MAX_CHARS, 5_000, 0, 80_000),
    maxWorkflowOutputChars: parseInteger(env.RACON_MCP_MAX_WORKFLOW_OUTPUT_CHARS, 8_000, 1_000, 50_000),
    maxDiffChars: parseInteger(env.RACON_MCP_MAX_DIFF_CHARS, 40_000, 1_000, 200_000),
    debug: overrides.debug ?? parseBool(env.RACON_MCP_DEBUG, false),
    connection: resolveConnection(env, overrides, allowHttp)
  };
}
