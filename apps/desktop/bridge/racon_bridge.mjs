#!/usr/bin/env node
/**
 * JSON bridge between the Tauri desktop shell and the RACoN CLI core modules.
 *
 * The Tauri Rust command passes the action as argv[2] and the JSON payload on stdin.
 * Stdout is newline-delimited JSON only: `{type:"event", ...}` progress lines and one
 * final `{type:"result", ok, data|error}` line. No secrets are ever printed.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { cpus, freemem, hostname, platform, release, totalmem, uptime } from 'node:os';
import { basename, dirname, join, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  connect,
  listModels,
  safe,
  streamTurn
} from './cli/client.mjs';
import {
  loadCatalog,
  pullCatalogModel,
  servingIdForEntry,
  localModelDir,
  importLocalGgufModel,
  normaliseServingId,
  ollamaModels
} from './cli/models.mjs';
import {
  discoverLocalGgufModels,
  readWorkerConfig,
  readWorkerStatus,
  resolveWorkerDataDir,
  servingModelIds,
  setServingModels
} from './cli/worker.mjs';
import {
  discoverLocalVoiceModels,
  ensureVoiceRuntime,
  isVoiceModelId,
  VOICE_MODEL_SPECS,
  voiceModelDirectory,
  voiceRuntimeStatus
} from './cli/voice.mjs';
import {
  installService,
  restartService,
  servicePaths,
  serviceStatus,
  startService,
  stopService,
  uninstallService
} from './cli/service.mjs';
import { ensureLlamaRuntime, findLlamaServer } from './cli/llama.mjs';
import {
  buildMeshHeadArgs,
  detectPrivateIPv4,
  findMeshRuntimePair,
  findRpcServer,
  inspectGgufMetadata,
  meshRuntimeStatus,
  normalizeRpcEndpoint,
  probeRpcEndpoint,
  readMeshShareConfig,
  saveMeshShareConfig
} from './cli/mesh.mjs';

const BRIDGE_VERSION = '2.2.2';
const DESKTOP_AUTH_FILE = 'desktop-auth.json';
const UPDATE_MANIFEST_URL = 'https://racon.metademic.org/downloads/manifest.json';
const UPDATE_FILE_PATTERN = /\.(exe|deb|appimage|dmg)$/i;
const RUNTIME_SOURCE_DIR = dirname(fileURLToPath(import.meta.url));
const SERVICE_CORE_FILES = ['worker-service.mjs', 'worker.mjs', 'voice.mjs', 'llama.mjs', 'mesh.mjs', 'client.mjs', 'models.mjs', 'service.mjs'];

function compareVersions(leftVersion, rightVersion) {
  const parse = value => String(value || '').trim().replace(/^v/i, '').split(/[.+-]/).slice(0, 3)
    .map(part => {
      const number = Number.parseInt(part, 10);
      return Number.isFinite(number) ? number : 0;
    });
  const left = parse(leftVersion);
  const right = parse(rightVersion);
  for (let index = 0; index < 3; index += 1) {
    const a = left[index] || 0;
    const b = right[index] || 0;
    if (a !== b) return a > b ? 1 : -1;
  }
  return 0;
}

function updateManifestUrl(env) {
  const raw = String(env.RACON_UPDATE_MANIFEST_URL || UPDATE_MANIFEST_URL).trim();
  let parsed;
  try { parsed = new URL(raw); } catch { throw new Error('Update manifest URL is invalid.'); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error('Update manifest URL must use HTTPS.');
  }
  return parsed;
}

function updateAssetEntry(entry, kind, fallbackVersion, manifestUrl) {
  if (!entry || typeof entry !== 'object' || !entry.file) return null;
  const file = basename(String(entry.file));
  if (!file || !UPDATE_FILE_PATTERN.test(file)) return null;
  let url;
  try { url = new URL(file, manifestUrl).toString(); } catch { return null; }
  return {
    file,
    kind,
    version: String(entry.version || fallbackVersion || ''),
    sizeBytes: Number(entry.size_bytes || 0),
    sha256: String(entry.sha256 || ''),
    notes: String(entry.notes || '')
  };
}

function updateTargetForPlatform(desktop, manifest, manifestUrl, env) {
  const fallbackVersion = String(desktop.version || manifest.version || '').trim();
  if (process.platform === 'win32') {
    const asset = updateAssetEntry(desktop.windows, 'exe', fallbackVersion, manifestUrl);
    const version = String(desktop.windows?.version || asset?.version || fallbackVersion);
    return { asset: asset ? { ...asset, version } : null, latestVersion: version };
  }
  if (process.platform === 'linux') {
    const linux = desktop.linux || {};
    if (env.APPIMAGE && linux.appimage) {
      const asset = updateAssetEntry(linux.appimage, 'appimage', linux.version || fallbackVersion, manifestUrl);
      if (asset) return { asset: { ...asset, version: String(linux.version || asset.version) }, latestVersion: String(linux.version || asset.version) };
    }
    const debEntry = linux.deb || (linux.file ? linux : null);
    const asset = updateAssetEntry(debEntry, 'deb', linux.version || fallbackVersion, manifestUrl);
    const version = String(linux.version || debEntry?.version || asset?.version || fallbackVersion);
    return { asset: asset ? { ...asset, version } : null, latestVersion: version };
  }
  if (process.platform === 'darwin') {
    const mac = desktop.macos || {};
    const asset = mac.dmg
      ? updateAssetEntry(mac.dmg, 'dmg', mac.version || fallbackVersion, manifestUrl)
      : updateAssetEntry(mac, 'dmg', mac.version || fallbackVersion, manifestUrl);
    const version = String(mac.version || asset?.version || fallbackVersion);
    return { asset: asset ? { ...asset, version } : null, latestVersion: version };
  }
  return { asset: null, latestVersion: fallbackVersion };
}

async function hashFile(file) {
  const hash = createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = createReadStream(file);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  return hash.digest('hex');
}

async function actionCheckUpdate(env, payload) {
  const currentVersion = String(payload.currentVersion || env.RACON_APP_VERSION || BRIDGE_VERSION).trim();
  const manifestUrl = updateManifestUrl(env);
  let response;
  try {
    response = await fetch(manifestUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
      headers: { Accept: 'application/json', 'User-Agent': `RACoN-Desktop/${currentVersion}` }
    });
  } catch (error) {
    throw new Error(`Could not reach the update server: ${error?.message || error}`);
  }
  if (!response.ok) throw new Error(`Update server returned HTTP ${response.status}.`);
  let manifest;
  try { manifest = await response.json(); } catch { throw new Error('Update manifest was not valid JSON.'); }
  const desktop = manifest?.desktop;
  if (!desktop || typeof desktop !== 'object') {
    throw new Error('Update manifest does not include RACoN Desktop releases.');
  }
  const target = updateTargetForPlatform(desktop, manifest, manifestUrl, env);
  const latestVersion = target.latestVersion || currentVersion;
  const updateAvailable = Boolean(target.asset) && compareVersions(latestVersion, currentVersion) > 0;
  const asset = updateAvailable && target.asset ? { ...target.asset, url: new URL(target.asset.file, manifestUrl).toString() } : null;
  const notes = String(target.asset?.notes || desktop.notes || '').trim();
  ok({
    currentVersion,
    latestVersion,
    updateAvailable,
    platform: process.platform,
    arch: process.arch,
    asset,
    ...(notes ? { notes } : {}),
    checkedAt: new Date().toISOString(),
    ...(asset
      ? {}
      : {
          note: target.asset
            ? "You are running the latest RACoN Desktop version."
            : `No update package is published for ${process.platform}-${process.arch} yet.`
        })
  });
}

async function actionDownloadUpdate(env, payload) {
  const asset = payload.asset && typeof payload.asset === 'object' ? payload.asset : payload;
  const file = basename(String(asset.file || '')).replace(/[^A-Za-z0-9._-]/g, '_');
  if (!file || !UPDATE_FILE_PATTERN.test(file) || file.includes('..')) {
    throw new Error('Invalid update filename.');
  }
  const rawUrl = String(asset.url || '').trim();
  let url;
  try { url = new URL(rawUrl); } catch { throw new Error('Update download URL is invalid.'); }
  const manifestUrl = updateManifestUrl(env);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('Update downloads must use HTTPS.');
  }
  if (url.origin !== manifestUrl.origin) {
    throw new Error('Update download must come from the configured release host.');
  }
  const expectedSha = String(asset.sha256 || '').toLowerCase();
  const expectedSize = Number(asset.sizeBytes || 0);
  const updatesDir = join(resolveWorkerDataDir(env), 'updates');
  mkdirSync(updatesDir, { recursive: true });
  const target = join(updatesDir, file);
  if (existsSync(target) && statSync(target).isFile()) {
    const size = statSync(target).size;
    if ((!expectedSize || size === expectedSize) && (!expectedSha || (await hashFile(target)) === expectedSha)) {
      ok({
        path: target,
        file,
        sizeBytes: size,
        sha256: expectedSha,
        version: String(asset.version || ''),
        downloaded: false,
        cached: true
      });
      return;
    }
  }
  const temp = `${target}.part`;
  rmSync(temp, { force: true });
  status(`Downloading RACoN update (${file})...`);
  let response;
  try {
    response = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(15 * 60 * 1000),
      headers: { 'User-Agent': `RACoN-Desktop/${BRIDGE_VERSION}` }
    });
  } catch (error) {
    throw new Error(`Update download failed: ${error?.message || error}`);
  }
  if (!response.ok || !response.body) {
    throw new Error(`Update download failed with HTTP ${response.status}.`);
  }
  const total = Number(response.headers.get('content-length')) || expectedSize || 0;
  const hash = createHash('sha256');
  let downloaded = 0;
  let lastReport = 0;
  const output = createWriteStream(temp);
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      hash.update(chunk);
      downloaded += chunk.length;
      if (!output.write(chunk)) {
        await new Promise(resolve => output.once('drain', resolve));
      }
      const now = Date.now();
      if (now - lastReport >= 120 || (total > 0 && downloaded >= total)) {
        lastReport = now;
        progress({
          percent: total > 0 ? Math.min(100, (downloaded / total) * 100) : 0,
          downloaded,
          total,
          label: file,
          status: 'Downloading'
        });
      }
    }
    await new Promise((resolve, reject) => {
      output.once('error', reject);
      output.end(resolve);
    });
  } catch (error) {
    try { output.destroy(); } catch { /* ignore */ }
    rmSync(temp, { force: true });
    throw new Error(`Update download failed: ${error?.message || error}`);
  }
  if (total > 0 && downloaded !== total) {
    rmSync(temp, { force: true });
    throw new Error(`Incomplete update download (${downloaded}/${total} bytes).`);
  }
  const digest = hash.digest('hex');
  if (expectedSha && digest !== expectedSha) {
    rmSync(temp, { force: true });
    throw new Error(`Update file checksum mismatch (expected ${expectedSha}, got ${digest}).`);
  }
  rmSync(target, { force: true });
  renameSync(temp, target);
  try {
    if (process.platform !== 'win32') chmodSync(target, 0o755);
  } catch { /* optional */ }
  progress({ percent: 100, downloaded, total: total || downloaded, label: file, status: 'Downloaded' });
  ok({
    path: target,
    file,
    sizeBytes: downloaded,
    sha256: digest,
    version: String(asset.version || ''),
    downloaded: true,
    cached: false
  });
}

