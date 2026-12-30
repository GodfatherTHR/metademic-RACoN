import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createVoiceEngine,
  discoverLocalVoiceModels,
  isVoiceModelId,
  VOICE_MODEL_SPECS
} from './voice.mjs';
import {
  defaultCatalogEntry,
  downloadCatalogEntry,
  FALLBACK_CATALOG,
  servingIdForEntry
} from './models.mjs';
import { createWorker } from './worker.mjs';

const bin = fileURLToPath(new URL('./racon.mjs', import.meta.url));

function coordinatorKeypair() {
  const { publicKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return { publicKeyHex: Buffer.from(der).subarray(-32).toString('hex') };
}

async function tempEnv(t) {
  const dir = await mkdtemp(join(tmpdir(), 'racon-voice-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    dir,
    env: {
      ...process.env,
      RACON_DATA_DIR: join(dir, 'data'),
      RACON_MODEL_DIR: join(dir, 'models'),
      HOME: join(dir, 'home'),
      USERPROFILE: join(dir, 'home')
    }
  };
}

test('voice model catalog entries are separate from default chat model', () => {
  assert.ok(FALLBACK_CATALOG.some(entry => entry.id === 'faster-whisper-small'));
  assert.ok(FALLBACK_CATALOG.some(entry => entry.id === 'neutts-mini-1'));
  const stt = FALLBACK_CATALOG.find(entry => entry.id === 'faster-whisper-small');
  const tts = FALLBACK_CATALOG.find(entry => entry.id === 'neutts-mini-1');
  assert.equal(isVoiceModelId(stt.id), true);
  assert.equal(isVoiceModelId(tts.id), true);
  assert.equal(servingIdForEntry(stt), 'faster-whisper-small');
  assert.equal(servingIdForEntry(tts), 'neutts-mini-1');
  assert.equal(tts.requires_auth, true);
  const recommended = defaultCatalogEntry(FALLBACK_CATALOG);
  assert.equal(isVoiceModelId(recommended.id), false);
  assert.ok(VOICE_MODEL_SPECS['neutts-mini-1']);
});

test('voice catalog download uses a per-model directory and HF token for gated models', async t => {
  const { env } = await tempEnv(t);
  const body = Buffer.from('{"sample":true}');
  let seenAuth = '';
  const server = createServer((req, res) => {
    if (req.url === '/config.json') {
      seenAuth = String(req.headers.authorization || '');
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(body.length) });
      res.end(body);
    } else {
      res.writeHead(404).end();
    }
  }).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const entry = {
    id: 'neutts-mini-1',
    display_name: 'NeuTTS Mini 1 (TTS)',
    runtime: 'neutts',
    requires_auth: true,
    size_bytes: body.length,
    files: [{ filename: 'config.json', url: `${base}/config.json`, size_bytes: body.length, role: 'config' }]
  };
  await assert.rejects(
    downloadCatalogEntry(entry, env),
    /gated on Hugging Face/
  );
  const downloaded = await downloadCatalogEntry(entry, { ...env, HF_TOKEN: 'test-token' });
  assert.equal(downloaded.modelDir, join(env.RACON_MODEL_DIR, 'neutts-mini-1'));
  assert.equal(downloaded.modelId, 'neutts-mini-1');
  assert.equal(seenAuth, 'Bearer test-token');
  assert.deepEqual(await readFile(join(env.RACON_MODEL_DIR, 'neutts-mini-1', 'config.json')), body);
});

test('discoverLocalVoiceModels requires model files and uses voice directories', async t => {
  const { env } = await tempEnv(t);
  const sttDir = join(env.RACON_MODEL_DIR, 'faster-whisper-small');
  const ttsDir = join(env.RACON_MODEL_DIR, 'neutts-mini-1');
  await mkdir(sttDir, { recursive: true });
  await mkdir(ttsDir, { recursive: true });
  assert.deepEqual(discoverLocalVoiceModels(env), []);
  for (const name of VOICE_MODEL_SPECS['faster-whisper-small'].requiredFiles) {
    await writeFile(join(sttDir, name), 'x');
  }
  const found = discoverLocalVoiceModels(env);
  assert.equal(found.length, 1);
  assert.equal(found[0].id, 'faster-whisper-small');
  assert.equal(found[0].voiceKind, 'stt');
});

