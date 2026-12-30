import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { homedir, platform, release, cpus, freemem, totalmem } from 'node:os';
import { basename, join, parse as parsePath } from 'node:path';
import { createVoiceEngine, isVoiceModelId, VOICE_MODEL_SPECS } from './voice.mjs';
import { ensureLlamaRuntime, findLlamaServer } from './llama.mjs';
import {
  createRpcServerSupervisor,
  findRpcServer,
  meshCapability,
  readMeshShareConfig
} from './mesh.mjs';

export { findLlamaServer };

export const PROTOCOL_VERSION = '1.0.0';
export const DEFAULT_JOIN_CODE = 'RCN-PUBLIC-JOIN';
// Worker ingress is exposed on the stable public domain (Cloudflare Tunnel routes
// the signed /enroll, /heartbeat and /tasks/* paths to the coordinator), so a
// worker needs no Tailscale membership and no tailnet address.
export const DEFAULT_COORDINATOR = 'https://racon.metademic.org';
export const WORKER_STATUS_FILE = 'worker-status.json';
export const WORKER_CONFIG_FILE = 'worker-config.json';
export const IDENTITY_FILE = 'cli_worker_identity.key';

const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const FLOAT_KEYS = new Set([
  'timestamp',
  'expiry',
  'timeout_s',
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

export function modelSearchDirs(env = process.env) {
  const dirs = [];
  const add = value => {
    const text = String(value || '').trim();
    if (text && !dirs.includes(text)) dirs.push(text);
  };
  add(env.RACON_MODEL_DIR);
  add(join(resolveWorkerDataDir(env), 'models'));
  if (process.platform === 'win32') {
    const local = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    add(join(local, 'RACoN', 'RACoN', 'models'));
    add(join(local, 'RACoN', 'models'));
  } else if (process.platform === 'darwin') {
    add(join(homedir(), 'Library', 'Application Support', 'RACoN', 'models'));
  } else {
    add(join(env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'RACoN', 'models'));
  }
  add(join(homedir(), 'models'));
  add(join(process.cwd(), 'models'));
  return dirs;
}

export function workerConfigPath(env = process.env) {
  return join(resolveWorkerDataDir(env), WORKER_CONFIG_FILE);
}

export function normaliseServingId(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^ollama:/, '')
    .replace(/\.gguf$/i, '');
}

export function readWorkerConfig(env = process.env) {
  try {
    const data = JSON.parse(readFileSync(workerConfigPath(env), 'utf8').replace(/^\uFEFF/, ''));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { serving_models: [] };
    const list = Array.isArray(data.serving_models) ? data.serving_models : [];
    return {
      ...data,
      serving_models: [...new Set(list.map(value => String(value || '').trim()).filter(Boolean))]
    };
  } catch {
    return { serving_models: [] };
  }
}

export function writeWorkerConfig(config, env = process.env) {
  const path = workerConfigPath(env);
  mkdirSync(resolveWorkerDataDir(env), { recursive: true });
  const merged = {
    ...readWorkerConfig(env),
    ...(config || {}),
    serving_models: [...new Set(((config && config.serving_models) || []).map(value => String(value || '').trim()).filter(Boolean))]
  };
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
  return merged;
}

export function servingModelIds(env = process.env) {
  const raw = String(env.RACON_WORKER_MODELS || '').trim();
  if (raw) {
    return [...new Set(raw.split(',').map(value => value.trim()).filter(Boolean))];
  }
  return readWorkerConfig(env).serving_models;
}

export function setServingModels(ids, env = process.env) {
  const unique = [...new Set((ids || []).map(value => String(value || '').trim()).filter(Boolean))];
  writeWorkerConfig({ ...readWorkerConfig(env), serving_models: unique }, env);
  return unique;
}

export function filterServingModels(models, env = process.env) {
  const listed = Array.isArray(models) ? models.map(value => String(value ?? '')).filter(Boolean) : [];
  const selected = servingModelIds(env);
  if (!selected.length) return listed;
  const wanted = new Set(selected.map(normaliseServingId));
  return listed.filter(id => wanted.has(normaliseServingId(id)));
}

export function isMmprojFile(name) {
  const lower = String(name || '').toLowerCase();
  return lower.startsWith('mmproj-') || lower.endsWith('-mmproj.gguf');
}

export function discoverLocalGgufModels(env = process.env) {
  const byId = new Map();
  for (const dir of modelSearchDirs(env)) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      const name = entry.name;
      if (!name.toLowerCase().endsWith('.gguf') || isMmprojFile(name)) continue;
      const id = parsePath(name).name;
      if (byId.has(id)) continue;
      const path = join(dir, name);
      let sizeBytes = 0;
      try { sizeBytes = statSync(path).size; } catch {}
      byId.set(id, { id, filename: name, path, sizeBytes });
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

const llamaHelpCache = new Map();

function serverSupportsFlag(serverBin, flag) {
  if (!serverBin) return false;
  let help = llamaHelpCache.get(serverBin);
  if (help === undefined) {
    try {
      const result = spawnSync(serverBin, ['--help'], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true
      });
      help = `${result.stdout || ''}\n${result.stderr || ''}`;
    } catch {
      help = '';
    }
    llamaHelpCache.set(serverBin, help);
  }
  return help.includes(flag);
}

function llamaCacheDiskConfig(env) {
  const raw = String(env.RACON_CACHE_DISK || '').trim();
  if (['0', 'false', 'no', 'off', 'disabled'].includes(raw.toLowerCase())) return null;
  const dir = raw || join(resolveWorkerDataDir(env), 'llama-cache');
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return null;
  }
  const maxMb = Number(env.RACON_CACHE_DISK_MAX_MB || 4096);
  return {
    dir,
    maxMb: Number.isFinite(maxMb) && maxMb > 0 ? Math.floor(maxMb) : 0
  };
}

