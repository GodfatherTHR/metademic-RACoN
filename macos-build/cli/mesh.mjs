/* RACoN Mesh Runtime (RMR) worker helpers.
 *
 * RMR uses llama.cpp's official RPC backend:
 *   - each worker node runs `rpc-server` (or Windows' `ggml-rpc-server`) on a
 *     private LAN/overlay address;
 *   - the head node runs `llama-server` bound to loopback with
 *     `--rpc`, `-sm layer`, `-dev RPC0,...` and `-ts <ratios>`.
 *
 * This module discovers the binaries, validates private/loopback networking and
 * builds command argv arrays. Process supervision lives in the mesh worker service.
 */
import { spawn } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { connect, isIP } from 'node:net';
import {
  findLlamaServer,
  isTermuxEnv,
  llamaAssetSpec,
  llamaPlatformKey,
  llamaRuntimeStatus,
  managedLlamaRuntimeDirs
} from './llama.mjs';

export const MESH_DEFAULT_RPC_PORT = 50052;
export const MESH_DEFAULT_HEAD_PORT = 18080;

function isFile(path) {
  try {
    return Boolean(path) && existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function listDirs(value) {
  return String(value || '')
    .split(process.platform === 'win32' ? ';' : ':')
    .map(item => item.trim())
    .filter(Boolean);
}

function rpcBinaryNames() {
  return process.platform === 'win32'
    ? ['rpc-server.exe', 'ggml-rpc-server.exe']
    : ['rpc-server', 'ggml-rpc-server'];
}

function llamaBinaryNames() {
  return process.platform === 'win32' ? ['llama-server.exe'] : ['llama-server'];
}

function meshRuntimeCandidateDirs(env = process.env) {
  const dirs = [];
  const seen = new Set();
  const add = value => {
    const dir = String(value || '').trim();
    if (!dir || seen.has(dir)) return;
    seen.add(dir);
    dirs.push(dir);
  };
  const explicitRpc = String(env.RACON_RPC_SERVER || '').trim();
  if (explicitRpc) add(dirname(explicitRpc));
  const explicitLlama = String(env.RACON_LLAMA_SERVER || '').trim();
  if (explicitLlama) add(dirname(explicitLlama));
  const llamaServer = findLlamaServer(env);
  if (llamaServer) add(dirname(llamaServer));
  const llamaDir = String(env.RACON_LLAMA_DIR || '').trim();
  if (llamaDir) add(llamaDir);
  for (const dir of listDirs(env.PATH || env.Path || '')) add(dir);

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
          '/opt/racon/llama',
          '/opt/llama.cpp/build/bin',
          ...(termux ? [
            ...(prefix ? [join(prefix, 'bin')] : []),
            '/data/data/com.termux/files/usr/bin',
            '/data/data/com.termux/files/home/llama.cpp/build/bin'
          ] : [])
        ];
  for (const root of roots) add(root);
  for (const dir of managedLlamaRuntimeDirs(env)) add(dir);
  return dirs;
}

/**
 * Find a matching llama-server + RPC worker pair from the same runtime directory.
 * Mesh requires a paired build because an external llama-server may lack RPC support.
 */
export function findMeshRuntimePair(env = process.env) {
  const llamaNames = llamaBinaryNames();
  const rpcNames = rpcBinaryNames();
  const explicitRpc = String(env.RACON_RPC_SERVER || '').trim();
  const explicitLlama = String(env.RACON_LLAMA_SERVER || env.RACON_MESH_LLAMA_SERVER || '').trim();
  if (isFile(explicitRpc) && isFile(explicitLlama)) {
    return {
      llamaServer: explicitLlama,
      rpcServer: explicitRpc,
      managed: false
    };
  }
  for (const dir of meshRuntimeCandidateDirs(env)) {
    const llamaServer = llamaNames.map(name => join(dir, name)).find(isFile) || '';
    const rpcServer = rpcNames.map(name => join(dir, name)).find(isFile) || '';
    if (!llamaServer || !rpcServer) continue;
    return {
      llamaServer,
      rpcServer,
      managed: existsSync(join(dir, 'racon-runtime.json'))
    };
  }
  return null;
}

export function findRpcServer(env = process.env) {
  const pair = findMeshRuntimePair(env);
  if (pair) return pair.rpcServer;
  const explicit = String(env.RACON_RPC_SERVER || '').trim();
  if (isFile(explicit)) return explicit;
  const names = rpcBinaryNames();
  for (const dir of meshRuntimeCandidateDirs(env)) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

function readManagedRuntimeMetadata(runtimePath) {
  if (!runtimePath) return null;
  try {
    const metaPath = join(dirname(runtimePath), 'racon-runtime.json');
    if (!existsSync(metaPath)) return null;
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function meshRuntimeStatus(env = process.env) {
  const pair = findMeshRuntimePair(env);
  const llamaServer = pair?.llamaServer || findLlamaServer(env) || '';
  const rpcServer = pair?.rpcServer || findRpcServer(env) || '';
  const llama = llamaRuntimeStatus(env);
  const metadata = readManagedRuntimeMetadata(pair?.llamaServer || llama.path);
  const managed = Boolean(pair?.managed || llama.managed);
  const supported = Boolean(llama.supported || llamaAssetSpec());
  const available = Boolean(llamaServer && rpcServer);
  const enabled = ['1', 'true', 'yes', 'on'].includes(String(env.RACON_MESH_ENABLED || '').trim().toLowerCase());
  let reason = '';
  if (!llamaServer && !rpcServer) {
    reason = 'llama-server and rpc-server/ggml-rpc-server not found; install llama.cpp with RPC support or the built-in RACoN runtime';
  } else if (!llamaServer) {
    reason = 'llama-server not found; install llama.cpp or the built-in RACoN runtime';
  } else if (!rpcServer) {
    reason = 'rpc-server/ggml-rpc-server not found; install a llama.cpp build with RPC support';
  }
  return {
    enabled,
    available,
    supported,
    platformKey: llamaPlatformKey(),
    llamaServer,
    rpcServer,
    managed,
    tag: metadata?.tag || llama.tag || '',
    overlayInterface: String(env.RACON_OVERLAY_INTERFACE || '').trim(),
    reason
  };
}

function ipv4Octets(host) {
  const parts = String(host).split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map(part => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  if (nums.some(num => !Number.isInteger(num) || num < 0 || num > 255)) return null;
  return nums;
}

export function isLoopbackHost(host) {
  const value = String(host || '').trim().toLowerCase();
  if (!value) return false;
  return value === 'localhost' || value === '::1' || value === '[::1]' || value.startsWith('127.');
}

export function isPrivateOrLoopbackHost(host) {
  const raw = String(host || '').trim().toLowerCase();
  if (!raw) return false;
  if (isLoopbackHost(raw)) return true;
  const unbracketed = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  const family = isIP(unbracketed);
  if (family === 4) {
    const octets = ipv4Octets(unbracketed);
    if (!octets) return false;
    const [a, b] = octets;
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    // Tailscale/WireGuard CGNAT range 100.64.0.0/10
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (family === 6) {
    return (
      unbracketed === '::1' ||
      unbracketed.startsWith('fc') ||
      unbracketed.startsWith('fd') ||
      unbracketed.startsWith('fe80:')
    );
  }
  // Hostnames are accepted only by the explicit endpoint validator if they are
  // simple overlay DNS names; binding is always validated as a literal/loopback.
  return false;
}

export function normalizeRpcEndpoint(value) {
  const raw = String(value || '').trim();
  if (!raw) throw new Error('RPC endpoint is required (host:port).');
  let host = '';
  let portText = '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end < 0 || raw[end + 1] !== ':') throw new Error(`Invalid RPC endpoint: ${raw}`);
    host = raw.slice(1, end);
    portText = raw.slice(end + 2);
  } else {
    const separator = raw.lastIndexOf(':');
    if (separator <= 0) throw new Error(`Invalid RPC endpoint: ${raw}`);
    host = raw.slice(0, separator);
    portText = raw.slice(separator + 1);
  }
  if (!host || !/^\d{1,5}$/.test(portText)) {
    throw new Error(`Invalid RPC endpoint: ${raw}`);
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid RPC endpoint port: ${raw}`);
  }
  if (!isPrivateOrLoopbackHost(host)) {
    throw new Error(
      `RPC endpoint ${host} is not a private LAN/Tailscale/loopback address; exposing RPC on the public internet is not allowed.`
    );
  }
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

export function probeRpcEndpoint(endpoint, timeoutMs = 4000) {
  const normalized = normalizeRpcEndpoint(endpoint);
  let host = normalized;
  let port = 0;
  if (normalized.startsWith("[")) {
    const end = normalized.indexOf("]");
    host = normalized.slice(1, end);
    port = Number(normalized.slice(end + 2));
  } else {
    const separator = normalized.lastIndexOf(":");
    host = normalized.slice(0, separator);
    port = Number(normalized.slice(separator + 1));
  }
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* ignore */ }
      if (error) reject(error);
      else resolve(normalized);
    };
    const timer = setTimeout(
      () => finish(new Error(`RPC endpoint ${normalized} did not respond within ${timeoutMs} ms`)),
      Math.max(1, Number(timeoutMs) || 4000)
    );
    socket.once("connect", () => finish(null));
    socket.once("error", error => finish(new Error(
      `Could not connect to RPC endpoint ${normalized}: ${error?.message || error}`
    )));
  });
}

function validatePort(value, label = 'port') {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${label} must be an integer between 1 and 65535.`);
  }
  return port;
}

function validateThreads(value, label = 'threads') {
  const threads = Number(value);
  if (!Number.isInteger(threads) || threads < 1 || threads > 512) {
    throw new Error(`${label} must be an integer between 1 and 512.`);
  }
  return threads;
}

export function buildRpcServerArgs(options = {}) {
  const rpcServer = String(options.rpcServer || 'rpc-server').trim();
  if (!rpcServer) throw new Error('rpcServer path is required.');
  const host = String(options.host || '127.0.0.1').trim();
  if (!isPrivateOrLoopbackHost(host)) {
    throw new Error(
      `rpc-server bind host ${host} must be loopback or a private LAN/Tailscale address.`
    );
  }
  const port = validatePort(options.port ?? MESH_DEFAULT_RPC_PORT, 'rpc port');
  const threads = validateThreads(options.threads ?? 4, 'rpc threads');
  const args = [rpcServer, '-H', host, '-p', String(port), '-t', String(threads)];
  if (options.cache === true) args.push('-c');
  return args;
}

export function buildMeshHeadArgs(options = {}) {
  const llamaServer = String(options.llamaServer || 'llama-server').trim();
  if (!llamaServer) throw new Error('llamaServer path is required.');
  const modelPath = String(options.modelPath || '').trim();
  if (!modelPath) throw new Error('modelPath is required for a mesh head.');
  const alias = String(options.alias || 'racon-mesh').trim().slice(0, 128) || 'racon-mesh';
  const host = String(options.host || '127.0.0.1').trim();
  if (!isLoopbackHost(host)) {
    throw new Error('Mesh head must bind to loopback (127.0.0.1/::1); never expose the head publicly.');
  }
  const port = validatePort(options.port ?? MESH_DEFAULT_HEAD_PORT, 'head port');
  const contextSize = Number(options.contextSize ?? 8192);
  if (!Number.isInteger(contextSize) || contextSize < 128) {
    throw new Error('contextSize must be an integer >= 128.');
  }
  const threads = validateThreads(options.threads ?? 4, 'head threads');
  const apiKey = String(options.apiKey || '').trim();
  if (!apiKey) throw new Error('An internal API key is required for the mesh head.');

  const rpcEndpoints = Array.isArray(options.rpcEndpoints)
    ? options.rpcEndpoints.map(normalizeRpcEndpoint)
    : [];
  const workerLayers = Number(options.workerLayers ?? 0);
  if (!Number.isInteger(workerLayers) || workerLayers < 0) {
    throw new Error('workerLayers must be a non-negative integer.');
  }
  const headGpuLayers = Number(options.headGpuLayers ?? 0);
  if (!Number.isInteger(headGpuLayers) || headGpuLayers < 0) {
    throw new Error('headGpuLayers must be a non-negative integer.');
  }
  const ratios = Array.isArray(options.workerRatios) ? options.workerRatios.map(Number) : [];
  if (rpcEndpoints.length) {
    if (workerLayers <= 0) {
      throw new Error('workerLayers must be positive when RPC workers are configured.');
    }
    if (ratios.length !== rpcEndpoints.length) {
      throw new Error('workerRatios must have one ratio per RPC endpoint.');
    }
    if (ratios.some(value => !Number.isFinite(value) || value <= 0)) {
      throw new Error('workerRatios must contain positive finite numbers.');
    }
    const total = ratios.reduce((sum, value) => sum + value, 0);
    if (Math.abs(total - 1) > 0.01) {
      throw new Error(`workerRatios must sum to ~1 (got ${total.toFixed(4)}).`);
    }
  } else if (ratios.length) {
    throw new Error('workerRatios provided without RPC endpoints.');
  }

  const totalOffload = rpcEndpoints.length ? workerLayers + headGpuLayers : headGpuLayers;
  const args = [
    llamaServer,
    '-m', modelPath,
    '--alias', alias,
    '--host', host,
    '--port', String(port),
    '-ngl', String(totalOffload),
    '-c', String(contextSize),
    '-t', String(threads),
    '--no-webui',
    '--jinja',
    '--api-key', apiKey
  ];
  const kv = String(options.kvCacheType || '').trim();
  if (['q8_0', 'q4_0', 'q4_1', 'f16'].includes(kv)) {
    args.push('-ctk', kv, '-ctv', kv);
  }
  if (options.flashAttention === true) args.push('-fa');
  if (rpcEndpoints.length) {
    args.push('--rpc', rpcEndpoints.join(','));
    args.push('-sm', 'layer');
    args.push('-dev', rpcEndpoints.map((_endpoint, index) => `RPC${index}`).join(','));
    args.push('-ts', ratios.map(value => String(Number(value.toFixed(6)))).join(','));
  }
  return args;
}

/** Capability payload for worker enrollment/heartbeat when mesh sharing is active. */
export function meshCapability(env = process.env, runtime = {}) {
  const status = meshRuntimeStatus(env);
  const runtimeEnabled = runtime.enabled === true;
  const enabled = runtimeEnabled || status.enabled;
  if (!enabled) return null;
  const rawEndpoint = String(runtime.rpcEndpoint || runtime.endpoint || env.RACON_MESH_RPC_ENDPOINT || '').trim();
  let rpcEndpoint = null;
  let error = '';
  if (rawEndpoint) {
    try {
      rpcEndpoint = normalizeRpcEndpoint(rawEndpoint);
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
  } else {
    error = runtime.error || 'RACON_MESH_RPC_ENDPOINT is not configured';
  }
  const binariesReady = runtime.available !== undefined ? Boolean(runtime.available) : status.available;
  return {
    enabled: true,
    available: Boolean(binariesReady && rpcEndpoint),
    version: status.tag || 'llama.cpp',
    variant: status.managed ? 'managed' : 'external',
    rpcEndpoint,
    reason: status.reason || error,
    dataPortRange: [19000, 19099],
    signalPortRange: [19100, 19199]
  };
}

export function detectPrivateIPv4(env = process.env) {
  const preferred = String(env.RACON_OVERLAY_INTERFACE || '').trim();
  const interfaces = networkInterfaces();
  const entries = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const address of addresses || []) {
      if (address.family !== 'IPv4' || address.internal) continue;
      const value = String(address.address || '');
      if (!isPrivateOrLoopbackHost(value) || isLoopbackHost(value)) continue;
      entries.push({ name, address: value });
    }
  }
  if (preferred) {
    const match = entries.find(entry => entry.name === preferred);
    if (match) return match.address;
  }
  const score = value => {
    const octets = ipv4Octets(value) || [0, 0];
    if (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) return 0; // Tailscale/CGNAT
    if (octets[0] === 192 && octets[1] === 168) return 1;
    if (octets[0] === 10) return 2;
    if (octets[0] === 172) return 3;
    if (octets[0] === 169) return 4;
    return 5;
  };
  entries.sort((left, right) => score(left.address) - score(right.address) || left.address.localeCompare(right.address));
  return entries[0]?.address || '';
}

export function meshShareConfigPath(dataDir, env = process.env) {
  return join(dataDir || meshDataDir(env), 'mesh.json');
}

export function readMeshShareConfig(dataDir, env = process.env) {
  const path = meshShareConfigPath(dataDir, env);
  let raw = {};
  let exists = false;
  try {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        raw = parsed;
        exists = true;
      }
    }
  } catch {
    raw = {};
  }
  const envEnabled = ['1', 'true', 'yes', 'on'].includes(String(env.RACON_MESH_ENABLED || '').trim().toLowerCase());
  const envEndpoint = String(env.RACON_MESH_RPC_ENDPOINT || '').trim();
  let host = String(raw.host || '').trim();
  let port = Number(raw.port ?? MESH_DEFAULT_RPC_PORT);
  let enabled = raw.enabled === true || (raw.enabled === undefined && envEnabled);
  if (envEndpoint) {
    try {
      const normalized = normalizeRpcEndpoint(envEndpoint);
      const bracket = normalized.startsWith('[');
      if (bracket) {
        const end = normalized.indexOf(']');
        host = normalized.slice(1, end);
        port = Number(normalized.slice(end + 2));
      } else {
        const separator = normalized.lastIndexOf(':');
        host = normalized.slice(0, separator);
        port = Number(normalized.slice(separator + 1));
      }
      enabled = true;
    } catch {
      /* validation below reports the error */
    }
  }
  if (!host || host.toLowerCase() === 'auto') host = detectPrivateIPv4(env) || '127.0.0.1';
  if (!Number.isInteger(port) || port < 1 || port > 65535) port = MESH_DEFAULT_RPC_PORT;
  const threads = Math.max(1, Math.min(512, Number(raw.threads ?? 4) || 4));
  const cache = raw.cache === true;
  const config = {
    enabled,
    host,
    port,
    threads,
    cache,
    endpoint: `${host}:${port}`,
    configPath: path,
    exists,
    source: envEndpoint ? 'environment' : exists ? 'file' : 'default',
    error: ''
  };
  try {
    buildRpcServerArgs({ rpcServer: 'rpc-server', host, port, threads, cache });
    normalizeRpcEndpoint(config.endpoint);
  } catch (caught) {
    config.error = caught instanceof Error ? caught.message : String(caught);
    if (config.enabled) config.enabled = false;
  }
  return config;
}

export function saveMeshShareConfig(dataDir, updates = {}, env = process.env) {
  const path = meshShareConfigPath(dataDir, env);
  let existing = {};
  try {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) existing = parsed;
    }
  } catch {
    existing = {};
  }
  const next = { ...existing };
  if (updates.enabled !== undefined) next.enabled = Boolean(updates.enabled);
  if (updates.host !== undefined) {
    const rawHost = String(updates.host || '').trim();
    next.host = !rawHost || rawHost.toLowerCase() === 'auto'
      ? (detectPrivateIPv4(env) || '127.0.0.1')
      : rawHost;
  } else if (!next.host || String(next.host).toLowerCase() === 'auto') {
    next.host = detectPrivateIPv4(env) || '127.0.0.1';
  }
  if (updates.port !== undefined) next.port = Number(updates.port);
  if (updates.threads !== undefined) next.threads = Number(updates.threads);
  if (updates.cache !== undefined) next.cache = Boolean(updates.cache);
  if (!Number.isInteger(next.port)) next.port = MESH_DEFAULT_RPC_PORT;
  if (!Number.isInteger(next.threads)) next.threads = 4;
  // Validate the bind shape before persisting while sharing is requested.
  if (next.enabled !== false) {
    buildRpcServerArgs({
      rpcServer: 'rpc-server',
      host: String(next.host || '127.0.0.1'),
      port: next.port,
      threads: next.threads,
      cache: next.cache === true
    });
    normalizeRpcEndpoint(`${next.host}:${next.port}`);
  }
  mkdirSync(dataDir || meshDataDir(env), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(temp, 0o600); } catch { /* Windows ignores POSIX modes */ }
  renameSync(temp, path);
  return readMeshShareConfig(dataDir, env);
}

