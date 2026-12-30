import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_COORDINATOR,
  canonicalize,
  createDefaultEngine,
  createOllamaEngine,
  createWorker,
  discoverCoordinator,
  loadOrCreateIdentity,
  payloadBytes,
  publicKeyHexOf,
  signPayload,
  verifyPayload
} from './worker.mjs';

function coordinatorKeypair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return { privateKey, publicKeyHex: Buffer.from(der).subarray(-32).toString('hex') };
}

test('explicit Ollama engine also exposes a local GGUF engine when available', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'racon-engine-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const modelDir = join(dir, 'models');
  await mkdir(modelDir, { recursive: true });
  await writeFile(join(modelDir, 'local-test-model.gguf'), 'gguf');
  const fakeLlama = join(dir, 'llama-server');
  await writeFile(fakeLlama, '#!/bin/sh\nexit 0\n');
  await chmod(fakeLlama, 0o755);
  const env = {
    HOME: dir,
    RACON_MODEL_DIR: modelDir,
    RACON_WORKER_ENGINE: 'ollama',
    RACON_WORKER_ENGINE_URL: 'http://ollama.test:11434',
    RACON_LLAMA_SERVER: fakeLlama,
    PATH: ''
  };
  const body = JSON.stringify({ models: [{ name: 'smollm2:360m' }] });
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    text: async () => body,
    json: async () => JSON.parse(body)
  });
  const engine = await createDefaultEngine({ env, fetchImpl });
  assert.equal(engine.name, 'ollama+llama_cpp');
  const models = await engine.listModels();
  assert.ok(models.includes('local-test-model'));
  assert.ok(models.includes('smollm2:360m'));
});

test('worker coordinator ignores a local coordinator unless explicitly requested', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'racon-discover-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { XDG_DATA_HOME: dir, LOCALAPPDATA: dir };
  const localOk = async () => ({ ok: true });

  assert.equal(await discoverCoordinator({ env, fetchImpl: localOk }), DEFAULT_COORDINATOR);
  assert.equal(
    await discoverCoordinator({ env: { ...env, RACON_WORKER_LOCAL: '1' }, fetchImpl: localOk }),
    'http://127.0.0.1:8765'
  );
  assert.equal(
    await discoverCoordinator({
      env: { ...env, RACON_COORDINATOR_URL: 'https://example.test/' },
      fetchImpl: localOk
    }),
    'https://example.test'
  );
});

test('canonical payloads match Python sorted compact JSON', () => {
  assert.equal(
    canonicalize({ b: 1, a: [true, null, 'x'], expiry: 5, timestamp: 2.5 }),
    '{"a":[true,null,"x"],"b":1,"expiry":5.0,"timestamp":2.5}'
  );
  assert.equal(
    canonicalize({ timeout_s: 180, temperature: 0.7, top_p: 1 }),
    '{"temperature":0.7,"timeout_s":180.0,"top_p":1.0}'
  );
  assert.equal(canonicalize({ text: 'héllo\nworld' }), '{"text":"héllo\\nworld"}');
});

test('identity keys sign and verify Ed25519 payloads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'racon-worker-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const identity = loadOrCreateIdentity(dir);
  const payload = { node_id: identity.nodeId, timestamp: 123.5 };
  const signature = signPayload(identity.privateKey, payload);
  assert.equal(signature.length, 128);
  assert.equal(identity.publicKeyHex, publicKeyHexOf(identity.privateKey));
  assert.equal(verifyPayload(identity.publicKeyHex, payload, signature), true);
  assert.equal(verifyPayload(identity.publicKeyHex, { ...payload, timestamp: 124 }, signature), false);
});

