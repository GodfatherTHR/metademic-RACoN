import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildMeshHeadArgs,
  buildRpcServerArgs,
  createMeshHeadSupervisor,
  createRpcServerSupervisor,
  findMeshRuntimePair,
  findRpcServer,
  inspectGgufMetadata,
  isLoopbackHost,
  isPrivateOrLoopbackHost,
  meshCapability,
  meshRuntimeStatus,
  normalizeRpcEndpoint,
  probeRpcEndpoint,
  readMeshShareConfig,
  saveMeshShareConfig
} from './mesh.mjs';

async function tempEnv(t) {
  const dir = await mkdtemp(join(tmpdir(), 'racon-mesh-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const sub of ['home', 'data', 'local', 'xdg']) {
    mkdirSync(join(dir, sub), { recursive: true });
  }
  const env = {
    ...process.env,
    RACON_DATA_DIR: join(dir, 'data'),
    HOME: join(dir, 'home'),
    USERPROFILE: join(dir, 'home'),
    LOCALAPPDATA: join(dir, 'local'),
    XDG_DATA_HOME: join(dir, 'xdg'),
    PATH: '',
    RACON_LLAMA_SERVER: '',
    RACON_RPC_SERVER: '',
    RACON_LLAMA_DIR: '',
    RACON_MESH_ENABLED: '',
    RACON_MESH_RPC_ENDPOINT: '',
    RACON_OVERLAY_INTERFACE: ''
  };
  return { dir, env };
}

function fakeBinary(path, content = '#!/bin/sh\nexit 0\n') {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, 0o755);
  return path;
}

class FakeChild extends EventEmitter {
  constructor(pid = 4321) {
    super();
    this.pid = pid;
    this.exitCode = null;
    this.signalCode = null;
    this.kills = [];
  }

  kill(signal) {
    this.kills.push(signal);
    this.signalCode = signal;
    this.exitCode = signal === 'SIGKILL' ? 137 : 0;
    queueMicrotask(() => this.emit('exit', this.exitCode, signal));
    return true;
  }
}

function fakeSpawnFactory({ exitDelay = null, exitCode = 1 } = {}) {
  const calls = [];
  let child = null;
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    child = new FakeChild(calls.length + 100);
    if (exitDelay !== null) {
      setTimeout(() => {
        child.exitCode = exitCode;
        child.emit('exit', exitCode, null);
      }, exitDelay);
    }
    return child;
  };
  return { spawnImpl, calls, child: () => child };
}

test('findRpcServer finds sibling ggml-rpc-server next to llama-server and reports mesh status', async t => {
  const { dir, env } = await tempEnv(t);
  const binDir = join(dir, 'llama');
  const llama = fakeBinary(join(binDir, 'llama-server'));
  assert.equal(findRpcServer({ ...env, RACON_LLAMA_SERVER: llama }), null);
  const rpc = fakeBinary(join(binDir, 'ggml-rpc-server'));

  assert.equal(findRpcServer({ ...env, RACON_LLAMA_SERVER: llama }), rpc);
  const disabled = meshRuntimeStatus({ ...env, RACON_LLAMA_SERVER: llama });
  assert.equal(disabled.available, true);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.llamaServer, llama);
  assert.equal(disabled.rpcServer, rpc);
  const enabled = meshRuntimeStatus({ ...env, RACON_LLAMA_SERVER: llama, RACON_MESH_ENABLED: '1' });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.available, true);
});

test('meshRuntimeStatus reports missing RPC binary clearly', async t => {
  const { dir, env } = await tempEnv(t);
  const llama = fakeBinary(join(dir, 'llama', 'llama-server'));
  const status = meshRuntimeStatus({ ...env, RACON_LLAMA_SERVER: llama });
  assert.equal(status.available, false);
  assert.match(status.reason, /rpc-server/);
});

