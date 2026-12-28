import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { once } from 'node:events';
import { basename, dirname, join, parse as parsePath, resolve as resolvePath } from 'node:path';
import { apiJson } from './client.mjs';
import { llamaRuntimeStatus } from './llama.mjs';
import {
  discoverLocalGgufModels,
  filterServingModels,
  findLlamaServer,
  isMmprojFile,
  normaliseServingId,
  readWorkerConfig,
  resolveWorkerDataDir,
  servingModelIds,
  setServingModels
} from './worker.mjs';
import {
  discoverLocalVoiceModels,
  ensureVoiceRuntime,
  isVoiceModelId,
  VOICE_MODEL_SPECS
} from './voice.mjs';

export { filterServingModels, normaliseServingId, servingModelIds, setServingModels };

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export const FALLBACK_CATALOG = [
  {
    id: 'SmolLM2-360M-Instruct-Q4_K_M',
    display_name: 'SmolLM2 360M Instruct (Q4_K_M)',
    runtime: 'llama_cpp',
    size_bytes: 270590880,
    hardware_tier: 'cpu',
    description: 'Smallest Hugging Face option. Runs on low-memory laptops and CPUs.',
    filename: 'SmolLM2-360M-Instruct-Q4_K_M.gguf',
    files: [{
      filename: 'SmolLM2-360M-Instruct-Q4_K_M.gguf',
      url: 'https://huggingface.co/bartowski/SmolLM2-360M-Instruct-GGUF/resolve/main/SmolLM2-360M-Instruct-Q4_K_M.gguf',
      sha256: '2fa3f013dcdd7b99f9b237717fa0b12d75bbb89984cc1274be1471a465bac9c2',
      size_bytes: 270590880,
      role: 'model'
    }]
  },
  {
    id: 'Qwen2.5-0.5B-Instruct-Q4_K_M',
    display_name: 'Qwen 2.5 0.5B Instruct (Q4_K_M)',
    runtime: 'llama_cpp',
    size_bytes: 397808192,
    hardware_tier: 'cpu',
    description: 'Balanced small model for CPU inference with good instruction following.',
    filename: 'Qwen2.5-0.5B-Instruct-Q4_K_M.gguf',
    files: [{
      filename: 'Qwen2.5-0.5B-Instruct-Q4_K_M.gguf',
      url: 'https://huggingface.co/bartowski/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/Qwen2.5-0.5B-Instruct-Q4_K_M.gguf',
      sha256: '6eb923e7d26e9cea28811e1a8e852009b21242fb157b26149d3b188f3a8c8653',
      size_bytes: 397808192,
      role: 'model'
    }]
  },
  {
    id: 'Llama-3.2-1B-Instruct-Q4_K_M',
    display_name: 'Llama 3.2 1B Instruct (Q4_K_M)',
    runtime: 'llama_cpp',
    size_bytes: 807694464,
    hardware_tier: 'cpu',
    description: 'Higher-quality small model for machines with at least 2 GB free RAM.',
    filename: 'Llama-3.2-1B-Instruct-Q4_K_M.gguf',
    files: [{
      filename: 'Llama-3.2-1B-Instruct-Q4_K_M.gguf',
      url: 'https://huggingface.co/bartowski/Llama-3.2-1B-Instruct-GGUF/resolve/main/Llama-3.2-1B-Instruct-Q4_K_M.gguf',
      sha256: '6f85a640a97cf2bf5b8e764087b1e83da0fdb51d7c9fab7d0fece9385611df83',
      size_bytes: 807694464,
      role: 'model'
    }]
  },
  {
    id: 'smollm2:360m',
    display_name: 'SmolLM2 360M (Ollama)',
    runtime: 'ollama',
    ollama_tag: 'smollm2:360m',
    size_bytes: 229000000,
    hardware_tier: 'cpu',
    description: 'Smallest Ollama tag for low-memory laptops.',
    files: []
  },
  {
    id: 'qwen2.5:0.5b',
    display_name: 'Qwen 2.5 0.5B (Ollama)',
    runtime: 'ollama',
    ollama_tag: 'qwen2.5:0.5b',
    size_bytes: 397000000,
    hardware_tier: 'cpu',
    description: 'Balanced small Ollama tag.',
    files: []
  },
  {
    id: 'llama3.2:1b',
    display_name: 'Llama 3.2 1B (Ollama)',
    runtime: 'ollama',
    ollama_tag: 'llama3.2:1b',
    size_bytes: 1300000000,
    hardware_tier: 'cpu',
    description: 'Higher-quality small Ollama tag.',
    files: []
  },
  {
    id: 'faster-whisper-small',
    display_name: 'Faster-Whisper Small (STT)',
    runtime: 'faster_whisper',
    size_bytes: 486373372,
    hardware_tier: 'cpu',
    requires_auth: false,
    repo_id: 'Systran/faster-whisper-small',
    description: 'Speech-to-text worker model for RACoN voice chat (CTranslate2 int8, CPU).',
    files: [
      {
        filename: 'model.bin',
        url: 'https://huggingface.co/Systran/faster-whisper-small/resolve/main/model.bin',
        sha256: '3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671',
        size_bytes: 483546902,
        role: 'model'
      },
      {
        filename: 'config.json',
        url: 'https://huggingface.co/Systran/faster-whisper-small/resolve/main/config.json',
        sha256: 'b55496ac7940a7ae47d2c01eab40edfd8701feec1229d9cce3b40014383fb828',
        size_bytes: 2370,
        role: 'config'
      },
      {
        filename: 'tokenizer.json',
        url: 'https://huggingface.co/Systran/faster-whisper-small/resolve/main/tokenizer.json',
        sha256: 'fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab',
        size_bytes: 2203239,
        role: 'tokenizer'
      },
      {
        filename: 'vocabulary.txt',
        url: 'https://huggingface.co/Systran/faster-whisper-small/resolve/main/vocabulary.txt',
        sha256: '34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913',
        size_bytes: 459861,
        role: 'vocab'
      }
    ]
  },
  {
    id: 'neutts-mini-1',
    display_name: 'NeuTTS Mini 1 (TTS)',
    runtime: 'neutts',
    size_bytes: 78536753,
    hardware_tier: 'cpu',
    requires_auth: true,
    repo_id: 'neuphonic/neutts-mini-1',
    description: 'On-device text-to-speech worker model for RACoN voice chat. Gated on Hugging Face: accept its license and set HF_TOKEN.',
    files: [
      {
        filename: 'neutts-backbone-q8_0.gguf',
        url: 'https://huggingface.co/neuphonic/neutts-mini-1/resolve/main/neutts-backbone-q8_0.gguf',
        size_bytes: 54083840,
        role: 'model'
      },
      {
        filename: 'neutts-decoder-q8_0.gguf',
        url: 'https://huggingface.co/neuphonic/neutts-mini-1/resolve/main/neutts-decoder-q8_0.gguf',
        size_bytes: 24452704,
        role: 'model'
      },
      {
        filename: 'config.json',
        url: 'https://huggingface.co/neuphonic/neutts-mini-1/resolve/main/config.json',
        size_bytes: 209,
        role: 'config'
      }
    ]
  }
];