function launchDetached(command, args) {
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
}

function openExternalUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!/^https?:\/\/[^\s"'<>]+$/i.test(url)) {
    throw new Error('Only http(s) links can be opened.');
  }
  if (process.platform === 'win32') {
    launchDetached('rundll32.exe', ['url.dll,FileProtocolHandler', url]);
  } else if (process.platform === 'darwin') {
    launchDetached('open', [url]);
  } else {
    launchDetached('xdg-open', [url]);
  }
}

async function actionInstallUpdate(env, payload) {
  const rawPath = String(payload.path || '').trim();
  if (!rawPath) throw new Error('No downloaded update file was provided.');
  const updatesDir = resolvePath(join(resolveWorkerDataDir(env), 'updates'));
  const target = resolvePath(rawPath);
  if (target !== updatesDir && !target.startsWith(`${updatesDir}${sep}`)) {
    throw new Error('Update file must be inside the RACoN updates directory.');
  }
  if (!existsSync(target) || !statSync(target).isFile()) {
    throw new Error('Downloaded update file was not found.');
  }
  if (!UPDATE_FILE_PATTERN.test(basename(target))) {
    throw new Error('Unsupported update file type.');
  }
  const kind = String(payload.kind || '').toLowerCase();
  if (process.platform === 'win32') {
    launchDetached(target, []);
    ok({
      started: true,
      quitRequired: true,
      message: 'Update installer launched. RACoN will close so setup can finish.'
    });
    return;
  }
  if (process.platform === 'darwin') {
    launchDetached('open', [target]);
    ok({
      started: true,
      quitRequired: false,
      message: 'Update disk image opened. Finish installing, then reopen RACoN.'
    });
    return;
  }
  if (process.platform === 'linux') {
    if (kind === 'appimage' || /\.appimage$/i.test(target)) {
      const current = String(env.APPIMAGE || '').trim();
      if (current && existsSync(current)) {
        let currentPath = current;
        try { currentPath = realpathSync(current); } catch { /* keep original */ }
        const tempCurrent = `${currentPath}.update-${process.pid}`;
        copyFileSync(target, tempCurrent);
        try { chmodSync(tempCurrent, 0o755); } catch { /* ignore */ }
        renameSync(tempCurrent, currentPath);
        ok({
          started: true,
          quitRequired: false,
          message: 'AppImage updated in place. Close and reopen RACoN to use the new version.'
        });
        return;
      }
      try { chmodSync(target, 0o755); } catch { /* ignore */ }
      launchDetached(target, []);
      ok({
        started: true,
        quitRequired: false,
        message: 'Updated AppImage launched.'
      });
      return;
    }
    if (existsSync('/usr/bin/pkexec')) {
      launchDetached('/usr/bin/pkexec', ['apt-get', 'install', '-y', '--no-install-recommends', target]);
      ok({
        started: true,
        quitRequired: false,
        message: 'Administrator approval requested. Approve the prompt to install the update, then reopen RACoN.'
      });
      return;
    }
    if (existsSync('/usr/bin/xdg-open')) {
      launchDetached('/usr/bin/xdg-open', [target]);
      ok({
        started: true,
        quitRequired: false,
        message: 'Installer opened. Finish installing, then reopen RACoN.'
      });
      return;
    }
    ok({
      started: false,
      quitRequired: false,
      message: `Update downloaded to ${target}. Install it with: sudo apt install ${target}`
    });
    return;
  }
  throw new Error(`Automatic update installation is not supported on ${process.platform}.`);
}

function stableServiceRuntime(env, { stage = false } = {}) {
  const dataDir = resolveWorkerDataDir(env);
  const runtimeDir = join(dataDir, 'worker-runtime');
  const cliDir = join(runtimeDir, 'cli');
  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
  const nodeTarget = join(runtimeDir, nodeName);
  const scriptTarget = join(cliDir, 'worker-service.mjs');
  let changed = false;
  if (stage) {
    mkdirSync(join(cliDir, 'scripts'), { recursive: true });
    for (const file of SERVICE_CORE_FILES) {
      const source = join(RUNTIME_SOURCE_DIR, 'cli', file);
      const target = join(cliDir, file);
      if (!existsSync(source)) continue;
      let same = false;
      try {
        same = existsSync(target) && statSync(source).size === statSync(target).size
          && readFileSync(source).equals(readFileSync(target));
      } catch {
        same = false;
      }
      if (!same) {
        copyFileSync(source, target);
        changed = true;
      }
    }
    const voiceScript = join(RUNTIME_SOURCE_DIR, 'cli', 'scripts', 'voice_runtime.py');
    const voiceScriptTarget = join(cliDir, 'scripts', 'voice_runtime.py');
    if (existsSync(voiceScript) && !existsSync(voiceScriptTarget)) {
      copyFileSync(voiceScript, voiceScriptTarget);
      changed = true;
    }
    let sameNode = false;
    try {
      sameNode = existsSync(nodeTarget) && statSync(process.execPath).size === statSync(nodeTarget).size;
    } catch {
      sameNode = false;
    }
    if (!sameNode) {
      copyFileSync(process.execPath, nodeTarget);
      changed = true;
    }
    try {
      if (process.platform !== 'win32') chmodSync(nodeTarget, 0o755);
    } catch {
      /* optional chmod */
    }
  }
  if (existsSync(nodeTarget) && existsSync(scriptTarget)) {
    process.env.RACON_SERVICE_NODE = nodeTarget;
    process.env.RACON_SERVICE_SCRIPT = scriptTarget;
    return { runtimeDir, node: nodeTarget, script: scriptTarget, changed };
  }
  return null;
}

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function event(name, data = {}) {
  emit({ type: 'event', event: name, ...data });
}

function status(message) {
  event('status', { message: safe(message) });
}

function progress(data) {
  const percent = Math.max(0, Math.min(100, Number(data?.percent || 0)));
  event('progress', {
    percent,
    downloaded: Number(data?.downloaded || 0),
    total: Number(data?.total || 0),
    label: safe(data?.label || data?.file || ''),
    status: safe(data?.status || '')
  });
}

function ok(data) {
  emit({ type: 'result', ok: true, data });
}

function fail(error) {
  emit({
    type: 'result',
    ok: false,
    error: safe(typeof error === 'string' ? error : error?.message || String(error))
  });
}

async function readPayload() {
  if (process.stdin.isTTY) return {};
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks.map(chunk => Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function readTail(file, maxLines = 100) {
  try {
    const info = statSync(file);
    if (!info.isFile()) return [];
    const size = Math.min(info.size, 512 * 1024);
    const fd = readFileSync(file, 'utf8');
    const lines = fd.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines.slice(-Math.max(1, Math.floor(maxLines))).map(line => safe(line));
  } catch {
    return [];
  }
}

async function tryConnect(env, timeoutMs = 5000) {
  try {
    const config = await connect({}, env, AbortSignal.timeout(timeoutMs));
    return { config, error: '' };
  } catch (error) {
    return { config: null, error: safe(error?.message || String(error)) };
  }
}

async function coordinatorRequest(env, path, options = {}) {
  const { config, error } = await tryConnect(env, Number(options.connectTimeoutMs || 5000));
  if (!config) throw new Error(error || 'No RACoN connection is configured.');
  const method = String(options.method || 'GET').toUpperCase();
  const headers = { Accept: 'application/json' };
  if (config.token) headers.Authorization = `Bearer ${config.token}`;
  if (config.local) headers['X-RACON-TOKEN'] = config.token;
  if (config.deviceId) headers['X-RACoN-Device'] = config.deviceId;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(`${config.base}${path}`, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(Number(options.timeoutMs || 20000)),
      redirect: 'error'
    });
  } catch (caught) {
    throw new Error(`Could not reach RACoN at ${config.base}: ${caught?.message || caught}`);
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const errorField = payload?.error;
    const detail =
      payload?.detail ||
      (typeof errorField === 'string' ? errorField : errorField?.message) ||
      payload?.message ||
      response.statusText;
    const text = typeof detail === 'string' ? detail : JSON.stringify(detail);
    throw Object.assign(new Error(`RACoN API ${response.status}: ${text}`), { status: response.status });
  }
  return payload;
}

function requireDesktopAccount(env) {
  const account = readDesktopAuth(env);
  if (!account?.user?.id) {
    throw new Error('Sign in with Google in Settings before sharing this computer or creating a mesh cluster.');
  }
  return account;
}

function localModelMatches(model, key) {
  const wanted = String(key || '').trim().toLowerCase();
  if (!wanted) return false;
  const candidates = [model.id, model.filename, basename(String(model.path || ''))]
    .map(value => String(value || '').trim().toLowerCase())
    .filter(Boolean);
  return candidates.includes(wanted);
}

function resolveLocalGguf(env, key) {
  const models = discoverLocalGgufModels(env);
  return models.find(model => localModelMatches(model, key)) || null;
}

function meshLocalModels(env) {
  return discoverLocalGgufModels(env).slice(0, 64).map(model => {
    let sizeBytes = Number(model.sizeBytes || 0);
    try { sizeBytes = sizeBytes || statSync(model.path).size; } catch { /* keep 0 */ }
    const metadata = inspectGgufMetadata(model.path);
    return {
      id: String(model.id || ''),
      filename: String(model.filename || ''),
      sizeBytes,
      totalLayers: Number(metadata.block_count || 0),
      contextLength: Number(metadata.context_length || 0),
      architecture: String(metadata.architecture || ''),
      valid: Boolean(metadata.is_valid_gguf),
      layersKnown: Number(metadata.block_count || 0) > 0
    };
  }).filter(model => model.id);
}

function meshHeadStatePath(env) {
  return join(resolveWorkerDataDir(env), 'mesh-head.json');
}