test('mesh uses the managed RPC-capable pair when external llama-server lacks RPC', async t => {
  const { dir, env } = await tempEnv(t);
  const llamaName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const rpcName = process.platform === 'win32' ? 'ggml-rpc-server.exe' : 'ggml-rpc-server';
  const external = fakeBinary(join(dir, 'llama', 'build', 'bin', llamaName));
  const managedDir = join(env.RACON_DATA_DIR, 'tools', 'llama.cpp', 'b13723', `${process.platform}-${process.arch}`);
  const managedLlama = fakeBinary(join(managedDir, llamaName));
  const managedRpc = fakeBinary(join(managedDir, rpcName));
  writeFileSync(join(managedDir, 'racon-runtime.json'), JSON.stringify({ tag: 'b13723' }));

  const runtimeEnv = { ...env, RACON_LLAMA_SERVER: external };
  assert.equal(findRpcServer(runtimeEnv), managedRpc);
  const pair = findMeshRuntimePair(runtimeEnv);
  assert.equal(pair.llamaServer, managedLlama);
  assert.equal(pair.rpcServer, managedRpc);
  assert.equal(pair.managed, true);

  const status = meshRuntimeStatus(runtimeEnv);
  assert.equal(status.available, true);
  assert.equal(status.managed, true);
  assert.equal(status.llamaServer, managedLlama);
  assert.equal(status.rpcServer, managedRpc);
  assert.equal(status.tag, 'b13723');
  assert.equal(status.reason, '');
});

test('mesh runtime discovery supports Termux prefix binaries', async t => {
  const { dir, env } = await tempEnv(t);
  if (process.platform === 'win32') return;
  const prefix = join(dir, 'termux-prefix');
  const binDir = join(prefix, 'bin');
  const llama = fakeBinary(join(binDir, 'llama-server'));
  const rpc = fakeBinary(join(binDir, 'ggml-rpc-server'));
  const termuxEnv = {
    ...env,
    TERMUX_VERSION: '0.118.1',
    PREFIX: prefix
  };
  assert.equal(findRpcServer(termuxEnv), rpc);
  const pair = findMeshRuntimePair(termuxEnv);
  assert.equal(pair.llamaServer, llama);
  assert.equal(pair.rpcServer, rpc);
});

test('probeRpcEndpoint resolves reachable loopback servers and rejects closed ports', async t => {
  const { createServer } = await import('node:net');
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  assert.equal(await probeRpcEndpoint(`127.0.0.1:${port}`, 1000), `127.0.0.1:${port}`);
  const closedServer = createServer();
  await new Promise(resolve => closedServer.listen(0, '127.0.0.1', resolve));
  const closedPort = closedServer.address().port;
  await new Promise(resolve => closedServer.close(resolve));
  await assert.rejects(probeRpcEndpoint(`127.0.0.1:${closedPort}`, 500), /Could not connect/);
});

test('private/loopback host validation rejects public addresses and wildcards', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
  assert.equal(isPrivateOrLoopbackHost('192.168.1.5'), true);
  assert.equal(isPrivateOrLoopbackHost('10.0.0.8'), true);
  assert.equal(isPrivateOrLoopbackHost('172.20.1.4'), true);
  assert.equal(isPrivateOrLoopbackHost('100.64.1.2'), true);
  assert.equal(isPrivateOrLoopbackHost('8.8.8.8'), false);
  assert.equal(isPrivateOrLoopbackHost('0.0.0.0'), false);
  assert.equal(isPrivateOrLoopbackHost('example.com'), false);
  assert.deepEqual(normalizeRpcEndpoint('100.64.0.2:50052'), '100.64.0.2:50052');
  assert.equal(normalizeRpcEndpoint('[::1]:50052'), '[::1]:50052');
  assert.throws(() => normalizeRpcEndpoint('8.8.8.8:50052'), /not a private/);
  assert.throws(() => normalizeRpcEndpoint('0.0.0.0:50052'), /not a private/);
  assert.throws(() => normalizeRpcEndpoint('192.168.1.5:99999'), /port/);
  assert.throws(() => normalizeRpcEndpoint('nonsense'), /Invalid/);
});

test('buildRpcServerArgs validates addresses, ports and cache flag', () => {
  assert.deepEqual(
    buildRpcServerArgs({ rpcServer: '/bin/rpc-server', host: '100.64.0.2', port: 50052, threads: 8 }),
    ['/bin/rpc-server', '-H', '100.64.0.2', '-p', '50052', '-t', '8']
  );
  assert.deepEqual(
    buildRpcServerArgs({ rpcServer: '/bin/rpc-server', host: '127.0.0.1', port: 50053, threads: 2, cache: true }),
    ['/bin/rpc-server', '-H', '127.0.0.1', '-p', '50053', '-t', '2', '-c']
  );
  assert.throws(() => buildRpcServerArgs({ rpcServer: 'rpc-server', host: '0.0.0.0', port: 50052 }), /private/);
  assert.throws(() => buildRpcServerArgs({ rpcServer: 'rpc-server', host: '8.8.8.8', port: 50052 }), /private/);
  assert.throws(() => buildRpcServerArgs({ rpcServer: 'rpc-server', port: 0 }), /port/);
  assert.throws(() => buildRpcServerArgs({ rpcServer: 'rpc-server', threads: 1000 }), /threads/);
});

