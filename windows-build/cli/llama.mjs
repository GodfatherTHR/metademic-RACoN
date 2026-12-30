/* Built-in managed llama.cpp runtime for RACoN workers.

   A worker with only a GGUF file used to require a separately installed llama.cpp.
   This module downloads the pinned, checksum-verified official CPU llama.cpp release
   for the current platform into the RACoN data directory, extracts it, and exposes
   llama-server through findLlamaServer(). All downloads happen on demand (setup,
   model import/pull/serve, or worker startup when a GGUF exists). */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const LLAMA_RELEASE_TAG = 'b13723';

// Pinned official ggml-org/llama.cpp release assets (CPU builds).
export const LLAMA_RUNTIME_ASSETS = {
  'win32-x64': {
    tag: 'b13723',
    asset: 'llama-b13723-bin-win-cpu-x64.zip',
    archive: 'zip',
    sizeBytes: 27791715,
    sha256: '79af08e3ce39df2de79030790e33036a82304c25cabcf662e769d38e23b8b2b2'
  },
  'win32-arm64': {
    tag: 'b13723',
    asset: 'llama-b13723-bin-win-cpu-arm64.zip',
    archive: 'zip',
    sizeBytes: 15610834,
    sha256: '40e3019c211d8b07ffbd52aca1476ef9c6e9da045c292cbae55193c8a1ba52f8'
  },
  'linux-x64': {
    tag: 'b13723',
    asset: 'llama-b13723-bin-ubuntu-x64.tar.gz',
    archive: 'tar.gz',
    sizeBytes: 24831765,
    sha256: '4a2064cac615891310966cfe621f3c6a81b22a37536c92b88ea513dd6e9bf54b'
  },
  'darwin-arm64': {
    tag: 'b13723',
    asset: 'llama-b13723-bin-macos-arm64.tar.gz',
    archive: 'tar.gz',
    sizeBytes: 17924307,
    sha256: '41af26b56ca9db03d9576e5f77adb13d20e6ab70be7d6634591b8f088d05fdb6'
  },
  'darwin-x64': {
    tag: 'b12125',
    asset: 'llama-b12125-bin-macos-x64.tar.gz',
    archive: 'tar.gz',
    sizeBytes: 12411678,
    sha256: '434b6c4bad334d937392a2f2629b4337544e39bb0881710659cf3b70d501f71a'
  }
};

export function llamaPlatformKey(platformName = process.platform, arch = process.arch) {
  return `${platformName}-${arch}`;
}

export function llamaAssetSpec(platformName = process.platform, arch = process.arch) {
  return LLAMA_RUNTIME_ASSETS[llamaPlatformKey(platformName, arch)] || null;
}

export function isTermuxEnv(env = process.env) {
  if (process.platform === 'android') return true;
  if (env.TERMUX_VERSION) return true;
  const prefix = String(env.PREFIX || '').toLowerCase();
  return prefix.includes('com.termux') || prefix.includes('/data/data/com.termux');
}

function dataRoot(env) {
  const home = homedir();
  if (process.platform === 'win32') {
    return env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  }
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support');
  return env.XDG_DATA_HOME || join(home, '.local', 'share');
}