const _GGUF_SCALAR_SIZES = {
  0: 1, // uint8
  1: 1, // int8
  2: 2, // uint16
  3: 2, // int16
  4: 4, // uint32
  5: 4, // int32
  6: 4, // float32
  7: 1, // bool
  10: 8, // uint64
  11: 8, // int64
  12: 8 // float64
};

/** Read GGUF header metadata with bounded reads (no whole-model load). */
export function inspectGgufMetadata(filePath) {
  const result = {
    is_valid_gguf: false,
    file_size_bytes: 0,
    architecture: 'unknown',
    block_count: 0,
    context_length: 0,
    embedding_length: 0,
    error: ''
  };
  let fd = null;
  try {
    const info = statSync(filePath);
    result.file_size_bytes = info.size;
    fd = openSync(filePath, 'r');
    let position = 0;
    const readBytes = count => {
      const buffer = Buffer.alloc(count);
      const read = readSync(fd, buffer, 0, count, position);
      if (read !== count) throw new Error('Unexpected end of GGUF metadata');
      position += count;
      return buffer;
    };
    const readU32 = () => readBytes(4).readUInt32LE(0);
    const readI32 = () => readBytes(4).readInt32LE(0);
    const readU64 = () => Number(readBytes(8).readBigUInt64LE(0));
    const readString = () => {
      const length = readU64();
      if (!Number.isFinite(length) || length < 0 || length > 64 * 1024 * 1024) {
        throw new Error('Invalid GGUF string length');
      }
      return readBytes(length).toString('utf8');
    };
    const readScalar = type => {
      if (type === 0) return readBytes(1).readUInt8(0);
      if (type === 1) return readBytes(1).readInt8(0);
      if (type === 2) return readBytes(2).readUInt16LE(0);
      if (type === 3) return readBytes(2).readInt16LE(0);
      if (type === 4) return readBytes(4).readUInt32LE(0);
      if (type === 5) return readI32();
      if (type === 6) return readBytes(4).readFloatLE(0);
      if (type === 7) return readBytes(1).readUInt8(0) !== 0;
      if (type === 10) return readU64();
      if (type === 11) return Number(readBytes(8).readBigInt64LE(0));
      if (type === 12) return readBytes(8).readDoubleLE(0);
      throw new Error(`Unsupported GGUF value type ${type}`);
    };
    const skipValue = type => {
      if (type === 8) {
        const length = readU64();
        if (!Number.isFinite(length) || length < 0 || position + length > info.size) {
          throw new Error('Invalid GGUF string length');
        }
        position += length;
        return;
      }
      if (type === 9) {
        const subType = readU32();
        const length = readU64();
        if (!Number.isFinite(length) || length < 0) throw new Error('Invalid GGUF array length');
        if (subType === 8) {
          for (let index = 0; index < length; index += 1) skipValue(8);
          return;
        }
        const itemSize = _GGUF_SCALAR_SIZES[subType];
        if (!itemSize) throw new Error(`Unsupported GGUF array type ${subType}`);
        position += length * itemSize;
        if (position > info.size) throw new Error('GGUF array exceeds file');
        return;
      }
      const size = _GGUF_SCALAR_SIZES[type];
      if (!size) throw new Error(`Unsupported GGUF value type ${type}`);
      position += size;
      if (position > info.size) throw new Error('GGUF value exceeds file');
    };

    const magic = readBytes(4).toString('ascii');
    if (magic !== 'GGUF') return result;
    result.is_valid_gguf = true;
    const version = readU32();
    result.version = version;
    const tensorCount = readU64();
    const kvCount = readU64();
    result.tensor_count = tensorCount;
    result.kv_count = kvCount;
    if (kvCount > 200000) throw new Error('GGUF metadata key count is unreasonable');
    for (let index = 0; index < kvCount; index += 1) {
      const key = readString();
      const valueType = readU32();
      const isTarget =
        key === 'general.architecture' ||
        key.endsWith('.block_count') ||
        key.endsWith('.context_length') ||
        key.endsWith('.embedding_length');
      if (isTarget && valueType !== 9 && valueType !== 8) {
        const value = readScalar(valueType);
        if (key === 'general.architecture') result.architecture = String(value);
        else if (key.endsWith('.block_count')) result.block_count = Number(value) || 0;
        else if (key.endsWith('.context_length')) result.context_length = Number(value) || 0;
        else if (key.endsWith('.embedding_length')) result.embedding_length = Number(value) || 0;
      } else if (key === 'general.architecture' && valueType === 8) {
        result.architecture = readString();
      } else {
        skipValue(valueType);
      }
    }
    return result;
  } catch (caught) {
    result.error = caught instanceof Error ? caught.message : String(caught);
    return result;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function listMeshBinaries(env = process.env) {
  const status = meshRuntimeStatus(env);
  return {
    llamaServer: status.llamaServer,
    rpcServer: status.rpcServer,
    available: status.available
  };
}

// Exported only for tests/diagnostics; runtime status does not scan arbitrary directories.
export function meshDataDir(env = process.env) {
  const home = env.HOME || env.USERPROFILE || homedir();
  if (process.platform === 'win32') {
    return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'RACoN');
  }
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'RACoN');
  }
  return join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'RACoN');
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function redactArgs(args) {
  const out = [];
  for (let index = 0; index < args.length; index += 1) {
    out.push(args[index]);
    if (args[index] === '--api-key' && index + 1 < args.length) {
      out.push('***');
      index += 1;
    }
  }
  return out;
}

