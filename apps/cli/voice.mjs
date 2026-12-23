import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn as nodeSpawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const VOICE_MODEL_SPECS = {
  'faster-whisper-small': {
    id: 'faster-whisper-small',
    label: 'Faster-Whisper Small (STT)',
    voiceKind: 'stt',
    runtime: 'faster_whisper',
    feature: 'voice_stt',
    requiredFiles: ['config.json', 'model.bin', 'tokenizer.json', 'vocabulary.txt']
  },
  'neutts-mini-1': {
    id: 'neutts-mini-1',
    label: 'NeuTTS Mini 1 (TTS)',
    voiceKind: 'tts',
    runtime: 'neutts',
    feature: 'voice_tts',
    requiredFiles: ['config.json', 'neutts-backbone-q8_0.gguf', 'neutts-decoder-q8_0.gguf']
  }
};

export const VOICE_MODEL_IDS = Object.keys(VOICE_MODEL_SPECS);
const RUNTIME_MARKER = '.racon-voice-runtime-v1';
const SCRIPT_PATH = fileURLToPath(new URL('./scripts/voice_runtime.py', import.meta.url));

export function isVoiceModelId(value) {
  return Object.prototype.hasOwnProperty.call(VOICE_MODEL_SPECS, String(value || '').trim().toLowerCase());
}

function dataRoot(env = process.env) {
  const home = homedir();
  if (process.platform === 'win32') {
    return env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  }
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support');
  return env.XDG_DATA_HOME || join(home, '.local', 'share');
}