export async function loadCatalog(config, { signal, fetchImpl = globalThis.fetch, catalog = null } = {}) {
  if (Array.isArray(catalog) && catalog.length) return { catalog, source: 'provided' };
  if (config) {
    try {
      const data = await apiJson(config, '/api/v1/models/catalog', { signal, timeout: 30000 });
      const entries = Array.isArray(data.catalog) ? data.catalog : [];
      if (entries.length) return { catalog: entries, source: 'coordinator' };
    } catch {
      // API-key-only CLI sessions cannot read /api/v1/*; use the built-in download catalog.
    }
  }
  return { catalog: FALLBACK_CATALOG, source: 'builtin' };
}

export function localModelDir(env = process.env) {
  const configured = String(env.RACON_MODEL_DIR || '').trim();
  return configured || join(resolveWorkerDataDir(env), 'models');
}

export function safeModelFilename(name) {
  const value = String(name || '').trim();
  if (!value || value.includes('\0') || value.includes('/') || value.includes('\\')) {
    throw new Error(`Invalid model filename: ${name}`);
  }
  const base = basename(value);
  if (!base || base === '.' || base === '..') throw new Error(`Invalid model filename: ${name}`);
  return base;
}

export function ensureLocalGgufInModelDir(sourcePath, env = process.env) {
  const source = resolvePath(String(sourcePath || ''));
  if (!existsSync(source)) throw new Error(`File not found: ${sourcePath}`);
  const filename = basename(source);
  const directory = localModelDir(env);
  mkdirSync(directory, { recursive: true });
  const target = join(directory, filename);
  if (resolvePath(target) === source || existsSync(target)) {
    return { path: target, linked: false, copied: false };
  }
  if (process.platform !== 'win32') {
    try {
      symlinkSync(source, target, 'file');
      return { path: target, linked: true, copied: false };
    } catch {
      // Fall through to copy if symlinks are unavailable in this filesystem.
    }
  }
  copyFileSync(source, target);
  return { path: target, linked: false, copied: true };
}