function readMeshHeadState(env) {
  try {
    const path = meshHeadStatePath(env);
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeMeshHeadState(env, state) {
  const path = meshHeadStatePath(env);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(temp, 0o600); } catch { /* Windows */ }
  renameSync(temp, path);
}

function clearMeshHeadState(env) {
  try { rmSync(meshHeadStatePath(env), { force: true }); } catch { /* ignore */ }
}

function pidAlive(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

async function meshLocalHeadStatus(env) {
  const state = readMeshHeadState(env);
  if (!state) return { present: false, running: false };
  const aware = state.pid ? pidAlive(state.pid) : false;
  let healthy = false;
  if (aware) {
    try {
      const response = await fetch(`http://127.0.0.1:${state.port}/health`, {
        signal: AbortSignal.timeout(900)
      });
      healthy = response.ok;
    } catch {
      healthy = false;
    }
  }
  return {
    present: true,
    running: Boolean(aware && healthy),
    pid: Number(state.pid) || null,
    processAlive: aware,
    port: Number(state.port) || 0,
    alias: String(state.alias || ''),
    modelId: String(state.model_id || ''),
    sessionId: String(state.session_id || ''),
    clusterId: String(state.cluster_id || ''),
    startedAt: String(state.started_at || ''),
    error: aware && !healthy ? 'Head process is alive but its local health check failed.' : ''
  };
}

async function stopLocalMeshHead(env, options = {}) {
  const state = readMeshHeadState(env);
  if (!state) return { stopped: false, present: false };
  const pid = Number(state.pid || 0);
  let stopped = false;
  if (pid && pidAlive(pid)) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
    const deadline = Date.now() + Number(options.timeoutMs || 2500);
    while (Date.now() < deadline && pidAlive(pid)) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (pidAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    }
    stopped = true;
  }
  clearMeshHeadState(env);
  return {
    stopped,
    present: true,
    pid: pid || null,
    sessionId: String(state.session_id || ''),
    clusterId: String(state.cluster_id || '')
  };
}

function findFreeLoopbackPort(preferred = 18080) {
  return new Promise((resolve, reject) => {
    const tryPort = (port, remaining) => {
      const server = createServer();
      server.once('error', error => {
        server.close();
        if (error?.code === 'EADDRINUSE' && remaining > 0) {
          tryPort(port + 1, remaining - 1);
          return;
        }
        reject(new Error(`Could not find a free loopback port near ${preferred}: ${error?.message || error}`));
      });
      server.once('listening', () => {
        const actual = server.address()?.port || port;
        server.close(() => resolve(actual));
      });
      server.listen(port, '127.0.0.1');
    };
    tryPort(Number(preferred) || 18080, 50);
  });
}

function tailLogFile(path, lines = 12) {
  try {
    const raw = readFileSync(path, 'utf8');
    return raw.split(/\r?\n/).filter(Boolean).slice(-lines).join(' | ');
  } catch {
    return '';
  }
}

async function waitForMeshHeadHealth(port, child, timeoutMs = 900000, pollMs = 500, onStatus = null) {
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(1000, Number(timeoutMs) || 900000);
  let exitCode = null;
  let exitSignal = null;
  let spawnError = null;
  let lastNotice = 0;
  child?.once?.('exit', (code, signal) => { exitCode = code; exitSignal = signal; });
  child?.once?.('error', error => { spawnError = error; });
  while (Date.now() < deadline) {
    if (spawnError) throw new Error(`llama-server failed to start: ${spawnError.message}`);
    if (exitCode !== null) {
      throw new Error(`llama-server exited early with code ${exitCode}${exitSignal ? ` (${exitSignal})` : ''}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(Math.min(2000, pollMs + 1000))
      });
      if (response.ok) return;
    } catch {
      /* keep polling */
    }
    const now = Date.now();
    if (onStatus && now - lastNotice >= 5000) {
      lastNotice = now;
      const elapsed = Math.max(0, Math.round((now - startedAt) / 1000));
      onStatus(`Loading mesh model across RPC workers... ${elapsed}s elapsed (first transfer can take several minutes on slow links).`);
    }
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  throw new Error(`llama-server did not become healthy on 127.0.0.1:${port} within ${Math.round(timeoutMs / 1000)}s`);
}

async function meshChatStream(env, payload, headState) {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  if (!messages.length) throw new Error('Add a message before sending.');
  const maxTokens = Math.max(64, Math.min(8192, Number(payload.maxTokens || 2048)));
  const alias = String(headState.alias || 'racon-mesh');
  const response = await fetch(`http://127.0.0.1:${headState.port}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      Authorization: `Bearer ${headState.api_key || ''}`
    },
    body: JSON.stringify({
      model: alias,
      messages: messages.map(message => ({ role: String(message.role || 'user'), content: String(message.content || '') })),
      max_tokens: maxTokens,
      stream: true
    }),
    signal: AbortSignal.timeout(Number(payload.timeoutMs || 600000)),
    redirect: 'error'
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Mesh head returned HTTP ${response.status}: ${detail.slice(0, 300)}`);
  }
  const contentType = String(response.headers.get('content-type') || '');
  if (!response.body || !contentType.includes('text/event-stream')) {
    const data = await response.json().catch(() => ({}));
    const message = data?.choices?.[0]?.message?.content || '';
    if (message) event('delta', { delta: safe(String(message)) });
    return {
      text: safe(String(message)),
      usage: data?.usage || {},
      finishReason: data?.choices?.[0]?.finish_reason || null,
      model: alias
    };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let usage = {};
  let finishReason = null;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let separator;
      while ((separator = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, separator.index);
        buffer = buffer.slice(separator.index + separator[0].length);
        const data = frame
          .split(/\r?\n/)
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).replace(/^ /, ''))
          .join('\n');
        if (!data || data === '[DONE]') continue;
        let chunk;
        try { chunk = JSON.parse(data); } catch { continue; }
        if (chunk?.error) throw new Error(String(chunk.error.message || 'mesh stream error'));
        if (chunk?.usage) usage = chunk.usage;
        const choice = chunk?.choices?.[0];
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        const delta = choice?.delta?.content;
        if (delta) {
          const textDelta = String(delta);
          text += textDelta;
          event('delta', { delta: safe(textDelta) });
        }
      }
      if (done) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return { text: safe(text), usage, finishReason, model: alias };
}

function credentialFiles(env) {
  const dir = resolveWorkerDataDir(env);
  const files = [
    ['cli-auth.json', 'api_key'],
    ['client.json', 'auth_token'],
    ['gateway.json', 'api_key']
  ];
  return files.map(([name, key]) => {
    const path = join(dir, name);
    if (!existsSync(path)) return { name, present: false, base: '', tokenKey: key };
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
      const base = raw.api_base || raw.url || raw.server_url || raw.base_url || '';
      return { name, present: true, base: String(base || ''), tokenKey: key, tokenPresent: Boolean(raw[key]) };
    } catch {
      return { name, present: true, base: '', tokenKey: key, tokenPresent: false };
    }
  });
}

async function refreshService() {
  try {
    return await serviceStatus();
  } catch (error) {
    return { installed: false, running: false, error: safe(error?.message || String(error)) };
  }
}

async function restartIfInstalled() {
  try {
    const current = await serviceStatus();
    if (!current.installed) return { attempted: false, ok: true, message: 'Worker service is not installed.' };
    if (!current.running) return { attempted: false, ok: true, message: 'Worker service is stopped.' };
    const restarted = await restartService();
    return { attempted: true, ok: Boolean(restarted.ok), message: safe(restarted.message || '') };
  } catch (error) {
    return { attempted: true, ok: false, message: safe(error?.message || String(error)) };
  }
}

function hardwareInfo() {
  const processors = cpus();
  return {
    cpu: String(processors[0]?.model || 'Unknown CPU').trim(),
    cores: processors.length,
    ramTotalMb: Math.round(totalmem() / 1048576),
    ramFreeMb: Math.round(freemem() / 1048576),
    os: `${platform()} ${release()}`,
    arch: process.arch,
    node: process.version
  };
}

function readDesktopAuth(env) {
  try {
    const path = join(resolveWorkerDataDir(env), DESKTOP_AUTH_FILE);
    const raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    if (!raw || typeof raw !== 'object' || !raw.user || !raw.user.email) return null;
    return {
      provider: String(raw.provider || 'google'),
      user: {
        id: String(raw.user.id || ''),
        email: String(raw.user.email || ''),
        display_name: String(raw.user.display_name || ''),
        avatar_url: String(raw.user.avatar_url || '')
      },
      base: String(raw.base || ''),
      device: raw.device && typeof raw.device === 'object'
        ? {
            id: String(raw.device.id || ''),
            name: String(raw.device.name || ''),
            platform: String(raw.device.platform || ''),
            app_version: String(raw.device.app_version || '')
          }
        : null,
      signed_at: String(raw.saved_at || raw.signed_at || '')
    };
  } catch {
    return null;
  }
}

function writePrivateJson(path, data) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

function authBaseUrl(env, payload) {
  const fallback = String(env.RACON_AUTH_BASE_URL || 'https://racon.metademic.org').trim().replace(/\/+$/, '');
  const requested = String(payload?.url || '').trim().replace(/\/+$/, '');
  const loopback = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i.test(requested);
  const base = requested && !loopback ? requested : fallback;
  if (!/^https?:\/\//i.test(base)) throw new Error('Enter a valid RACoN URL.');
  return base;
}

async function authJson(url, options, timeoutMs = 15000) {
  let response;
  try {
    response = await fetch(url, {
      ...options,
      headers: { Accept: 'application/json', ...(options?.headers || {}) },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error'
    });
  } catch {
    throw new Error('Could not reach the RACoN server for Google sign-in.');
  }
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const message = payload?.error?.message || payload?.detail || `Request failed (${response.status}).`;
    throw new Error(safe(String(message)));
  }
  return payload || {};
}

async function actionStartGoogleAuth(env, payload) {
  const base = authBaseUrl(env, payload);
  const data = await authJson(`${base}/chat/api/auth/device/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      device_name: hostname(),
      platform: process.platform,
      app_version: BRIDGE_VERSION
    })
  });
  const deviceCode = String(data.device_code || '');
  const verificationUrl = String(data.verification_url || '');
  if (!deviceCode || !verificationUrl || !/^https?:\/\//i.test(verificationUrl)) {
    throw new Error('The server returned an incomplete sign-in response.');
  }
  if (data.google_auth_enabled === false) {
    throw new Error('Google sign-in is not configured on this RACoN server.');
  }
  let opened = false;
  try {
    openExternalUrl(verificationUrl);
    opened = true;
  } catch {
    opened = false;
  }
  ok({
    device_code: deviceCode,
    user_code: String(data.user_code || ''),
    verification_url: verificationUrl,
    expires_in: Number(data.expires_in || 600),
    google_auth_enabled: data.google_auth_enabled !== false,
    base,
    opened
  });
}

async function actionOpenUrl(env, payload) {
  openExternalUrl(payload?.url);
  ok({ opened: true });
}