function openLog(logPath) {
  if (!logPath) return { stream: 'ignore', close: () => {} };
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    const fd = openSync(logPath, 'a');
    return {
      stream: fd,
      close: () => {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    };
  } catch {
    return { stream: 'ignore', close: () => {} };
  }
}

function waitForExit(child, timeoutMs) {
  return new Promise(resolve => {
    if (!child || child.exitCode !== null || child.signalCode) {
      resolve(true);
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(false);
      }
    }, Math.max(1, timeoutMs));
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    child.once('exit', done);
    child.once('close', done);
  });
}

async function stopChild(child, timeoutMs = 3000) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  try { child.kill('SIGTERM'); } catch { /* ignore */ }
  const stopped = await waitForExit(child, timeoutMs);
  if (!stopped) {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    await waitForExit(child, 1000);
  }
}

function defaultCheckPortOnce(host, port, timeoutMs = 300) {
  return new Promise(resolve => {
    const socket = connect({ host, port });
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function defaultWaitForPort(host, port, timeoutMs = 5000, pollMs = 100) {
  const deadline = Date.now() + Math.max(1, timeoutMs);
  while (Date.now() < deadline) {
    if (await defaultCheckPortOnce(host, port)) return true;
    await delay(Math.max(1, pollMs));
  }
  return false;
}

async function defaultHealthCheck(host, port, timeoutMs = 1200) {
  const hostPart = host.includes(':') ? `[${host}]` : host;
  try {
    const response = await fetch(`http://${hostPart}:${port}/health`, {
      signal: AbortSignal.timeout(timeoutMs)
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Supervises one llama.cpp `rpc-server` worker rank.
 * Start waits for the private port, and an early process exit fails fast.
 */
export function createRpcServerSupervisor(options = {}) {
  const spawnImpl = options.spawnImpl || spawn;
  const waitForPortImpl = options.waitForPortImpl || defaultWaitForPort;
  let child = null;
  let log = null;
  let state = 'stopped';
  let lastError = '';
  let exitCode = null;
  let startedAt = null;
  let currentArgs = [];

  function status() {
    return {
      state,
      running: Boolean(child && child.exitCode === null && state === 'running'),
      pid: child?.pid || null,
      host: options.host || '127.0.0.1',
      port: Number(options.port ?? MESH_DEFAULT_RPC_PORT),
      args: redactArgs(currentArgs),
      logPath: options.logPath || '',
      exitCode,
      lastError
    };
  }

  async function start(startOptions = {}) {
    if (child && child.exitCode === null && state === 'running') return status();
    const host = String(options.host || '127.0.0.1').trim();
    const port = Number(options.port ?? MESH_DEFAULT_RPC_PORT);
    currentArgs = buildRpcServerArgs({
      rpcServer: options.rpcServer,
      host,
      port,
      threads: options.threads ?? 4,
      cache: options.cache === true
    });
    log = openLog(options.logPath);
    lastError = '';
    exitCode = null;
    state = 'starting';
    startedAt = Date.now();
    const childEnv = { ...process.env, ...(options.env || {}) };
    const rpcBinDir = dirname(currentArgs[0]);
    if (process.platform === 'linux' || process.platform === 'android') {
      childEnv.LD_LIBRARY_PATH = [rpcBinDir, childEnv.LD_LIBRARY_PATH].filter(Boolean).join(':');
    } else if (process.platform === 'darwin') {
      childEnv.DYLD_LIBRARY_PATH = [rpcBinDir, childEnv.DYLD_LIBRARY_PATH].filter(Boolean).join(':');
    }
    let spawned;
    try {
      spawned = spawnImpl(currentArgs[0], currentArgs.slice(1), {
        stdio: ['ignore', log.stream, log.stream],
        env: childEnv,
        windowsHide: true
      });
    } catch (error) {
      log?.close();
      log = null;
      state = 'failed';
      lastError = `Failed to spawn rpc-server: ${error instanceof Error ? error.message : String(error)}`;
      throw new Error(lastError);
    }
    child = spawned;
    let exitedEarly = null;
    let resolveEarlyExit;
    const earlyExit = new Promise(resolve => { resolveEarlyExit = resolve; });
    const onExit = (code, signal) => {
      if (state === 'starting' || state === 'running') {
        exitedEarly = { code, signal };
        resolveEarlyExit(false);
      }
      exitCode = code;
      if (state !== 'stopping') state = code === 0 ? 'stopped' : 'failed';
      if (state === 'failed' && !lastError) {
        lastError = `rpc-server exited with code ${code}${signal ? ` (${signal})` : ''}`;
      }
    };
    child.once('exit', onExit);

    const timeoutMs = Number(startOptions.timeoutMs ?? 5000);
    let portOpen = false;
    try {
      // Race the port wait against early process exit; close the race when port opens.
      portOpen = await Promise.race([waitForPortImpl(host, port, timeoutMs), earlyExit]);
      if (exitedEarly) {
        state = 'failed';
        lastError = `rpc-server exited early with code ${exitedEarly.code}${exitedEarly.signal ? ` (${exitedEarly.signal})` : ''}`;
        throw new Error(lastError);
      }
      if (!portOpen || !child || child.exitCode !== null) {
        state = 'failed';
        lastError = `rpc-server did not listen on ${host}:${port} within ${timeoutMs} ms`;
        await stopChild(child, 1500);
        throw new Error(lastError);
      }
      state = 'running';
      return status();
    } catch (error) {
      if (!lastError) lastError = error instanceof Error ? error.message : String(error);
      await stopChild(child, 1000).catch(() => {});
      state = 'failed';
      log?.close();
      log = null;
      throw error;
    }
  }

  async function stop(stopOptions = {}) {
    state = 'stopping';
    await stopChild(child, Number(stopOptions.timeoutMs ?? 3000));
    state = 'stopped';
    log?.close();
    log = null;
    return status();
  }

  return { start, stop, status, startedAt: () => startedAt };
}

/**
 * Supervises the loopback-bound `llama-server` mesh head.
 * The API key is redacted from status output; health is polled locally only.
 */
export function createMeshHeadSupervisor(options = {}) {
  const spawnImpl = options.spawnImpl || spawn;
  const healthCheckImpl = options.healthCheckImpl || defaultHealthCheck;
  let child = null;
  let log = null;
  let state = 'stopped';
  let lastError = '';
  let exitCode = null;
  let currentArgs = [];
  let built = null;

  function status() {
    return {
      state,
      running: Boolean(child && child.exitCode === null && state === 'ready'),
      pid: child?.pid || null,
      host: built?.host || String(options.host || '127.0.0.1'),
      port: built?.port || Number(options.port ?? MESH_DEFAULT_HEAD_PORT),
      args: redactArgs(currentArgs),
      logPath: options.logPath || '',
      exitCode,
      lastError
    };
  }

  async function start(startOptions = {}) {
    if (child && child.exitCode === null && state === 'ready') return status();
    const port = Number(options.port ?? MESH_DEFAULT_HEAD_PORT);
    const host = String(options.host || '127.0.0.1').trim();
    const rpcEndpoints = Array.isArray(options.rpcEndpoints) ? options.rpcEndpoints : [];
    const workerRatios = Array.isArray(options.workerRatios) ? options.workerRatios : [];
    currentArgs = buildMeshHeadArgs({
      llamaServer: options.llamaServer,
      modelPath: options.modelPath,
      alias: options.alias,
      host,
      port,
      contextSize: options.contextSize,
      threads: options.threads,
      apiKey: options.apiKey,
      rpcEndpoints,
      workerRatios,
      workerLayers: options.workerLayers ?? 0,
      headGpuLayers: options.headGpuLayers ?? 0,
      kvCacheType: options.kvCacheType,
      flashAttention: options.flashAttention === true
    });
    built = { host, port };
    log = openLog(options.logPath);
    lastError = '';
    exitCode = null;
    state = 'starting';
    const childEnv = { ...process.env, ...(options.env || {}) };
    let spawned;
    try {
      spawned = spawnImpl(currentArgs[0], currentArgs.slice(1), {
        stdio: ['ignore', log.stream, log.stream],
        env: childEnv,
        windowsHide: true
      });
    } catch (error) {
      log?.close();
      log = null;
      state = 'failed';
      lastError = `Failed to spawn llama-server: ${error instanceof Error ? error.message : String(error)}`;
      throw new Error(lastError);
    }
    child = spawned;
    let exitedEarly = null;
    child.once('exit', (code, signal) => {
      exitCode = code;
      if (state === 'starting' || state === 'ready') {
        exitedEarly = { code, signal };
        state = code === 0 ? 'stopped' : 'failed';
        if (!lastError) {
          lastError = `llama-server exited with code ${code}${signal ? ` (${signal})` : ''}`;
        }
      }
    });

    const timeoutMs = Number(startOptions.timeoutMs ?? 300000);
    const pollMs = Math.max(10, Number(startOptions.pollMs ?? 500));
    const deadline = Date.now() + timeoutMs;
    try {
      while (Date.now() < deadline) {
        if (exitedEarly) {
          state = 'failed';
          lastError = `llama-server exited early with code ${exitedEarly.code}${exitedEarly.signal ? ` (${exitedEarly.signal})` : ''}`;
          throw new Error(lastError);
        }
        if (await healthCheckImpl(host, port)) {
          if (exitedEarly || !child || child.exitCode !== null) {
            throw new Error(lastError || 'llama-server exited before becoming ready');
          }
          state = 'ready';
          return status();
        }
        await delay(pollMs);
      }
      state = 'failed';
      lastError = `llama-server did not become healthy on ${host}:${port} within ${timeoutMs} ms`;
      await stopChild(child, 1500);
      throw new Error(lastError);
    } catch (error) {
      if (state === 'starting') state = 'failed';
      if (!lastError) lastError = error instanceof Error ? error.message : String(error);
      await stopChild(child, 1000).catch(() => {});
      log?.close();
      log = null;
      throw error;
    }
  }

  async function stop(stopOptions = {}) {
    state = 'stopping';
    await stopChild(child, Number(stopOptions.timeoutMs ?? 3000));
    state = 'stopped';
    log?.close();
    log = null;
    return status();
  }

  return { start, stop, status };
}

export { readdirSync };
