import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  downloadModelFile,
  ensureLocalGgufInModelDir,
  filterServingModels,
  FALLBACK_CATALOG,
  importLocalGgufModel,
  pullCatalogModel,
  safeModelFilename,
  servingModelIds,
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

test('importLocalGgufModel copies a local GGUF and selects it for serving', async t => {
  const { dir, env } = await tempEnv(t);
  const source = join(dir, 'my-local-model.gguf');
  await writeFile(source, 'local-gguf-bytes');
  const result = importLocalGgufModel(source, env);
  assert.equal(result.id, 'my-local-model');
  assert.equal(result.copied, true);
  assert.equal(result.filename, 'my-local-model.gguf');
  assert.equal((await readFile(join(env.RACON_MODEL_DIR, 'my-local-model.gguf'))).toString(), 'local-gguf-bytes');
  assert.deepEqual(servingModelIds(env), ['my-local-model']);

  // Importing a file already inside the model dir selects it without copying.
  const again = importLocalGgufModel(join(env.RACON_MODEL_DIR, 'my-local-model.gguf'), env);
  assert.equal(again.copied, false);
  assert.deepEqual(servingModelIds(env), ['my-local-model']);

  const bad = join(dir, 'not-a-model.bin');
  await writeFile(bad, 'x');
  assert.throws(() => importLocalGgufModel(bad, env), /Only \.gguf/);
  const mmproj = join(dir, 'mmproj-model.gguf');
  await writeFile(mmproj, 'x');
  assert.throws(() => importLocalGgufModel(mmproj, env), /mmproj/);

  // A model discovered from the shell/cwd directory is linked into the canonical
  // model dir so the systemd/launchd worker service (different cwd) can see it.
  const externalDir = join(dir, 'external-models');
  await mkdir(externalDir, { recursive: true });
  const external = join(externalDir, 'external-model.gguf');
  await writeFile(external, 'external-gguf');
  const ensured = ensureLocalGgufInModelDir(external, env);
  assert.equal(existsSync(join(env.RACON_MODEL_DIR, 'external-model.gguf')), true);
  assert.equal(ensured.path, join(env.RACON_MODEL_DIR, 'external-model.gguf'));
  assert.equal((await readFile(ensured.path)).toString(), 'external-gguf');
});

test('racon-cli setup --import selects a local GGUF and skips service with --no-service', async t => {
  const { dir, env } = await tempEnv(t);
  const source = join(dir, 'setup-local.gguf');
  await writeFile(source, 'setup-gguf-bytes');
  const run = args => new Promise(resolve => {
    const child = spawn(process.execPath, [bin, ...args], {
      env: {
        ...env,
        RACON_OLLAMA_URL: 'http://127.0.0.1:9',
        RACON_LLAMA_SERVER: '',
        RACON_LLAMA_SKIP_DOWNLOAD: '1'
      },
      timeout: 12000
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
  const result = await run(['setup', '--import', source, '--no-service']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Imported setup-local\.gguf/);
  assert.match(result.stdout, /Selected local model: setup-local/);
  assert.match(result.stdout, /Ready: serving setup-local/);
  assert.match(result.stdout, /Change serving model: racon-cli models serve/);
  assert.equal(existsSync(join(env.RACON_MODEL_DIR, 'setup-local.gguf')), true);
  assert.deepEqual(servingModelIds(env), ['setup-local']);

  const help = await run(['--help']);
  assert.match(help.stdout, /--import PATH/);
  assert.match(help.stdout, /models serve\s+Open a picker/);
});

test('racon-cli setup prefers an installed Ollama tag over an unservable local GGUF', async t => {
  const { dir, env } = await tempEnv(t);
  await mkdir(join(env.RACON_MODEL_DIR), { recursive: true });
  await writeFile(join(env.RACON_MODEL_DIR, 'SmolLM2-360M-Instruct-Q4_K_M.gguf'), 'gguf');
  let ollamaTags = 0;
  const server = createServer((req, res) => {
    if (req.url === '/api/tags') {
      ollamaTags += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        models: [{ name: 'smollm2:360m' }, { name: 'qwen2.5:0.5b' }]
      }));
    } else {
      res.writeHead(404).end();
    }
  }).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  await once(server, 'listening');
  const ollamaUrl = `http://127.0.0.1:${server.address().port}`;
  const result = await new Promise(resolve => {
    const child = spawn(process.execPath, [bin, 'setup', '--yes', '--no-service'], {
      env: {
        ...env,
        RACON_WORKER_ENGINE: 'ollama',
        RACON_WORKER_ENGINE_URL: ollamaUrl,
        RACON_OLLAMA_URL: ollamaUrl,
        RACON_LLAMA_SERVER: '',
        RACON_LLAMA_SKIP_DOWNLOAD: '1'
      },
      timeout: 12000
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Using installed Ollama model: smollm2:360m/);
  assert.deepEqual(servingModelIds(env), ['smollm2:360m']);
  assert.ok(ollamaTags >= 1);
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