test('buildMeshHeadArgs builds llama-server RPC layer-split command', () => {
  const args = buildMeshHeadArgs({
    llamaServer: '/bin/llama-server',
    modelPath: '/models/Qwen3.5-32B-Q4_K_M.gguf',
    alias: 'racon-mesh',
    port: 18080,
    contextSize: 32768,
    threads: 12,
    apiKey: 'internal-secret',
    rpcEndpoints: ['100.64.0.2:50052', '100.64.0.3:50052'],
    workerRatios: [0.4, 0.6],
    workerLayers: 48,
    headGpuLayers: 0,
    kvCacheType: 'q8_0',
    flashAttention: true
  });
  assert.equal(args[args.indexOf('--host') + 1], '127.0.0.1');
  assert.equal(args[args.indexOf('--rpc') + 1], '100.64.0.2:50052,100.64.0.3:50052');
  assert.equal(args[args.indexOf('-sm') + 1], 'layer');
  assert.equal(args[args.indexOf('-dev') + 1], 'RPC0,RPC1');
  assert.equal(args[args.indexOf('-ts') + 1], '0.4,0.6');
  assert.equal(args[args.indexOf('-ngl') + 1], '48');
  assert.deepEqual(args.slice(args.indexOf('-ctk'), args.indexOf('-ctk') + 4), ['-ctk', 'q8_0', '-ctv', 'q8_0']);
  assert.ok(args.includes('-fa'));
  assert.ok(args.includes('--no-webui'));
  assert.ok(args.includes('--jinja'));
});

test('buildMeshHeadArgs validates loopback, ratios, endpoints and API key', () => {
  const base = {
    llamaServer: '/bin/llama-server',
    modelPath: '/models/m.gguf',
    apiKey: 'secret'
  };
  assert.throws(() => buildMeshHeadArgs({ ...base, host: '0.0.0.0' }), /loopback/);
  assert.throws(() => buildMeshHeadArgs({ ...base, host: '192.168.1.5' }), /loopback/);
  assert.throws(() => buildMeshHeadArgs({ ...base, apiKey: '' }), /API key/);
  assert.throws(
    () => buildMeshHeadArgs({ ...base, rpcEndpoints: ['100.64.0.2:50052'], workerRatios: [1.0], workerLayers: 0 }),
    /workerLayers/
  );
  assert.throws(
    () => buildMeshHeadArgs({ ...base, rpcEndpoints: ['100.64.0.2:50052'], workerRatios: [0.4], workerLayers: 10 }),
    /sum to/
  );
  assert.throws(
    () => buildMeshHeadArgs({ ...base, rpcEndpoints: ['8.8.8.8:50052'], workerRatios: [1.0], workerLayers: 10 }),
    /not a private/
  );
  assert.throws(
    () => buildMeshHeadArgs({ ...base, rpcEndpoints: ['100.64.0.2:50052'], workerRatios: [], workerLayers: 10 }),
    /one ratio/
  );
  const headOnly = buildMeshHeadArgs({ ...base, headGpuLayers: 20 });
  assert.equal(headOnly[headOnly.indexOf('-ngl') + 1], '20');
  assert.equal(headOnly.includes('--rpc'), false);
});

test('createRpcServerSupervisor starts, verifies port, and stops rpc-server', async t => {
  const { dir } = await tempEnv(t);
  const fake = fakeSpawnFactory();
  const supervisor = createRpcServerSupervisor({
    rpcServer: '/bin/ggml-rpc-server',
    host: '100.64.0.2',
    port: 50052,
    threads: 6,
    cache: false,
    logPath: join(dir, 'logs', 'rpc.log'),
    spawnImpl: fake.spawnImpl,
    waitForPortImpl: async (host, port) => {
      assert.equal(host, '100.64.0.2');
      assert.equal(port, 50052);
      return true;
    }
  });
  const status = await supervisor.start();
  assert.equal(status.state, 'running');
  assert.equal(status.pid, 101);
  assert.deepEqual(fake.calls[0].args, ['-H', '100.64.0.2', '-p', '50052', '-t', '6']);
  assert.equal(fake.calls[0].options.windowsHide, true);
  const stopped = await supervisor.stop();
  assert.equal(stopped.state, 'stopped');
  assert.deepEqual(fake.child().kills, ['SIGTERM']);
});