function resolveRaconDataDir(env) {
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

export function llamaToolsRoot(env = process.env) {
  return join(resolveRaconDataDir(env), 'tools', 'llama.cpp');
}

function llamaBinName() {
  return process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
}

function isFile(path) {
  try {
    return Boolean(path) && existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function tagNumber(tag) {
  const match = String(tag || '').match(/(\d+)/);
  return match ? Number(match[1]) : 0;
}

export function managedLlamaRuntimeDirs(env = process.env) {
  const root = llamaToolsRoot(env);
  if (!existsSync(root)) return [];
  let versionDirs = [];
  try {
    versionDirs = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name);
  } catch {
    return [];
  }
  const spec = llamaAssetSpec();
  const orderedTags = [...new Set([
    ...(spec && spec.tag ? [spec.tag] : []),
    ...versionDirs.sort((left, right) => tagNumber(right) - tagNumber(left))
  ])];
  const currentPlatform = llamaPlatformKey();
  const dirs = [];
  for (const tag of orderedTags) {
    const tagDir = join(root, tag);
    if (!existsSync(tagDir)) continue;
    let platformDirs = [];
    try {
      platformDirs = readdirSync(tagDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
        .sort((left, right) => Number(right === currentPlatform) - Number(left === currentPlatform));
    } catch {
      continue;
    }
    for (const platformDir of platformDirs) {
      dirs.push(join(tagDir, platformDir));
    }
  }
  return dirs;
}

export function managedLlamaServerPath(env = process.env) {
  const bin = llamaBinName();
  for (const dir of managedLlamaRuntimeDirs(env)) {
    const candidate = join(dir, bin);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

export function findLlamaServer(env = process.env) {
  const candidates = [];
  if (env.RACON_LLAMA_SERVER) candidates.push(env.RACON_LLAMA_SERVER);
  const bin = llamaBinName();
  const pathEnv = env.PATH || env.Path || '';
  for (const dir of pathEnv.split(process.platform === 'win32' ? ';' : ':')) {
    if (dir) candidates.push(join(dir, bin));
  }
  const home = env.HOME || env.USERPROFILE || homedir();
  const termux = isTermuxEnv(env);
  const prefix = String(env.PREFIX || '').trim();
  const roots = process.platform === 'win32'
    ? [
        join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'RACoN'),
        join(home, 'llama.cpp', 'build', 'bin')
      ]
    : process.platform === 'darwin'
      ? [
          join(home, '.local', 'lib', 'racon', 'llama'),
          join(home, 'llama.cpp', 'build', 'bin'),
          join(home, '.local', 'bin'),
          '/opt/homebrew/bin',
          '/usr/local/bin'
        ]
      : [
          join(home, '.local', 'lib', 'racon', 'llama'),
          join(home, 'llama.cpp', 'build', 'bin'),
          join(home, '.local', 'bin'),
          ...(termux ? [
            ...(prefix ? [join(prefix, 'bin')] : []),
            '/data/data/com.termux/files/usr/bin',
            '/data/data/com.termux/files/home/llama.cpp/build/bin'
          ] : [])
        ];
  for (const root of roots) candidates.push(join(root, bin));
  const managed = managedLlamaServerPath(env);
  if (managed) candidates.push(managed);
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate;
  }
  return null;
}

export function llamaRuntimeStatus(env = process.env) {
  const spec = llamaAssetSpec();
  const path = findLlamaServer(env);
  let managed = false;
  let metadata = null;
  if (path) {
    try {
      const metaPath = join(dirname(path), 'racon-runtime.json');
      if (existsSync(metaPath)) {
        metadata = JSON.parse(readFileSync(metaPath, 'utf8'));
        managed = true;
      }
    } catch {
      metadata = null;
    }
  }
  return {
    available: Boolean(path),
    path: path || '',
    managed,
    tag: metadata?.tag || '',
    platformKey: llamaPlatformKey(),
    supported: Boolean(spec),
    expectedAsset: spec?.asset || ''
  };
}

function findFileRecursive(directory, filename) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name === filename) return join(directory, entry.name);
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = findFileRecursive(join(directory, entry.name), filename);
    if (found) return found;
  }
  return null;
}

function copyRuntimeTree(sourceDir, targetDir) {
  mkdirSync(targetDir, { recursive: true });
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const source = join(sourceDir, entry.name);
    const target = join(targetDir, entry.name);
    if (entry.isDirectory()) {
      copyRuntimeTree(source, target);
      continue;
    }
    if (entry.isSymbolicLink()) {
      let info;
      try { info = statSync(source); } catch { continue; }
      if (info.isDirectory()) copyRuntimeTree(source, target);
      else if (info.isFile()) copyFileSync(source, target);
      continue;
    }
    if (entry.isFile()) copyFileSync(source, target);
  }
}