test('worker enrolls, heartbeats, claims and reports a signed task', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'racon-worker-flow-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const coordinator = coordinatorKeypair();
  const seen = { enroll: 0, heartbeat: 0, claim: 0, progress: [], report: null };
  const nodeId = 'node-test-worker';

  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = body ? JSON.parse(body) : {};
    const send = (status, value) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (req.url === '/enroll') {
      seen.enroll += 1;
      const { signature, ...signed } = payload;
      assert.equal(signed.node_id, nodeId);
      assert.equal(verifyPayload(signed.public_key_hex, signed, signature), true);
      return send(200, {
        status: 'approved',
        node_id: signed.node_id,
        trust_state: 'approved',
        session_token: 'session-token-1234567890',
        coordinator_public_key: coordinator.publicKeyHex,
        message: 'welcome'
      });
    }
    if (req.url === '/heartbeat') {
      seen.heartbeat += 1;
      const { signature, ...signed } = payload;
      assert.equal(verifyPayload(loadOrCreateIdentity(dir).publicKeyHex, signed, signature), true);
      assert.ok(signed.models_reported);
      return send(200, { node_id: signed.node_id, status: 'ok', commands: [] });
    }
    if (req.url === '/tasks/claim') {
      seen.claim += 1;
      assert.equal(payload.session_token, 'session-token-1234567890');
      if (seen.claim > 1) return send(200, { has_task: false, task: null, cancellations: [] });
      const taskPayload = {
        task_id: 'task-123456',
        node_id: nodeId,
        task_type: 'chat_completion',
        model_name: 'stub-model',
        parameters: { messages: [{ role: 'user', content: 'hi' }], options: { max_tokens: 8 } },
        data_class: 'public',
        expiry: Math.floor(Date.now() / 1000) + 60,
        idempotency_key: 'idem-key-1234567890'
      };
      return send(200, {
        has_task: true,
        task: { ...taskPayload, coordinator_signature: signPayload(coordinator.privateKey, taskPayload) },
        cancellations: []
      });
    }
    if (req.url === '/tasks/progress') {
      seen.progress.push(payload);
      return send(200, { accepted: true, seq: payload.seq });
    }
    if (req.url === '/tasks/report') {
      const { worker_signature, ...signed } = payload;
      const identity = loadOrCreateIdentity(dir);
      assert.equal(verifyPayload(identity.publicKeyHex, signed, worker_signature), true);
      seen.report = signed;
      return send(200, { status: 'accepted', task_id: signed.task_id });
    }
    return send(404, { detail: 'not found' });
  }).listen(0, '127.0.0.1');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;

  const engine = {
    name: 'stub',
    url: 'stub://local',
    async listModels() { return ['stub-model']; },
    async chat({ onDelta }) {
      onDelta('Hel');
      onDelta('lo');
      return {
        text: 'Hello',
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, reported: true },
        finish_reason: 'stop',
        runtime: 'stub'
      };
    }
  };

  const worker = createWorker({
    coordinatorUrl: url,
    joinCode: 'RCN-TEST-JOIN',
    dataDir: dir,
    engine,
    coordinatorPublicKey: coordinator.publicKeyHex
  });
  worker.state.nodeId = nodeId;
  await worker.enroll();
  assert.equal(worker.state.trustState, 'approved');
  assert.equal(worker.state.sessionToken, 'session-token-1234567890');
  await worker.heartbeat(AbortSignal.timeout(5000));
  await worker.claimOnce(AbortSignal.timeout(8000));

  assert.equal(seen.enroll, 1);
  assert.equal(seen.heartbeat, 1);
  assert.equal(seen.claim, 1);
  assert.ok(seen.progress.length >= 1);
  assert.equal(seen.report.status, 'completed');
  assert.equal(seen.report.result_data.response, 'Hello');
  assert.equal(seen.report.result_data.usage.completion_tokens, 2);
  assert.equal(worker.state.completed, 1);
  assert.equal(worker.state.currentTask, '');

  const canonical = payloadBytes({ expiry: 7 });
  assert.equal(canonical.toString('utf8'), '{"expiry":7.0}');
});

