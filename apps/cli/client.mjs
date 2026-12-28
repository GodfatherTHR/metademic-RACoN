import { readFile, readdir } from 'node:fs/promises';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

const publicUrl = 'https://racon.metademic.org';
const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);
const text = (...values) => values.find(value => typeof value === 'string' && value.trim())?.trim() ?? '';
export const safe = value => String(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

function dataDirs(env) {
  const home = homedir();
  const root = process.platform === 'win32' ? env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    : process.platform === 'darwin' ? join(home, 'Library', 'Application Support')
    : env.XDG_DATA_HOME || join(home, '.local', 'share');
  const defaults = process.platform === 'win32'
    ? [join(root, 'RACoN', 'RACoN'), join(root, 'RACoN', 'racon'), join(root, 'RACoN')]
    : [join(root, 'RACoN'), join(root, 'racon')];
  return [...new Set([text(env.RACON_DATA_DIR), ...defaults].filter(Boolean))];
}

async function readConfig(path) {
  try {
    const value = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error instanceof SyntaxError) return {};
    throw error;
  }
}

function readDeviceId(env = process.env) {
  const dir = dataDirs(env)[0];
  const file = join(dir, 'device-id');
  try {
    const saved = readFileSync(file, 'utf8').trim();
    if (saved && saved.length <= 128) return saved;
  } catch {}
  const id = randomUUID();
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, `${id}\n`, { mode: 0o600 });
  } catch {}
  return id;
}

function connection(base, token, local = false, allowHttp = false, deviceId = '') {
  let url;
  try { url = new URL(base); } catch { throw new Error('Invalid RACoN API URL.'); }
  const isLocal = loopback.has(url.hostname);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || (local && !isLocal)) {
    throw new Error('Invalid RACoN API URL. Local mode requires a loopback address.');
  }
  if (!isLocal && url.protocol !== 'https:' && !allowHttp) {
    throw new Error('Remote RACoN URLs require HTTPS. Use --allow-http only for a trusted private network.');
  }
  return { base: url.href.replace(/\/+$/, '').replace(/\/v1$/, ''), token, local, deviceId };
}

export async function connect(options, env = process.env, signal) {
  const dirs = dataDirs(env);
  const deviceId = readDeviceId(env);
  if (options.local) {
    for (const dir of dirs) {
      const names = await readdir(dir).catch(error => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
        throw error;
      });
      for (const name of names) {
        const match = /^desktop-engine-(\d+)\.json$/.exec(name);
        if (!match) continue;
        try {
          process.kill(Number(match[1]), 0);
          const config = await readConfig(join(dir, name));
          if (!text(config.auth_token)) continue;
          const candidate = connection(config.api_base, text(config.auth_token), true, false, deviceId);
          await listModels(candidate, AbortSignal.any([signal, AbortSignal.timeout(1500)]));
          return candidate;
        } catch {
          signal.throwIfAborted();
        }
      }
    }
    throw new Error('No running desktop engine found. Open a CLI-compatible RACoN Desktop build and try again.');
  }

  const base = text(options.url, env.RACON_GATEWAY_URL, env.RACON_API_BASE, env.RACON_PUBLIC_URL);
  // Prefer the limited-scope client token: it reaches both inference and
  // management paths (catalog/pull). An rk_ inference key alone is rejected
  // with 403 on /api/v1/*, which is exactly the failure model commands hit
  // when gateway.json (rk_ key) was tried before client.json (client token).
  const token = text(env.RACON_CLIENT_TOKEN, env.RACON_API_KEY);
  const normalize = value => connection(value, '', false, options['allow-http'], deviceId).base;
  if (token) return connection(base || publicUrl, token, false, options['allow-http'], deviceId);

  const paths = [
    ...(text(env.RACON_CLIENT_CONFIG) ? [[text(env.RACON_CLIENT_CONFIG), false]] : []),
    // Prefer client.json: management commands (catalog/pull/status) need its client
    // scope, and the client token also works for inference. cli-auth.json is a
    // pasted Google/CLI inference key (rk_) and gateway.json is a per-node fallback;
    // both can only reach /v1/*, so they must come after the management credential.
    ...dirs.flatMap(dir => [
      [join(dir, 'client.json'), false],
      [join(dir, 'cli-auth.json'), true],
      [join(dir, 'gateway.json'), true]
    ])
  ];
  let rejected;
  const checked = new Map();
  for (const [path, gateway] of paths) {
    const config = await readConfig(path);
    const storedBase = gateway ? text(config.url) : text(config.api_base, config.server_url, config.base_url);
    const storedToken = gateway ? text(config.api_key) : text(config.auth_token, config.client_token, config.token);
    if (!storedBase || !storedToken || (base && normalize(base) !== normalize(storedBase))) continue;
    const candidate = connection(storedBase, storedToken, false, options['allow-http'], deviceId);
    if (checked.get(candidate.base)?.has(storedToken)) continue;
    if (!checked.has(candidate.base)) checked.set(candidate.base, new Set());
    checked.get(candidate.base).add(storedToken);
    try {
      await listModels(candidate, signal);
      return candidate;
    } catch (error) {
      if (error.status !== 401 && error.status !== 403) throw error;
      rejected = error;
    }
  }
  if (rejected) throw new Error(`${rejected.message}. Update your saved credentials or set RACON_CLIENT_TOKEN (management) / RACON_API_KEY (inference).`);
  throw new Error('No RACoN credentials found. Run the installer (seeds client.json) or set RACON_CLIENT_TOKEN.');
}

