import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { homedir, platform, release, cpus, freemem, totalmem } from 'node:os';
import { join } from 'node:path';

export const PROTOCOL_VERSION = '1.0.0';
export const DEFAULT_JOIN_CODE = 'RCN-PUBLIC-JOIN';
export const DEFAULT_COORDINATOR = 'https://racon.metademic.org';
export const WORKER_STATUS_FILE = 'worker-status.json';
export const IDENTITY_FILE = 'cli_worker_identity.key';

const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const FLOAT_KEYS = new Set([
  'timestamp',
  'expiry',
  'cpu_util_pct',
  'ram_available_mb',
  'ram_total_mb',
  'gpu_util_pct',
  'gpu_vram_free_mb',
  'gpu_vram_mb',
  'execution_time_ms',
  'compute_time_seconds',
  'total_duration_s',
  'prompt_tps',
  'eval_tps',
  'temperature',
  'top_p',
  'presence_penalty',
  'frequency_penalty'
]);

function encodeValue(value, key) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Non-finite number in signed payload');
    if (FLOAT_KEYS.has(key) && Number.isInteger(value)) return `${value}.0`;
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => encodeValue(item, '')).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter(item => value[item] !== undefined).sort();
    return `{${keys.map(item => `${JSON.stringify(item)}:${encodeValue(value[item], item)}`).join(',')}}`;
  }
  throw new Error(`Unsupported payload value: ${typeof value}`);
}

export function canonicalize(value) {
  return encodeValue(value, '');
}

export function payloadBytes(value) {
  return Buffer.from(canonicalize(value), 'utf8');
}

export function signPayload(privateKey, value) {
  return sign(null, payloadBytes(value), privateKey).toString('hex');
}

export function publicKeyFromHex(hex) {
  return createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, Buffer.from(String(hex), 'hex')]),
    format: 'der',
    type: 'spki'
  });
}

export function verifyPayload(publicKeyHex, value, signatureHex) {
  try {
    return verify(null, payloadBytes(value), publicKeyFromHex(publicKeyHex), Buffer.from(String(signatureHex), 'hex'));
  } catch {
    return false;
  }
}

export function publicKeyHexOf(privateKey) {
  const der = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  return Buffer.from(der).subarray(-32).toString('hex');
}

function dataRoot(env) {
  const home = homedir();
  if (process.platform === 'win32') {
    return env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  }
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support');
  return env.XDG_DATA_HOME || join(home, '.local', 'share');
}

export function resolveWorkerDataDir(env = process.env) {
  if (env.RACON_DATA_DIR && env.RACON_DATA_DIR.trim()) return env.RACON_DATA_DIR.trim();
  const root = dataRoot(env);
  const candidates = process.platform === 'win32'
    ? [join(root, 'RACoN', 'RACoN'), join(root, 'RACoN', 'racon'), join(root, 'RACoN')]
    : [join(root, 'RACoN'), join(root, 'racon')];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

export function loadOrCreateIdentity(directory) {
  const path = join(directory, IDENTITY_FILE);
  let seed;
  if (existsSync(path)) {
    const raw = readFileSync(path);
    if (raw.length === 32) seed = raw;
  }
  if (!seed) {
    seed = randomBytes(32);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path, seed, { mode: 0o600 });
  }
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8'
  });
  const publicKeyHex = publicKeyHexOf(privateKey);
  const nodeId = `node-${createHash('sha256').update(publicKeyHex).digest('hex').slice(0, 12)}`;
  return { privateKey, publicKeyHex, nodeId, keyPath: path };
}

function round(value, digits = 1) {
  const scale = 10 ** digits;
  return Math.round(Number(value) * scale) / scale;
}

