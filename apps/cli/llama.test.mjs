import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ensureLlamaRuntime,
  findLlamaServer,
  llamaAssetSpec,
  llamaPlatformKey,
  llamaRuntimeStatus,
  managedLlamaServerPath
} from './llama.mjs';

async function tempEnv(t) {
  const dir = await mkdtemp(join(tmpdir(), 'racon-llama-test-'));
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
    RACON_LLAMA_RELEASE_BASE: ''
  };
  return { dir, env };
}


async function createFakeArchive(dir) {
  const sourceRoot = join(dir, 'archive-source');
  const folder = join(sourceRoot, 'llama-b-test');
  mkdirSync(folder, { recursive: true });
  const binary = join(folder, 'llama-server');
  writeFileSync(binary, '#!/bin/sh\necho llama-server fake\n');
  chmodSync(binary, 0o755);
  writeFileSync(join(folder, 'libfake.so'), 'fake-lib');
  const archive = join(dir, 'llama-b-test.tar.gz');
  const result = spawnSync('tar', ['-czf', archive, '-C', sourceRoot, 'llama-b-test'], {
    encoding: 'utf8'
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return archive;
}

async function serveBuffer(t, body) {
  let requests = 0;
  const server = createServer((req, res) => {
    requests += 1;
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(body.length)
    });
    res.end(body);
  }).listen(0, '127.0.0.1');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  await once(server, 'listening');
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    requests: () => requests
  };
}

test('llamaAssetSpec covers x64 platforms and rejects unknown platforms', () => {
  assert.ok(llamaAssetSpec('linux', 'x64'));
  assert.ok(llamaAssetSpec('win32', 'x64'));
  assert.ok(llamaAssetSpec('darwin', 'arm64'));
  assert.equal(llamaAssetSpec('plan9', 'mips'), null);
});

test('findLlamaServer prefers explicit RACON_LLAMA_SERVER', async t => {
  const { dir, env } = await tempEnv(t);
  const binary = join(dir, 'custom-llama-server');
  writeFileSync(binary, 'x');
  const found = findLlamaServer({ ...env, RACON_LLAMA_SERVER: binary });
  assert.equal(found, binary);
});

test(
  'ensureLlamaRuntime downloads, verifies, extracts, and is found by findLlamaServer',
  { skip: process.platform === 'win32' ? 'POSIX tar fixture' : false },
  async t => {
    const { dir, env } = await tempEnv(t);
    assert.equal(findLlamaServer(env), null);
    assert.equal(managedLlamaServerPath(env), null);
    const archive = await createFakeArchive(dir);
    const body = await readFile(archive);
    const sha = createHash('sha256').update(body).digest('hex');
    const { base, requests } = await serveBuffer(t, body);
    const progress = [];
    const statuses = [];
    const spec = {
      tag: 'b-test',
      asset: 'llama-b-test.tar.gz',
      archive: 'tar.gz',
      sizeBytes: body.length,
      sha256: sha
    };
    const result = await ensureLlamaRuntime(env, {
      assetSpec: spec,
      releaseBaseUrl: base,
      onProgress: event => progress.push(event),
      onStatus: message => statuses.push(message)
    });
    const expectedPath = join(
      env.RACON_DATA_DIR,
      'tools',
      'llama.cpp',
      'b-test',
      llamaPlatformKey(),
      'llama-server'
    );
    assert.equal(result.ok, true);
    assert.equal(result.installed, true);
    assert.equal(result.managed, true);
    assert.equal(result.path, expectedPath);
    assert.equal(findLlamaServer(env), expectedPath);
    assert.equal(managedLlamaServerPath(env), expectedPath);
    const runtime = llamaRuntimeStatus(env);
    assert.equal(runtime.available, true);
    assert.equal(runtime.managed, true);
    assert.equal(runtime.tag, 'b-test');
    assert.ok(progress.some(event => event.percent === 100));
    assert.ok(statuses.some(message => /Downloading built-in llama\.cpp runtime/.test(message)));
    assert.equal(requests(), 1);

    const again = await ensureLlamaRuntime(env, { assetSpec: spec, releaseBaseUrl: base });
    assert.equal(again.installed, false);
    assert.equal(again.path, expectedPath);
    assert.equal(requests(), 1);
  }
);

test(
  'ensureLlamaRuntime rejects a checksum mismatch and leaves no runtime behind',
  { skip: process.platform === 'win32' ? 'POSIX tar fixture' : false },
  async t => {
    const { dir, env } = await tempEnv(t);
    const archive = await createFakeArchive(dir);
    const body = await readFile(archive);
    const { base } = await serveBuffer(t, body);
    await assert.rejects(
      ensureLlamaRuntime(env, {
        assetSpec: {
          tag: 'b-bad',
          asset: 'llama-b-bad.tar.gz',
          archive: 'tar.gz',
          sizeBytes: body.length,
          sha256: '0'.repeat(64)
        },
        releaseBaseUrl: base
      }),
      /SHA-256 mismatch/
    );
    assert.equal(findLlamaServer(env), null);
  }
);
