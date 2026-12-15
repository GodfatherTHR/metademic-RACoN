import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  downloadModelFile,
  filterServingModels,
  FALLBACK_CATALOG,
  pullCatalogModel,
  safeModelFilename,
  setServingModels,
  servingIdForEntry
} from './models.mjs';

const bin = fileURLToPath(new URL('./racon.mjs', import.meta.url));

async function tempEnv(t) {
  const dir = await mkdtemp(join(tmpdir(), 'racon-models-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    RACON_DATA_DIR: join(dir, 'data'),
    RACON_MODEL_DIR: join(dir, 'models'),
    HOME: join(dir, 'home'),
    USERPROFILE: join(dir, 'home')
  };
  return { dir, env };
}

async function serveBuffer(t, body) {
  const server = createServer((req, res) => {
    if (req.url === '/model.gguf') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(body.length)
      });
      res.end(body);
    } else if (req.url === '/ollama/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ models: [] }));
    } else {
      res.writeHead(404).end();
    }
  }).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

test('serving model selection is stored in worker-config.json and filters models', async t => {
  const { env } = await tempEnv(t);
  assert.deepEqual(filterServingModels(['ModelA', 'ModelB'], env), ['ModelA', 'ModelB']);
  setServingModels(['ModelA'], env);
  assert.deepEqual(filterServingModels(['ModelA', 'ModelB'], env), ['ModelA']);
  assert.deepEqual(filterServingModels(['modela.gguf', 'ModelB'], env), ['modela.gguf']);
  assert.deepEqual(filterServingModels(['ModelA', 'ModelB'], { ...env, RACON_WORKER_MODELS: 'ModelB' }), ['ModelB']);
  setServingModels([], env);
  assert.deepEqual(filterServingModels(['ModelA', 'ModelB'], env), ['ModelA', 'ModelB']);
});

test('safeModelFilename rejects path traversal', () => {
  assert.equal(safeModelFilename('model.gguf'), 'model.gguf');
  assert.throws(() => safeModelFilename('../evil.gguf'), /Invalid model filename/);
  assert.throws(() => safeModelFilename('a/b.gguf'), /Invalid model filename/);
  assert.throws(() => safeModelFilename(''), /Invalid model filename/);
});

test('downloadModelFile verifies sha256 and reports progress', async t => {
  const { dir } = await tempEnv(t);
  const body = Buffer.from('fake-model-weights-for-test');
  const sha = createHash('sha256').update(body).digest('hex');
  const base = await serveBuffer(t, body);
  const dest = join(dir, 'model.gguf');
  const progress = [];
  const result = await downloadModelFile(`${base}/model.gguf`, dest, {
    sha256: sha,
    sizeBytes: body.length,
    onProgress: event => progress.push(event)
  });
  assert.equal(result.skipped, false);
  assert.equal(result.sha256, sha);
  assert.deepEqual(await readFile(dest), body);
  assert.ok(progress.some(event => event.percent === 100));

  const skipped = await downloadModelFile(`${base}/model.gguf`, dest, { sha256: sha, sizeBytes: body.length });
  assert.equal(skipped.skipped, true);

  await assert.rejects(
    downloadModelFile(`${base}/model.gguf`, join(dir, 'bad.gguf'), {
      sha256: '0'.repeat(64),
      fetchImpl: fetch
    }),
    /SHA-256 mismatch/
  );
  assert.equal(existsSync(join(dir, 'bad.gguf')), false);
});

test('pullCatalogModel downloads, verifies, and selects the serving model', async t => {
  const { env } = await tempEnv(t);
  const body = Buffer.from('catalog-model-bytes');
  const sha = createHash('sha256').update(body).digest('hex');
  const base = await serveBuffer(t, body);
  const catalog = [{
    id: 'tiny-test-model',
    display_name: 'Tiny Test',
    size_bytes: body.length,
    files: [{
      filename: 'tiny-test-model.gguf',
      url: `${base}/model.gguf`,
      sha256: sha,
      size_bytes: body.length,
      role: 'model'
    }]
  }];
  const statuses = [];
  const result = await pullCatalogModel({
    catalog,
    modelId: 'tiny-test-model',
    env,
    onStatus: status => statuses.push(status)
  });
  assert.equal(result.modelId, 'tiny-test-model');
  assert.deepEqual(result.serving, ['tiny-test-model']);
  assert.equal(servingIdForEntry(catalog[0]), 'tiny-test-model');
  assert.equal((await readFile(join(env.RACON_MODEL_DIR, 'tiny-test-model.gguf'))).toString(), 'catalog-model-bytes');
  assert.deepEqual(filterServingModels(['tiny-test-model', 'other'], env), ['tiny-test-model']);
  assert.match(statuses.join(' '), /Downloading/);
  assert.ok(FALLBACK_CATALOG.some(entry => entry.id === 'SmolLM2-360M-Instruct-Q4_K_M'));
});

test('racon-cli login pastes a key, saves it, and uses it for chat', async t => {
  const { dir, env } = await tempEnv(t);
  const calls = [];
  const key = `rk_${'a'.repeat(32)}`;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, headers: req.headers, body: body && JSON.parse(body) });
    if (req.headers.authorization !== `Bearer ${key}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":{"message":"Unauthorized"}}');
      return;
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'racon' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\ndata: [DONE]\n\n');
      return;
    }
    res.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;

  const run = (args, input = '') => new Promise(resolve => {
    const child = spawn(process.execPath, [bin, ...args], { env, timeout: 8000 });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdin.end(input);
    child.on('close', status => resolve({ status, stdout, stderr }));
  });

  const login = await run(['login', '--url', url], `${key}\n`);
  assert.equal(login.status, 0, login.stderr);
  assert.match(login.stdout, /Saved API key/);
  assert.match(login.stdout, /bound to device/);
  const saved = JSON.parse(await readFile(join(dir, 'data', 'cli-auth.json'), 'utf8'));
  assert.equal(saved.api_key, key);

  const ask = await run(['ask', '--url', url, 'hello']);
  assert.equal(ask.status, 0, ask.stderr);
  assert.equal(ask.stdout, 'Hello\n');
  assert.ok(calls.some(call => call.path === '/v1/chat/completions' && call.headers['x-racon-device']));

  const logout = await run(['logout']);
  assert.equal(logout.status, 0);
  assert.equal(existsSync(join(dir, 'data', 'cli-auth.json')), false);

  const bad = await run(['login', '--url', url], 'not-a-key\n');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /expected rk_/);
});