function cpuSnapshot() {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus()) {
    const times = cpu.times;
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

export function hardwareCapabilities(engineName = '') {
  const processors = cpus();
  return {
    cpu_name: String(processors[0]?.model || 'Unknown CPU').slice(0, 256),
    cpu_cores: Math.max(1, processors.length),
    ram_total_mb: Math.max(1, totalmem() / 1048576),
    ram_available_mb: Math.max(0, freemem() / 1048576),
    gpu_name: null,
    gpu_vram_mb: null,
    runtimes: engineName ? [engineName] : [],
    os_name: `${platform()} ${release()}`.slice(0, 128),
    is_simulated: false,
    rpc_endpoint: null,
    assigned_shards: []
  };
}

function sleep(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

async function responseJson(response) {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new Error(text.slice(0, 300) || `HTTP ${response.status}`);
  }
}

function httpError(status, payload, fallback) {
  const detail = payload && (payload.detail || payload.message || payload.error);
  const message = typeof detail === 'string' ? detail : detail ? JSON.stringify(detail) : fallback;
  return Object.assign(new Error(`HTTP ${status}: ${message || 'request failed'}`), { status });
}

function normaliseMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages
    .filter(message => message && typeof message === 'object')
    .map(message => ({
      role: String(message.role || 'user'),
      content: typeof message.content === 'string'
        ? message.content
        : Array.isArray(message.content)
          ? message.content.filter(part => part && part.type === 'text').map(part => part.text).join('\n')
          : String(message.content ?? '')
    }));
}

function ollamaOptions(options = {}) {
  const value = {
    temperature: Number(options.temperature ?? 0.7),
    top_p: Number(options.top_p ?? 0.95),
    num_predict: Number(options.max_tokens ?? 2048)
  };
  if (Array.isArray(options.stop) && options.stop.length) value.stop = options.stop;
  if (options.seed !== undefined && options.seed !== null) value.seed = Number(options.seed);
  return value;
}

export function createOllamaEngine({ url = 'http://127.0.0.1:11434', fetchImpl = globalThis.fetch } = {}) {
  const base = String(url).replace(/\/+$/, '');
  return {
    name: 'ollama',
    url: base,
    async listModels(signal) {
      const response = await fetchImpl(`${base}/api/tags`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(3000)].filter(Boolean))
      });
      if (!response.ok) throw httpError(response.status, null, 'Ollama tags request failed');
      const data = await responseJson(response);
      return (data.models || [])
        .map(item => String(item.name || item.model || ''))
        .filter(Boolean);
    },
    async chat({ model, messages, options = {}, onDelta, signal }) {
      const response = await fetchImpl(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: normaliseMessages(messages),
          stream: true,
          options: ollamaOptions(options),
          ...(options.tools ? { tools: options.tools } : {})
        }),
        signal
      });
      if (!response.ok) {
        const payload = await responseJson(response).catch(() => null);
        throw httpError(response.status, payload, 'Ollama chat request failed');
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let text = '';
      let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, reported: false };
      let finish = null;
      for (;;) {
        const { value, done } = await reader.read();
        buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
        let index;
        while ((index = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line) continue;
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          const content = event.message?.content;
          if (content) {
            text += content;
            onDelta?.(content);
          }
          if (event.done) {
            const promptTokens = Number(event.prompt_eval_count || 0);
            const completionTokens = Number(event.eval_count || 0);
            usage = {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
              reported: true
            };
            finish = event.done_reason || 'stop';
          }
        }
        if (done) break;
      }
      if (!text) throw new Error('Ollama returned an empty completion');
      return { text, usage, finish_reason: finish || 'stop', runtime: 'ollama' };
    }
  };
}