test('createRpcServerSupervisor fails fast when rpc-server exits early', async () => {
  const fake = fakeSpawnFactory({ exitDelay: 10, exitCode: 17 });
  const supervisor = createRpcServerSupervisor({
    rpcServer: '/bin/rpc-server',
    host: '127.0.0.1',
    port: 50052,
    spawnImpl: fake.spawnImpl,
    waitForPortImpl: async () => {
      await new Promise(resolve => setTimeout(resolve, 500));
      return true;
    }
  });
  await assert.rejects(() => supervisor.start({ timeoutMs: 1000 }), /exited early with code 17/);
  assert.equal(supervisor.status().state, 'failed');
  assert.match(supervisor.status().lastError, /code 17/);
});

test('createRpcServerSupervisor times out and kills a non-listening process', async () => {
  const fake = fakeSpawnFactory();
  const supervisor = createRpcServerSupervisor({
    rpcServer: '/bin/rpc-server',
    host: '127.0.0.1',
    port: 50052,
    spawnImpl: fake.spawnImpl,
    waitForPortImpl: async () => false
  });
  await assert.rejects(() => supervisor.start({ timeoutMs: 20 }), /did not listen/);
  assert.equal(supervisor.status().state, 'failed');
  assert.ok(fake.child().kills.includes('SIGTERM'));
});

test('createMeshHeadSupervisor waits for loopback health and redacts API key', async () => {
  const fake = fakeSpawnFactory();
  let healthChecks = 0;
  const supervisor = createMeshHeadSupervisor({
    llamaServer: '/bin/llama-server',
    modelPath: '/models/m.gguf',
    alias: 'racon-mesh',
    host: '127.0.0.1',
    port: 18080,
    contextSize: 4096,
    threads: 8,
    apiKey: 'super-secret-key',
    rpcEndpoints: ['100.64.0.2:50052'],
    workerRatios: [1.0],
    workerLayers: 16,
    spawnImpl: fake.spawnImpl,
    healthCheckImpl: async (host, port) => {
      healthChecks += 1;
      assert.equal(host, '127.0.0.1');
      assert.equal(port, 18080);
      return healthChecks >= 2;
    }
  });
  const status = await supervisor.start({ timeoutMs: 2000, pollMs: 10 });
  assert.equal(status.state, 'ready');
  assert.equal(healthChecks, 2);
  assert.ok(fake.calls[0].args.includes('--rpc'));
  assert.ok(fake.calls[0].args.includes('super-secret-key'));
  assert.equal(status.args.includes('super-secret-key'), false);
  assert.ok(status.args.includes('***'));
  const stopped = await supervisor.stop();
  assert.equal(stopped.state, 'stopped');
  assert.deepEqual(fake.child().kills, ['SIGTERM']);
});

test('createMeshHeadSupervisor rejects non-loopback host and fails on health timeout', async () => {
  const fake = fakeSpawnFactory();
  const exposed = createMeshHeadSupervisor({
    llamaServer: '/bin/llama-server',
    modelPath: '/models/m.gguf',
    host: '0.0.0.0',
    apiKey: 'secret',
    spawnImpl: fake.spawnImpl,
    healthCheckImpl: async () => true
  });
  await assert.rejects(() => exposed.start(), /loopback/);
  assert.equal(fake.calls.length, 0);

  const unhealthy = createMeshHeadSupervisor({
    llamaServer: '/bin/llama-server',
    modelPath: '/models/m.gguf',
    host: '127.0.0.1',
    port: 18080,
    apiKey: 'secret',
    spawnImpl: fake.spawnImpl,
    healthCheckImpl: async () => false
  });
  await assert.rejects(() => unhealthy.start({ timeoutMs: 25, pollMs: 10 }), /did not become healthy/);
  assert.equal(unhealthy.status().state, 'failed');
  assert.equal(unhealthy.status().args.includes('secret'), false);
});

test('mesh share config persists validated private endpoint settings', async t => {
  const { dir, env } = await tempEnv(t);
  const dataDir = join(dir, 'data');
  const defaults = readMeshShareConfig(dataDir, env);
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.port, 50052);

  const enabled = saveMeshShareConfig(
    dataDir,
    { enabled: true, host: '100.64.0.2', port: 50061, threads: 6, cache: true },
    env
  );
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.host, '100.64.0.2');
  assert.equal(enabled.port, 50061);
  assert.equal(enabled.endpoint, '100.64.0.2:50061');
  assert.equal(enabled.threads, 6);
  assert.equal(enabled.cache, true);
  assert.equal(readMeshShareConfig(dataDir, env).endpoint, '100.64.0.2:50061');

  assert.throws(
    () => saveMeshShareConfig(dataDir, { enabled: true, host: '8.8.8.8', port: 50052 }, env),
    /private/
  );
  assert.throws(
    () => saveMeshShareConfig(dataDir, { enabled: true, host: '0.0.0.0', port: 50052 }, env),
    /private|Invalid/
  );
  const disabled = saveMeshShareConfig(dataDir, { enabled: false }, env);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.port, 50061);
});