function extractArchive(archivePath, destination, archiveType) {
  const type = archiveType || (/\.zip$/i.test(archivePath) ? 'zip' : 'tar.gz');
  if (type === 'zip') {
    const result = spawnSync('tar', ['-xf', archivePath, '-C', destination], {
      encoding: 'utf8',
      windowsHide: true
    });
    if (!result.error && result.status === 0) return;
    if (process.platform === 'win32') {
      const quote = value => String(value).replace(/'/g, "''");
      const ps = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Expand-Archive -LiteralPath '${quote(archivePath)}' -DestinationPath '${quote(destination)}' -Force`
        ],
        { encoding: 'utf8', windowsHide: true }
      );
      if (!ps.error && ps.status === 0) return;
      throw new Error(
        `Could not extract llama.cpp archive: ${(ps.stderr || ps.error?.message || ps.stdout || '').trim() || 'PowerShell failed'}`
      );
    }
    const unzip = spawnSync('unzip', ['-q', archivePath, '-d', destination], { encoding: 'utf8' });
    if (!unzip.error && unzip.status === 0) return;
    throw new Error(
      `Could not extract llama.cpp archive: ${(result.stderr || result.error?.message || '').trim() || 'tar failed'}`
    );
  }
  const result = spawnSync('tar', ['-xzf', archivePath, '-C', destination], {
    encoding: 'utf8',
    windowsHide: true
  });
  if (result.error) throw new Error(`tar is required to extract llama.cpp runtime: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(
      `Could not extract llama.cpp archive: ${(result.stderr || result.stdout || '').trim() || `tar exited ${result.status}`}`
    );
  }
}

async function downloadVerifiedArchive(url, destination, options = {}) {
  const { sha256, sizeBytes, onProgress, signal, fetchImpl = globalThis.fetch } = options;
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      if (signal?.aborted) throw new Error('llama.cpp download cancelled');
      const response = await fetchImpl(url, {
        redirect: 'follow',
        signal,
        headers: { 'User-Agent': 'RACoN-CLI' }
      });
      if (!response.ok) throw new Error(`HTTP ${response.status} downloading llama.cpp runtime`);
      if (!response.body) throw new Error('llama.cpp runtime download returned an empty response');
      const total = Number(response.headers?.get?.('content-length')) || Number(sizeBytes) || 0;
      const reader = response.body.getReader();
      const chunks = [];
      let downloaded = 0;
      let lastReport = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (signal?.aborted) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw new Error('llama.cpp download cancelled');
        }
        const chunk = Buffer.from(value);
        chunks.push(chunk);
        downloaded += chunk.length;
        const now = Date.now();
        if (onProgress && (now - lastReport >= 120 || (total > 0 && downloaded >= total))) {
          lastReport = now;
          onProgress({
            phase: 'llama.cpp',
            label: 'llama.cpp runtime',
            downloaded,
            total,
            percent: total > 0 ? Math.min(100, (downloaded / total) * 100) : 0
          });
        }
      }
      const data = Buffer.concat(chunks);
      if (total > 0 && downloaded !== total) {
        throw new Error(`Incomplete llama.cpp download (${downloaded}/${total} bytes)`);
      }
      if (sha256) {
        const actual = createHash('sha256').update(data).digest('hex');
        if (actual !== String(sha256).toLowerCase()) {
          throw new Error(`llama.cpp archive SHA-256 mismatch (expected ${sha256}, got ${actual})`);
        }
      }
      writeFileSync(destination, data);
      onProgress?.({
        phase: 'llama.cpp',
        label: 'llama.cpp runtime',
        downloaded: data.length,
        total: data.length,
        percent: 100
      });
      return;
    } catch (error) {
      lastError = error;
      if (signal?.aborted || attempt >= 2) break;
      await new Promise(resolve => setTimeout(resolve, 700));
    }
  }
  throw lastError || new Error('llama.cpp runtime download failed');
}