export function createOpenAIEngine({ url, token, fetchImpl = globalThis.fetch } = {}) {
  const base = String(url || '').replace(/\/+$/, '');
  const headers = { 'Content-Type': 'application/json' };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
    headers['X-RACON-TOKEN'] = token;
  }
  return {
    name: 'openai',
    url: base,
    async listModels(signal) {
      const response = await fetchImpl(`${base}/v1/models`, {
        headers,
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)].filter(Boolean))
      });
      if (!response.ok) throw httpError(response.status, null, 'models request failed');
      const data = await responseJson(response);
      return (data.data || []).map(item => String(item.id || '')).filter(Boolean);
    },
    async chat({ model, messages, options = {}, onDelta, signal }) {
      const body = {
        model,
        messages: normaliseMessages(messages),
        stream: true,
        max_tokens: Number(options.max_tokens ?? 2048)
      };
      for (const key of ['temperature', 'top_p', 'stop', 'tools', 'tool_choice', 'seed']) {
        if (options[key] !== undefined && options[key] !== null) body[key] = options[key];
      }
      const response = await fetchImpl(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { ...headers, Accept: 'text/event-stream' },
        body: JSON.stringify(body),
        signal
      });
      if (!response.ok) {
        const payload = await responseJson(response).catch(() => null);
        throw httpError(response.status, payload, 'chat completion failed');
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let text = '';
      let usage = {};
      let finish = null;
      for (;;) {
        const { value, done } = await reader.read();
        buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
        let separator;
        while ((separator = /\r?\n\r?\n/.exec(buffer))) {
          const frame = buffer.slice(0, separator.index);
          buffer = buffer.slice(separator.index + separator[0].length);
          const data = frame.split(/\r?\n/)
            .filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).trimStart())
            .join('\n');
          if (!data || data === '[DONE]') continue;
          let chunk;
          try { chunk = JSON.parse(data); } catch { continue; }
          if (chunk.usage) usage = chunk.usage;
          const choice = chunk.choices?.[0];
          const delta = choice?.delta?.content;
          if (typeof delta === 'string' && delta) {
            text += delta;
            onDelta?.(delta);
          }
          if (choice?.finish_reason) finish = choice.finish_reason;
        }
        if (done) break;
      }
      if (!text) throw new Error('The local engine returned an empty completion');
      return { text, usage, finish_reason: finish || 'stop', runtime: 'local' };
    }
  };
}