test('createVoiceEngine runs transcribe and speak through the Python helper', async t => {
  const { env } = await tempEnv(t);
  const sttDir = join(env.RACON_MODEL_DIR, 'faster-whisper-small');
  const ttsDir = join(env.RACON_MODEL_DIR, 'neutts-mini-1');
  await mkdir(sttDir, { recursive: true });
  await mkdir(ttsDir, { recursive: true });
  for (const name of VOICE_MODEL_SPECS['faster-whisper-small'].requiredFiles) {
    await writeFile(join(sttDir, name), 'x');
  }
  for (const name of VOICE_MODEL_SPECS['neutts-mini-1'].requiredFiles) {
    await writeFile(join(ttsDir, name), 'x');
  }

  const spawnImpl = (_command, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    queueMicrotask(async () => {
      try {
        if (args.includes('transcribe')) {
          const out = args[args.indexOf('--output') + 1];
          await writeFile(out, JSON.stringify({ text: 'fake transcript', language: 'en', duration_s: 1.25 }));
        } else if (args.includes('speak')) {
          const wav = args[args.indexOf('--output-wav') + 1];
          const meta = args[args.indexOf('--meta-output') + 1];
          await writeFile(wav, Buffer.from('RIFFfakewav'));
          await writeFile(meta, JSON.stringify({ duration_s: 0.5, sample_rate: 24000, voice: 'amelia', language: 'en' }));
        }
        child.emit('close', 0);
      } catch (error) {
        child.emit('error', error);
      }
    });
    return child;
  };
  const engine = createVoiceEngine({ env, spawnImpl });
  assert.deepEqual((await engine.listModels()).sort(), ['faster-whisper-small', 'neutts-mini-1']);
  const transcript = await engine.transcribe({
    model: 'faster-whisper-small',
    audio: Buffer.from('fake-audio'),
    mime: 'audio/webm'
  });
  assert.equal(transcript.text, 'fake transcript');
  assert.equal(transcript.language, 'en');
  const speech = await engine.speak({ model: 'neutts-mini-1', text: 'hello' });
  assert.equal(speech.audio.toString(), 'RIFFfakewav');
  assert.equal(speech.mime, 'audio/wav');
  assert.equal(speech.duration_s, 0.5);
});

test('worker advertises voice models and voice features on enrollment', async t => {
  const { env } = await tempEnv(t);
  const coordinator = coordinatorKeypair();
  let enrolled = null;
  const fetchImpl = async (url, options = {}) => {
    if (String(url).endsWith('/enroll')) {
      enrolled = JSON.parse(options.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'approved',
          node_id: enrolled.node_id,
          trust_state: 'approved',
          session_token: 'session-token-voice',
          coordinator_public_key: coordinator.publicKeyHex,
          message: 'ok'
        })
      };
    }
    throw new Error(`unexpected request ${url}`);
  };
  const textEngine = {
    name: 'stub',
    url: 'stub://local',
    async listModels() { return []; }
  };
  const voiceEngine = {
    name: 'voice',
    async listModels() { return ['faster-whisper-small', 'neutts-mini-1']; }
  };
  const worker = createWorker({
    env,
    dataDir: join(env.RACON_DATA_DIR, 'worker'),
    engine: textEngine,
    voiceEngine,
    fetchImpl
  });
  await worker.enroll();
  assert.ok(enrolled);
  assert.deepEqual(enrolled.models.sort(), ['faster-whisper-small', 'neutts-mini-1']);
  assert.ok(enrolled.features.includes('voice_stt'));
  assert.ok(enrolled.features.includes('voice_tts'));
  assert.equal(enrolled.features.includes('streaming_chat'), false);
});

test('racon-cli voice status reports runtime and model availability', async t => {
  const { env } = await tempEnv(t);
  const sttDir = join(env.RACON_MODEL_DIR, 'faster-whisper-small');
  await mkdir(sttDir, { recursive: true });
  for (const name of VOICE_MODEL_SPECS['faster-whisper-small'].requiredFiles) {
    await writeFile(join(sttDir, name), 'x');
  }
  const result = await new Promise(resolve => {
    const child = spawn(process.execPath, [bin, 'voice', 'status'], { env, timeout: 12000 });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Voice runtime: not installed/);
  assert.match(result.stdout, /faster-whisper-small/);
  assert.equal(existsSync(join(env.RACON_MODEL_DIR, 'faster-whisper-small', 'model.bin')), true);
});