export function voiceDataDir(env = process.env) {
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

export function voiceModelBaseDir(env = process.env) {
  if (env.RACON_MODEL_DIR && env.RACON_MODEL_DIR.trim()) return env.RACON_MODEL_DIR.trim();
  return join(voiceDataDir(env), 'models');
}

export function voiceModelDirectory(modelId, env = process.env) {
  return join(voiceModelBaseDir(env), String(modelId));
}

export function discoverLocalVoiceModels(env = process.env) {
  const out = [];
  for (const spec of Object.values(VOICE_MODEL_SPECS)) {
    const directory = voiceModelDirectory(spec.id, env);
    if (!existsSync(directory)) continue;
    const missing = spec.requiredFiles.filter(name => !existsSync(join(directory, name)));
    if (missing.length) continue;
    let sizeBytes = 0;
    for (const name of spec.requiredFiles) {
      try { sizeBytes += statSync(join(directory, name)).size; } catch { /* ignore */ }
    }
    out.push({
      id: spec.id,
      kind: 'voice',
      voiceKind: spec.voiceKind,
      runtime: spec.runtime,
      label: spec.label,
      directory,
      sizeBytes,
      files: spec.requiredFiles
    });
  }
  return out;
}

export function voiceVenvDirectory(env = process.env) {
  return join(voiceDataDir(env), 'voice-venv');
}

export function voicePythonPath(env = process.env) {
  if (env.RACON_VOICE_PYTHON && env.RACON_VOICE_PYTHON.trim()) return env.RACON_VOICE_PYTHON.trim();
  const venv = voiceVenvDirectory(env);
  const candidate = process.platform === 'win32'
    ? join(venv, 'Scripts', 'python.exe')
    : join(venv, 'bin', 'python');
  if (existsSync(candidate)) return candidate;
  return process.platform === 'win32' ? 'python' : 'python3';
}

export function voiceRuntimeStatus(env = process.env) {
  const venv = voiceVenvDirectory(env);
  const python = voicePythonPath(env);
  return {
    venv,
    python,
    installed: existsSync(join(venv, RUNTIME_MARKER)) && existsSync(python),
    models: discoverLocalVoiceModels(env).map(model => model.id)
  };
}

function runProcess(command, args, { env = process.env, signal, spawnImpl = nodeSpawn, timeoutMs = 300000 } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawnImpl(command, args, {
      env: { ...env, PYTHONUNBUFFERED: '1' },
      windowsHide: true
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error(`Voice runtime command timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    const onAbort = () => {
      if (settled) return;
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on?.('data', chunk => { stdout += chunk; });
    child.stderr?.on?.('data', chunk => { stderr += chunk; });
    child.on('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(error);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error((stderr || stdout || `voice runtime exited with code ${code}`).trim().slice(0, 1200)));
    });
  });
}

export async function ensureVoiceRuntime(env = process.env, { onStatus, signal, spawnImpl = nodeSpawn } = {}) {
  const venv = voiceVenvDirectory(env);
  const python = voicePythonPath(env);
  const marker = join(venv, RUNTIME_MARKER);
  if (existsSync(marker) && existsSync(python)) {
    onStatus?.('Voice runtime already installed.');
    return voiceRuntimeStatus(env);
  }
  const bootstrap = env.RACON_VOICE_BOOTSTRAP_PYTHON
    || (process.platform === 'win32' ? 'python' : 'python3');
  mkdirSync(voiceDataDir(env), { recursive: true });
  onStatus?.(`Creating voice Python environment at ${venv}...`);
  await runProcess(bootstrap, ['-m', 'venv', venv], { env, signal, spawnImpl, timeoutMs: 180000 });
  const venvPython = process.platform === 'win32'
    ? join(venv, 'Scripts', 'python.exe')
    : join(venv, 'bin', 'python');
  onStatus?.('Installing faster-whisper, neutts and soundfile (this can take a few minutes)...');
  await runProcess(
    venvPython,
    ['-m', 'pip', 'install', '--upgrade', 'pip'],
    { env, signal, spawnImpl, timeoutMs: 180000 }
  );
  await runProcess(
    venvPython,
    [
      '-m', 'pip', 'install',
      'faster-whisper>=1.2.0,<2.0.0',
      'av>=11,<19',
      'neutts>=2.0.0,<3.0.0',
      'soundfile>=0.13.1'
    ],
    { env, signal, spawnImpl, timeoutMs: 900000 }
  );
  writeFileSync(marker, `${new Date().toISOString()}\n`);
  onStatus?.('Voice runtime installed.');
  return voiceRuntimeStatus(env);
}

function extensionForMime(mime) {
  const value = String(mime || '').toLowerCase();
  if (value.includes('ogg')) return '.ogg';
  if (value.includes('wav')) return '.wav';
  if (value.includes('mpeg') || value.includes('mp3')) return '.mp3';
  if (value.includes('mp4') || value.includes('m4a')) return '.m4a';
  if (value.includes('flac')) return '.flac';
  return '.webm';
}

export function createVoiceEngine({ env = process.env, spawnImpl = nodeSpawn } = {}) {
  async function runScript(args, { signal, timeoutMs = 300000 } = {}) {
    const python = voicePythonPath(env);
    return runProcess(python, [SCRIPT_PATH, ...args], {
      env: { ...env, NEUTTS_TELEMETRY: '0' },
      signal,
      spawnImpl,
      timeoutMs
    });
  }

  return {
    name: 'voice',
    async listModels() {
      return discoverLocalVoiceModels(env).map(model => model.id);
    },
    async transcribe({ model, audio, audioPath, mime = 'audio/webm', language = '', signal } = {}) {
      const modelId = String(model || '').trim();
      if (!isVoiceModelId(modelId) || VOICE_MODEL_SPECS[modelId].voiceKind !== 'stt') {
        throw new Error(`Unsupported STT model: ${model}`);
      }
      const directory = voiceModelDirectory(modelId, env);
      if (!existsSync(join(directory, 'model.bin'))) {
        throw new Error(`STT model ${modelId} is not installed at ${directory}`);
      }
      const temp = mkdtempSync(join(tmpdir(), 'racon-stt-'));
      try {
        let input = audioPath;
        if (!input) {
          if (!audio || !audio.length) throw new Error('No audio bytes supplied for transcription.');
          input = join(temp, `input${extensionForMime(mime)}`);
          writeFileSync(input, audio, { mode: 0o600 });
        }
        const output = join(temp, 'result.json');
        await runScript([
          'transcribe',
          '--model-dir', directory,
          '--input', input,
          '--output', output,
          '--language', String(language || '')
        ], { signal, timeoutMs: 300000 });
        return JSON.parse(readFileSync(output, 'utf8'));
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    },
    async speak({ model, text, voice = 'amelia', language = 'en', signal } = {}) {
      const modelId = String(model || '').trim();
      if (!isVoiceModelId(modelId) || VOICE_MODEL_SPECS[modelId].voiceKind !== 'tts') {
        throw new Error(`Unsupported TTS model: ${model}`);
      }
      const directory = voiceModelDirectory(modelId, env);
      if (!existsSync(join(directory, 'neutts-backbone-q8_0.gguf'))) {
        throw new Error(`TTS model ${modelId} is not installed at ${directory}`);
      }
      const temp = mkdtempSync(join(tmpdir(), 'racon-tts-'));
      try {
        const textPath = join(temp, 'text.txt');
        const wavPath = join(temp, 'speech.wav');
        const metaPath = join(temp, 'meta.json');
        writeFileSync(textPath, String(text || ''), { mode: 0o600 });
        await runScript([
          'speak',
          '--model-dir', directory,
          '--text-file', textPath,
          '--output-wav', wavPath,
          '--meta-output', metaPath,
          '--voice', String(voice || 'amelia'),
          '--language', String(language || 'en')
        ], { signal, timeoutMs: 300000 });
        const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
        const wav = readFileSync(wavPath);
        return {
          audio: wav,
          mime: 'audio/wav',
          duration_s: Number(meta.duration_s || 0),
          sample_rate: Number(meta.sample_rate || 24000),
          voice: meta.voice || voice,
          language: meta.language || language
        };
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    }
  };
}