async function actionPollGoogleAuth(env, payload) {
  const base = authBaseUrl(env, payload);
  const deviceCode = String(payload?.deviceCode || payload?.device_code || '').trim();
  if (!deviceCode) throw new Error('No sign-in request is active.');
  const data = await authJson(`${base}/chat/api/auth/device/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_code: deviceCode })
  });
  const status = String(data.status || 'pending');
  if (status !== 'approved') {
    ok({ status, base });
    return;
  }
  const key = String(data.api_key || '').trim();
  if (!/^rk_[A-Za-z0-9_-]{20,}$/.test(key)) {
    throw new Error('The server returned an invalid API key for this device.');
  }
  const testEnv = {
    ...env,
    RACON_API_KEY: key,
    RACON_CLIENT_TOKEN: '',
    RACON_GATEWAY_URL: base,
    RACON_API_BASE: ''
  };
  const candidate = await connect({ url: base }, testEnv, AbortSignal.timeout(15000));
  await listModels(candidate, AbortSignal.timeout(15000));
  const user = data.user && typeof data.user === 'object' ? data.user : {};
  const device = data.device && typeof data.device === 'object' ? data.device : {};
  const dir = resolveWorkerDataDir(env);
  mkdirSync(dir, { recursive: true });
  const savedAt = new Date().toISOString();
  writePrivateJson(join(dir, 'cli-auth.json'), {
    url: candidate.base,
    api_key: key,
    email: String(user.email || ''),
    name: String(user.display_name || ''),
    auth_provider: 'google',
    saved_at: savedAt
  });
  writePrivateJson(join(dir, DESKTOP_AUTH_FILE), {
    provider: 'google',
    user: {
      id: String(user.id || ''),
      email: String(user.email || ''),
      display_name: String(user.display_name || ''),
      avatar_url: String(user.avatar_url || '')
    },
    base: candidate.base,
    device: {
      id: String(device.id || ''),
      name: String(device.name || ''),
      platform: String(device.platform || ''),
      app_version: String(device.app_version || '')
    },
    saved_at: savedAt
  });
  stableServiceRuntime(env, { stage: true });
  const restart = await restartIfInstalled();
  ok({
    status: 'approved',
    base: candidate.base,
    user: {
      id: String(user.id || ''),
      email: String(user.email || ''),
      display_name: String(user.display_name || ''),
      avatar_url: String(user.avatar_url || '')
    },
    device: {
      id: String(device.id || ''),
      name: String(device.name || ''),
      platform: String(device.platform || ''),
      app_version: String(device.app_version || '')
    },
    replaced_active: Number(data.replaced_active || 0),
    restart
  });
}

async function actionBootstrap(env) {
  const staged = stableServiceRuntime(env, { stage: true });
  if (staged?.changed) {
    try {
      await restartIfInstalled();
    } catch {
      /* service restart is best-effort; the next manual restart uses the staged runtime */
    }
  }
  const dataDir = resolveWorkerDataDir(env);
  const [workerStatus, service, localOllama] = await Promise.all([
    readWorkerStatus(dataDir).catch(() => ({ running: false, present: false, path: join(dataDir, 'worker-status.json') })),
    refreshService(),
    ollamaModels(env).catch(() => [])
  ]);
  const { config, error } = await tryConnect(env, 4500);
  const serving = servingModelIds(env);
  const workerConfig = readWorkerConfig(env);
  const localModels = discoverLocalGgufModels(env);
  const voiceModels = discoverLocalVoiceModels(env);
  const serviceInfo = servicePaths();
  ok({
    version: BRIDGE_VERSION,
    hardware: hardwareInfo(),
    paths: {
      dataDir,
      modelDir: localModelDir(env),
      workerConfig: join(dataDir, 'worker-config.json'),
      workerLog: join(dataDir, 'worker-service.log'),
      service: serviceInfo
    },
    connection: config
      ? { connected: true, base: config.base, local: Boolean(config.local), error: '' }
      : { connected: false, base: '', local: false, error },
    credentials: credentialFiles(env),
    account: readDesktopAuth(env),
    worker: {
      status: workerStatus,
      config: workerConfig,
      serving,
      models: localModels,
      voiceModels,
      ollamaModels: localOllama
    },
    voice: {
      runtime: voiceRuntimeStatus(env),
      models: voiceModels,
      specs: Object.values(VOICE_MODEL_SPECS).map(spec => ({ id: spec.id, label: spec.label, voiceKind: spec.voiceKind })),
      serving,
      envTokenConfigured: Boolean(env.HF_TOKEN || env.HUGGING_FACE_HUB_TOKEN || env.HUGGINGFACE_HUB_TOKEN)
    },
    service,
    logs: readTail(join(dataDir, 'worker-service.log'), 80)
  });
}

async function actionCatalog(env) {
  const { config, error } = await tryConnect(env, 4500);
  let entries = [];
  let source = 'builtin';
  let connectionError = error;
  if (config) {
    try {
      const loaded = await loadCatalog(config, { signal: AbortSignal.timeout(20000) });
      entries = Array.isArray(loaded.catalog) ? loaded.catalog : [];
      source = loaded.source || 'coordinator';
    } catch (caught) {
      connectionError = safe(caught?.message || String(caught));
    }
  }
  if (!entries.length) {
    try {
      const loaded = await loadCatalog(null, { signal: AbortSignal.timeout(5000) });
      entries = Array.isArray(loaded.catalog) ? loaded.catalog : [];
      source = loaded.source || 'builtin';
    } catch (caught) {
      connectionError = connectionError || safe(caught?.message || String(caught));
    }
  }
  let networkModels = [];
  if (config) {
    try {
      networkModels = await listModels(config, AbortSignal.timeout(8000));
    } catch {
      networkModels = [];
    }
  }
  const localIds = new Set(discoverLocalGgufModels(env).map(model => normaliseServingId(model.id)));
  try {
    for (const tag of await ollamaModels(env)) localIds.add(normaliseServingId(tag));
  } catch {
    /* ollama optional */
  }
  const voiceIds = new Set(discoverLocalVoiceModels(env).map(model => model.id));
  const serving = new Set(servingModelIds(env).map(normaliseServingId));
  const models = entries.map(entry => {
    const id = String(entry.id || '');
    const files = Array.isArray(entry.files) ? entry.files : [];
    const primary = files.find(file => (file.role || 'model') === 'model') || files[0] || null;
    const voice = isVoiceModelId(id) || entry.runtime === 'faster_whisper' || entry.runtime === 'neutts';
    const servingId = normaliseServingId(servingIdForEntry(entry) || id);
    const filename = String(entry.filename || primary?.filename || '');
    const installed = Boolean(
      voice
        ? voiceIds.has(id)
        : localIds.has(servingId) || (filename && localIds.has(normaliseServingId(filename)))
    );
    const inferredRuntime = entry.runtime
      || (files.length ? (filename.toLowerCase().endsWith('.gguf') ? 'llama.cpp' : '') : 'ollama');
    const inferredSource = entry.source || (files.length ? 'huggingface' : 'ollama');
    return {
      id,
      name: String(entry.display_name || entry.name || id),
      description: String(entry.description || ''),
      runtime: String(inferredRuntime || ''),
      family: String(entry.family || ''),
      params: String(entry.parameter_size || ''),
      quantization: String(entry.quantization || ''),
      sizeBytes: Number(entry.total_size_bytes || entry.size_bytes || 0),
      hardwareTier: String(entry.hardware_tier || 'cpu'),
      license: String(entry.license || ''),
      source: String(inferredSource),
      requiresAuth: Boolean(entry.requires_auth),
      multimodal: Boolean(entry.multimodal),
      preferred: Boolean(entry.preferred),
      activeParams: entry.active_parameter_count_b ?? null,
      thinkingDefault: entry.thinking_default ?? null,
      filename,
      url: String(primary?.url || entry.download_url || ''),
      voice,
      installed,
      serving: serving.has(servingId) || serving.has(normaliseServingId(id))
    };
  });
  ok({
    source,
    connection: config
      ? { connected: true, base: config.base, local: Boolean(config.local), error: '' }
      : { connected: false, base: '', local: false, error: connectionError },
    models,
    installedNetworkIds: networkModels,
    localModels: discoverLocalGgufModels(env),
    voiceModels: discoverLocalVoiceModels(env),
    serving: [...serving]
  });
}

async function actionModels(env) {
  const head = await meshLocalHeadStatus(env);
  const meshModels = head.running && head.alias ? [head.alias] : [];
  const { config, error } = await tryConnect(env, 4500);
  if (!config) {
    ok({ models: [...new Set([...meshModels, 'racon'])], error });
    return;
  }
  const ids = await listModels(config, AbortSignal.timeout(15000));
  const models = [...new Set([...meshModels, 'racon', ...ids])];
  ok({ models, connection: { connected: true, base: config.base, local: Boolean(config.local) } });
}

async function actionPull(env, payload) {
  const modelId = String(payload.id || '').trim();
  if (!modelId) throw new Error('A catalog model id is required.');
  const { config } = await tryConnect(env, 3000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45 * 60 * 1000);
  timer.unref?.();
  let lastProgressAt = 0;
  try {
    const result = await pullCatalogModel({
      config,
      modelId,
      env: payload.hfToken ? { ...env, HF_TOKEN: String(payload.hfToken) } : env,
      markServing: false,
      signal: controller.signal,
      onStatus: message => status(message),
      onProgress: data => {
        const now = Date.now();
        const percent = Number(data?.percent || 0);
        if (now - lastProgressAt < 100 && percent < 100) return;
        lastProgressAt = now;
        progress(data);
      }
    });
    const pulledId = result.modelId || modelId;
    let llamaRuntime = null;
    let llamaRuntimeError = '';
    if (!isVoiceModelId(pulledId) && result.engine !== 'ollama' && !findLlamaServer(env)) {
      status('llama.cpp runtime not found — installing built-in llama.cpp runtime...');
      try {
        llamaRuntime = await ensureLlamaRuntime(env, {
          onStatus: status,
          onProgress: progress,
          signal: controller.signal
        });
      } catch (error) {
        llamaRuntimeError = safe(error instanceof Error ? error.message : String(error));
        status(`Built-in llama.cpp runtime setup failed: ${llamaRuntimeError}`);
      }
    }
    const current = servingModelIds(env);
    if (current.length && pulledId && !current.some(value => normaliseServingId(value) === normaliseServingId(pulledId))) {
      setServingModels([...current, pulledId], env);
    }
    const restart = await restartIfInstalled();
    ok({
      modelId: pulledId,
      serving: servingModelIds(env),
      directory: result.directory || '',
      modelDir: result.modelDir || '',
      files: result.files || [],
      voiceRuntime: result.voiceRuntime || null,
      llamaRuntime,
      llamaRuntimeError,
      restart
    });
  } finally {
    clearTimeout(timer);
  }
}

async function actionServe(env, payload) {
  const selected = Array.isArray(payload.models)
    ? payload.models.map(value => String(value || '').trim()).filter(Boolean)
    : [];
  setServingModels(selected, env);
  let llamaRuntime = null;
  let llamaRuntimeError = '';
  const localIds = new Set(discoverLocalGgufModels(env).map(model => normaliseServingId(model.id)));
  const selectedLocalGguf = selected.length
    ? selected.some(id => localIds.has(normaliseServingId(id)))
    : localIds.size > 0;
  if (selectedLocalGguf && !findLlamaServer(env)) {
    status('llama.cpp runtime not found — installing built-in llama.cpp runtime...');
    try {
      llamaRuntime = await ensureLlamaRuntime(env, { onStatus: status, onProgress: progress });
    } catch (error) {
      llamaRuntimeError = safe(error instanceof Error ? error.message : String(error));
      status(`Built-in llama.cpp runtime setup failed: ${llamaRuntimeError}`);
    }
  }
  const restart = await restartIfInstalled();
  ok({ serving: servingModelIds(env), llamaRuntime, llamaRuntimeError, restart });
}

async function actionRemove(env, payload) {
  const id = String(payload.id || '').trim();
  if (!id) throw new Error('A model id is required.');
  const serving = servingModelIds(env);
  if (isVoiceModelId(id)) {
    const directory = voiceModelDirectory(id, env);
    rmSync(directory, { recursive: true, force: true });
    const next = serving.filter(value => normaliseServingId(value) !== normaliseServingId(id));
    if (next.length !== serving.length) setServingModels(next, env);
    const restart = await restartIfInstalled();
    ok({ removed: id, serving: servingModelIds(env), restart });
    return;
  }
  const local = discoverLocalGgufModels(env);
  const model = local.find(item => item.id === id || item.filename === id);
  if (!model) throw new Error(`Local model not found: ${id}`);
  unlinkSync(model.path);
  const next = serving.filter(value => normaliseServingId(value) !== normaliseServingId(model.id));
  if (next.length !== serving.length) setServingModels(next, env);
  const restart = await restartIfInstalled();
  ok({ removed: model.id, serving: servingModelIds(env), restart });
}

async function actionImport(env, payload) {
  const source = String(payload.path || '').trim();
  if (!source) throw new Error('Choose a .gguf file to import.');
  const result = importLocalGgufModel(source, env, { serve: payload.serve !== false });
  let llamaRuntime = null;
  let llamaRuntimeError = '';
  let controller = null;
  if (!findLlamaServer(env)) {
    controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15 * 60 * 1000);
    timer.unref?.();
    status('llama.cpp runtime not found — installing built-in llama.cpp runtime...');
    try {
      llamaRuntime = await ensureLlamaRuntime(env, {
        onStatus: status,
        onProgress: progress,
        signal: controller.signal
      });
    } catch (error) {
      llamaRuntimeError = safe(error instanceof Error ? error.message : String(error));
      status(`Built-in llama.cpp runtime setup failed: ${llamaRuntimeError}`);
    } finally {
      clearTimeout(timer);
    }
  }
  const restart = await restartIfInstalled();
  ok({
    id: result.id,
    filename: result.filename,
    directory: result.directory,
    sizeBytes: result.sizeBytes,
    serving: result.serving,
    llamaRuntime,
    llamaRuntimeError,
    restart
  });
}

async function actionVoiceStatus(env) {
  ok({
    runtime: voiceRuntimeStatus(env),
    models: discoverLocalVoiceModels(env),
    specs: Object.values(VOICE_MODEL_SPECS).map(spec => ({
      id: spec.id,
      label: spec.label,
      voiceKind: spec.voiceKind
    })),
    serving: servingModelIds(env),
    envTokenConfigured: Boolean(env.HF_TOKEN || env.HUGGING_FACE_HUB_TOKEN || env.HUGGINGFACE_HUB_TOKEN)
  });
}

async function actionVoiceSetup(env, payload) {
  const token = String(
    payload.hfToken || env.HF_TOKEN || env.HUGGING_FACE_HUB_TOKEN || env.HUGGINGFACE_HUB_TOKEN || ''
  ).trim();
  const runtime = await ensureVoiceRuntime(env, { onStatus: status });
  const catalog = (await loadCatalog(null, { signal: AbortSignal.timeout(20000) })).catalog;
  const missing = [];
  const specs = Object.values(VOICE_MODEL_SPECS);
  for (const spec of specs) {
    if (discoverLocalVoiceModels(env).some(model => model.id === spec.id)) {
      status(`${spec.label} is already installed.`);
      continue;
    }
    if (spec.id === 'neutts-mini-1' && !token) {
      status('NeuTTS Mini 1 needs a Hugging Face read token after accepting its license.');
      missing.push(spec.id);
      continue;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45 * 60 * 1000);
    timer.unref?.();
    let lastProgressAt = 0;
    try {
      await pullCatalogModel({
        modelId: spec.id,
        env: token ? { ...env, HF_TOKEN: token } : env,
        catalog,
        markServing: false,
        signal: controller.signal,
        onStatus: message => status(message),
        onProgress: data => {
          const now = Date.now();
          const percent = Number(data?.percent || 0);
          if (now - lastProgressAt < 100 && percent < 100) return;
          lastProgressAt = now;
          progress(data);
        }
      });
      status(`${spec.label} downloaded.`);
    } catch (error) {
      status(`${spec.label} failed: ${error.message}`);
      missing.push(spec.id);
    } finally {
      clearTimeout(timer);
    }
  }
  const installed = discoverLocalVoiceModels(env).map(model => model.id);
  const current = servingModelIds(env);
  if (current.length && installed.length) {
    const next = [...new Set([...current, ...installed])];
    setServingModels(next, env);
  }
  const restart = await restartIfInstalled();
  ok({
    runtime: voiceRuntimeStatus(env),
    installed,
    missing,
    serving: servingModelIds(env),
    restart
  });
}

async function actionService(env, payload) {
  const action = String(payload.action || 'status').trim().toLowerCase();
  if (['install', 'restart', 'start'].includes(action)) stableServiceRuntime(env, { stage: true });
  else stableServiceRuntime(env);
  let result = { ok: true, message: '' };
  if (action === 'install') result = await installService();
  else if (action === 'uninstall') result = await uninstallService();
  else if (action === 'start') result = await startService();
  else if (action === 'stop') result = await stopService();
  else if (action === 'restart') result = await restartService();
  else if (action !== 'status') throw new Error(`Unknown service action: ${action}`);
  const refreshed = await refreshService();
  ok({
    action,
    result: {
      ok: Boolean(result?.ok),
      message: safe(result?.message || ''),
      ...(result?.status ? { status: result.status } : {})
    },
    status: refreshed,
    paths: servicePaths()
  });
}

async function actionSaveApiKey(env, payload) {
  const key = String(payload.apiKey || '').trim().replace(/^["']|["']$/g, '');
  if (!/^rk_[A-Za-z0-9_-]{20,}$/.test(key)) {
    throw new Error('Expected a RACoN API key starting with rk_ (create one in Chat → Profile → API keys).');
  }
  const base = String(payload.url || env.RACON_GATEWAY_URL || 'https://racon.metademic.org').trim();
  if (!/^https?:\/\//i.test(base)) throw new Error('Enter a valid RACoN URL.');
  const testEnv = {
    ...env,
    RACON_API_KEY: key,
    RACON_CLIENT_TOKEN: '',
    RACON_GATEWAY_URL: base,
    RACON_API_BASE: ''
  };
  const candidate = await connect({ url: base }, testEnv, AbortSignal.timeout(15000));
  await listModels(candidate, AbortSignal.timeout(15000));
  const dir = resolveWorkerDataDir(env);
  mkdirSync(dir, { recursive: true });
  writePrivateJson(join(dir, 'cli-auth.json'), { url: candidate.base, api_key: key });
  rmSync(join(dir, DESKTOP_AUTH_FILE), { force: true });
  stableServiceRuntime(env, { stage: true });
  const restart = await restartIfInstalled();
  ok({ base: candidate.base, device: String(candidate.deviceId || '').slice(0, 8), restart });
}

async function actionLogout(env) {
  const dir = resolveWorkerDataDir(env);
  const authPath = join(dir, 'cli-auth.json');
  const desktopPath = join(dir, DESKTOP_AUTH_FILE);
  let revoked = false;
  if (existsSync(authPath)) {
    try {
      const raw = JSON.parse(readFileSync(authPath, 'utf8').replace(/^\uFEFF/, ''));
      const key = String(raw.api_key || '').trim();
      const base = String(raw.url || raw.api_base || env.RACON_GATEWAY_URL || 'https://racon.metademic.org').trim().replace(/\/+$/, '');
      if (key.startsWith('rk_') && /^https?:\/\//i.test(base)) {
        const response = await fetch(`${base}/chat/api/auth/device/revoke`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
          signal: AbortSignal.timeout(6000),
          redirect: 'error'
        });
        revoked = response.ok;
      }
    } catch {
      revoked = false;
    }
  }
  let removed = false;
  for (const path of [authPath, desktopPath]) {
    if (existsSync(path)) {
      rmSync(path, { force: true });
      removed = true;
    }
  }
  stableServiceRuntime(env, { stage: true });
  const restart = await restartIfInstalled();
  ok({ removed, revoked, restart });
}

async function actionLogs(env, payload) {
  const lines = readTail(join(resolveWorkerDataDir(env), 'worker-service.log'), Number(payload.lines) || 200);
  ok({ lines, path: join(resolveWorkerDataDir(env), 'worker-service.log') });
}

function sampleCpuTimes() {
  return cpus().map(core => {
    const times = core.times || {};
    const idle = Number(times.idle || 0);
    const total =
      Number(times.user || 0) +
      Number(times.nice || 0) +
      Number(times.sys || 0) +
      idle +
      Number(times.irq || 0);
    return { idle, total, model: core.model, speed: core.speed };
  });
}

function runTool(command, args, timeoutMs = 2500) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let finished = false;
    let timer = null;
    let child;
    try {
      child = spawn(command, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch {
      resolve({ ok: false, code: -1, stdout: '', stderr: '' });
      return;
    }

    const done = code => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout, stderr });
    };

    timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      done(-1);
    }, timeoutMs);

    child.stdout?.on('data', chunk => {
      if (stdout.length < 512 * 1024) stdout += String(chunk);
    });
    child.stderr?.on('data', chunk => {
      if (stderr.length < 32 * 1024) stderr += String(chunk);
    });
    child.on('error', () => done(-1));
    child.on('close', code => done(code ?? -1));
  });
}

async function detectNvidiaGpu() {
  const res = await runTool(
    'nvidia-smi',
    ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'],
    1200
  );
  if (!res.ok || !res.stdout.trim()) return [];
  return res.stdout
    .trim()
    .split(/\r?\n/)
    .map(line => line.split(',').map(part => part.trim()))
    .filter(parts => parts.length >= 4 && parts[0])
    .map(parts => ({
      name: parts[0],
      utilizationPercent: Number.isFinite(Number(parts[1])) ? Number(parts[1]) : null,
      memoryUsedMb: Number.isFinite(Number(parts[2])) ? Number(parts[2]) : null,
      memoryTotalMb: Number.isFinite(Number(parts[3])) ? Number(parts[3]) : null,
      temperatureC: Number.isFinite(Number(parts[4])) ? Number(parts[4]) : null
    }));
}

async function sampleWindowsTelemetry() {
  if (process.platform !== 'win32') return { processes: [], drives: [], gpus: [] };
  const psScript = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$procs = @(Get-Process | Where-Object { $_.WorkingSet64 -gt 12MB -or $_.ProcessName -match 'llama|rpc|ollama|racon|node|python' } | Sort-Object WorkingSet64 -Descending | Select-Object -First 50 | ForEach-Object {",
    "  [PSCustomObject]@{ pid=$_.Id; name=$_.ProcessName; memoryMb=[math]::Round($_.WorkingSet64/1MB,1); cpuSeconds=[math]::Round(($_.CPU -as [double]),1); threads=$_.Threads.Count; title=$_.MainWindowTitle }",
    "} | Where-Object { $_ -ne $null })",
    "$drives = @([System.IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' -and $_.IsReady } | ForEach-Object {",
    "  $tot = [math]::Round($_.TotalSize/1GB,1); $free = [math]::Round($_.AvailableFreeSpace/1GB,1)",
    "  [PSCustomObject]@{ name=$_.Name.TrimEnd('\\'); label=[string]$_.VolumeLabel; totalGb=$tot; freeGb=$free; usedGb=[math]::Round($tot-$free,1); usedPercent=$(if($tot -gt 0){[math]::Round((($tot-$free)/$tot)*100)}else{0}) }",
    "} | Where-Object { $_ -ne $null })",
    "$gpus = @(Get-CimInstance Win32_VideoController | Where-Object { $_ -ne $null -and $_.Name } | ForEach-Object {",
    "  $ram = if($_.AdapterRAM -gt 0){[math]::Round($_.AdapterRAM/1MB)}else{$null}",
    "  [PSCustomObject]@{ name=[string]$_.Name; utilizationPercent=$null; memoryUsedMb=$null; memoryTotalMb=$ram; temperatureC=$null }",
    "})",
    "@{ processes=$procs; drives=$drives; gpus=$gpus } | ConvertTo-Json -Depth 4 -Compress"
  ].join('; ');

  const res = await runTool(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    3500
  );
  if (!res.ok || !res.stdout.trim()) return { processes: [], drives: [], gpus: [] };
  try {
    const parsed = JSON.parse(res.stdout.trim());
    return {
      processes: Array.isArray(parsed?.processes) ? parsed.processes.filter(p => p && p.pid) : [],
      drives: Array.isArray(parsed?.drives) ? parsed.drives.filter(d => d && d.name) : [],
      gpus: Array.isArray(parsed?.gpus) ? parsed.gpus.filter(g => g && g.name) : []
    };
  } catch {
    return { processes: [], drives: [], gpus: [] };
  }
}

async function actionTaskManager(env) {
  const cpuStart = sampleCpuTimes();
  const dataDir = resolveWorkerDataDir(env);
  const [rawWorkerStatus, service, head, localOllama, nvidiaGpus, winTelemetry] = await Promise.all([
    readWorkerStatus(dataDir).catch(() => ({ running: false, present: false })),
    refreshService().catch(() => ({ running: false, installed: false })),
    meshLocalHeadStatus(env).catch(() => ({ running: false })),
    ollamaModels(env).catch(() => []),
    detectNvidiaGpu().catch(() => []),
    sampleWindowsTelemetry().catch(() => ({ processes: [], drives: [], gpus: [] })),
    new Promise(resolve => setTimeout(resolve, 220))
  ]);
  const workerStatus = service?.worker || rawWorkerStatus;
  const cpuEnd = sampleCpuTimes();

  let totalDelta = 0;
  let idleDelta = 0;
  const perCorePercent = cpuEnd.map((endCore, index) => {
    const startCore = cpuStart[index] || endCore;
    const dTotal = Math.max(0, endCore.total - startCore.total);
    const dIdle = Math.max(0, endCore.idle - startCore.idle);
    totalDelta += dTotal;
    idleDelta += dIdle;
    if (dTotal <= 0) return 0;
    return Math.round(((dTotal - dIdle) / dTotal) * 100);
  });
  const cpuPercent = totalDelta > 0 ? Math.round(((totalDelta - idleDelta) / totalDelta) * 100) : 0;

  const ramTotalMb = Math.round(totalmem() / 1048576);
  const ramFreeMb = Math.round(freemem() / 1048576);
  const ramUsedMb = Math.max(0, ramTotalMb - ramFreeMb);
  const ramPercent = ramTotalMb > 0 ? Math.round((ramUsedMb / ramTotalMb) * 100) : 0;

  const share = readMeshShareConfig(dataDir, env);
  const meshRuntime = meshRuntimeStatus(env);
  const voiceRuntime = voiceRuntimeStatus(env);
  const ggufModels = discoverLocalGgufModels(env);
  const voiceModels = discoverLocalVoiceModels(env);
  const serving = servingModelIds(env);
  const recentLogs = readTail(join(dataDir, 'worker-service.log'), 40);
  const totalSizeBytes =
    ggufModels.reduce((sum, m) => sum + Number(m.sizeBytes || 0), 0) +
    voiceModels.reduce((sum, m) => sum + Number(m.sizeBytes || 0), 0);

  const osProcesses = (winTelemetry.processes || []).map(proc => {
    const pname = String(proc.name || '');
    const isRaconAi = /^(racon|llama|rpc-server|ollama|python|node)/i.test(pname);
    return {
      pid: Number(proc.pid || 0),
      name: pname,
      memoryMb: Number(proc.memoryMb || 0),
      cpuSeconds: Number(proc.cpuSeconds || 0),
      threads: Number(proc.threads || 0),
      title: String(proc.title || ''),
      isRaconAi
    };
  });

  const memByPid = new Map(osProcesses.map(p => [p.pid, p.memoryMb]));
  const nowSec = Math.floor(Date.now() / 1000);
  const workerUptime =
    workerStatus.running && workerStatus.started_at
      ? Math.max(0, nowSec - Number(workerStatus.started_at))
      : null;

  const workerPid = workerStatus.running && workerStatus.pid ? Number(workerStatus.pid) : null;
  const headPid = head?.running && head?.pid ? Number(head.pid) : null;
  const shellPid = process.ppid || process.pid;

  const processes = [
    {
      id: 'desktop-shell',
      name: 'RACoN Desktop UI',
      category: 'Desktop',
      status: 'running',
      pid: shellPid,
      memoryMb: memByPid.get(shellPid) ?? null,
      detail: 'Desktop interface & local runtime bridge',
      uptimeSeconds: null,
      actionable: null
    },
    {
      id: 'worker-service',
      name: 'RACoN Worker Service',
      category: 'Service',
      status: service.running ? 'running' : service.installed ? 'stopped' : 'inactive',
      pid: workerPid,
      memoryMb: workerPid ? (memByPid.get(workerPid) ?? null) : null,
      detail: service.running
        ? `Serving ${serving.length ? serving.join(', ') : 'auto models'}`
        : service.installed
          ? 'Startup service paused'
          : 'Startup service not installed',
      uptimeSeconds: workerUptime,
      actionable: 'worker'
    },
    {
      id: 'mesh-head',
      name: 'Mesh Head (llama-server)',
      category: 'Network',
      status: head?.running ? 'running' : 'inactive',
      pid: headPid,
      memoryMb: headPid ? (memByPid.get(headPid) ?? null) : null,
      detail: head?.running
        ? `${head.alias || head.modelId || 'mesh'} on port ${head.port || 8080}`
        : 'No active distributed head session',
      uptimeSeconds: null,
      actionable: 'meshHead'
    },
    {
      id: 'mesh-rpc',
      name: 'Mesh Compute Share (rpc-server)',
      category: 'Network',
      status: share?.enabled ? 'running' : 'inactive',
      pid: null,
      memoryMb: null,
      detail: share?.enabled ? share.endpoint || 'enabled' : 'Sharing disabled',
      uptimeSeconds: null,
      actionable: 'meshShare'
    },
    {
      id: 'voice-runtime',
      name: 'Voice Runtime (STT/TTS)',
      category: 'Runtime',
      status: voiceRuntime?.installed ? 'running' : 'inactive',
      pid: null,
      memoryMb: null,
      detail: voiceRuntime?.installed
        ? `${voiceModels.length} local voice model${voiceModels.length === 1 ? '' : 's'}`
        : 'Not installed',
      uptimeSeconds: null,
      actionable: null
    }
  ];

  const gpus = (nvidiaGpus.length ? nvidiaGpus : (winTelemetry.gpus || [])).filter(g => g && g.name);
  const drives = (winTelemetry.drives || []).filter(d => d && d.name);

  ok({
    timestamp: Date.now(),
    source: 'live',
    system: {
      hostname: hostname(),
      os: `${platform()} ${release()}`,
      arch: process.arch,
      uptimeSeconds: Math.floor(uptime()),
      cpuModel: String(cpuEnd[0]?.model || 'Unknown CPU').trim(),
      cpuSpeedMhz: Number(cpuEnd[0]?.speed || 0),
      cpuPercent,
      perCorePercent,
      ramTotalMb,
      ramUsedMb,
      ramFreeMb,
      ramPercent,
      nodeVersion: process.version
    },
    gpus,
    drives,
    osProcesses,
    processes,
    worker: workerStatus,
    service,
    mesh: {
      shareEnabled: Boolean(share?.enabled),
      endpoint: String(share?.endpoint || ''),
      runtimeAvailable: Boolean(meshRuntime?.available),
      head: head || { running: false }
    },
    voice: {
      installed: Boolean(voiceRuntime?.installed),
      modelsCount: voiceModels.length
    },
    models: {
      serving,
      gguf: ggufModels,
      voice: voiceModels,
      ollama: localOllama,
      totalSizeBytes
    },
    recentLogs
  });
}

async function actionEndProcess(_env, payload) {
  const pid = Number(payload?.pid);
  if (!Number.isInteger(pid) || pid <= 4) {
    throw new Error('Cannot terminate critical system process.');
  }
  if (pid === process.pid || pid === process.ppid) {
    throw new Error('Refusing to terminate the active RACoN Desktop process.');
  }
  if (process.platform === 'win32') {
    const res = await runTool('taskkill.exe', ['/PID', String(pid), '/T', '/F'], 4000);
    if (!res.ok) {
      throw new Error(safe(res.stderr || res.stdout || `Could not terminate PID ${pid} (may require administrator rights).`));
    }
    ok({ ended: true, pid });
    return;
  }
  process.kill(pid, 'SIGTERM');
  ok({ ended: true, pid });
}

async function actionChat(env, payload) {
  const messages = Array.isArray(payload.messages)
    ? payload.messages
      .filter(message => message && typeof message === 'object')
      .map(message => ({
        role: String(message.role || 'user'),
        content: String(message.content || '')
      }))
      .filter(message => message.content.trim())
    : [];
  if (!messages.length) throw new Error('Add a message before sending.');
  const model = String(payload.model || 'racon').trim() || 'racon';
  const maxTokens = Math.max(64, Math.min(8192, Number(payload.maxTokens || 2048)));
  const head = await meshLocalHeadStatus(env);
  if (head.running && (payload.mesh === true || model === head.alias)) {
    status(`Streaming from local mesh head (${head.alias})...`);
    const result = await meshChatStream(env, payload, readMeshHeadState(env) || {});
    ok({
      text: safe(String(result?.text || '')),
      usage: result?.usage || {},
      finishReason: result?.finishReason || null,
      model: result?.model || head.alias
    });
    return;
  }
  const { config, error } = await tryConnect(env, 5000);
  if (!config) throw new Error(error || 'No RACoN connection is configured.');
  status(`Connecting to ${config.base}...`);
  const controller = new AbortController();
  const result = await streamTurn(
    config,
    model,
    messages,
    controller.signal,
    {
      onDelta: delta => event('delta', { delta: safe(delta) }),
      onProgress: message => status(message),
      onStatus: (message, racon) => {
        if (racon?.event === 'visible_status') status(message);
      },
      onEvent: racon => {
        if (!racon || typeof racon !== 'object') return;
        if (racon.event === 'plan') {
          const tasks = Array.isArray(racon.tasks) ? racon.tasks : [];
          event('plan', {
            tasks: tasks.map(task => ({
              task_id: String(task.task_id || ''),
              title: String(task.title || ''),
              status: String(task.status || 'queued')
            }))
          });
        } else if (
          ['task_queued', 'task_started', 'task_done'].includes(racon.event)
          || (racon.event === 'progress' && (racon.task_id || racon.title))
        ) {
          event('task', {
            kind: String(racon.event),
            task_id: String(racon.task_id || ''),
            title: String(racon.title || ''),
            status: String(racon.status || ''),
            message: safe(String(racon.message || ''))
          });
        }
      }
    },
    { maxTokens }
  );
  ok({
    text: safe(String(result?.text || '')),
    usage: result?.usage || {},
    finishReason: result?.finishReason || null,
    model
  });
}

async function buildMeshStatus(env) {
  const dataDir = resolveWorkerDataDir(env);
  const share = readMeshShareConfig(dataDir, env);
  const runtime = meshRuntimeStatus(env);
  const workerStatus = await readWorkerStatus(dataDir).catch(() => ({ running: false, present: false }));
  const [head, service] = await Promise.all([meshLocalHeadStatus(env), refreshService()]);
  const account = readDesktopAuth(env);
  let connectionError = '';
  let nodes = [];
  let clusters = [];
  if (account?.user?.id) {
    try {
      const rawNodes = await coordinatorRequest(env, '/api/v1/nodes', { timeoutMs: 10000 });
      nodes = (Array.isArray(rawNodes) ? rawNodes : [])
        .filter(node => node?.owner?.user_id === account.user.id)
        .map(node => ({
          id: String(node.id || ''),
          name: String(node.name || node.id || ''),
          online: Boolean(node.online),
          status: String(node.status || ''),
          host: String(node.host || ''),
          owner: node.owner || null,
          isCurrent: Boolean(workerStatus.node_id && node.id === workerStatus.node_id),
          capabilities: {
            rpc_endpoint: String(node.capabilities?.rpc_endpoint || ''),
            gpu_name: String(node.capabilities?.gpu_name || ''),
            gpu_vram_mb: node.capabilities?.gpu_vram_mb ?? null,
            ram_available_mb: Number(node.capabilities?.ram_available_mb ?? node.ram_available_mb ?? 0),
            ram_total_mb: Number(node.capabilities?.ram_total_mb ?? node.ram_total_mb ?? 0),
            cpu_cores: Number(node.capabilities?.cpu_cores ?? node.cpu_cores ?? 0) || null,
            models: Array.isArray(node.capabilities?.models) ? node.capabilities.models : [],
            features: Array.isArray(node.capabilities?.features) ? node.capabilities.features : []
          }
        }));
      const query = `?owner_user_id=${encodeURIComponent(account.user.id)}`;
      const listed = await coordinatorRequest(env, `/api/v1/mesh/clusters${query}`, { timeoutMs: 10000 });
      const rawClusters = Array.isArray(listed?.clusters) ? listed.clusters : [];
      clusters = await Promise.all(rawClusters.map(async cluster => {
        let detail = cluster;
        try {
          detail = await coordinatorRequest(
            env,
            `/api/v1/mesh/clusters/${encodeURIComponent(cluster.id)}${query}`,
            { timeoutMs: 10000 }
          );
        } catch { /* keep summary */ }
        let sessions = [];
        try {
          const sessionsPayload = await coordinatorRequest(
            env,
            `/api/v1/mesh/clusters/${encodeURIComponent(cluster.id)}/sessions${query}`,
            { timeoutMs: 10000 }
          );
          sessions = Array.isArray(sessionsPayload?.sessions) ? sessionsPayload.sessions : [];
        } catch { /* optional */ }
        return { ...detail, sessions };
      }));
    } catch (error) {
      connectionError = safe(error?.message || String(error));
    }
  } else {
    connectionError = 'Sign in with Google to see your verified nodes and mesh clusters.';
  }
  return {
    account: account ? { user: account.user, base: account.base } : null,
    connection: connectionError ? { connected: false, error: connectionError } : { connected: true, error: '' },
    connectionError,
    local: {
      share,
      runtime: {
        available: Boolean(runtime.available),
        supported: Boolean(runtime.supported),
        rpcServer: runtime.rpcServer || '',
        llamaServer: runtime.llamaServer || '',
        reason: runtime.reason || '',
        tag: runtime.tag || '',
        managed: Boolean(runtime.managed)
      },
      worker: {
        nodeId: String(workerStatus.node_id || ''),
        running: Boolean(workerStatus.running),
        present: Boolean(workerStatus.present),
        trustState: String(workerStatus.trust_state || ''),
        mesh: workerStatus.mesh || null,
        error: String(workerStatus.last_error || '')
      },
      head,
      service: {
        installed: Boolean(service.installed),
        running: Boolean(service.running),
        platform: String(service.platform || process.platform)
      }
    },
    nodes,
    clusters,
    models: meshLocalModels(env),
    detectedHost: detectPrivateIPv4(env)
  };
}

async function actionMeshStatus(env) {
  ok(await buildMeshStatus(env));
}

async function actionMeshShare(env, payload) {
  const enabled = Boolean(payload.enabled);
  const dataDir = resolveWorkerDataDir(env);
  if (enabled) {
    let runtime = meshRuntimeStatus(env);
    if (!runtime.rpcServer) {
      status('Preparing built-in llama.cpp RPC runtime...');
      try {
        await ensureLlamaRuntime(env, {
          force: true,
          onStatus: message => status(message),
          onProgress: progress
        });
      } catch (error) {
        throw new Error(`Could not prepare RPC runtime: ${error?.message || error}`);
      }
      runtime = meshRuntimeStatus(env);
    }
    if (!runtime.rpcServer) {
      throw new Error(runtime.reason || 'rpc-server/ggml-rpc-server is not available on this computer.');
    }
  }
  const updates = { enabled };
  for (const key of ['host', 'port', 'threads', 'cache']) {
    if (payload[key] !== undefined) updates[key] = payload[key];
  }
  let saved;
  try {
    saved = saveMeshShareConfig(dataDir, updates, env);
  } catch (error) {
    throw new Error(`Invalid mesh share settings: ${error?.message || error}`);
  }
  if (enabled && (!saved.enabled || saved.error)) {
    throw new Error(saved.error || 'Mesh share configuration is invalid.');
  }
  stableServiceRuntime(env, { stage: true });
  const current = await refreshService();
  let actionResult;
  if (current.installed) actionResult = await restartService();
  else if (enabled) actionResult = await installService();
  else actionResult = { ok: true, message: 'Worker service is not installed.' };
  ok({
    enabled,
    config: saved,
    runtime: meshRuntimeStatus(env),
    service: await refreshService(),
    result: {
      ok: Boolean(actionResult?.ok),
      message: safe(actionResult?.message || '')
    },
    status: await buildMeshStatus(env)
  });
}

async function actionMeshClusterCreate(env, payload) {
  const account = requireDesktopAccount(env);
  const requested = String(payload.modelId || '').trim();
  if (!requested) throw new Error('Choose a local model for this mesh cluster.');
  const local = resolveLocalGguf(env, requested);
  if (!local) {
    throw new Error(`Model '${requested}' is not installed on this computer. Install it from Models first.`);
  }
  const metadata = inspectGgufMetadata(local.path);
  if (!metadata.is_valid_gguf || Number(metadata.block_count) <= 0) {
    throw new Error(`Could not read transformer layer count from ${local.filename || local.id}.`);
  }
  const sizeBytes = statSync(local.path).size;
  const body = {
    owner_user_id: account.user.id,
    name: String(payload.name || `${local.id} mesh`).slice(0, 128),
    model_id: String(local.id || local.filename),
    model_size_bytes: sizeBytes,
    model_alias: String(payload.alias || 'racon-mesh').slice(0, 128),
    model_total_layers: Number(metadata.block_count),
    settings: {
      filename: String(local.filename || ''),
      architecture: String(metadata.architecture || ''),
      context_length: Number(metadata.context_length || 0)
    }
  };
  if (payload.modelSha256) body.model_sha256 = String(payload.modelSha256);
  const cluster = await coordinatorRequest(env, '/api/v1/mesh/clusters', {
    method: 'POST',
    body,
    timeoutMs: 15000
  });
  ok({
    cluster,
    model: {
      id: String(local.id || ''),
      filename: String(local.filename || ''),
      sizeBytes,
      totalLayers: Number(metadata.block_count),
      contextLength: Number(metadata.context_length || 0),
      architecture: String(metadata.architecture || '')
    }
  });
}

async function actionMeshClusterAddMember(env, payload) {
  const clusterId = String(payload.clusterId || '').trim();
  const nodeId = String(payload.nodeId || '').trim();
  if (!clusterId || !nodeId) throw new Error('Cluster and node are required.');
  const body = {
    node_id: nodeId,
    role: String(payload.role || 'worker')
  };
  for (const key of ['overlay_address', 'rpc_endpoint', 'max_layers', 'compute_score', 'link_latency_ms', 'link_mbps']) {
    if (payload[key] !== undefined && payload[key] !== null && payload[key] !== '') body[key] = payload[key];
  }
  const member = await coordinatorRequest(
    env,
    `/api/v1/mesh/clusters/${encodeURIComponent(clusterId)}/members`,
    { method: 'POST', body, timeoutMs: 15000 }
  );
  ok({ member });
}

async function actionMeshClusterRemoveMember(env, payload) {
  const clusterId = String(payload.clusterId || '').trim();
  const nodeId = String(payload.nodeId || '').trim();
  if (!clusterId || !nodeId) throw new Error('Cluster and node are required.');
  const result = await coordinatorRequest(
    env,
    `/api/v1/mesh/clusters/${encodeURIComponent(clusterId)}/members/${encodeURIComponent(nodeId)}`,
    { method: 'DELETE', timeoutMs: 15000 }
  );
  ok(result);
}

async function actionMeshClusterPlan(env, payload) {
  const clusterId = String(payload.clusterId || '').trim();
  if (!clusterId) throw new Error('Choose a mesh cluster first.');
  const body = {
    split_policy: String(payload.splitPolicy || payload.split_policy || 'auto')
  };
  if (payload.modelTotalLayers !== undefined) body.model_total_layers = Number(payload.modelTotalLayers);
  if (payload.bytesPerLayerMb !== undefined) body.bytes_per_layer_mb = Number(payload.bytesPerLayerMb);
  if (payload.maxLinkLatencyMs !== undefined) body.max_link_latency_ms = Number(payload.maxLinkLatencyMs);
  if (payload.minWorkerLayers !== undefined) body.min_worker_layers = Number(payload.minWorkerLayers);
  if (payload.layerOverrides && typeof payload.layerOverrides === 'object') {
    body.layer_overrides = payload.layerOverrides;
  }
  const session = await coordinatorRequest(
    env,
    `/api/v1/mesh/clusters/${encodeURIComponent(clusterId)}/plan`,
    { method: 'POST', body, timeoutMs: 20000 }
  );
  ok({ session });
}

async function actionMeshClusterSessions(env, payload) {
  const clusterId = String(payload.clusterId || '').trim();
  if (!clusterId) throw new Error('Cluster id is required.');
  const account = readDesktopAuth(env);
  const query = account?.user?.id ? `?owner_user_id=${encodeURIComponent(account.user.id)}` : '';
  const result = await coordinatorRequest(
    env,
    `/api/v1/mesh/clusters/${encodeURIComponent(clusterId)}/sessions${query}`,
    { timeoutMs: 15000 }
  );
  ok({ sessions: Array.isArray(result?.sessions) ? result.sessions : [] });
}

async function actionMeshSessionStart(env, payload) {
  const account = requireDesktopAccount(env);
  const sessionId = String(payload.sessionId || '').trim();
  if (!sessionId) throw new Error('Plan a mesh session before starting it.');
  const ownerQuery = `?owner_user_id=${encodeURIComponent(account.user.id)}`;
  const session = await coordinatorRequest(
    env,
    `/api/v1/mesh/sessions/${encodeURIComponent(sessionId)}${ownerQuery}`,
    { timeoutMs: 15000 }
  );
  const cluster = await coordinatorRequest(
    env,
    `/api/v1/mesh/clusters/${encodeURIComponent(session.cluster_id)}${ownerQuery}`,
    { timeoutMs: 15000 }
  );
  const dataDir = resolveWorkerDataDir(env);
  const workerStatus = await readWorkerStatus(dataDir).catch(() => ({ running: false, present: false }));
  const headNodeId = String(
    session.topology?.head_node_id ||
    (Array.isArray(session.ranks) ? session.ranks.find(rank => rank.role === 'head')?.node_id : '') ||
    ''
  );
  if (!workerStatus.node_id || workerStatus.node_id !== headNodeId) {
    throw new Error(
      `This computer is not the head node for this session. Open RACoN Desktop on the head node (${headNodeId || 'unknown'}) and start it there.`
    );
  }
  const modelKey = String(cluster.model?.id || session.model_id || '').trim();
  const local = resolveLocalGguf(env, modelKey) || resolveLocalGguf(env, payload.modelId || '');
  if (!local) {
    throw new Error(`Model '${modelKey || 'selected model'}' is not installed on this head computer. Install it from Models first.`);
  }
  const metadata = inspectGgufMetadata(local.path);
  let runtimePair = findMeshRuntimePair(env);
  if (!runtimePair) {
    status('Installing built-in llama.cpp runtime with RPC support...');
    try {
      await ensureLlamaRuntime(env, {
        force: true,
        onStatus: message => status(message),
        onProgress: progress
      });
    } catch (error) {
      throw new Error(`Could not install RPC-capable llama.cpp runtime: ${error?.message || error}`);
    }
    runtimePair = findMeshRuntimePair(env);
  }
  if (!runtimePair?.llamaServer || !runtimePair?.rpcServer) {
    throw new Error(
      'llama-server with RPC support and rpc-server/ggml-rpc-server are not available as a matching pair on this computer.'
    );
  }
  const llamaServer = runtimePair.llamaServer;

  const plan = session.plan && typeof session.plan === 'object' ? session.plan : {};
  const deviceOrder = Array.isArray(plan.device_order) ? plan.device_order : [];
  const topologyWorkers = Array.isArray(session.topology?.workers) ? session.topology.workers : [];
  const endpointByNode = new Map(topologyWorkers.map(worker => [String(worker.node_id || ''), String(worker.rpc_endpoint || '')]));
  const rpcEndpoints = deviceOrder.map(nodeId => {
    const endpoint = endpointByNode.get(String(nodeId)) || '';
    if (!endpoint) {
      throw new Error(
        `Worker node '${nodeId}' has no advertised RPC endpoint. Enable "Share this computer" on that node and reconnect its worker first.`
      );
    }
    return normalizeRpcEndpoint(endpoint);
  });
  const workerLayers = Number(plan.worker_layers || 0);
  let workerRatios = Array.isArray(plan.worker_ratios) ? plan.worker_ratios.map(Number) : [];
  if (rpcEndpoints.length && workerRatios.length !== rpcEndpoints.length) {
    workerRatios = rpcEndpoints.map(() => 1 / rpcEndpoints.length);
  }
  if (rpcEndpoints.length && workerLayers <= 0) {
    throw new Error('The mesh plan assigned no layers to RPC workers. Re-plan with "Force split" enabled.');
  }
  if (rpcEndpoints.length) {
    const endpointNodeIds = new Map(deviceOrder.map((nodeId, index) => [rpcEndpoints[index], String(nodeId)]));
    const failures = [];
    await Promise.all(rpcEndpoints.map(async endpoint => {
      try {
        await probeRpcEndpoint(endpoint, Number(payload.preflightTimeoutMs || 5000));
      } catch (error) {
        failures.push({ endpoint, nodeId: endpointNodeIds.get(endpoint) || '', error });
      }
    }));
    if (failures.length) {
      const members = Array.isArray(cluster?.members) ? cluster.members : [];
      const describe = failure => {
        const member = members.find(item => String(item.node_id || '') === failure.nodeId);
        const name = String(member?.node_name || failure.nodeId || 'worker');
        return `${name} at ${failure.endpoint}`;
      };
      throw new Error(
        `Cannot reach mesh worker ${failures.map(describe).join(', ')}. ` +
        'On that computer open RACoN Desktop → Mesh and turn on "Share this computer"; ' +
        'make sure both computers are on the same Wi-Fi/LAN or Tailscale network and retry.'
      );
    }
  }
  await stopLocalMeshHead(env);
  const port = Number(payload.port || 0) > 0
    ? Number(payload.port)
    : await findFreeLoopbackPort(18080);
  const contextRaw = Number(payload.contextSize || metadata.context_length || 8192);
  const contextSize = Math.max(512, Math.min(32768, Number.isFinite(contextRaw) ? Math.round(contextRaw) : 8192));
  const threads = Math.max(1, Math.min(64, Number(payload.threads || Math.max(2, Math.floor(cpus().length / 2)))) || 4);
  const alias = String(cluster.model?.alias || 'racon-mesh').slice(0, 128);
  const apiKey = randomBytes(24).toString('hex');
  const args = buildMeshHeadArgs({
    llamaServer,
    modelPath: local.path,
    alias,
    host: '127.0.0.1',
    port,
    contextSize,
    threads,
    apiKey,
    rpcEndpoints,
    workerRatios,
    workerLayers,
    headGpuLayers: Number(payload.headGpuLayers || 0),
    kvCacheType: 'q8_0',
    flashAttention: false
  });
  const logPath = join(dataDir, 'mesh-head.log');
  mkdirSync(dataDir, { recursive: true });
  const logFd = openSync(logPath, 'a');
  const childEnv = { ...env };
  const llamaDir = dirname(llamaServer);
  if (process.platform === 'linux' || process.platform === 'android') {
    childEnv.LD_LIBRARY_PATH = llamaDir + (env.LD_LIBRARY_PATH ? `:${env.LD_LIBRARY_PATH}` : '');
  } else if (process.platform === 'darwin') {
    childEnv.DYLD_LIBRARY_PATH = llamaDir + (env.DYLD_LIBRARY_PATH ? `:${env.DYLD_LIBRARY_PATH}` : '');
  }
  let child;
  try {
    child = spawn(args[0], args.slice(1), {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: childEnv,
      windowsHide: true
    });
    child.unref();
  } catch (error) {
    throw new Error(`Could not start mesh head: ${error?.message || error}`);
  } finally {
    try { closeSync(logFd); } catch { /* ignore */ }
  }
  const state = {
    session_id: session.id,
    cluster_id: cluster.id,
    pid: Number(child.pid || 0),
    port,
    host: '127.0.0.1',
    api_key: apiKey,
    alias,
    model_id: modelKey,
    model_path: local.path,
    args,
    started_at: new Date().toISOString(),
    log_path: logPath
  };
  try {
    await waitForMeshHeadHealth(
      port,
      child,
      Number(payload.timeoutMs || 900000),
      500,
      message => status(message)
    );
  } catch (error) {
    try { if (child.pid) process.kill(child.pid, 'SIGTERM'); } catch { /* ignore */ }
    try {
      await coordinatorRequest(
        env,
        `/api/v1/mesh/sessions/${encodeURIComponent(session.id)}/stop${ownerQuery}`,
        { method: 'POST', body: { error_message: safe(error?.message || String(error)) }, timeoutMs: 10000 }
      );
    } catch { /* best effort */ }
    const tail = tailLogFile(logPath, 10);
    throw new Error(`${error?.message || error}${tail ? ` | log: ${tail}` : ''}`);
  }
  writeMeshHeadState(env, state);
  let startedSession;
  try {
    startedSession = await coordinatorRequest(
      env,
      `/api/v1/mesh/sessions/${encodeURIComponent(session.id)}/start${ownerQuery}`,
      { method: 'POST', timeoutMs: 15000 }
    );
  } catch (error) {
    await stopLocalMeshHead(env);
    throw error;
  }
  ok({
    session: startedSession,
    head: await meshLocalHeadStatus(env),
    model: {
      alias,
      modelId: modelKey,
      contextSize,
      threads
    },
    rpc: {
      endpoints: rpcEndpoints,
      workerLayers,
      workerRatios
    }
  });
}

async function actionMeshSessionStop(env, payload) {
  const sessionId = String(payload.sessionId || '').trim();
  const account = readDesktopAuth(env);
  const ownerQuery = account?.user?.id ? `?owner_user_id=${encodeURIComponent(account.user.id)}` : '';
  const stoppedHead = await stopLocalMeshHead(env);
  let session = null;
  if (sessionId) {
    try {
      session = await coordinatorRequest(
        env,
        `/api/v1/mesh/sessions/${encodeURIComponent(sessionId)}/stop${ownerQuery}`,
        { method: 'POST', body: {}, timeoutMs: 15000 }
      );
    } catch (error) {
      if (!stoppedHead.stopped) throw error;
    }
  }
  ok({
    stopped: Boolean(stoppedHead.stopped),
    head: await meshLocalHeadStatus(env),
    session,
    status: await buildMeshStatus(env)
  });
}

const handlers = {
  bootstrap: actionBootstrap,
  catalog: actionCatalog,
  models: actionModels,
  pull: actionPull,
  serve: actionServe,
  remove: actionRemove,
  importModel: actionImport,
  voiceStatus: actionVoiceStatus,
  voiceSetup: actionVoiceSetup,
  service: actionService,
  saveApiKey: actionSaveApiKey,
  startGoogleAuth: actionStartGoogleAuth,
  pollGoogleAuth: actionPollGoogleAuth,
  openUrl: actionOpenUrl,
  logout: actionLogout,
  logs: actionLogs,
  taskManager: actionTaskManager,
  endProcess: actionEndProcess,
  chat: actionChat,
  meshStatus: actionMeshStatus,
  meshShare: actionMeshShare,
  meshClusterCreate: actionMeshClusterCreate,
  meshClusterAddMember: actionMeshClusterAddMember,
  meshClusterRemoveMember: actionMeshClusterRemoveMember,
  meshClusterPlan: actionMeshClusterPlan,
  meshClusterSessions: actionMeshClusterSessions,
  meshSessionStart: actionMeshSessionStart,
  meshSessionStop: actionMeshSessionStop,
  checkUpdate: actionCheckUpdate,
  downloadUpdate: actionDownloadUpdate,
  installUpdate: actionInstallUpdate
};

async function main() {
  const action = String(process.argv[2] || '').trim();
  if (!action || !Object.prototype.hasOwnProperty.call(handlers, action)) {
    fail(`Unknown desktop bridge action: ${action || '(none)'}`);
    return;
  }
  try {
    const payload = await readPayload();
    await handlers[action](process.env, payload);
  } catch (error) {
    fail(error);
  }
}

main().catch(error => {
  fail(error);
});