test('worker advertises mesh head model and proxies public chat tasks to it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'racon-worker-mesh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const coordinator = coordinatorKeypair();
  const seen = { enroll: [], heartbeat: [], progress: [], report: null };
  const nodeId = 'node-mesh-head';

  const meshHead = createServer(async (req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"ok"}');
      return;
    }
    if (req.url === '/v1/chat/completions') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body);
      assert.equal(req.headers.authorization, 'Bearer mesh-head-key');
      assert.equal(payload.model, 'racon-mesh');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"MESH_"},"finish_reason":null}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2,"reported":true}}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  t.after(() => { meshHead.closeAllConnections(); return new Promise(resolve => meshHead.close(resolve)); });
  await once(meshHead, 'listening');
  await writeFile(
    join(dir, 'mesh-head.json'),
    JSON.stringify({
      pid: process.pid,
      port: meshHead.address().port,
      alias: 'racon-mesh',
      api_key: 'mesh-head-key',
      session_id: 'msess-test-1',
      cluster_id: 'mesh-test-1',
      model_id: 'test-model'
    })
  );

  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = body ? JSON.parse(body) : {};
    const send = (status, value) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (req.url === '/enroll') {
      const { signature, ...signed } = payload;
      assert.equal(verifyPayload(signed.public_key_hex, signed, signature), true);
      seen.enroll.push(signed);
      return send(200, {
        status: 'approved', node_id: signed.node_id, trust_state: 'approved',
        session_token: 'session-token-mesh-123', coordinator_public_key: coordinator.publicKeyHex, message: 'welcome'
      });
    }
    if (req.url === '/heartbeat') {
      seen.heartbeat.push(payload);
      return send(200, { node_id: payload.node_id, status: 'ok', commands: [] });
    }
    if (req.url === '/tasks/claim') {
      if (seen.progress.length) return send(200, { has_task: false, task: null, cancellations: [] });
      const taskPayload = {
        task_id: 'task-mesh-1',
        node_id: nodeId,
        task_type: 'chat_completion',
        model_name: 'racon-mesh',
        parameters: { messages: [{ role: 'user', content: 'hello mesh' }], options: { max_tokens: 8 } },
        data_class: 'public',
        expiry: Math.floor(Date.now() / 1000) + 60,
        idempotency_key: 'mesh-idem-1'
      };
      return send(200, {
        has_task: true,
        task: { ...taskPayload, coordinator_signature: signPayload(coordinator.privateKey, taskPayload) },
        cancellations: []
      });
    }
    if (req.url === '/tasks/progress') {
      seen.progress.push(payload);
      return send(200, { accepted: true, seq: payload.seq });
    }
    if (req.url === '/tasks/report') {
      const { worker_signature, ...signed } = payload;
      const identity = loadOrCreateIdentity(dir);
      assert.equal(verifyPayload(identity.publicKeyHex, signed, worker_signature), true);
      seen.report = signed;
      return send(200, { status: 'accepted', task_id: signed.task_id });
    }
    return send(404, { detail: 'not found' });
  }).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;

  const engine = {
    name: 'stub',
    async listModels() { return []; },
    async chat() { throw new Error('mesh task must not hit the local stub engine'); }
  };
  const worker = createWorker({
    coordinatorUrl: url,
    joinCode: 'RCN-TEST-JOIN',
    dataDir: dir,
    engine,
    coordinatorPublicKey: coordinator.publicKeyHex
  });
  worker.state.nodeId = nodeId;
  await worker.enroll();
  assert.ok(seen.enroll.at(-1).models.includes('racon-mesh'));
  assert.ok(seen.enroll.at(-1).features.includes('streaming_chat'));
  await worker.heartbeat(AbortSignal.timeout(5000));
  assert.ok(seen.heartbeat.at(-1).models.includes('racon-mesh'));
  await worker.claimOnce(AbortSignal.timeout(8000));
  assert.equal(seen.report.status, 'completed');
  assert.equal(seen.report.result_data.response, 'MESH_OK');
  assert.equal(seen.report.result_data.runtime, 'racon_mesh');
  assert.equal(seen.report.result_data.usage.completion_tokens, 2);
  assert.ok(seen.progress.some(item => item.delta?.content === 'MESH_OK' || item.delta?.content === 'MESH_'));
});

test('ollama engine disables hidden thinking for thinking models', async () => {
  const bodies = [];
  const engine = createOllamaEngine({
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({
          message: { content: 'ok' },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 3,
          eval_count: 1
        }) + '\n',
        { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } }
      );
    }
  });

  const thinking = await engine.chat({
    model: 'qwen3.5:4b-q4_K_M',
    messages: [{ role: 'user', content: 'hello' }]
  });
  assert.equal(thinking.text, 'ok');
  assert.equal(bodies[0].think, false);

  await engine.chat({
    model: 'qwen2.5:0.5b',
    messages: [{ role: 'user', content: 'hello' }]
  });
  assert.equal('think' in bodies[1], false);
});