function mmprojFor(modelPath, dirFiles) {
  const stem = parsePath(modelPath).name;
  const stemLower = stem.toLowerCase();
  for (const name of dirFiles) {
    const lower = name.toLowerCase();
    if ((lower.startsWith('mmproj-') || lower.endsWith('-mmproj.gguf')) && lower.includes(stemLower)) {
      return join(parsePath(modelPath).dir, name);
    }
  }
  return null;
}

export function createLocalGgufEngine({ env = process.env, fetchImpl = globalThis.fetch, spawnImpl = spawn } = {}) {
  const serverBin = findLlamaServer(env);
  if (!serverBin) return null;
  const configuredCtx = Number(env.RACON_CONTEXT_SIZE || 0) || 0;
  const availableMb = freemem() / 1048576;
  const ctxCandidates = [];
  const addCtx = value => {
    const size = Math.max(1024, Math.floor(Number(value) || 0));
    if (size > 0 && !ctxCandidates.includes(size)) ctxCandidates.push(size);
  };
  if (configuredCtx > 0) {
    addCtx(configuredCtx);
  } else {
    addCtx(availableMb < 2500 ? 2048 : 8192);
    addCtx(2048);
    addCtx(1024);
  }
  const startupTimeoutMs = Math.max(5000, Number(env.RACON_LLAMA_START_TIMEOUT_MS || 60000) || 60000);
  let child = null;
  let childModelId = '';
  let childPort = 0;
  let starting = null;

  async function tryStart(model, ctx, port, mmproj) {
    const args = ['-m', model.path, '--host', '127.0.0.1', '--port', String(port),
      '-c', String(ctx), '--parallel', '1', '-ngl', '99', '--jinja'];
    const gpu = probeGpu(env);
    const flashRaw = String(env.RACON_LLAMA_FLASH_ATTENTION || 'auto').trim().toLowerCase();
    const useFlash = ['1', 'true', 'yes', 'on'].includes(flashRaw)
      || (flashRaw === 'auto' && Boolean(gpu.gpu_name));
    if (useFlash) args.push('-fa', 'on');
    const cacheReuse = Number(env.RACON_LLAMA_CACHE_REUSE || 0);
    if (Number.isFinite(cacheReuse) && cacheReuse > 0) {
      args.push('--cache-reuse', String(Math.floor(cacheReuse)));
    }
    if (serverSupportsFlag(serverBin, '--cache-disk')) {
      const cacheDisk = llamaCacheDiskConfig(env);
      if (cacheDisk) {
        args.push('--cache-disk', cacheDisk.dir);
        if (cacheDisk.maxMb > 0) args.push('--cache-disk-max-size', String(cacheDisk.maxMb));
      }
    }
    if (mmproj) args.push('--mmproj', mmproj);
    const childEnv = { ...env };
    const serverDir = parsePath(serverBin).dir;
    if (process.platform === 'linux' || process.platform === 'android') {
      childEnv.LD_LIBRARY_PATH = [serverDir, childEnv.LD_LIBRARY_PATH].filter(Boolean).join(':');
    } else if (process.platform === 'darwin') {
      childEnv.DYLD_LIBRARY_PATH = [serverDir, childEnv.DYLD_LIBRARY_PATH].filter(Boolean).join(':');
    }
    const proc = spawnImpl(serverBin, args, { stdio: 'ignore', windowsHide: true, env: childEnv });
    child = proc;
    childModelId = model.id;
    childPort = port;
    let spawnError = null;
    proc.on?.('error', error => { spawnError = error; });
    proc.on('exit', () => { if (child === proc) { child = null; childModelId = ''; } });
    const deadline = Date.now() + startupTimeoutMs;
    while (Date.now() < deadline) {
      try {
        const res = await fetchImpl(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) return true;
      } catch {}
      if (spawnError || proc.killed || proc.exitCode !== null) break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    try { proc.kill(); } catch {}
    if (child === proc) { child = null; childModelId = ''; }
    return false;
  }

  async function ensureServer(modelId) {
    const models = discoverLocalGgufModels(env);
    const model = models.find(item => item.id === modelId || item.filename === modelId);
    if (!model) throw new Error(`local GGUF model not found: ${modelId}`);
    if (child && childModelId === model.id && !child.killed) return;
    if (child) { try { child.kill(); } catch {} child = null; childModelId = ''; }
    if (starting) { await starting; if (childModelId === model.id) return; }
    starting = (async () => {
      let dirFiles = [];
      try { dirFiles = readdirSync(parsePath(model.path).dir).map(String); } catch {}
      const mmproj = mmprojFor(model.path, dirFiles);
      let lastError = null;
      for (const ctx of ctxCandidates) {
        const port = 18080 + Math.floor(Math.random() * 2000);
        try {
          if (await tryStart(model, ctx, port, mmproj)) return;
          lastError = new Error(`llama-server exited before becoming healthy (ctx ${ctx})`);
        } catch (error) {
          lastError = error;
          if (child) { try { child.kill(); } catch {} child = null; childModelId = ''; }
        }
      }
      const detail = lastError?.message ? `: ${lastError.message}` : '';
      throw new Error(`llama-server failed to start for ${model.id}${detail}`);
    })();
    try { await starting; } finally { starting = null; }
  }

  const engine = {
    name: 'llama_cpp',
    url: `http://127.0.0.1:${18080}`,
    async listModels() {
      return discoverLocalGgufModels(env).map(item => item.id);
    },
    async chat({ model, messages, options = {}, onDelta, signal }) {
      await ensureServer(model);
      const base = `http://127.0.0.1:${childPort}`;
      const body = {
        model,
        messages: normaliseMessages(messages),
        stream: true,
        max_tokens: Number(options.max_tokens ?? 2048),
        cache_prompt: options.cache_prompt !== false
      };
      for (const key of ['temperature', 'top_p', 'stop', 'seed']) {
        if (options[key] !== undefined && options[key] !== null) body[key] = options[key];
      }
      const thinkingModel = /(?:qwen3(?:\.\d+)?|deepseek-r1|reasoner|[-:]thinking)/i.test(String(model));
      if (thinkingModel) body.chat_template_kwargs = { enable_thinking: false };
      const response = await fetchImpl(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify(body),
        signal
      });
      if (!response.ok) {
        const payload = await responseJson(response).catch(() => null);
        throw httpError(response.status, payload, 'llama-server chat request failed');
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
        while ((index = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 2);
          if (!frame.startsWith('data:')) continue;
          const data = frame.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          let chunk;
          try { chunk = JSON.parse(data); } catch { continue; }
          const content = chunk.choices?.[0]?.delta?.content;
          if (typeof content === 'string' && content) { text += content; onDelta?.(content); }
          if (chunk.choices?.[0]?.finish_reason) finish = chunk.choices[0].finish_reason;
          if (chunk.usage) {
            usage = {
              prompt_tokens: Number(chunk.usage.prompt_tokens || 0),
              completion_tokens: Number(chunk.usage.completion_tokens || 0),
              total_tokens: Number(chunk.usage.total_tokens || 0),
              reported: true
            };
          }
          if (done && !value) break;
        }
        if (done) break;
      }
      if (!text) throw new Error('llama-server returned an empty completion');
      return { text, usage, finish_reason: finish || 'stop', runtime: 'llama_cpp' };
    }
  };
  return engine;
}

