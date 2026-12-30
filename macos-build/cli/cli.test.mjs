import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { connect } from './client.mjs';

const bin = fileURLToPath(new URL('./racon.mjs', import.meta.url));
const signal = () => AbortSignal.timeout(5000);

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'racon-cli-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, headers: req.headers, body: body && JSON.parse(body) });
    if (!['Bearer network-test', 'Bearer desktop-test'].includes(req.headers.authorization)) {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":{"message":"Unauthorized"}}');
    } else if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [
        { id: 'racon' }, { id: 'catalog', racon: { installed: false } }, { id: 'on-disk', racon: { installed: true } }
      ] }));
    } else if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': heartbeat\r\n\r\ndata: {"choices":[{"delta":{"con');
      res.write('tent":"Hello"}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":" there"}}]}\n\n');
      res.end(body.includes('truncated') ? '' : 'data: [DONE]\n\n');
    } else res.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  await once(server, 'listening');
  return { dir, url: `http://127.0.0.1:${server.address().port}`, calls };
}

async function run(args, env, input = '') {
  const child = spawn(process.execPath, [bin, ...args], { env, timeout: 8000 });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.end(input);
  const [status] = await once(child, 'close');
  return { status, stdout, stderr };
}

test('mesh CLI status and share on/off manage private RPC sharing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'racon-cli-mesh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const xdg = join(dir, 'xdg');
  const binDir = join(dir, 'llama');
  await mkdir(dataDir, { recursive: true });
  await mkdir(xdg, { recursive: true });
  await mkdir(binDir, { recursive: true });
  const fakeServer = join(binDir, 'llama-server');
  const fakeRpc = join(binDir, 'ggml-rpc-server');
  await writeFile(fakeServer, '#!/bin/sh\nexit 0\n');
  await writeFile(fakeRpc, '#!/bin/sh\nexit 0\n');
  await chmod(fakeServer, 0o755);
  await chmod(fakeRpc, 0o755);
  const env = {
    ...process.env,
    HOME: dir,
    XDG_DATA_HOME: xdg,
    RACON_DATA_DIR: dataDir,
    RACON_LLAMA_SERVER: fakeServer,
    RACON_RPC_SERVER: '',
    RACON_MESH_ENABLED: '',
    PATH: ''
  };

  const version = await run(['--version'], env);
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8')).version);

  const enabled = await run(
    ['mesh', 'share', 'on', '--mesh-host', '100.64.0.2', '--mesh-port', '50061', '--mesh-threads', '6'],
    env
  );
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.match(enabled.stdout, /Mesh sharing enabled on 100\.64\.0\.2:50061/);
  const saved = JSON.parse(await readFile(join(dataDir, 'mesh.json'), 'utf8'));
  assert.deepEqual(saved, { enabled: true, host: '100.64.0.2', port: 50061, threads: 6 });

  const status = await run(['mesh', 'status'], env);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /Mesh sharing: on/);
  assert.match(status.stdout, /Endpoint: 100\.64\.0\.2:50061/);
  assert.match(status.stdout, /RPC server: .*ggml-rpc-server/);

  const disabled = await run(['mesh', 'share', 'off'], env);
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.match(disabled.stdout, /Mesh sharing disabled\./);
  assert.equal(JSON.parse(await readFile(join(dataDir, 'mesh.json'), 'utf8')).enabled, false);

  const bad = await run(['mesh', 'share', 'bogus'], env);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Usage: racon-cli mesh share on\|off/);
});

test('network chat accepts stdin and streams only answer text to stdout', async t => {
  const { dir, url, calls } = await fixture(t);
  const env = { RACON_DATA_DIR: dir, RACON_API_KEY: 'network-test' };
  assert.deepEqual(await run(['ask', '--url', `${url}/v1/`], env, 'hello'), { status: 0, stdout: 'Hello there\n', stderr: '' });
  assert.equal(calls[0].headers['x-racon-token'], undefined);
  assert.deepEqual(calls[0].body, { model: 'racon', messages: [{ role: 'user', content: 'hello' }], stream: true });
  const truncated = await run(['ask', '--url', url, 'truncated'], env);
  assert.equal(truncated.status, 1);
  assert.match(truncated.stderr, /before completion/);
});