test('inspectGgufMetadata reads real GGUF header fields without loading the model', async t => {
  const { dir } = await tempEnv(t);
  const file = join(dir, 'tiny.gguf');
  const u32 = value => {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32LE(value, 0);
    return buffer;
  };
  const u64 = value => {
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64LE(BigInt(value), 0);
    return buffer;
  };
  const str = value => {
    const data = Buffer.from(value, 'utf8');
    return Buffer.concat([u64(data.length), data]);
  };
  const kvString = (key, value) => Buffer.concat([str(key), u32(8), str(value)]);
  const kvU32 = (key, value) => Buffer.concat([str(key), u32(4), u32(value)]);
  const buffer = Buffer.concat([
    Buffer.from('GGUF', 'ascii'),
    u32(3),
    u64(0),
    u64(4),
    kvString('general.architecture', 'llama'),
    kvU32('llama.block_count', 32),
    kvU32('llama.context_length', 8192),
    kvU32('llama.embedding_length', 960),
    Buffer.from('unused trailing tensor data')
  ]);
  writeFileSync(file, buffer);
  const metadata = inspectGgufMetadata(file);
  assert.equal(metadata.is_valid_gguf, true);
  assert.equal(metadata.architecture, 'llama');
  assert.equal(metadata.block_count, 32);
  assert.equal(metadata.context_length, 8192);
  assert.equal(metadata.embedding_length, 960);
  assert.equal(metadata.file_size_bytes, buffer.length);
  assert.equal(metadata.error, '');

  writeFileSync(file, Buffer.from('not a gguf file'));
  const invalid = inspectGgufMetadata(file);
  assert.equal(invalid.is_valid_gguf, false);
});

test('meshCapability accepts live worker runtime endpoint without env flags', async t => {
  const { dir, env } = await tempEnv(t);
  const binDir = join(dir, 'llama');
  fakeBinary(join(binDir, 'llama-server'));
  fakeBinary(join(binDir, 'ggml-rpc-server'));
  const withLlama = { ...env, RACON_LLAMA_SERVER: join(binDir, 'llama-server') };
  const capability = meshCapability(withLlama, {
    enabled: true,
    available: true,
    rpcEndpoint: '100.64.0.2:50061',
    error: ''
  });
  assert.equal(capability.available, true);
  assert.equal(capability.rpcEndpoint, '100.64.0.2:50061');
  // Worker state.mesh uses `endpoint` rather than `rpcEndpoint`.
  const workerStateCapability = meshCapability(withLlama, {
    enabled: true,
    available: true,
    endpoint: '100.64.0.3:50062',
    error: ''
  });
  assert.equal(workerStateCapability.available, true);
  assert.equal(workerStateCapability.rpcEndpoint, '100.64.0.3:50062');
});

test('meshCapability is opt-in and validates advertised RPC endpoint', async t => {
  const { dir, env } = await tempEnv(t);
  const binDir = join(dir, 'llama');
  const llama = fakeBinary(join(binDir, 'llama-server'));
  fakeBinary(join(binDir, 'ggml-rpc-server'));
  const withLlama = { ...env, RACON_LLAMA_SERVER: llama };
  assert.equal(meshCapability(withLlama), null);
  const missingEndpoint = meshCapability({ ...withLlama, RACON_MESH_ENABLED: '1' });
  assert.equal(missingEndpoint.available, false);
  assert.match(missingEndpoint.reason, /RACON_MESH_RPC_ENDPOINT/);
  const badEndpoint = meshCapability({
    ...withLlama,
    RACON_MESH_ENABLED: '1',
    RACON_MESH_RPC_ENDPOINT: '8.8.8.8:50052'
  });
  assert.equal(badEndpoint.available, false);
  assert.match(badEndpoint.reason, /not a private/);
  const good = meshCapability({
    ...withLlama,
    RACON_MESH_ENABLED: '1',
    RACON_MESH_RPC_ENDPOINT: '100.64.0.2:50052'
  });
  assert.equal(good.available, true);
  assert.equal(good.rpcEndpoint, '100.64.0.2:50052');
  assert.equal(good.version, 'llama.cpp');
});