export async function ensureLlamaRuntime(env = process.env, options = {}) {
  const existing = options.force ? null : findLlamaServer(env);
  if (existing) {
    const status = llamaRuntimeStatus(env);
    return {
      ok: true,
      installed: false,
      path: existing,
      managed: status.managed,
      tag: status.tag || ''
    };
  }
  const skip = ['1', 'true', 'yes', 'on'].includes(String(env.RACON_LLAMA_SKIP_DOWNLOAD || '').toLowerCase())
    || ['0', 'false', 'no', 'off'].includes(String(env.RACON_LLAMA_AUTO_INSTALL ?? '').toLowerCase());
  if (skip && !options.force) {
    throw new Error(
      'Automatic llama.cpp runtime download is disabled; install llama.cpp and set RACON_LLAMA_SERVER.'
    );
  }
  const platformKey = llamaPlatformKey();
  const spec = options.assetSpec || llamaAssetSpec();
  if (!spec) {
    if (isTermuxEnv(env)) {
      throw new Error(
        'Built-in llama.cpp download is not available for Android/Termux. ' +
        'Build llama.cpp locally with GGML_RPC=ON (see scripts/termux_mesh_setup.sh) and set RACON_RPC_SERVER / RACON_LLAMA_SERVER.'
      );
    }
    throw new Error(
      `Built-in llama.cpp runtime is not available for ${platformKey}. ` +
      'Install llama.cpp and set RACON_LLAMA_SERVER to its llama-server binary.'
    );
  }
  const tag = spec.tag || LLAMA_RELEASE_TAG;
  const bin = llamaBinName();
  const targetDir = join(llamaToolsRoot(env), tag, platformKey);
  const targetBin = join(targetDir, bin);
  if (isFile(targetBin) && !options.force) {
    try { chmodSync(targetBin, 0o755); } catch { /* Windows */ }
    return { ok: true, installed: false, path: targetBin, managed: true, tag };
  }

  const toolsRoot = llamaToolsRoot(env);
  mkdirSync(toolsRoot, { recursive: true });
  const tempRoot = join(toolsRoot, `.install-${process.pid}-${Date.now()}`);
  mkdirSync(tempRoot, { recursive: true });
  try {
    const base = String(
      options.releaseBaseUrl ||
      env.RACON_LLAMA_RELEASE_BASE ||
      `https://github.com/ggml-org/llama.cpp/releases/download/${tag}`
    ).replace(/\/+$/, '');
    const url = `${base}/${spec.asset}`;
    const archivePath = join(tempRoot, spec.asset);
    options.onStatus?.(`Downloading built-in llama.cpp runtime (${spec.asset})...`);
    await downloadVerifiedArchive(url, archivePath, {
      sha256: spec.sha256,
      sizeBytes: spec.sizeBytes,
      onProgress: options.onProgress,
      signal: options.signal,
      fetchImpl: options.fetchImpl || globalThis.fetch
    });
    options.onStatus?.('Extracting built-in llama.cpp runtime...');
    const extractDir = join(tempRoot, 'extracted');
    mkdirSync(extractDir, { recursive: true });
    extractArchive(archivePath, extractDir, spec.archive);
    const found = findFileRecursive(extractDir, bin);
    if (!found) {
      throw new Error(`Downloaded llama.cpp archive did not contain ${bin}.`);
    }
    const sourceDir = dirname(found);
    mkdirSync(dirname(targetDir), { recursive: true });
    const stagedDir = `${targetDir}.staging-${process.pid}`;
    rmSync(stagedDir, { recursive: true, force: true });
    copyRuntimeTree(sourceDir, stagedDir);
    try { chmodSync(join(stagedDir, bin), 0o755); } catch { /* Windows */ }
    writeFileSync(
      join(stagedDir, 'racon-runtime.json'),
      `${JSON.stringify({
        tag,
        platform: platformKey,
        asset: spec.asset,
        sha256: spec.sha256 || '',
        installed_at: new Date().toISOString()
      }, null, 2)}\n`
    );
    rmSync(targetDir, { recursive: true, force: true });
    renameSync(stagedDir, targetDir);
    return { ok: true, installed: true, path: targetBin, managed: true, tag };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