test('local mode discovers desktop without forwarding network credentials or using aliases', async t => {
  const { dir, url, calls } = await fixture(t);
  await writeFile(join(dir, `desktop-engine-${process.pid}.json`), JSON.stringify({ api_base: url, auth_token: 'desktop-test' }));
  const env = { RACON_DATA_DIR: dir, RACON_API_KEY: 'network-test' };
  assert.deepEqual(await run(['models', '--local'], env), { status: 0, stdout: 'on-disk\n', stderr: '' });
  assert.equal((await run(['ask', '--local', 'hello'], env)).status, 0);
  const rejected = await run(['ask', '--local', '--model', 'racon', 'hello'], env);
  assert.equal(rejected.status, 1);
  const completions = calls.filter(call => call.body);
  assert.equal(completions.length, 1);
  assert.equal(completions[0].body.model, 'on-disk');
  assert.ok(calls.every(call => call.headers['x-racon-token'] === 'desktop-test'));
});

test('client credentials are preferred over a saved inference login key', async t => {
  const { dir, url, calls } = await fixture(t);
  await writeFile(join(dir, 'cli-auth.json'), JSON.stringify({
    url,
    api_key: 'rk_saved_inference_key_1234567890',
    auth_provider: 'google'
  }));
  await writeFile(join(dir, 'client.json'), JSON.stringify({ api_base: url, auth_token: 'network-test' }));
  const env = { RACON_DATA_DIR: dir };
  assert.deepEqual(await run(['ask', '--url', url, 'hello'], env), {
    status: 0,
    stdout: 'Hello there\n',
    stderr: ''
  });
  assert.deepEqual(calls.map(call => [call.path, call.headers.authorization]), [
    ['/v1/models', 'Bearer network-test'],
    ['/v1/chat/completions', 'Bearer network-test']
  ]);
});

test('client credentials are preferred over a rejected saved gateway key', async t => {
  const { dir, url, calls } = await fixture(t);
  await writeFile(join(dir, 'gateway.json'), JSON.stringify({ url, api_key: 'revoked-test' }));
  await writeFile(join(dir, 'client.json'), JSON.stringify({ api_base: url, auth_token: 'network-test' }));
  const env = { RACON_DATA_DIR: dir };
  assert.deepEqual(await run(['ask', '--url', url, 'hello'], env), { status: 0, stdout: 'Hello there\n', stderr: '' });
  // Management scope first: client.json wins immediately, the rk_ gateway key
  // is only a fallback (it cannot call /api/v1/* management endpoints).
  assert.deepEqual(calls.map(call => [call.path, call.headers.authorization]), [
    ['/v1/models', 'Bearer network-test'],
    ['/v1/chat/completions', 'Bearer network-test']
  ]);
  calls.length = 0;
  const explicit = await run(['ask', '--url', url, 'hello'], { ...env, RACON_API_KEY: 'revoked-test' });
  assert.equal(explicit.status, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.authorization, 'Bearer revoked-test');
});

test('desktop credentials are scoped to their configured URL', async t => {
  const { dir, url } = await fixture(t);
  const path = join(dir, 'client.json');
  await writeFile(path, JSON.stringify({ api_base: `${url}/v1`, auth_token: 'network-test' }));
  assert.equal((await connect({}, { RACON_CLIENT_CONFIG: path }, signal())).base, url);
  await assert.rejects(connect({ url: `${url}/other` }, { RACON_CLIENT_CONFIG: path }, signal()), /No RACoN credentials/);
  await assert.rejects(connect({ url: 'http://example.com' }, { RACON_API_KEY: 'network-test' }, signal()), /require HTTPS/);
});