async function request(config, path, signal, body) {
  const headers = { Authorization: `Bearer ${config.token}` };
  if (config.local) headers['X-RACON-TOKEN'] = config.token;
  if (config.deviceId) headers['X-RACoN-Device'] = config.deviceId;
  if (body) Object.assign(headers, { 'Content-Type': 'application/json', Accept: 'text/event-stream' });
  let response;
  try {
    response = await fetch(`${config.base}/v1/${path}`, {
      headers, signal, redirect: 'error', method: body ? 'POST' : 'GET', body: body && JSON.stringify(body)
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error('Could not reach the RACoN API. Check the URL, network, and server status.');
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const message = text(payload?.error?.message, payload?.detail, response.statusText);
    throw Object.assign(new Error(`API ${response.status}: ${message.replaceAll(config.token, '[redacted]')}`), { status: response.status });
  }
  return response;
}

export async function listModels(config, signal) {
  const payload = await (await request(config, 'models', signal)).json();
  if (!Array.isArray(payload?.data)) throw new Error('Invalid model list from RACoN.');
  const ids = payload.data.filter(item => !config.local || item?.racon?.installed === true).map(item => text(item?.id)).filter(Boolean);
  return config.local ? ids.filter(id => !/^(?:auto|mesh|racon|racon-agent|racon-(?:single|task)(?::.*)?)$/i.test(id)) : ids;
}

async function* events(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let separator;
      while ((separator = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, separator.index);
        buffer = buffer.slice(separator.index + separator[0].length);
        const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
        if (data) yield data;
      }
      if (done) break;
      if (buffer.length > 4 * 1024 * 1024) throw new Error('RACoN sent an oversized stream frame.');
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const progressEvents = new Set([
  'progress',
  'task_started',
  'task_finished',
  'task_queued',
  'task_done',
  'plan',
  'visible_status'
]);

function toolCallAt(accumulator, index) {
  if (!accumulator.has(index)) {
    accumulator.set(index, {
      index,
      id: '',
      type: 'function',
      function: { name: '', arguments: '' }
    });
  }
  return accumulator.get(index);
}

function mergeToolCallDeltas(accumulator, deltas) {
  for (const [position, delta] of (deltas || []).entries()) {
    if (!delta || typeof delta !== 'object') continue;
    const index = Number.isInteger(delta.index) ? delta.index : position;
    const entry = toolCallAt(accumulator, index);
    if (delta.id) entry.id = String(delta.id);
    if (delta.type) entry.type = String(delta.type);
    const fn = delta.function || {};
    if (fn.name) entry.function.name += String(fn.name);
    if (fn.arguments) entry.function.arguments += String(fn.arguments);
  }
}

function finalToolCalls(accumulator) {
  return [...accumulator.values()]
    .sort((left, right) => left.index - right.index)
    .map(({ index, ...call }) => ({
      ...call,
      id: call.id || `call_${index}`,
      type: call.type || 'function'
    }));
}

async function streamResponse(config, model, messages, signal, handlers = {}, options = {}) {
  const body = { model, messages, stream: true };
  if (options.maxTokens) body.max_tokens = options.maxTokens;
  if (options.tools?.length) {
    body.tools = options.tools;
    body.tool_choice = options.toolChoice || 'auto';
    body.parallel_tool_calls = false;
  }
  const response = await request(config, 'chat/completions', signal, body);
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
    throw new Error('RACoN did not return a streaming response.');
  }

  let answer = '';
  let finished = false;
  let usage = {};
  let finishReason = null;
  const toolCalls = new Map();
  for await (const data of events(response.body)) {
    if (data === '[DONE]') { finished = true; break; }
    const chunk = JSON.parse(data);
    if (chunk?.error) {
      throw new Error(
        text(chunk.error.message, 'RACoN reported a stream error.').replaceAll(config.token, '[redacted]')
      );
    }
    if (chunk?.usage) usage = chunk.usage;
    const racon = chunk?.racon;
    if (racon && typeof racon === 'object') {
      handlers.onEvent?.(racon);
      const message = text(racon.message);
      if (message && progressEvents.has(racon.event)) {
        const clean = safe(message.replaceAll(config.token, '[redacted]'));
        handlers.onProgress?.(clean, racon);
        handlers.onStatus?.(clean, racon);
      }
    }
    const choice = chunk?.choices?.[0];
    const delta = choice?.delta || {};
    if (typeof delta.content === 'string' && delta.content) {
      const isStatus = racon?.event === 'visible_status';
      if (!(isStatus && options.separateStatus)) {
        answer += delta.content;
        handlers.onDelta?.(safe(delta.content), { status: isStatus });
      }
    }
    if (delta.tool_calls) {
      mergeToolCallDeltas(toolCalls, delta.tool_calls);
      handlers.onToolDelta?.(delta.tool_calls);
    }
    if (choice?.finish_reason) finishReason = choice.finish_reason;
  }
  if (!finished) throw new Error('RACoN closed the stream before completion.');
  return {
    text: answer,
    toolCalls: finalToolCalls(toolCalls),
    finishReason,
    usage
  };
}

export async function streamChat(config, model, messages, signal, onDelta, onProgress) {
  const result = await streamResponse(
    config,
    model,
    messages,
    signal,
    {
      onDelta,
      onProgress: (message, racon) => {
        if (['progress', 'task_started', 'task_finished', 'plan'].includes(racon?.event)) {
          onProgress?.(message);
        }
      }
    },
    {}
  );
  if (!result.text.trim() && !result.toolCalls.length) throw new Error('RACoN returned no text.');
  return result.text;
}

export async function streamTurn(config, model, messages, signal, handlers = {}, options = {}) {
  return streamResponse(
    config,
    model,
    messages,
    signal,
    handlers,
    {
      maxTokens: options.maxTokens ?? 8192,
      tools: options.tools,
      toolChoice: options.toolChoice,
      separateStatus: true
    }
  );
}

export function loadDotenv(paths = []) {
  const values = {};
  for (const path of paths) {
    let content;
    try {
      content = readFileSync(path, 'utf8');
    } catch {
      continue;
    }
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (!match) continue;
      let value = match[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      values[match[1]] = value;
    }
  }
  return values;
}

export async function apiJson(config, path, options = {}) {
  const url = /^https?:\/\//i.test(path) ? path : `${config.base}${path.startsWith('/') ? '' : '/'}${path}`;
  const headers = { Accept: 'application/json' };
  if (options.adminToken) headers['X-RACON-TOKEN'] = options.adminToken;
  else headers.Authorization = `Bearer ${config.token}`;
  if (config.deviceId) headers['X-RACoN-Device'] = config.deviceId;
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, {
    method: options.method || 'GET',
    headers,
    body,
    redirect: 'error',
    signal: AbortSignal.any([
      options.signal,
      AbortSignal.timeout(options.timeout || 8000)
    ].filter(Boolean))
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const detail = text(payload?.error?.message, payload?.detail, response.statusText);
    throw Object.assign(
      new Error(`API ${response.status}: ${detail.replaceAll(config.token, '[redacted]')}`),
      { status: response.status }
    );
  }
  return response.json();
}

export function adminToken(env = process.env) {
  return text(env.RACON_ADMIN_TOKEN, env.AUTH_TOKEN);
}
