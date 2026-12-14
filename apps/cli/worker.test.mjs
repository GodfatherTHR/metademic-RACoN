import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  canonicalize,
  createWorker,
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

test('canonical payloads match Python sorted compact JSON', () => {
  assert.equal(
    canonicalize({ b: 1, a: [true, null, 'x'], expiry: 5, timestamp: 2.5 }),
    '{"a":[true,null,"x"],"b":1,"expiry":5.0,"timestamp":2.5}'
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
