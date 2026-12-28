#!/usr/bin/env node
/**
 * JSON bridge between the Tauri desktop shell and the RACoN CLI core modules.
 *
 * The Tauri Rust command passes the action as argv[2] and the JSON payload on stdin.
 * Stdout is newline-delimited JSON only: `{type:"event", ...}` progress lines and one
 * final `{type:"result", ok, data|error}` line. No secrets are ever printed.
 */
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { cpus, freemem, hostname, platform, release, totalmem } from 'node:os';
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

const BRIDGE_VERSION = '2.1.1';
const DESKTOP_AUTH_FILE = 'desktop-auth.json';
const UPDATE_MANIFEST_URL = 'https://racon.metademic.org/downloads/manifest.json';
const UPDATE_FILE_PATTERN = /\.(exe|deb|appimage|dmg)$/i;
const RUNTIME_SOURCE_DIR = dirname(fileURLToPath(import.meta.url));
const SERVICE_CORE_FILES = ['worker-service.mjs', 'worker.mjs', 'voice.mjs', 'llama.mjs', 'client.mjs', 'models.mjs', 'service.mjs'];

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
  const { config, error } = await tryConnect(env, 4500);
  if (!config) {
    ok({ models: ['racon'], error });
    return;
  }
  const ids = await listModels(config, AbortSignal.timeout(15000));
  const models = [...new Set(['racon', ...ids])];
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
  chat: actionChat,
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