export function importLocalGgufModel(sourcePath, env = process.env, { serve = true } = {}) {
  const raw = String(sourcePath || '').trim().replace(/^["']|["']$/g, '');
  if (!raw) throw new Error('Provide a path to a .gguf model file.');
  const home = env.HOME || env.USERPROFILE || process.env.HOME || process.env.USERPROFILE || '';
  const source = resolvePath(raw.startsWith('~') ? join(home, raw.slice(1)) : raw);
  if (!existsSync(source)) throw new Error(`File not found: ${sourcePath}`);
  const info = statSync(source);
  if (!info.isFile()) throw new Error(`Not a file: ${sourcePath}`);
  const filename = basename(source);
  if (!filename.toLowerCase().endsWith('.gguf')) throw new Error('Only .gguf files can be imported.');
  if (isMmprojFile(filename)) throw new Error('That is a multimodal projector (mmproj) file, not a model. Import the main model .gguf instead.');
  const directory = localModelDir(env);
  mkdirSync(directory, { recursive: true });
  const target = join(directory, filename);
  let copied = false;
  if (resolvePath(source) !== resolvePath(target)) {
    if (existsSync(target)) {
      const id = parsePath(filename).name;
      throw new Error(`Already installed: ${target}. Select it with "racon-cli models serve ${id}".`);
    }
    copyFileSync(source, target);
    copied = true;
  }
  const id = parsePath(filename).name;
  if (serve) setServingModels([id], env);
  return {
    id,
    filename,
    path: target,
    source,
    directory,
    sizeBytes: statSync(target).size,
    copied,
    serving: serve ? [id] : servingModelIds(env)
  };
}

function validateDownloadUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid model URL: ${raw}`);
  }
  const local = LOOPBACK.has(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('Model downloads require HTTPS (HTTP is allowed only for loopback tests).');
  }
  return url;
}

export function servingIdForEntry(entry) {
  if (!entry) return '';
  if (isVoiceModelId(entry.id) || entry.runtime === 'faster_whisper' || entry.runtime === 'neutts') {
    return String(entry.id || '').trim();
  }
  const files = Array.isArray(entry.files) ? entry.files : [];
  const downloadable = files.filter(file => file && file.url);
  const main = downloadable.find(file => (file.role || 'model') === 'model') || downloadable[0];
  const filename = main?.filename || entry.filename;
  if (filename) return parsePath(String(filename)).name;
  if (entry.ollama_tag) return String(entry.ollama_tag).trim();
  return String(entry.id || '').trim();
}

async function fileSha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function downloadModelFile(url, dest, {
  sha256 = '',
  sizeBytes = 0,
  onProgress,
  signal,
  fetchImpl = globalThis.fetch,
  label = '',
  headers = {}
} = {}) {
  const target = String(url || '');
  validateDownloadUrl(target);
  const expectedSha = String(sha256 || '').trim().toLowerCase();
  const expectedSize = Number(sizeBytes || 0);

  if (existsSync(dest)) {
    try {
      const info = statSync(dest);
      if (expectedSha) {
        const actual = await fileSha256(dest);
        if (actual === expectedSha) {
          onProgress?.({ downloaded: info.size, total: info.size, percent: 100, skipped: true });
          return { skipped: true, sizeBytes: info.size, sha256: actual };
        }
      } else if (expectedSize > 0 && info.size === expectedSize) {
        onProgress?.({ downloaded: info.size, total: info.size, percent: 100, skipped: true });
        return { skipped: true, sizeBytes: info.size, sha256: '' };
      }
    } catch {
      // Re-download if the existing file cannot be inspected.
    }
  }

  mkdirSync(dirname(dest), { recursive: true });
  const temp = `${dest}.part`;
  rmSync(temp, { force: true });
  const response = await fetchImpl(target, {
    method: 'GET',
    redirect: 'follow',
    signal,
    headers: { Accept: 'application/octet-stream', ...(headers || {}) }
  }).catch(error => {
    if (signal?.aborted) throw error;
    throw new Error(`Could not reach model download URL: ${error.message}`);
  });
  if (!response.ok) {
    throw new Error(`Model download failed: HTTP ${response.status} ${response.statusText || ''}`.trim());
  }
  if (!response.body) throw new Error('Model download returned an empty response body.');

  const total = expectedSize || Number(response.headers?.get?.('content-length') || 0);
  const hash = createHash('sha256');
  const stream = createWriteStream(temp, { mode: 0o600 });
  let streamError = null;
  stream.on('error', error => { streamError = error; });
  let downloaded = 0;
  let lastReport = 0;
  const report = force => {
    const now = Date.now();
    if (!force && now - lastReport < 120) return;
    lastReport = now;
    const percent = total > 0 ? Math.min(100, (downloaded / total) * 100) : 0;
    onProgress?.({ downloaded, total, percent, label });
  };
  try {
    for await (const chunk of response.body) {
      if (signal?.aborted) throw signal.reason || new Error('Download cancelled.');
      if (streamError) throw streamError;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buffer);
      downloaded += buffer.length;
      if (!stream.write(buffer)) await once(stream, 'drain');
      report(false);
    }
    if (streamError) throw streamError;
    await new Promise((resolve, reject) => {
      stream.once('error', reject);
      stream.end(resolve);
    });
    report(true);
  } catch (error) {
    stream.destroy();
    rmSync(temp, { force: true });
    throw error;
  }

  const digest = hash.digest('hex');
  if (expectedSha && digest !== expectedSha) {
    rmSync(temp, { force: true });
    throw new Error(`SHA-256 mismatch for ${safeModelFilename(basename(dest))}: expected ${expectedSha}, got ${digest}.`);
  }
  if (expectedSize > 0 && downloaded !== expectedSize) {
    rmSync(temp, { force: true });
    throw new Error(`Incomplete model download: expected ${expectedSize} bytes, got ${downloaded}.`);
  }
  rmSync(dest, { force: true });
  renameSync(temp, dest);
  return { skipped: false, sizeBytes: downloaded, sha256: digest };
}

export async function downloadCatalogEntry(entry, env = process.env, {
  onProgress,
  signal,
  fetchImpl = globalThis.fetch
} = {}) {
  const files = (entry.files || []).filter(file => file && file.url);
  if (!files.length) throw new Error(`Catalog entry ${entry.id} has no downloadable files.`);
  const dir = localModelDir(env);
  const voiceEntry = isVoiceModelId(entry.id) || entry.runtime === 'faster_whisper' || entry.runtime === 'neutts';
  const targetDir = voiceEntry ? join(dir, safeModelFilename(entry.id)) : dir;
  const token = String(env.HF_TOKEN || env.HUGGING_FACE_HUB_TOKEN || env.HUGGINGFACE_HUB_TOKEN || '').trim();
  if (entry.requires_auth && !token) {
    const label = entry.display_name || entry.id;
    throw new Error(
      `${label} is gated on Hugging Face. Accept its license on huggingface.co and set HF_TOKEN (or HUGGING_FACE_HUB_TOKEN) before pulling.`
    );
  }
  mkdirSync(targetDir, { recursive: true });
  const headers = entry.requires_auth && token ? { Authorization: `Bearer ${token}` } : {};
  const total = files.reduce((sum, file) => sum + Number(file.size_bytes || 0), 0);
  let completed = 0;
  const results = [];
  for (const file of files) {
    const name = safeModelFilename(file.filename || entry.filename || `${entry.id}.gguf`);
    const dest = join(targetDir, name);
    const result = await downloadModelFile(file.url, dest, {
      sha256: file.sha256 || entry.sha256 || '',
      sizeBytes: file.size_bytes || 0,
      label: name,
      headers,
      fetchImpl,
      signal,
      onProgress: progress => {
        const downloaded = completed + Number(progress.downloaded || 0);
        const percent = total > 0 ? Math.min(100, (downloaded / total) * 100) : progress.percent || 0;
        onProgress?.({ ...progress, downloaded, total, percent, file: name });
      }
    });
    completed += Number(result.sizeBytes || 0);
    results.push({ filename: name, path: dest, ...result });
  }
  return {
    directory: dir,
    ...(voiceEntry ? { modelDir: targetDir } : {}),
    files: results,
    modelId: servingIdForEntry(entry)
  };
}

export function ollamaBaseUrl(env = process.env) {
  const engine = String(env.RACON_WORKER_ENGINE || '').toLowerCase();
  const configured = engine === 'ollama' ? env.RACON_WORKER_ENGINE_URL : '';
  return String(configured || env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
}

export async function ollamaModels(env = process.env, fetchImpl = globalThis.fetch) {
  try {
    const response = await fetchImpl(`${ollamaBaseUrl(env)}/api/tags`, {
      signal: AbortSignal.timeout(2000)
    });
    if (!response.ok) return [];
    const data = await response.json();
    return (data.models || []).map(item => String(item.name || item.model || '')).filter(Boolean);
  } catch {
    return [];
  }
}

export async function ollamaReachable(env = process.env, fetchImpl = globalThis.fetch) {
  try {
    const response = await fetchImpl(`${ollamaBaseUrl(env)}/api/tags`, {
      signal: AbortSignal.timeout(1500)
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function ollamaAvailable(env = process.env, fetchImpl = globalThis.fetch) {
  return (await ollamaModels(env, fetchImpl)).length > 0;
}

export async function ollamaPull(tag, env = process.env, {
  onProgress,
  signal,
  fetchImpl = globalThis.fetch
} = {}) {
  const base = ollamaBaseUrl(env);
  let response;
  try {
    response = await fetchImpl(`${base}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
      body: JSON.stringify({ name: tag, stream: true }),
      signal,
      redirect: 'error'
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(
      `Could not reach Ollama at ${base}. Start Ollama and retry, or pull a downloadable GGUF model such as SmolLM2-360M-Instruct-Q4_K_M.`
    );
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`Ollama pull failed: HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
  }
  if (!response.body) throw new Error('Ollama pull returned an empty response.');
  const decoder = new TextDecoder();
  let buffer = '';
  let lastStatus = '';
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.error) throw new Error(`Ollama pull failed: ${event.error}`);
      const completed = Number(event.completed || 0);
      const total = Number(event.total || 0);
      const percent = total > 0 ? Math.min(100, (completed / total) * 100) : 0;
      const status = String(event.status || '').trim();
      if (status && status !== lastStatus) lastStatus = status;
      onProgress?.({ status, completed, total, percent, downloaded: completed, label: tag });
    }
  }
  return { modelId: tag };
}

export function findCatalogEntry(entries, modelId) {
  const wanted = normaliseServingId(modelId);
  if (!wanted) return null;
  return (entries || []).find(entry => {
    const candidates = [
      entry.id,
      entry.ollama_tag,
      entry.filename,
      servingIdForEntry(entry)
    ].filter(Boolean);
    return candidates.some(value => normaliseServingId(value) === wanted);
  }) || null;
}

export function defaultCatalogEntry(entries) {
  const chatEntries = (entries || []).filter(entry => !isVoiceModelId(entry.id));
  const downloadable = chatEntries.filter(entry => (entry.files || []).some(file => file && file.url));
  const pool = downloadable.length ? downloadable : chatEntries;
  return [...pool].sort((left, right) => {
    const leftSize = Number(left.size_bytes || left.total_size_bytes || Number.MAX_SAFE_INTEGER);
    const rightSize = Number(right.size_bytes || right.total_size_bytes || Number.MAX_SAFE_INTEGER);
    return leftSize - rightSize;
  })[0] || null;
}

export async function pullCatalogModel({
  config = null,
  modelId = '',
  env = process.env,
  catalog = null,
  fetchImpl = globalThis.fetch,
  onProgress,
  onStatus,
  signal,
  markServing = true
} = {}) {
  let entries = catalog;
  if (!entries) {
    entries = (await loadCatalog(config, { signal, fetchImpl })).catalog;
  }
  let entry;
  if (String(modelId || '').trim()) {
    entry = findCatalogEntry(entries, modelId);
    if (!entry) throw new Error(`Unknown catalog model: ${modelId}. Run "racon-cli models catalog" to list models.`);
  } else {
    entry = defaultCatalogEntry(entries);
    if (!entry) throw new Error('The model catalog is empty.');
  }

  const hasFiles = Array.isArray(entry.files) && entry.files.some(file => file && file.url);
  let result;
  if (hasFiles) {
    onStatus?.(`Downloading ${entry.display_name || entry.id}...`);
    result = await downloadCatalogEntry(entry, env, { onProgress, signal, fetchImpl });
  } else {
    const tag = entry.ollama_tag || entry.id;
    onStatus?.(`Pulling ${tag} through Ollama...`);
    const pulled = await ollamaPull(tag, env, { onProgress, signal, fetchImpl });
    result = { modelId: pulled.modelId, engine: 'ollama' };
  }
  const modelIdUsed = result.modelId || servingIdForEntry(entry);
  if (markServing && modelIdUsed) setServingModels([modelIdUsed], env);
  let voiceRuntime = null;
  if (isVoiceModelId(modelIdUsed) && env.RACON_VOICE_SKIP_SETUP !== '1') {
    try {
      onStatus?.('Preparing Python voice runtime...');
      voiceRuntime = await ensureVoiceRuntime(env, { onStatus, signal });
    } catch (error) {
      onStatus?.(`Voice runtime setup failed: ${error.message}. Run "racon-cli voice setup" and retry.`);
    }
  }
  return {
    entry,
    modelId: modelIdUsed,
    serving: markServing ? [modelIdUsed] : servingModelIds(env),
    ...(voiceRuntime ? { voiceRuntime } : {}),
    ...result
  };
}

export function localModelStatus(env = process.env) {
  return {
    dataDir: resolveWorkerDataDir(env),
    modelDir: localModelDir(env),
    models: discoverLocalGgufModels(env),
    voiceModels: discoverLocalVoiceModels(env),
    serving: servingModelIds(env),
    config: readWorkerConfig(env),
    llamaServer: findLlamaServer(env),
    llamaRuntime: llamaRuntimeStatus(env),
    ollamaUrl: ollamaBaseUrl(env)
  };
}