export function createCompositeEngine(engines) {
  const list = (engines || []).filter(Boolean);
  async function listModels(signal) {
    const seen = new Set();
    const out = [];
    for (const engine of list) {
      try {
        for (const id of await engine.listModels(signal)) {
          if (id && !seen.has(id)) { seen.add(id); out.push(id); }
        }
      } catch {}
    }
    return out;
  }
  return {
    name: list.map(engine => engine.name).filter(Boolean).join('+') || 'composite',
    url: list[0]?.url || '',
    listModels,
    async chat(request) {
      const model = String(request.model || '');
      for (const engine of list) {
        let ids = [];
        try { ids = await engine.listModels(request.signal); } catch {}
        if (ids.includes(model) || ids.includes(basename(model))) {
          return engine.chat(request);
        }
      }
      const first = list[0];
      if (!first) throw new Error('no inference engine is available on this worker');
      return first.chat(request);
    }
  };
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

let cachedGpuProbe = null;

export function probeGpu(env = process.env, execFile = execFileSync) {
  if (cachedGpuProbe) return cachedGpuProbe;
  const result = { gpu_name: null, gpu_vram_mb: null };
  try {
    const output = String(execFile('nvidia-smi', [
      '--query-gpu=name,memory.total', '--format=csv,noheader,nounits'
    ], { timeout: 4000, windowsHide: true, encoding: 'utf8' }) || '');
    const [name, total] = output.split('\n')[0]?.split(',').map(part => part.trim()) || [];
    const mb = Number(total);
    if (name && Number.isFinite(mb) && mb > 0) {
      result.gpu_name = name.slice(0, 256);
      result.gpu_vram_mb = mb;
      cachedGpuProbe = result;
      return result;
    }
  } catch {}

  if (process.platform === 'win32') {
    try {
      const script = 'Get-CimInstance Win32_VideoController | Sort-Object AdapterRAM -Descending | Select-Object -First 1 | ForEach-Object { "$($_.Name)|$($_.AdapterRAM)" }';
      const output = String(execFile('powershell', [
        '-NoProfile', '-NonInteractive', '-Command', script
      ], { timeout: 8000, windowsHide: true, encoding: 'utf8' }) || '');
      const [name, ram] = output.split('\n')[0]?.split('|').map(part => part.trim()) || [];
      const bytes = Number(ram);
      if (name) {
        result.gpu_name = name.slice(0, 256);
        if (Number.isFinite(bytes) && bytes > 0) {
          result.gpu_vram_mb = Math.round(bytes / 1048576);
        }
      }
    } catch {}
  } else if (process.platform === 'linux') {
    try {
      const output = String(execFile('lspci', [], { timeout: 4000, encoding: 'utf8' }) || '');
      const line = output.split('\n').find(text => /vga|3d controller|display/i.test(text));
      if (line) {
        const match = line.split(':').slice(2).join(':').trim();
        if (match) result.gpu_name = match.slice(0, 256);
      }
    } catch {}
  }
  cachedGpuProbe = result;
  return result;
}

export function hardwareCapabilities(engineName = '', env = process.env) {
  const processors = cpus();
  const gpu = probeGpu(env);
  return {
    cpu_name: String(processors[0]?.model || 'Unknown CPU').slice(0, 256),
    cpu_cores: Math.max(1, processors.length),
    ram_total_mb: Math.max(1, totalmem() / 1048576),
    ram_available_mb: Math.max(0, freemem() / 1048576),
    gpu_name: gpu.gpu_name,
    gpu_vram_mb: gpu.gpu_vram_mb,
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
      // Thinking-capable models otherwise spend the task budget on hidden reasoning and
      // return an empty `content`, which the coordinator reports as an empty completion.
      const thinkingModel = /(?:qwen3(?:\.\d+)?|deepseek-r1|reasoner|[-:]thinking)/i.test(String(model));
      const response = await fetchImpl(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: normaliseMessages(messages),
          stream: true,
          options: ollamaOptions(options),
          ...(options.tools ? { tools: options.tools } : {}),
          ...(thinkingModel ? { think: false } : {})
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
    if (type !== 'ollama') {
      return createOpenAIEngine({ url: env.RACON_WORKER_ENGINE_URL, token: env.RACON_CLIENT_TOKEN || env.RACON_API_KEY || '', fetchImpl });
    }
    const engines = [createOllamaEngine({ url: env.RACON_WORKER_ENGINE_URL, fetchImpl })];
    // An explicit Ollama URL must not hide a local llama.cpp GGUF engine: otherwise
    // selecting a downloaded GGUF leaves the active worker advertising no models.
    let local = null;
    try { local = createLocalGgufEngine({ env, fetchImpl }); } catch {}
    if (local) {
      const localModels = await local.listModels().catch(() => []);
      if (localModels.length) engines.push(local);
    }
    return engines.length === 1 ? engines[0] : createCompositeEngine(engines);
  }
  const engines = [];
  const ollamaUrl = String(env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  if (await probeOllama(fetchImpl, ollamaUrl)) {
    engines.push(createOllamaEngine({ url: ollamaUrl, fetchImpl }));
  }
  let local = null;
  try { local = createLocalGgufEngine({ env, fetchImpl }); } catch {}
  if (local) {
    const localModels = await local.listModels().catch(() => []);
    if (localModels.length) engines.push(local);
  }
  if (!engines.length) return null;
  return engines.length === 1 ? engines[0] : createCompositeEngine(engines);
}

export async function discoverCoordinator({ explicit = '', env = process.env, fetchImpl = globalThis.fetch } = {}) {
  if (explicit) return String(explicit).replace(/\/+$/, '');
  // The public domain fronts both the client API and the signed worker paths, so
  // RACON_PUBLIC_URL / client.json api_base are valid coordinator hints when no
  // dedicated coordinator URL is configured.
  for (const key of ['RACON_COORDINATOR_URL', 'RACON_WORKER_COORDINATOR_URL']) {
    if (env[key] && env[key].trim()) return env[key].trim().replace(/\/+$/, '');
  }
  try {
    const configPath = join(dataRoot(env), 'RACoN', 'client.json');
    const parsed = JSON.parse(await readFile(configPath, 'utf8'));
    const value = String(parsed.coordinator_url || parsed.worker_url || parsed.api_base || '').trim();
    if (value) return value.replace(/\/+$/, '');
  } catch {}
  if (env.RACON_PUBLIC_URL && env.RACON_PUBLIC_URL.trim()) {
    return env.RACON_PUBLIC_URL.trim().replace(/\/+$/, '');
  }
  // A local coordinator is used only when explicitly requested. Otherwise a desktop
  // install running its own coordinator silently captures CLI workers.
  if (['1', 'true', 'yes', 'on'].includes(String(env.RACON_WORKER_LOCAL || '').toLowerCase())) {
    const local = 'http://127.0.0.1:8765';
    try {
      const response = await fetchImpl(`${local}/discover`, { signal: AbortSignal.timeout(1200) });
      if (response.ok) return local;
    } catch {}
  }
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
    stopping: false,
    meshHeadAlias: '',
    mesh: {
      enabled: false,
      running: false,
      available: false,
      host: '',
      port: 0,
      endpoint: '',
      rpcServer: '',
      error: ''
    }
  };

  let meshSupervisor = null;
  let engine = options.engine || null;
  let engineChecked = false;
  let voiceEngine = options.voiceEngine || null;
  let voiceEngineChecked = false;
  let modelsCache = [];
  let modelsCacheAt = 0;
  let lastCpu = cpuSnapshot();
  let lastPersist = 0;
  let heartbeatNonce = '';

  function loadAccountToken() {
    const candidates = [];
    try {
      const raw = JSON.parse(readFileSync(join(directory, 'cli-auth.json'), 'utf8'));
      if (raw && typeof raw.api_key === 'string') candidates.push(raw.api_key);
    } catch {}
    if (env.RACON_ACCOUNT_TOKEN) candidates.push(env.RACON_ACCOUNT_TOKEN);
    if (env.RACON_API_KEY) candidates.push(env.RACON_API_KEY);
    return candidates.map(value => String(value || '').trim()).find(value => value.startsWith('rk_')) || '';
  }

  let meshHeadCache = { at: 0, state: null };

  function readMeshHeadStateFile() {
    try {
      const path = join(directory, 'mesh-head.json');
      if (!existsSync(path)) return null;
      const raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
      if (!raw || typeof raw !== 'object' || !raw.pid || !raw.port) return null;
      let alive = false;
      try {
        process.kill(Number(raw.pid), 0);
        alive = true;
      } catch {
        alive = false;
      }
      if (!alive) return null;
      return {
        pid: Number(raw.pid),
        port: Number(raw.port),
        host: String(raw.host || '127.0.0.1'),
        api_key: String(raw.api_key || ''),
        alias: String(raw.alias || 'racon-mesh').trim() || 'racon-mesh',
        session_id: String(raw.session_id || ''),
        cluster_id: String(raw.cluster_id || ''),
        model_id: String(raw.model_id || '')
      };
    } catch {
      return null;
    }
  }

  async function currentMeshHead(force = false) {
    const now = Date.now();
    if (!force && meshHeadCache.state && now - meshHeadCache.at < 4000) {
      return meshHeadCache.state;
    }
    const state = readMeshHeadStateFile();
    if (!state) {
      meshHeadCache = { at: now, state: null };
      return null;
    }
    try {
      const response = await fetchImpl(`http://127.0.0.1:${state.port}/health`, {
        signal: AbortSignal.timeout(1200)
      });
      if (!response.ok) {
        meshHeadCache = { at: now, state: null };
        return null;
      }
    } catch {
      meshHeadCache = { at: now, state: null };
      return null;
    }
    meshHeadCache = { at: now, state };
    return state;
  }

  function withMeshModel(models, head) {
    const listed = Array.isArray(models) ? [...models] : [];
    const alias = String(head?.alias || '').trim();
    if (alias && !listed.some(item => String(item).trim().toLowerCase() === alias.toLowerCase())) {
      listed.push(alias);
    }
    return listed;
  }

  async function listEngineModels() {
    const listed = [];
    if (engine) {
      try {
        const textModels = await engine.listModels();
        if (Array.isArray(textModels)) listed.push(...textModels);
      } catch (error) {
        if (!voiceEngine) throw error;
        log(`text model inventory failed: ${error.message}`);
      }
    }
    if (voiceEngine) {
      try {
        const voiceModels = await voiceEngine.listModels();
        if (Array.isArray(voiceModels)) listed.push(...voiceModels);
      } catch (error) {
        log(`voice model inventory failed: ${error.message}`);
      }
    }
    return [...new Set(listed.map(item => String(item || '').trim()).filter(Boolean))];
  }

  async function ensureEngine() {
    if (engineChecked && voiceEngineChecked) return engine;
    if (!engineChecked) {
      engineChecked = true;
      engine = engine || await createDefaultEngine({ env, fetchImpl });
    }
    if (!voiceEngineChecked) {
      voiceEngineChecked = true;
      try {
        voiceEngine = voiceEngine || createVoiceEngine({ env, spawnImpl: options.spawnImpl });
      } catch (error) {
        log(`voice engine unavailable: ${error.message}`);
        voiceEngine = null;
      }
    }
    if (engine) {
      state.engineName = engine.name;
    } else {
      try {
        const voiceModels = voiceEngine ? await voiceEngine.listModels() : [];
        if (voiceModels.length) state.engineName = 'voice';
      } catch { /* ignore */ }
    }
    try {
      const listed = await listEngineModels();
      const selected = servingModelIds(env);
      modelsCache = filterServingModels(listed, env).slice(0, 64);
      modelsCacheAt = Date.now();
      state.models = modelsCache;
      if (selected.length && !modelsCache.length) {
        state.lastError = `serving model(s) not available locally: ${selected.join(', ')}`;
      }
    } catch (error) {
      state.lastError = `model inventory failed: ${error.message}`;
    }
    return engine;
  }

  async function engineModels(force = false) {
    await ensureEngine();
    if (!engine && !voiceEngine) return [];
    if (!force && modelsCache.length && Date.now() - modelsCacheAt < 30000) return modelsCache;
    try {
      const listed = await listEngineModels();
      const selected = servingModelIds(env);
      modelsCache = filterServingModels(listed, env).slice(0, 64);
      modelsCacheAt = Date.now();
      if (selected.length && !modelsCache.length) {
        state.lastError = `serving model(s) not available locally: ${selected.join(', ')}`;
      } else if (state.lastError.startsWith('serving model(')) {
        state.lastError = '';
      }
    } catch (error) {
      state.lastError = `model inventory failed: ${error.message}`;
    }
    state.models = modelsCache;
    return modelsCache;
  }

  function featuresForModels(models) {
    const ids = (models || []).map(value => String(value || '').trim().toLowerCase());
    const hasAny = ids.length > 0;
    const hasText = ids.some(id => !isVoiceModelId(id));
    const features = [];
    if (!hasAny || hasText) features.push('text_generation', 'streaming_chat');
    if (ids.includes('faster-whisper-small')) features.push('voice_stt');
    if (ids.includes('neutts-mini-1')) features.push('voice_tts');
    if (meshCapability(env, state.mesh)?.available) features.push('mesh_rpc');
    return features;
  }

  function capabilities() {
    const caps = hardwareCapabilities(state.engineName, env);
    const runtimes = new Set(caps.runtimes || []);
    for (const model of modelsCache) {
      if (!isVoiceModelId(model)) continue;
      const spec = VOICE_MODEL_SPECS[String(model).toLowerCase()];
      if (spec) runtimes.add(spec.runtime);
    }
    const mesh = meshCapability(env, state.mesh);
    if (mesh?.available) {
      runtimes.add('rpc');
      caps.rpc_endpoint = mesh.rpcEndpoint;
    }
    caps.runtimes = [...runtimes];
    return caps;
  }

  async function startMeshSharing(signal) {
    const config = readMeshShareConfig(directory, env);
    if (!config.enabled) {
      state.mesh = {
        enabled: false,
        running: false,
        available: false,
        host: '',
        port: 0,
        endpoint: '',
        rpcServer: '',
        error: config.error || ''
      };
      return;
    }
    let rpcServer = findRpcServer(env);
    if (!rpcServer) {
      log('mesh sharing enabled but RPC binary missing; installing built-in llama.cpp runtime...');
      try {
        await ensureLlamaRuntime(env, { force: true, onStatus: message => log(message), signal });
        rpcServer = findRpcServer(env);
      } catch (error) {
        state.mesh = {
          enabled: true,
          running: false,
          available: false,
          host: config.host,
          port: config.port,
          endpoint: '',
          rpcServer: '',
          error: `built-in llama.cpp RPC runtime setup failed: ${error.message}`
        };
        log(state.mesh.error);
        return;
      }
    }
    if (!rpcServer) {
      state.mesh = {
        enabled: true,
        running: false,
        available: false,
        host: config.host,
        port: config.port,
        endpoint: '',
        rpcServer: '',
        error: 'rpc-server/ggml-rpc-server not found; reinstall or set RACON_LLAMA_DIR'
      };
      log(state.mesh.error);
      return;
    }
    meshSupervisor = createRpcServerSupervisor({
      rpcServer,
      host: config.host,
      port: config.port,
      threads: config.threads,
      cache: config.cache,
      logPath: join(directory, 'mesh-rpc-server.log'),
      env
    });
    try {
      const started = await meshSupervisor.start({ timeoutMs: 10000 });
      state.mesh = {
        enabled: true,
        running: true,
        available: true,
        host: config.host,
        port: config.port,
        endpoint: config.endpoint,
        rpcServer,
        error: ''
      };
      log(`mesh worker sharing on ${config.endpoint} (rpc-server pid ${started.pid || '?'})`);
    } catch (error) {
      state.mesh = {
        enabled: true,
        running: false,
        available: false,
        host: config.host,
        port: config.port,
        endpoint: '',
        rpcServer,
        error: error instanceof Error ? error.message : String(error)
      };
      log(`mesh rpc-server failed: ${state.mesh.error}`);
      meshSupervisor = null;
    }
  }

  async function stopMeshSharing() {
    if (!meshSupervisor) {
      state.mesh.running = false;
      state.mesh.available = false;
      return;
    }
    try {
      await meshSupervisor.stop({ timeoutMs: 3000 });
    } catch {
      /* best effort */
    }
    meshSupervisor = null;
    state.mesh.running = false;
    state.mesh.available = false;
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
    const head = await currentMeshHead(true);
    const meshAlias = String(head?.alias || '').trim();
    const models = withMeshModel(await engineModels(true), head);
    const payload = {
      node_id: state.nodeId,
      public_key_hex: state.publicKeyHex,
      invite_code: joinCode,
      role: 'contributor',
      capabilities: capabilities(),
      protocol_version: PROTOCOL_VERSION,
      timestamp: Date.now() / 1000,
      features: featuresForModels(models)
    };
    if (models.length) payload.models = models;
    const accountToken = loadAccountToken();
    const body = { ...payload, signature: signPayload(identity.privateKey, payload) };
    if (accountToken) body.account_token = accountToken;
    const data = await request('/enroll', body, { timeout: 15000 });
    state.meshHeadAlias = meshAlias;
    state.trustState = String(data.trust_state || 'pending');
    state.sessionToken = String(data.session_token || '');
    // Persist the per-node inference key the coordinator issued at enrollment so
    // `racon-cli` chat works immediately, without relying on the shared client
    // token seeded by the installers. Mirrors the Python worker's gateway.json.
    if (data.gateway_key) {
      try {
        mkdirSync(directory, { recursive: true });
        const gatewayPath = join(directory, 'gateway.json');
        writeFileSync(gatewayPath, JSON.stringify({ url: state.coordinatorUrl, api_key: String(data.gateway_key) }, null, 2) + '\n', { mode: 0o600 });
      } catch (error) {
        log(`could not save gateway key: ${error.message}`);
      }
    }
    state.coordinatorPublicKey = String(data.coordinator_public_key || '');
    state.lastError = data.message && state.trustState !== 'approved' ? String(data.message) : '';
    log(`enrolled as ${state.nodeId} (${state.trustState})${state.sessionToken ? ' with session' : ''}`);
    persist();
    return data;
  }

  async function heartbeat(signal) {
    const head = await currentMeshHead();
    const meshAlias = String(head?.alias || '').trim();
    if (meshAlias !== state.meshHeadAlias && state.sessionToken) {
      try {
        await enroll();
      } catch (error) {
        log(`mesh model re-enroll failed: ${error.message}`);
      }
    }
    const models = withMeshModel(await engineModels(), head);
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
    if (Array.isArray(ack.commands) && ack.commands.includes('re_enroll')) {
      await enroll();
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

  function mergeMeshToolCalls(deltas) {
    const byIndex = new Map();
    for (const item of Array.isArray(deltas) ? deltas : []) {
      if (!item || typeof item !== 'object') continue;
      const index = Number.isInteger(item.index) ? item.index : byIndex.size;
      const entry = byIndex.get(index) || {
        index,
        id: '',
        type: 'function',
        function: { name: '', arguments: '' }
      };
      if (item.id) entry.id = String(item.id);
      if (item.type) entry.type = String(item.type);
      const fn = item.function && typeof item.function === 'object' ? item.function : {};
      if (fn.name) entry.function.name += String(fn.name);
      if (fn.arguments !== undefined && fn.arguments !== null) {
        entry.function.arguments += typeof fn.arguments === 'string'
          ? fn.arguments
          : JSON.stringify(fn.arguments);
      }
      byIndex.set(index, entry);
    }
    return [...byIndex.values()].filter(entry => entry.function.name);
  }

  async function runMeshHeadChat(task, head, signal) {
    const messages = normaliseMessages(task.parameters?.messages);
    if (!messages.length) throw new Error('chat_completion requires messages');
    const options = task.parameters?.options || {};
    const timeoutSeconds = Math.max(5, Math.min(3600, Number(task.parameters?.timeout_s || options.timeout_s || 600) || 600));
    const body = {
      model: head.alias,
      messages,
      max_tokens: Math.max(1, Math.min(8192, Number(options.max_tokens ?? 2048) || 2048)),
      temperature: Number.isFinite(Number(options.temperature)) ? Number(options.temperature) : 0.7,
      top_p: Number.isFinite(Number(options.top_p)) ? Number(options.top_p) : 0.95,
      stream: true,
      cache_prompt: options.cache_prompt !== false
    };
    for (const key of [
      'top_k', 'stop', 'tools', 'tool_choice', 'response_format', 'seed',
      'presence_penalty', 'frequency_penalty', 'parallel_tool_calls'
    ]) {
      if (options[key] !== undefined && options[key] !== null) body[key] = options[key];
    }

    let seq = 0;
    let buffer = '';
    let lastFlush = Date.now();
    let flushChain = Promise.resolve();
    const flush = async (finish = null, explicitDelta = null) => {
      const snapshot = explicitDelta || (buffer ? { content: buffer } : null);
      const run = async () => {
        if (!snapshot && !finish) return;
        await postProgress(task, seq, snapshot || {}, finish, signal);
        seq += 1;
        lastFlush = Date.now();
      };
      buffer = '';
      flushChain = flushChain.then(run, run);
      return flushChain;
    };

    let response;
    try {
      response = await fetchImpl(`http://127.0.0.1:${head.port}/v1/chat/completions`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          Authorization: `Bearer ${head.api_key}`
        },
        body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutSeconds * 1000)].filter(Boolean))
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new Error(`mesh head request failed: ${error.message}`);
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`mesh head returned HTTP ${response.status}: ${detail.slice(0, 300)}`);
    }

    let text = '';
    let usage = {};
    let finishReason = null;
    const toolDeltas = [];
    const contentType = String(response.headers?.get?.('content-type') || '');
    if (!contentType.includes('text/event-stream')) {
      const data = await response.json().catch(() => ({}));
      if (data?.error) throw new Error(String(data.error.message || 'mesh head error'));
      const choice = data?.choices?.[0] || {};
      const message = choice.message || {};
      text = typeof message.content === 'string' ? message.content : '';
      if (text) buffer = text;
      usage = data?.usage || {};
      finishReason = choice.finish_reason || null;
      if (Array.isArray(message.tool_calls)) toolDeltas.push(...message.tool_calls);
    } else {
      const reader = response.body?.getReader();
      if (!reader) throw new Error('mesh head returned an empty stream');
      const decoder = new TextDecoder();
      let pending = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          pending += decoder.decode(value, { stream: !done });
          let separator;
          while ((separator = /\r?\n\r?\n/.exec(pending))) {
            const frame = pending.slice(0, separator.index);
            pending = pending.slice(separator.index + separator[0].length);
            const data = frame
              .split(/\r?\n/)
              .filter(line => line.startsWith('data:'))
              .map(line => line.slice(5).replace(/^ /, ''))
              .join('\n');
            if (!data || data === '[DONE]') continue;
            let chunk;
            try {
              chunk = JSON.parse(data);
            } catch {
              continue;
            }
            if (chunk?.error) {
              throw new Error(String(chunk.error.message || 'mesh head stream error'));
            }
            if (chunk?.usage) usage = chunk.usage;
            const choice = chunk?.choices?.[0];
            if (choice?.finish_reason) finishReason = choice.finish_reason;
            const delta = choice?.delta || {};
            if (delta.content) {
              const piece = String(delta.content);
              text += piece;
              buffer += piece;
              if (buffer.length >= 400 || Date.now() - lastFlush >= 80) {
                flush().catch(() => {});
              }
            }
            if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
              toolDeltas.push(...delta.tool_calls);
            }
          }
          if (done) break;
        }
      } finally {
        await reader.cancel().catch(() => {});
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
    }

    const toolCalls = mergeMeshToolCalls(toolDeltas);
    if (toolCalls.length) {
      await flush();
      await flushChain;
      await flush(null, { tool_calls: toolCalls });
      await flushChain;
      await postProgress(task, seq, {}, finishReason || 'tool_calls', signal);
      seq += 1;
    } else {
      await flush(finishReason || 'stop');
      await flushChain;
    }
    return {
      response: text,
      tool_calls: toolCalls.length ? toolCalls : null,
      usage: usage || {},
      finish_reason: finishReason || (toolCalls.length ? 'tool_calls' : 'stop'),
      runtime: 'racon_mesh',
      mode: 'OBSERVED',
      mesh_head: {
        alias: head.alias,
        port: head.port,
        session_id: head.session_id,
        model_id: head.model_id
      }
    };
  }

  async function runChat(task, signal) {
    const messages = normaliseMessages(task.parameters?.messages);
    if (!messages.length) throw new Error('chat_completion requires messages');
    const head = await currentMeshHead(true);
    if (head && String(task.model_name || '').trim().toLowerCase() === String(head.alias || '').trim().toLowerCase()) {
      return runMeshHeadChat(task, head, signal);
    }
    await ensureEngine();
    if (!engine) throw new Error('no inference engine is available on this worker');
    const options = task.parameters?.options || {};
    let seq = 0;
    let buffer = '';
    let lastFlush = Date.now();
    let flushChain = Promise.resolve();
    const flush = async (finish = null) => {
      // Serialize flushes: onDelta fires flush() without awaiting, so two
      // concurrent flushes could capture the same seq (coordinator rejects
      // duplicates) and interleave deltas. Chain them and snapshot eagerly.
      const snapshot = buffer;
      const run = async () => {
        if (!snapshot && !finish) return;
        const delta = snapshot ? { content: snapshot } : {};
        await postProgress(task, seq, delta, finish, signal);
        seq += 1;
        lastFlush = Date.now();
      };
      buffer = '';
      flushChain = flushChain.then(run, run);
      return flushChain;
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
    await flushChain;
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

  async function downloadVoiceArtifact(artifactId, signal) {
    const url = `${state.coordinatorUrl}/api/v1/network/voice/worker/artifact/${encodeURIComponent(artifactId)}`;
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'X-RACoN-Node': state.nodeId,
        'X-RACoN-Session-Token': state.sessionToken
      },
      signal
    });
    if (!response.ok) {
      throw new Error(`voice input artifact download failed: HTTP ${response.status}`);
    }
    return Buffer.from(await response.arrayBuffer());
  }

  async function uploadVoiceArtifact(taskId, audio, mime, signal) {
    const url = `${state.coordinatorUrl}/api/v1/network/voice/worker/artifact`;
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': mime || 'audio/wav',
        'X-RACoN-Node': state.nodeId,
        'X-RACoN-Session-Token': state.sessionToken,
        'X-RACoN-Task-Id': taskId
      },
      body: audio,
      signal
    });
    const payload = await responseJson(response).catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload?.error?.message || `voice output artifact upload failed: HTTP ${response.status}`);
    }
    return payload;
  }

  async function runAudioTranscription(task, signal) {
    await ensureEngine();
    if (!voiceEngine) throw new Error('voice engine is not available on this worker');
    const params = task.parameters || {};
    let audio;
    if (params.audio_artifact_id) {
      audio = await downloadVoiceArtifact(String(params.audio_artifact_id), signal);
    } else if (params.audio_base64) {
      audio = Buffer.from(String(params.audio_base64), 'base64');
    } else {
      throw new Error('audio_transcription requires audio_artifact_id or audio_base64');
    }
    const result = await voiceEngine.transcribe({
      model: task.model_name,
      audio,
      mime: String(params.audio_mime || 'audio/webm'),
      language: params.language || '',
      signal
    });
    return {
      text: String(result.text || ''),
      language: String(result.language || ''),
      duration_s: Number(result.duration_s || 0),
      runtime: 'faster_whisper',
      mode: 'OBSERVED'
    };
  }

  async function runSpeechSynthesis(task, signal) {
    await ensureEngine();
    if (!voiceEngine) throw new Error('voice engine is not available on this worker');
    const params = task.parameters || {};
    const text = String(params.text || '').trim();
    if (!text) throw new Error('speech_synthesis requires text');
    const result = await voiceEngine.speak({
      model: task.model_name,
      text,
      voice: params.voice || 'amelia',
      language: params.language || 'en',
      signal
    });
    const uploaded = await uploadVoiceArtifact(
      task.task_id,
      result.audio,
      result.mime || 'audio/wav',
      signal
    );
    return {
      artifact_id: String(uploaded.artifact_id || ''),
      mime: result.mime || 'audio/wav',
      duration_s: Number(result.duration_s || 0),
      sample_rate: Number(result.sample_rate || 24000),
      runtime: 'neutts',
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
    if (task.task_type === 'audio_transcription') return runAudioTranscription(task, signal);
    if (task.task_type === 'speech_synthesis') return runSpeechSynthesis(task, signal);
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

  let enrollBackoffUntil = 0;
  let enrollBackoffMs = 1000;

  async function claimOnce(signal) {
    if (!state.sessionToken) {
      if (Date.now() < enrollBackoffUntil) return false;
      try {
        await enroll();
        enrollBackoffMs = 1000;
      } catch (error) {
        state.lastError = error.message;
        log(`enroll failed: ${error.message}`);
        // Respect 429 Retry-After and back off exponentially; hammering
        // /enroll every poll tick just keeps the limiter saturated.
        const retryAfter = Number(error.payload?.retry_after || error.headers?.['retry-after'] || 0);
        const wait = Math.min(60000, Math.max(enrollBackoffMs, retryAfter * 1000 || 0));
        enrollBackoffUntil = Date.now() + wait;
        enrollBackoffMs = Math.min(60000, enrollBackoffMs * 2);
      }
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
      mesh: { ...state.mesh },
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
    if (!findLlamaServer(env) && discoverLocalGgufModels(env).length) {
      log('llama-server not found; installing built-in llama.cpp runtime...');
      try {
        const runtime = await ensureLlamaRuntime(env, {
          onStatus: message => log(message),
          signal: controller.signal
        });
        if (runtime?.installed) {
          log(`built-in llama.cpp runtime installed (${runtime.tag || 'managed'}): ${runtime.path}`);
        } else if (runtime?.path) {
          log(`using llama.cpp runtime: ${runtime.path}`);
        }
      } catch (error) {
        state.lastError = `built-in llama.cpp runtime setup failed: ${error.message}`;
        log(state.lastError);
      }
    }
    await ensureEngine();
    await engineModels().catch(() => modelsCache);
    if (!engine && !modelsCache.length) {
      state.lastError = 'no inference or voice model found (start Ollama, install llama.cpp + a GGUF, or pull faster-whisper-small / neutts-mini-1 in the model dir)';
      log(state.lastError);
    } else {
      log(`engine ${engine ? engine.name : 'voice'}; ${modelsCache.length} models`);
    }
    await startMeshSharing(controller.signal);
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
    await stopMeshSharing();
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