async function probeOllama(fetchImpl, url) {
  try {
    const response = await fetchImpl(`${url}/api/tags`, { signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch {
    return false;
  }
}

export async function createDefaultEngine({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  if (String(env.RACON_WORKER_ENGINE || '').toLowerCase() === 'off') return null;
  if (env.RACON_WORKER_ENGINE_URL) {
    const type = String(env.RACON_WORKER_ENGINE || 'openai').toLowerCase();
    const engine = type === 'ollama'
      ? createOllamaEngine({ url: env.RACON_WORKER_ENGINE_URL, fetchImpl })
      : createOpenAIEngine({ url: env.RACON_WORKER_ENGINE_URL, token: env.RACON_CLIENT_TOKEN || env.RACON_API_KEY || '', fetchImpl });
    return engine;
  }
  const ollamaUrl = String(env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  if (await probeOllama(fetchImpl, ollamaUrl)) {
    return createOllamaEngine({ url: ollamaUrl, fetchImpl });
  }
  return null;
}

export async function discoverCoordinator({ explicit = '', env = process.env, fetchImpl = globalThis.fetch } = {}) {
  if (explicit) return String(explicit).replace(/\/+$/, '');
  for (const key of ['RACON_COORDINATOR_URL', 'RACON_API_BASE', 'RACON_PUBLIC_URL']) {
    if (env[key] && env[key].trim()) return env[key].trim().replace(/\/+$/, '');
  }
  const local = 'http://127.0.0.1:8765';
  try {
    const response = await fetchImpl(`${local}/discover`, { signal: AbortSignal.timeout(1200) });
    if (response.ok) return local;
  } catch {}
  try {
    const configPath = join(dataRoot(env), 'RACoN', 'client.json');
    const parsed = JSON.parse(await readFile(configPath, 'utf8'));
    const value = String(parsed.api_base || parsed.server_url || parsed.base_url || '').trim();
    if (value) return value.replace(/\/+$/, '');
  } catch {}
  return DEFAULT_COORDINATOR;
}

export async function readWorkerStatus(directory = resolveWorkerDataDir()) {
  const path = join(directory, WORKER_STATUS_FILE);
  try {
    const data = JSON.parse(await readFile(path, 'utf8'));
    let alive = false;
    if (data.pid) {
      try { process.kill(Number(data.pid), 0); alive = true; } catch {}
    }
    return { ...data, path, running: alive, present: true };
  } catch {
    return { running: false, present: false, path };
  }
}

export function createWorker(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const directory = options.dataDir || resolveWorkerDataDir(env);
  const identity = loadOrCreateIdentity(directory);
  const joinCode = String(options.joinCode || env.RACON_JOIN_CODE || DEFAULT_JOIN_CODE).trim();
  const log = typeof options.log === 'function' ? options.log : () => {};
  const startedAt = Date.now();

  const state = {
    coordinatorUrl: String(options.coordinatorUrl || DEFAULT_COORDINATOR).replace(/\/+$/, ''),
    nodeId: identity.nodeId,
    publicKeyHex: identity.publicKeyHex,
    trustState: 'offline',
    sessionToken: '',
    coordinatorPublicKey: '',
    lastHeartbeat: 0,
    lastError: '',
    activeTasks: new Set(),
    completed: 0,
    failed: 0,
    currentTask: '',
    models: [],
    engineName: '',
    stopping: false
  };

  let engine = options.engine || null;
  const taskControllers = new Map();
  let engineChecked = false;
  let modelsCache = [];
  let modelsCacheAt = 0;
  let lastCpu = cpuSnapshot();
  let lastPersist = 0;
  let heartbeatNonce = '';

  async function ensureEngine() {
    if (engineChecked) return engine;
    engineChecked = true;
    engine = engine || await createDefaultEngine({ env, fetchImpl });
    if (engine) {
      state.engineName = engine.name;
      try {
        modelsCache = await engine.listModels();
        modelsCacheAt = Date.now();
      } catch (error) {
        state.lastError = `model inventory failed: ${error.message}`;
      }
    }
    return engine;
  }

  async function engineModels(force = false) {
    await ensureEngine();
    if (!engine) return [];
    if (!force && modelsCache.length && Date.now() - modelsCacheAt < 30000) return modelsCache;
    try {
      modelsCache = (await engine.listModels()).slice(0, 64);
      modelsCacheAt = Date.now();
    } catch (error) {
      state.lastError = `model inventory failed: ${error.message}`;
    }
    state.models = modelsCache;
    return modelsCache;
  }

  function capabilities() {
    return hardwareCapabilities(state.engineName);
  }

  function cpuPercent() {
    const now = cpuSnapshot();
    const idle = now.idle - lastCpu.idle;
    const total = now.total - lastCpu.total;
    lastCpu = now;
    if (total <= 0) return 0;
    return round(Math.min(100, Math.max(0, (1 - idle / total) * 100)));
  }

  async function request(path, body, { signal, timeout = 10000 } = {}) {
    const response = await fetchImpl(`${state.coordinatorUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)].filter(Boolean)),
      redirect: 'error'
    });
    const payload = await responseJson(response).catch(() => ({}));
    if (!response.ok) {
      const error = httpError(response.status, payload, `coordinator ${path} failed`);
      error.payload = payload;
      throw error;
    }
    return payload;
  }

  async function enroll() {
    await ensureEngine();
    const models = await engineModels(true);
    const payload = {
      node_id: state.nodeId,
      public_key_hex: state.publicKeyHex,
      invite_code: joinCode,
      role: 'contributor',
      capabilities: capabilities(),
      protocol_version: PROTOCOL_VERSION,
      timestamp: Date.now() / 1000,
      features: ['text_generation', 'streaming_chat']
    };
    if (models.length) payload.models = models;
    const body = { ...payload, signature: signPayload(identity.privateKey, payload) };
    const data = await request('/enroll', body, { timeout: 15000 });
    state.trustState = String(data.trust_state || 'pending');
    state.sessionToken = String(data.session_token || '');
    state.coordinatorPublicKey = String(data.coordinator_public_key || '');
    state.lastError = data.message && state.trustState !== 'approved' ? String(data.message) : '';
    log(`enrolled as ${state.nodeId} (${state.trustState})${state.sessionToken ? ' with session' : ''}`);
    persist();
    return data;
  }

  async function heartbeat(signal) {
    const models = await engineModels();
    const activeTasks = [...state.activeTasks].sort();
    const base = {
      node_id: state.nodeId,
      timestamp: Date.now() / 1000,
      nonce: randomBytes(16).toString('hex'),
      cpu_util_pct: cpuPercent(),
      ram_available_mb: Math.max(0, freemem() / 1048576),
      active_tasks: activeTasks,
      models,
      models_reported: true
    };
    let message;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      message = { ...base, signature: signPayload(identity.privateKey, base) };
      if (Buffer.byteLength(JSON.stringify(message), 'utf8') <= 8192) break;
      if (base.models.length) { base.models = base.models.slice(0, -1); continue; }
      if (base.models_reported) { base.models = []; delete base.models_reported; continue; }
      break;
    }
    const ack = await request('/heartbeat', message, { signal, timeout: 8000 });
    state.lastHeartbeat = Date.now();
    heartbeatNonce = base.nonce;
    if (ack.status === 'revoked') {
      state.trustState = 'revoked';
      state.stopping = true;
    } else if (ack.status === 'ok' && state.trustState !== 'approved') {
      state.trustState = 'approved';
    }
    if (Array.isArray(ack.commands)) {
      for (const command of ack.commands) {
        if (typeof command === 'string' && command.startsWith('cancel:')) {
          const taskId = command.slice('cancel:'.length);
          const controller = taskControllers.get(taskId);
          if (controller && !controller.signal.aborted) {
            controller.abort();
            log(`cancelled task ${taskId} by coordinator`);
          }
        }
      }
      if (ack.commands.includes('re_enroll')) {
        await enroll();
      }
    }
    persist();
    return ack;
  }

  function verifyTask(task) {
    if (!state.coordinatorPublicKey) return false;
    const payload = {
      task_id: task.task_id,
      node_id: task.node_id,
      task_type: task.task_type,
      model_name: task.model_name,
      parameters: task.parameters || {},
      data_class: task.data_class,
      expiry: task.expiry,
      idempotency_key: task.idempotency_key
    };
    return verifyPayload(state.coordinatorPublicKey, payload, task.coordinator_signature);
  }

  async function postProgress(task, seq, delta, finishReason, signal) {
    await request('/tasks/progress', {
      node_id: state.nodeId,
      task_id: task.task_id,
      session_token: state.sessionToken,
      seq,
      delta,
      finish_reason: finishReason
    }, { signal, timeout: 5000 }).catch(error => {
      if (error.status === 401) state.sessionToken = '';
      log(`progress failed: ${error.message}`);
    });
  }

  async function runChat(task, signal) {
    const messages = normaliseMessages(task.parameters?.messages);
    if (!messages.length) throw new Error('chat_completion requires messages');
    await ensureEngine();
    if (!engine) throw new Error('no inference engine is available on this worker');
    const options = task.parameters?.options || {};
    let seq = 0;
    let buffer = '';
    let lastFlush = Date.now();
    const flush = async (finish = null) => {
      if (!buffer && !finish) return;
      const delta = buffer ? { content: buffer } : {};
      buffer = '';
      await postProgress(task, seq, delta, finish, signal);
      seq += 1;
      lastFlush = Date.now();
    };
    const result = await engine.chat({
      model: task.model_name,
      messages,
      options,
      signal,
      onDelta: delta => {
        buffer += delta;
        if (buffer.length >= 400 || Date.now() - lastFlush >= 80) {
          flush().catch(() => {});
        }
      }
    });
    await flush(result.finish_reason || 'stop');
    return {
      response: result.text,
      tool_calls: null,
      usage: result.usage || {},
      finish_reason: result.finish_reason || 'stop',
      runtime: result.runtime || engine.name,
      mode: 'OBSERVED'
    };
  }

  async function runTextCompletion(task, signal) {
    const prompt = String(task.parameters?.prompt ?? 'Hello RACoN');
    const options = { max_tokens: Number(task.parameters?.max_tokens ?? 2048) };
    const result = await engine.chat({
      model: task.model_name,
      messages: [{ role: 'user', content: prompt }],
      options,
      signal
    });
    return {
      response: result.text,
      eval_count: Number(result.usage?.completion_tokens || 0),
      prompt_eval_count: Number(result.usage?.prompt_tokens || 0),
      runtime: result.runtime || engine.name,
      mode: 'OBSERVED'
    };
  }

  async function executeTask(task, signal) {
    if (task.task_type === 'benchmark_probe') {
      const iterations = Math.max(1, Math.min(100000000, Number(task.parameters?.iterations ?? 500000)));
      const started = Date.now();
      let checksum = 0;
      for (let index = 0; index < iterations; index += 1) {
        checksum += index * index;
        if (index % 10000 === 0 && signal?.aborted) throw new Error('cancelled by coordinator');
      }
      return {
        probe_result: checksum,
        iterations,
        compute_time_seconds: (Date.now() - started) / 1000,
        metric: 'integer_loop_throughput',
        mode: 'MEASURED'
      };
    }
    if (task.task_type === 'chat_completion') return runChat(task, signal);
    if (task.task_type === 'text_completion') {
      await ensureEngine();
      if (!engine) throw new Error('no inference engine is available on this worker');
      return runTextCompletion(task, signal);
    }
    throw new Error(`task type '${task.task_type}' is not supported by the CLI worker`);
  }

  async function report(task, status, resultData, error, executionMs, signal) {
    const payload = {
      task_id: task.task_id,
      node_id: state.nodeId,
      status,
      result_data: resultData || {},
      execution_time_ms: Math.max(0, executionMs),
      error: error || null
    };
    const body = { ...payload, worker_signature: signPayload(identity.privateKey, payload) };
    await request('/tasks/report', body, { signal, timeout: 15000 });
  }

  async function claimOnce(signal) {
    if (!state.sessionToken) {
      await enroll().catch(error => {
        state.lastError = error.message;
        log(`enroll failed: ${error.message}`);
      });
      return false;
    }
    let data;
    try {
      data = await request('/tasks/claim', {
        node_id: state.nodeId,
        session_token: state.sessionToken
      }, { signal, timeout: 8000 });
    } catch (error) {
      if (error.status === 401) {
        state.sessionToken = '';
        state.lastError = 'session expired; re-enrolling';
      } else {
        state.lastError = error.message;
      }
      return false;
    }
    const cancellations = Array.isArray(data.cancellations) ? data.cancellations : [];
    const cancelsCurrent = cancellations.some(item => {
      if (!item || item.task_id !== state.currentTask) return false;
      const payload = {
        task_id: item.task_id,
        node_id: item.node_id,
        reason: item.reason,
        timestamp: item.timestamp
      };
      return !state.coordinatorPublicKey || verifyPayload(state.coordinatorPublicKey, payload, item.coordinator_signature);
    });
    if (!data.has_task || !data.task) {
      persist();
      return false;
    }
    const task = data.task;
    if (!verifyTask(task)) {
      state.lastError = `rejected task ${task.task_id}: invalid coordinator signature`;
      log(state.lastError);
      return false;
    }
    const controller = new AbortController();
    taskControllers.set(task.task_id, controller);
    if (cancelsCurrent) controller.abort();
    state.currentTask = task.task_id;
    state.activeTasks.add(task.task_id);
    persist();
    const started = Date.now();
    let status = 'completed';
    let resultData = {};
    let errorText = null;
    try {
      resultData = await executeTask(task, controller.signal);
    } catch (caught) {
      status = 'failed';
      errorText = String(caught.message || caught).slice(0, 1024);
    }
    const duration = Date.now() - started;
    try {
      await report(task, status, resultData, errorText, duration, signal);
      if (status === 'completed') state.completed += 1;
      else state.failed += 1;
      log(`task ${task.task_id} ${status} in ${duration.toFixed(0)} ms`);
    } catch (caught) {
      state.lastError = `report failed: ${caught.message}`;
      log(state.lastError);
    } finally {
      taskControllers.delete(task.task_id);
      state.currentTask = '';
      state.activeTasks.delete(task.task_id);
      persist(true);
    }
    return true;
  }

  function snapshot() {
    return {
      pid: process.pid,
      node_id: state.nodeId,
      public_key_hex: state.publicKeyHex,
      coordinator_url: state.coordinatorUrl,
      trust_state: state.trustState,
      engine: state.engineName,
      models: state.models,
      started_at: Math.floor(startedAt / 1000),
      last_heartbeat: state.lastHeartbeat ? Math.floor(state.lastHeartbeat / 1000) : 0,
      completed_tasks: state.completed,
      failed_tasks: state.failed,
      current_task: state.currentTask,
      last_error: state.lastError,
      running: !state.stopping,
      updated_at: Math.floor(Date.now() / 1000)
    };
  }

  function persist(force = false) {
    const now = Date.now();
    if (!force && now - lastPersist < 900) return;
    lastPersist = now;
    try {
      mkdirSync(directory, { recursive: true });
      const path = join(directory, WORKER_STATUS_FILE);
      const temp = `${path}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify(snapshot(), null, 2)}\n`);
      rename(temp, path).catch(() => {});
    } catch {}
  }

  async function run({ signal, heartbeatMs = 5000, pollMs = 1500 } = {}) {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    log(`worker starting: node ${state.nodeId} → ${state.coordinatorUrl}`);
    await ensureEngine();
    if (!engine) {
      state.lastError = 'no inference engine found (Ollama is not running and RACON_WORKER_ENGINE_URL is unset)';
      log(state.lastError);
    } else {
      log(`engine ${engine.name} at ${engine.url}; ${modelsCache.length} models`);
    }
    try { await enroll(); } catch (error) { state.lastError = error.message; log(`enroll failed: ${error.message}`); }
    const heartbeatLoop = (async () => {
      while (!controller.signal.aborted && !state.stopping) {
        try {
          await heartbeat(controller.signal);
        } catch (error) {
          if (!controller.signal.aborted) {
            state.lastError = error.message;
            log(`heartbeat failed: ${error.message}`);
          }
        }
        await sleep(heartbeatMs, controller.signal);
      }
    })();
    const taskLoop = (async () => {
      while (!controller.signal.aborted && !state.stopping) {
        try {
          await claimOnce(controller.signal);
        } catch (error) {
          if (!controller.signal.aborted) {
            state.lastError = error.message;
            log(`task loop error: ${error.message}`);
          }
        }
        await sleep(pollMs, controller.signal);
      }
    })();
    await Promise.all([heartbeatLoop, taskLoop]);
    state.stopping = true;
    persist(true);
    signal?.removeEventListener('abort', onAbort);
  }

  return {
    state,
    identity,
    dataDir: directory,
    enroll,
    heartbeat,
    claimOnce,
    run,
    snapshot,
    engineName: () => state.engineName,
    stop: () => { state.stopping = true; }
  };
}
