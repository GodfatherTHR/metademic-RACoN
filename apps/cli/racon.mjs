#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { stdin, stdout, stderr } from 'node:process';
import { parseArgs } from 'node:util';
import { adminToken, apiJson, connect, listModels, loadDotenv, safe, streamChat, streamTurn } from './client.mjs';
import { runAgentTurn } from './agent.mjs';
import { createTui } from './tui.mjs';
import { createToolRegistry, workspaceRoot } from './tools.mjs';
import { copyText } from './clipboard.mjs';
import { installService, restartService, serviceStatus, startService, stopService, uninstallService } from './service.mjs';
import {
  defaultCatalogEntry,
  ensureLocalGgufInModelDir,
  findCatalogEntry,
  importLocalGgufModel,
  loadCatalog,
  localModelDir,
  localModelStatus,
  normaliseServingId,
  ollamaModels,
  ollamaReachable,
  pullCatalogModel,
  servingIdForEntry
} from './models.mjs';
import { createUi } from './ui.mjs';
import {
  discoverLocalVoiceModels,
  ensureVoiceRuntime,
  voiceRuntimeStatus,
  VOICE_MODEL_SPECS,
  isVoiceModelId
} from './voice.mjs';
import {
  createWorker,
  discoverCoordinator,
  discoverLocalGgufModels,
  findLlamaServer,
  modelSearchDirs,
  readWorkerStatus,
  resolveWorkerDataDir,
  servingModelIds,
  setServingModels
} from './worker.mjs';
import { ensureLlamaRuntime } from './llama.mjs';
import {
  meshRuntimeStatus,
  readMeshShareConfig,
  saveMeshShareConfig
} from './mesh.mjs';

const help = `Usage: racon-cli [chat|ask|models|mesh|voice|worker|service|setup|login|logout] [prompt] [options]

  racon-cli                    Start the interactive agent UI
  racon-cli ask "Hello"        Stream one answer and exit (also accepts stdin)
  racon-cli login              Paste a RACoN API key (rk_...) and save it for this device
  racon-cli logout             Remove the saved pasted API key
  racon-cli setup              Choose/import/download a model and install the startup worker
  racon-cli setup --import PATH
                               Import a local GGUF file and serve it during setup
  racon-cli models             List models available on the selected endpoint
  racon-cli models catalog     Show the Model Hub catalog (installed/serving markers)
  racon-cli models pull <id>   Download a model to this PC, verify it, and serve it
  racon-cli models serving     Show local models, selected serving model, and runtime status
  racon-cli models serve       Open a picker to change the serving model (TTY)
  racon-cli models serve <id>  Choose the local model(s) this worker serves (--all clears)
  racon-cli models list-local  List GGUF files this worker can serve
  racon-cli models import <path>
                               Import a local GGUF file and select it for serving
  racon-cli models remove <id> Delete an imported GGUF/voice model
  racon-cli mesh status        Show local Mesh sharing, RPC runtime, head, and coordinator status
  racon-cli mesh share on      Share this computer as a private mesh RPC worker
  racon-cli mesh share off     Stop mesh sharing on this computer
  racon-cli mesh nodes         List verified nodes owned by your account
  racon-cli mesh clusters      List your mesh clusters
  racon-cli voice setup        Install the Python voice runtime (faster-whisper + NeuTTS)
  racon-cli voice status       Show voice runtime and downloaded voice model status
  racon-cli worker             Run this PC as a network worker
  racon-cli service install    Start the worker automatically at sign-in
  racon-cli service status     Show startup service and worker state
  racon-cli service start|stop|uninstall

  --local                      Use the running RACoN Desktop engine only
  --url URL                    Set the network API base URL (with or without /v1)
  --model ID                   Pick a model (network default: racon; setup: alias for --serve-model)
  --serve-model ID             Model to download/select during setup
  --import PATH                Import a local .gguf model during setup and serve it
  --all                        Clear the serving model filter (serve all local models)
  --yes                        Do not prompt during setup (non-interactive defaults)
  --no-service                 Skip startup service installation during setup
  --view VIEW                  Start on chat|dashboard|models|workers|service
  --workspace DIR              Workspace for local tools (default: current folder)
  --no-tools                   Disable local file and command tools
  --plain, --no-tui            Use the simple readline chat
  --tui                        Force the full terminal UI even without a TTY
  --ascii                      Use ASCII-only borders and symbols
  --allow-http                 Permit HTTP on a trusted private network
  --coordinator URL            Coordinator URL for worker mode
  --join-code CODE             Enrollment code for worker mode
  --engine URL                 Inference engine URL for worker mode
  --mesh-host HOST             Mesh RPC listen host (default: auto Tailscale/LAN address)
  --mesh-port PORT             Mesh RPC port (default: 50052)
  --mesh-threads N             rpc-server threads (default: 4)
  --status                     Print the worker status file as JSON
  -h, --help                   Show help
  -v, --version                Show version

Network credentials come from RACON_API_KEY, RACON_CLIENT_TOKEN, a pasted key (login), or desktop files.
The dashboard reads RACON_ADMIN_TOKEN or AUTH_TOKEN for operator endpoints.
Views: chat, dashboard, models, workers, service (Ctrl+N / Ctrl+P, or click a tab).
Interactive commands: /help, /status, /clear, /reset, /model, /tools, /task, /copy, /mouse, /exit.
Ctrl+C stops the current request.
`;

const plainHelp = `Interactive commands:
  /help     Show this help
  /status   Show connection, model, and tools state
  /clear    Clear conversation history
  /reset    Clear conversation history
  /exit     Quit

Local file tools require the full terminal UI. Use racon-cli without --plain.
`;

function handleTaskEvent(tui, event) {
  if (!event || typeof event !== 'object') return;
  switch (event.event) {
    case 'plan': {
      const tasks = Array.isArray(event.tasks) ? event.tasks : [];
      if (tasks.length) {
        tui.setTasks(tasks.map(task => ({
          task_id: task.task_id,
          title: task.title,
          depends_on: task.depends_on || [],
          status: 'queued'
        })));
      }
      tui.setActivity(tasks.length ? `planned ${tasks.length} task(s)` : 'plan ready');
      break;
    }
    case 'task_queued': {
      const task = event.task || {};
      tui.upsertTask({
        ...task,
        task_id: task.task_id || event.task_id,
        status: 'queued',
        worker_id: task.worker_id || event.worker_id,
        model: task.model || event.model
      });
      break;
    }
    case 'task_started':
      tui.upsertTask({
        task_id: event.task_id,
        title: event.title,
        status: 'running',
        worker_id: event.worker_id,
        model: event.model
      });
      tui.setActivity(event.title ? `${event.title} on ${event.worker_id}` : 'running worker task');
      break;
    case 'task_delta':
      tui.upsertTask({
        task_id: event.task_id || 'distributed',
        title: event.title || 'Distributed task',
        status: 'running'
      });
      tui.setActivity(event.title ? `streaming ${event.title}` : 'streaming worker task');
      break;
    case 'task_done':
      tui.upsertTask({
        task_id: event.task_id,
        title: event.title,
        status: event.status || 'completed',
        worker_id: event.worker_id,
        model: event.model,
        duration_ms: event.duration_ms,
        error: event.error
      });
      break;
    case 'progress':
      tui.setActivity(event.message || event.stage || '');
      break;
    case 'done':
      if (event.usage) tui.setUsage(event.usage);
      if (Array.isArray(event.tasks) && event.tasks.length) tui.setTasks(event.tasks);
      tui.setActivity('');
      break;
    default:
      break;
  }
}

async function runAsk(config, model, prompt, withRequest) {
  let wrote = false;
  try {
    const answer = await withRequest(
      signal => streamChat(config, model, [{ role: 'user', content: prompt }], signal, delta => {
        stdout.write(delta);
        wrote = true;
      }, progress => stderr.write(`[RACoN] ${progress}\n`)),
      600000
    );
    if (!answer.trim()) throw new Error('RACoN returned no text.');
  } finally {
    if (wrote) stdout.write('\n');
  }
}

async function runPlain(config, model, withRequest, onInterrupt, registerInteractive) {
  let history = [];
  let currentModel = model;
  const turn = async content => {
    const messages = [...history, { role: 'user', content }];
    let wrote = false;
    try {
      const answer = await withRequest(
        signal => streamChat(config, currentModel, messages, signal, delta => {
          stdout.write(delta);
          wrote = true;
        }, progress => stderr.write(`[RACoN] ${progress}\n`)),
        600000
      );
      if (!answer.trim()) throw new Error('RACoN returned no text.');
      history = [...messages, { role: 'assistant', content: answer }];
    } finally {
      if (wrote) stdout.write('\n');
    }
  };

  const interactive = createInterface({ input: stdin, output: stderr, terminal: true, prompt: 'you> ' });
  registerInteractive?.(interactive);
  interactive.on('SIGINT', onInterrupt);
  stderr.write(
    `RACoN ${config.local ? 'local' : 'network'} chat (${safe(currentModel)}). ` +
    'Local tools need the full terminal UI. /help lists commands, /exit quits.\n'
  );
  interactive.prompt();
  try {
    for await (const line of interactive) {
      const content = line.trim();
      if (content === '/exit') break;
      if (content === '/reset' || content === '/clear') {
        history = [];
        stderr.write('History cleared.\n');
      } else if (content === '/help') {
        stderr.write(plainHelp);
      } else if (content === '/status') {
        stderr.write(
          `mode ${config.local ? 'local' : 'network'}  model ${safe(currentModel)}  ` +
          `tools off  messages ${history.filter(item => item.role === 'user').length}\n`
        );
      } else if (content.startsWith('/model ')) {
        currentModel = content.slice(7).trim() || currentModel;
        stderr.write(`Model set to ${safe(currentModel)}.\n`);
      } else if (content) {
        try {
          await turn(content);
        } catch (error) {
          stderr.write(
            error.name === 'AbortError'
              ? 'Request cancelled.\n'
              : `${safe(error.message)}\n`
          );
        }
      }
      if (!interactive.closed) interactive.prompt();
    }
  } finally {
    interactive.close();
  }
}

async function runTui(config, model, options, withRequest, onInterrupt, version) {
  let history = [];
  let toolsEnabled = !options['no-tools'] && !config.local;
  const workspace = await workspaceRoot(options.workspace || process.cwd());
  let activeController = null;

  let tui;
  const registry = createToolRegistry({
    workspace,
    approve: details => tui.requestPermission(details)
  });

  const handlers = {
    onDelta: delta => tui.appendAssistant(delta),
    onStatus: (text, racon) => {
      if (racon?.event === 'visible_status') tui.appendStatus(text);
      else tui.setActivity(text);
    },
    onEvent: event => handleTaskEvent(tui, event),
    onUsage: usage => tui.setUsage(usage),
    onToolStart: call => {
      tui.toolStart(call.function?.name || 'tool', call.function?.arguments || '');
    },
    onToolResult: (call, output) => {
      tui.toolResult(call.function?.name || 'tool', call.function?.arguments || '', output);
    }
  };

  const runTask = async (text, signal) => {
    const messages = [...history, { role: 'user', content: text }];
    let answer = '';
    const result = await streamTurn(
      config,
      'racon-task',
      messages,
      signal,
      {
        onDelta: delta => {
          answer += delta;
          tui.appendAssistant(delta);
        },
        onStatus: (status, racon) => {
          if (racon?.event === 'visible_status') tui.appendStatus(status);
          else tui.setActivity(status);
        },
        onEvent: event => handleTaskEvent(tui, event)
      },
      { maxTokens: 8192 }
    );
    if (!answer.trim()) answer = result.text.trim();
    if (!answer) throw new Error('The distributed task returned no text.');
    history = [...messages, { role: 'assistant', content: answer }];
  };

  const onSubmit = async (text, submitOptions = {}) => {
    if (activeController) {
      tui.setNotice('A request is already running. Press Ctrl+C to cancel it.');
      return;
    }
    tui.setNotice('');
    tui.setBusy(true, submitOptions.task ? 'dispatching to workers' : 'thinking');
    tui.startAssistant();
    activeController = new AbortController();
    try {
      if (submitOptions.task) {
        await withRequest(
          signal => runTask(text, signal),
          900000,
          activeController
        );
      } else {
        const result = await withRequest(
          signal => runAgentTurn({
            config,
            model: tui.state.model,
            history,
            message: text,
            toolsEnabled: tui.state.toolsEnabled,
            registry,
            signal,
            handlers
          }),
          900000,
          activeController
        );
        if (result.aborted) {
          tui.appendStatus('Request cancelled.');
        } else {
          history = result.history || history;
          if (result.text) tui.setUsage(result.usage);
        }
      }
    } catch (error) {
      tui.appendStatus(
        error.name === 'AbortError'
          ? 'Request cancelled.'
          : `${error.name || 'Error'}: ${error.message || error}`
      );
    } finally {
      activeController = null;
      tui.finishAssistant();
      tui.setBusy(false);
      tui.setActivity('');
    }
  };

  const admin = adminToken();
  const refreshing = new Set();
  const settle = (result, fallback = null) => {
    if (!result || result.status !== 'fulfilled') return fallback;
    return result.value;
  };
  const settleError = (result, label) => (
    result && result.status === 'rejected' ? `${label}: ${result.reason?.message || result.reason}` : ''
  );
  const refreshView = async view => {
    if (!tui || refreshing.has(view)) return;
    refreshing.add(view);
    try {
      if (view === 'dashboard') {
        const [health, workerHealth, modelResult, overviewResult, nodesResult] = await Promise.allSettled([
          apiJson(config, '/health', { timeout: 7000 }),
          apiJson(config, '/worker/health', { timeout: 7000 }),
          withRequest(signal => listModels(config, signal), 15000),
          admin ? apiJson(config, '/api/v1/admin/overview', { adminToken: admin, timeout: 9000 }) : Promise.reject(new Error('no admin token')),
          admin ? apiJson(config, '/api/v1/admin/nodes', { adminToken: admin, timeout: 9000 }) : Promise.reject(new Error('no admin token'))
        ]);
        const overview = settle(overviewResult);
        const errors = [
          settleError(health, 'health'),
          settleError(workerHealth, 'worker'),
          settleError(modelResult, 'models')
        ].filter(Boolean);
        tui.setViewData('dashboard', {
          fetchedAt: Date.now(),
          endpoint: config.base,
          health: settle(health),
          workerHealth: settle(workerHealth),
          overview,
          nodes: settle(nodesResult, []) || [],
          models: settle(modelResult, []) || [],
          adminError: admin
            ? settleError(overviewResult, 'admin')
            : 'no admin token set',
          errors
        });
      } else if (view === 'models') {
        try {
          const ids = await withRequest(signal => listModels(config, signal), 15000);
          let catalog = [];
          try {
            catalog = (await loadCatalog(config, { signal: AbortSignal.timeout(8000) })).catalog;
          } catch {}
          tui.setViewData('models', {
            ids,
            serving: servingModelIds(process.env),
            local: discoverLocalGgufModels(process.env).map(model => model.id),
            catalog: catalog.map(entry => entry.id),
            fetchedAt: Date.now()
          });
        } catch (error) {
          tui.setViewData('models', { ids: [], error: error.message, fetchedAt: Date.now() });
        }
      } else if (view === 'workers') {
        const [workerHealth, nodesResult] = await Promise.allSettled([
          apiJson(config, '/worker/health', { timeout: 7000 }),
          admin ? apiJson(config, '/api/v1/admin/nodes', { adminToken: admin, timeout: 9000 }) : Promise.reject(new Error('no admin token'))
        ]);
        tui.setViewData('workers', {
          fetchedAt: Date.now(),
          workerHealth: settle(workerHealth),
          nodes: settle(nodesResult, []) || [],
          adminError: admin ? settleError(nodesResult, 'admin') : 'no admin token set (RACON_ADMIN_TOKEN / AUTH_TOKEN)',
          error: settleError(workerHealth, 'worker')
        });
      } else if (view === 'service') {
        try {
          const status = await serviceStatus();
          tui.setViewData('service', { service: status, fetchedAt: Date.now() });
        } catch (error) {
          tui.setViewData('service', { service: null, error: error.message, fetchedAt: Date.now() });
        }
      }
    } finally {
      refreshing.delete(view);
    }
  };

  tui = createTui({
    version,
    mode: config.local ? 'local' : 'network',
    model,
    workspace,
    endpoint: config.base,
    toolsEnabled,
    onSubmit,
    onCancel: () => {
      activeController?.abort();
      tui.setNotice('Cancelling...');
    },
    onExit: () => {},
    onReset: () => { history = []; },
    onClear: () => {},
    onToolsChanged: value => { toolsEnabled = value; },
    onModelChanged: value => { tui.setModel(value); },
    onViewChange: value => { refreshView(value); },
    onRefresh: value => { refreshView(value); },
    onService: async action => {
      const actions = { install: installService, uninstall: uninstallService, start: startService, stop: stopService };
      const operation = actions[action];
      if (!operation) return { ok: false, message: `Unknown service action: ${action}` };
      const result = await operation();
      await refreshView('service');
      return result;
    },
    onCopy: text => copyText(text, process.platform, { output: stdout }),
    ascii: Boolean(options.ascii)
  });
  tui.state.toolsEnabled = toolsEnabled;
  tui.render();
  if (options.view && options.view !== 'chat') tui.setView(options.view);

  const refreshTimer = setInterval(() => {
    if (!tui.state.busy) refreshView(tui.state.view);
  }, 6000);
  refreshTimer.unref?.();

  const closeTui = () => {
    if (activeController) activeController.abort();
    tui.close(130);
  };
  process.once('SIGINT', closeTui);
  try {
    await tui.done;
  } finally {
    clearInterval(refreshTimer);
    process.off('SIGINT', closeTui);
  }
}

async function runWorker(values) {
  const dataDir = resolveWorkerDataDir();
  if (values.status) {
    const status = await readWorkerStatus(dataDir);
    stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return;
  }
  const coordinatorUrl = await discoverCoordinator({ explicit: values.coordinator || '' });
  if (values.engine) process.env.RACON_WORKER_ENGINE_URL = values.engine;
  const serviceMode = Boolean(values.service) || process.env.RACON_WORKER_SERVICE === '1';
  const logPath = join(dataDir, 'worker-service.log');
  const log = message => {
    const line = `[${new Date().toISOString()}] ${message}\n`;
    if (serviceMode) {
      try {
        mkdirSync(dataDir, { recursive: true });
        appendFileSync(logPath, line);
      } catch {}
    } else {
      stderr.write(line);
    }
  };
  const worker = createWorker({ coordinatorUrl, joinCode: values['join-code'], dataDir, log });
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  log(`RACoN CLI worker · ${worker.state.nodeId} → ${coordinatorUrl}`);
  try {
    await worker.run({ signal: controller.signal });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    log('worker stopped');
  }
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (!value) return 'unknown size';
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${value} B`;
}

function formatProgress() {
  let lastLine = '';
  let lastBucket = -1;
  return {
    update(event = {}) {
      const label = event.label || event.file || '';
      const status = event.status ? `${event.status} ` : '';
      const pct = Math.max(0, Math.min(100, Number(event.percent || 0)));
      const amount = event.total > 0
        ? ` (${formatBytes(event.downloaded)} / ${formatBytes(event.total)})`
        : event.downloaded ? ` (${formatBytes(event.downloaded)})` : '';
      const line = `${status}${label ? `${label} ` : ''}${pct.toFixed(1)}%${amount}`;
      if (stdout.isTTY) {
        if (line !== lastLine) {
          lastLine = line;
          stdout.write(`\r${line.slice(0, 76).padEnd(76)}`);
        }
        return;
      }
      const bucket = pct >= 100 ? 10 : Math.floor(pct / 10);
      if (bucket !== lastBucket) {
        lastBucket = bucket;
        stdout.write(`${line}\n`);
      }
    },
    done() {
      if (stdout.isTTY && lastLine) stdout.write('\n');
      lastLine = '';
      lastBucket = -1;
    }
  };
}

async function restartWorkerIfInstalled() {
  try {
    const status = await serviceStatus();
    if (!status.installed) return null;
    const result = await restartService();
    if (!result.ok) stderr.write(`Worker service restart failed: ${result.message}\n`);
    return result;
  } catch (error) {
    stderr.write(`Worker service restart skipped: ${error.message}\n`);
    return null;
  }
}

async function prepareLlamaRuntime(env, { quiet = false } = {}) {
  const existing = findLlamaServer(env);
  if (existing) return { ok: true, installed: false, path: existing };
  const progress = formatProgress();
  if (!quiet) stdout.write('llama.cpp runtime not found — downloading built-in llama.cpp runtime...\n');
  try {
    const runtime = await ensureLlamaRuntime(env, {
      onStatus: message => { if (!quiet) stdout.write(`${message}\n`); },
      onProgress: event => progress.update(event)
    });
    progress.done();
    if (!runtime.installed) return runtime;
    if (!quiet) stdout.write(`Built-in llama.cpp runtime ready: ${runtime.path}\n`);
    return runtime;
  } catch (error) {
    progress.done();
    stderr.write(`Built-in llama.cpp runtime could not be installed: ${error.message}\n`);
    return { ok: false, installed: false, path: null, error: error.message };
  }
}

async function availableLocalIds(env = process.env) {
  const gguf = discoverLocalGgufModels(env).map(model => ({
    id: model.id,
    kind: 'gguf',
    sizeBytes: model.sizeBytes,
    filename: model.filename
  }));
  const ollama = (await ollamaModels(env)).map(id => ({ id, kind: 'ollama', sizeBytes: 0 }));
  const voice = discoverLocalVoiceModels(env).map(model => ({
    id: model.id,
    kind: 'voice',
    voiceKind: model.voiceKind,
    sizeBytes: model.sizeBytes,
    directory: model.directory
  }));
  return [...gguf, ...ollama, ...voice];
}

async function runVoiceCommand(action, values, rest) {
  const env = process.env;
  if (!action || action === 'status') {
    const status = voiceRuntimeStatus(env);
    const models = discoverLocalVoiceModels(env);
    stdout.write(`Voice runtime: ${status.installed ? 'installed' : 'not installed'} (${status.managed ? 'built-in portable Python' : 'system Python'}; ${status.python})\n`);
    stdout.write(`Voice env dir: ${status.venv}\n`);
    stdout.write(`Voice models:  ${models.length ? models.map(model => `${model.id} (${formatBytes(model.sizeBytes)})`).join(', ') : 'none'}\n`);
    stdout.write('\nOne-command setup: racon-cli voice setup\n');
    stdout.write('  Installs portable Python + packages, downloads both voice models, selects them, restarts the worker.\n');
    stdout.write('Models: faster-whisper-small (public), neutts-mini-1 (HF license + HF_TOKEN).\n');
    return;
  }
  if (action === 'setup' || action === 'install') {
    const onStatus = message => stdout.write(`${message}\n`);
    let status = await ensureVoiceRuntime(env, { onStatus });
    stdout.write(`Voice runtime ready: ${status.python}${status.managed ? ' (built-in portable Python)' : ''}\n`);

    const catalog = (await loadCatalog(null, { signal: AbortSignal.timeout(20000) })).catalog;
    let hfToken = String(
      env.HF_TOKEN || env.HUGGING_FACE_HUB_TOKEN || env.HUGGINGFACE_HUB_TOKEN || ''
    ).trim();
    const missing = [];
    for (const modelId of Object.keys(VOICE_MODEL_SPECS)) {
      const spec = VOICE_MODEL_SPECS[modelId];
      if (discoverLocalVoiceModels(env).some(model => model.id === modelId)) {
        stdout.write(`${spec.label} already installed.\n`);
        continue;
      }
      if (modelId === 'neutts-mini-1' && !hfToken) {
        stdout.write(
          'NeuTTS Mini 1 is gated on Hugging Face. Accept the license at ' +
          'https://huggingface.co/neuphonic/neutts-mini-1 first.\n'
        );
        if (stdin.isTTY) {
          try {
            hfToken = (await readSecretFromStdin(
              'Paste HF read token (hf_..., blank to skip NeuTTS TTS): '
            )).trim();
          } catch (error) {
            hfToken = '';
          }
        }
        if (!hfToken) {
          stderr.write(
            `Skipping ${spec.label}: set HF_TOKEN (or HUGGING_FACE_HUB_TOKEN) and rerun "racon-cli voice setup".\n`
          );
          missing.push(modelId);
          continue;
        }
      }
      const progress = formatProgress();
      try {
        await pullCatalogModel({
          modelId,
          env: hfToken ? { ...env, HF_TOKEN: hfToken } : env,
          catalog,
          markServing: false,
          onStatus,
          onProgress: event => progress.update(event),
          signal: AbortSignal.timeout(45 * 60 * 1000)
        });
        progress.done();
        stdout.write(`Downloaded ${spec.label}.\n`);
      } catch (error) {
        progress.done();
        stderr.write(`Could not download ${modelId}: ${error.message}\n`);
        missing.push(modelId);
      }
    }

    const installed = discoverLocalVoiceModels(env).map(model => model.id);
    if (installed.length) {
      const current = servingModelIds(env);
      if (current.length) {
        const next = [...new Set([...current, ...installed])];
        setServingModels(next, env);
        stdout.write(`Serving model(s): ${next.join(', ')}\n`);
      } else {
        stdout.write('Serving selection: all local models (voice models included automatically).\n');
      }
    }
    const restarted = await restartWorkerIfInstalled();
    if (restarted?.ok) stdout.write(`${restarted.message}\n`);
    stdout.write(`Voice models installed: ${installed.length ? installed.join(', ') : 'none'}\n`);
    if (missing.length) {
      stderr.write(
        `Voice setup incomplete; missing: ${missing.join(', ')}. ` +
        'Install them, then run "racon-cli service restart".\n'
      );
      process.exitCode = 1;
      return;
    }
    stdout.write('Voice setup complete. Open https://racon.metademic.org/chat and use the microphone / Speak toggle.\n');
    return;
  }
  throw new Error('Usage: racon-cli voice [setup|status]');
}

function canonicalLocalId(requested, available) {
  const wanted = normaliseServingId(requested);
  if (!wanted) return '';
  const match = available.find(item =>
    normaliseServingId(item.id) === wanted ||
    (item.filename && normaliseServingId(item.filename) === wanted)
  );
  return match?.id || '';
}

async function runModelsCommand(action, values, rest) {
  const withRequest = async operation => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120000);
    try {
      return await operation(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  };
  const env = process.env;
  const ui = createUi({ ascii: Boolean(values.ascii) });
  const serving = servingModelIds(env);
  const servingSet = new Set(serving.map(normaliseServingId));

  if (action === 'list-local') {
    const models = discoverLocalGgufModels(env);
    const voiceModels = discoverLocalVoiceModels(env);
    if (!models.length && !voiceModels.length) {
      stdout.write(`No local models found. Search dirs:\n${modelSearchDirs(env).map(safe).join('\n')}\n`);
      stdout.write('Install one with: racon-cli models pull <catalog-id>\n');
      stdout.write('Or import your own: racon-cli models import <path.gguf>\n');
      stdout.write('Voice models: racon-cli models pull faster-whisper-small | neutts-mini-1\n');
      return;
    }
    for (const model of models) {
      const mark = servingSet.has(normaliseServingId(model.id)) ? '  [serving]' : '';
      stdout.write(`${model.id}  ${formatBytes(model.sizeBytes)}${mark}\n`);
    }
    for (const model of voiceModels) {
      const mark = servingSet.has(normaliseServingId(model.id)) ? '  [serving]' : '';
      const kind = model.voiceKind === 'stt' ? 'STT' : 'TTS';
      stdout.write(`${model.id}  [${kind}]  ${formatBytes(model.sizeBytes)}${mark}\n`);
    }
    return;
  }
  if (action === 'import') {
    const source = rest[0];
    if (!source) throw new Error('Usage: racon-cli models import <path-to-gguf>');
    const result = importLocalGgufModel(source, env);
    stdout.write(`Imported ${result.filename} (${formatBytes(result.sizeBytes)}) into ${result.directory}\n`);
    await prepareLlamaRuntime(env);
    stdout.write(`Now serving: ${result.id}\n`);
    const restarted = await restartWorkerIfInstalled();
    if (restarted?.ok) stdout.write(`${restarted.message}\n`);
    stdout.write('Switch models later: racon-cli models serve <id> (or run racon-cli models serve)\n');
    return;
  }
  if (action === 'remove') {
    const id = rest[0];
    if (!id) throw new Error('Usage: racon-cli models remove <model-id>');
    const { unlinkSync } = await import('node:fs');
    const voiceModel = discoverLocalVoiceModels(env).find(item => item.id === id);
    if (voiceModel) {
      rmSync(voiceModel.directory, { recursive: true, force: true });
      const next = serving.filter(value => normaliseServingId(value) !== normaliseServingId(voiceModel.id));
      if (next.length !== serving.length) setServingModels(next, env);
      stdout.write(`Removed ${voiceModel.id}\n`);
      await restartWorkerIfInstalled();
      return;
    }
    const models = discoverLocalGgufModels(env);
    const model = models.find(item => item.id === id || item.filename === id);
    if (!model) throw new Error(`Local model not found: ${id}`);
    unlinkSync(model.path);
    const next = serving.filter(value => normaliseServingId(value) !== normaliseServingId(model.id));
    if (next.length !== serving.length) setServingModels(next, env);
    stdout.write(`Removed ${model.filename}\n`);
    await restartWorkerIfInstalled();
    return;
  }
  if (action === 'serving') {
    const status = localModelStatus(env);
    const tags = await ollamaModels(env);
    stdout.write(`Data dir:   ${status.dataDir}\n`);
    stdout.write(`Model dir:  ${status.modelDir}\n`);
    stdout.write(`Serving:    ${serving.length ? serving.join(', ') : 'all available models (none selected)'}\n`);
    stdout.write(
      `llama.cpp:  ${status.llamaServer || 'llama-server not found'}` +
      `${status.llamaRuntime?.managed ? ` (built-in ${status.llamaRuntime.tag || 'runtime'})` : ''}\n`
    );
    stdout.write(`Ollama:     ${status.ollamaUrl} (${tags.length ? `${tags.length} tag(s)` : (await ollamaReachable(env) ? 'running, no models' : 'not reachable')})\n`);
    if (status.models.length) {
      stdout.write('\nLocal GGUF models:\n');
      for (const model of status.models) {
        const mark = servingSet.has(normaliseServingId(model.id)) ? '  [serving]' : '';
        stdout.write(`  ${model.id}  ${formatBytes(model.sizeBytes)}${mark}\n`);
      }
    }
    if (tags.length) {
      stdout.write('\nOllama models:\n');
      for (const tag of tags) {
        const mark = servingSet.has(normaliseServingId(tag)) ? '  [serving]' : '';
        stdout.write(`  ${tag}${mark}\n`);
      }
    }
    if (status.voiceModels && status.voiceModels.length) {
      stdout.write('\nVoice models (STT/TTS):\n');
      for (const model of status.voiceModels) {
        const mark = servingSet.has(normaliseServingId(model.id)) ? '  [serving]' : '';
        const kind = model.voiceKind === 'stt' ? 'STT' : 'TTS';
        stdout.write(`  ${model.id}  [${kind}]  ${formatBytes(model.sizeBytes)}${mark}\n`);
      }
    }
    const voiceStatus = voiceRuntimeStatus(env);
    stdout.write(`Voice runtime: ${voiceStatus.installed ? 'installed' : 'not installed (run: racon-cli voice setup)'}\n`);
    stdout.write('\nChange serving model: racon-cli models serve <id>  (interactive picker: racon-cli models serve)\n');
    stdout.write('Import local GGUF: racon-cli models import <path.gguf>\n');
    stdout.write('Download from catalog: racon-cli models pull <id>\n');
    stdout.write('Voice models: racon-cli models pull faster-whisper-small | neutts-mini-1\n');
    return;
  }
  if (action === 'serve') {
    if (values.all) {
      setServingModels([], env);
      stdout.write('Cleared serving filter; the worker will advertise all available models.\n');
      await restartWorkerIfInstalled();
      return;
    }
    if (!rest.length) {
      if (!stdin.isTTY) throw new Error('Usage: racon-cli models serve <model-id> [...] (or --all; interactive picker needs a TTY)');
      const localOptions = await availableLocalIds(env);
      if (!localOptions.length) {
        throw new Error('No local models found. Run "racon-cli models import <path.gguf>" or "racon-cli models pull <id>".');
      }
      const llamaReady = Boolean(findLlamaServer(env));
      const options = localOptions.map(item => ({
        label: item.id,
        hint: item.kind === 'ollama'
          ? 'Ollama'
          : item.kind === 'voice'
            ? `${item.voiceKind === 'stt' ? 'STT' : 'TTS'} · ${formatBytes(item.sizeBytes)}`
            : `GGUF · ${formatBytes(item.sizeBytes)}${llamaReady ? '' : ' · needs llama.cpp'}`,
        value: item.id,
        recommended: (item.kind === 'ollama' || item.kind === 'voice' || llamaReady) && servingSet.has(normaliseServingId(item.id))
      }));
      options.push({
        label: 'Serve all local models (clear filter)',
        hint: 'Advertise every locally available model',
        value: '__all__'
      });
      let picked;
      try {
        const recommendedIndex = options.findIndex(option => option.recommended);
        const fallbackIndex = recommendedIndex >= 0
          ? recommendedIndex
          : (llamaReady ? 0 : Math.max(0, localOptions.findIndex(item => item.kind === 'ollama')));
        picked = await ui.menu({
          title: 'Change serving model',
          subtitle: 'Select what this worker should advertise.',
          options,
          defaultIndex: fallbackIndex
        });
      } finally {
        ui.close();
      }
      if (picked === '__all__') {
        setServingModels([], env);
        stdout.write('Cleared serving filter; the worker will advertise all available models.\n');
        await restartWorkerIfInstalled();
        return;
      }
      const pickedLocal = discoverLocalGgufModels(env).find(model => model.id === picked);
      if (pickedLocal) {
        ensureLocalGgufInModelDir(pickedLocal.path, env);
        if (!findLlamaServer(env)) await prepareLlamaRuntime(env);
      }
      setServingModels([picked], env);
      stdout.write(`Serving model(s): ${picked}\n`);
      const restarted = await restartWorkerIfInstalled();
      if (restarted?.ok) stdout.write(`${restarted.message}\n`);
      return;
    }
    const available = await availableLocalIds(env);
    const selected = [];
    for (const requested of rest) {
      const canonical = canonicalLocalId(requested, available);
      if (!canonical) {
        throw new Error(`Model '${requested}' is not installed locally. Run "racon-cli models pull ${requested}" or "racon-cli models list-local".`);
      }
      const pickedLocal = discoverLocalGgufModels(env).find(model => model.id === canonical);
      if (pickedLocal) ensureLocalGgufInModelDir(pickedLocal.path, env);
      if (!selected.includes(canonical)) selected.push(canonical);
    }
    if (selected.some(id => discoverLocalGgufModels(env).some(model => model.id === id)) && !findLlamaServer(env)) {
      await prepareLlamaRuntime(env);
    }
    setServingModels(selected, env);
    stdout.write(`Serving model(s): ${selected.join(', ')}\n`);
    const restarted = await restartWorkerIfInstalled();
    if (restarted?.ok) stdout.write(`${restarted.message}\n`);
    return;
  }

  let config = null;
  try {
    config = await withRequest(signal => connect(values, env, signal));
  } catch (error) {
    if (action === 'pull' || action === 'catalog') {
      if (!error.message.includes('No RACoN credentials')) throw error;
    } else {
      throw error;
    }
  }
  if (action === 'catalog') {
    const { catalog: entries, source } = await loadCatalog(config, { signal: AbortSignal.timeout(20000) });
    if (!entries.length) { stdout.write('Catalog is empty.\n'); return; }
    const available = await availableLocalIds(env);
    const localIds = new Set(available.map(item => normaliseServingId(item.id)));
    stdout.write(`Model Hub catalog (${source}) — pull with: racon-cli models pull <id>\n\n`);
    for (const entry of entries) {
      const tier = entry.hardware_tier || 'any';
      const engineId = servingIdForEntry(entry);
      const installed = entry.is_installed || localIds.has(normaliseServingId(engineId)) ||
        (entry.ollama_tag && localIds.has(normaliseServingId(entry.ollama_tag)));
      const servingMark = servingSet.has(normaliseServingId(engineId)) ? ' [serving]' : '';
      const size = entry.size_bytes ? formatBytes(entry.size_bytes) : entry.size_display || '';
      stdout.write(`${entry.id}  ${tier}  ${size}${installed ? ' [installed]' : ''}${servingMark}\n`);
      if (entry.description) stdout.write(`    ${entry.description}\n`);
    }
    return;
  }
  if (action === 'pull') {
    const modelId = rest[0];
    if (!modelId) throw new Error('Usage: racon-cli models pull <catalog-id> (see: racon-cli models catalog)');
    const progress = formatProgress();
    try {
      const result = await pullCatalogModel({
        config,
        modelId,
        env,
        onStatus: message => stdout.write(`${message}\n`),
        onProgress: event => progress.update(event),
        signal: AbortSignal.timeout(45 * 60 * 1000)
      });
      progress.done();
      stdout.write(`Saved and selected for serving: ${result.modelId}\n`);
      if (result.directory) stdout.write(`Model dir: ${result.directory}\n`);
      if (isVoiceModelId(result.modelId)) {
        if (result.voiceRuntime) stdout.write(`Voice runtime ready: ${result.voiceRuntime.python}\n`);
        else stderr.write('Voice runtime is not ready. Run "racon-cli voice setup" before serving voice models.\n');
        const spec = VOICE_MODEL_SPECS[result.modelId];
        stdout.write(`Serve with: racon-cli models serve ${result.modelId}\n`);
        stdout.write(`Task type: ${spec?.voiceKind === 'stt' ? 'STT (speech-to-text)' : 'TTS (text-to-speech)'}\n`);
      } else if (result.engine !== 'ollama' && !findLlamaServer(env) && !(await ollamaReachable(env))) {
        await prepareLlamaRuntime(env);
      }
      const restarted = await restartWorkerIfInstalled();
      if (restarted?.ok) stdout.write(`${restarted.message}\n`);
      return;
    } finally {
      progress.done();
    }
  }
  throw new Error('Usage: racon-cli models [catalog|pull <id>|serving|serve <id>|list-local|import <path>|remove <id>]');
}

async function readSecretFromStdin(promptText) {
  if (!stdin.isTTY) {
    let value = '';
    stdin.setEncoding('utf8');
    for await (const chunk of stdin) value += chunk;
    return value.trim();
  }
  return new Promise((resolve, reject) => {
    let value = '';
    stderr.write(promptText);
    try { stdin.setRawMode(true); } catch {}
    stdin.resume();
    stdin.setEncoding('utf8');
    const cleanup = () => {
      stdin.off('data', onData);
      try { stdin.setRawMode(false); } catch {}
      stdin.pause();
      stderr.write('\n');
    };
    const onData = chunk => {
      for (const rawChar of String(chunk)) {
        if (rawChar === '\u0003') {
          cleanup();
          reject(new Error('Cancelled.'));
          return;
        }
        if (rawChar === '\r' || rawChar === '\n') {
          cleanup();
          resolve(value.trim());
          return;
        }
        if (rawChar === '\u007f' || rawChar === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        if (rawChar >= ' ') value += rawChar;
      }
    };
    stdin.on('data', onData);
  });
}

async function runLoginCommand(values) {
  if (values.local) throw new Error('--local cannot be used with login.');
  if (!stdin.isTTY) {
    // Read piped key silently.
  } else {
    stderr.write('Paste your RACoN API key from Chat → Profile → API keys.\n');
  }
  const pasted = await readSecretFromStdin('API key (rk_...): ');
  const key = String(pasted || '')
    .replace(/\x1b\[20[01]~/g, '')
    .trim()
    .replace(/^["']|["']$/g, '');
  if (!/^rk_[A-Za-z0-9_-]{20,}$/.test(key)) {
    throw new Error('That does not look like a RACoN API key (expected rk_...). Create one in Chat → Profile → API keys.');
  }
  const base = String(
    values.url || process.env.RACON_GATEWAY_URL || process.env.RACON_API_BASE || 'https://racon.metademic.org'
  ).trim();
  const env = { ...process.env, RACON_API_KEY: key, RACON_CLIENT_TOKEN: '', RACON_GATEWAY_URL: base, RACON_API_BASE: '' };
  const candidate = await connect({ url: base, 'allow-http': values['allow-http'] }, env, AbortSignal.timeout(15000));
  try {
    await listModels(candidate, AbortSignal.timeout(15000));
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      throw new Error('That API key was rejected. Create a new key in Chat → Profile → API keys.');
    }
    if (error.status === 409) {
      throw new Error('This API key is already running on another device. Stop the racon-cli agent on that device first.');
    }
    throw error;
  }
  const dir = resolveWorkerDataDir(env);
  mkdirSync(dir, { recursive: true });
  const target = join(dir, 'cli-auth.json');
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ url: candidate.base, api_key: key }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, target);
  const restarted = await restartWorkerIfInstalled();
  const shortDevice = String(candidate.deviceId || '').slice(0, 8) || 'this-device';
  stdout.write(`Saved API key for ${candidate.base}\n`);
  stdout.write(`This key is bound to device ${shortDevice} and one running CLI at a time.\n`);
  if (restarted?.ok) {
    stdout.write('Worker service restarted — this node will re-enroll under the signed-in account.\n');
  }
}

async function runLogoutCommand() {
  const dir = resolveWorkerDataDir();
  const target = join(dir, 'cli-auth.json');
  if (existsSync(target)) {
    rmSync(target, { force: true });
    stdout.write(`Removed saved API key (${target}).\n`);
  } else {
    stdout.write('No pasted API key is saved.\n');
  }
}

async function runSetupCommand(values) {
  const env = process.env;
  const ui = createUi({ ascii: Boolean(values.ascii) });
  const progress = formatProgress();
  const local = discoverLocalGgufModels(env);
  let llamaReady = Boolean(findLlamaServer(env));
  const serving = servingModelIds(env);
  const requested = String(values['serve-model'] || values.model || '').trim();
  const importPath = String(values.import || '').trim();
  const interactive = Boolean(stdin.isTTY && stdout.isTTY && !values.yes && !requested && !importPath);
  const catalogState = { loaded: false, catalog: null, config: null };
  const getCatalog = async () => {
    if (!catalogState.loaded) {
      try {
        catalogState.config = await connect(values, env, AbortSignal.timeout(15000));
      } catch (error) {
        stderr.write(`Note: ${error.message}\n`);
      }
      const { catalog } = await loadCatalog(catalogState.config, { signal: AbortSignal.timeout(20000) });
      catalogState.catalog = catalog;
      catalogState.loaded = true;
    }
    return catalogState.catalog;
  };
  const pullSetupModel = async modelId => {
    const catalog = await getCatalog();
    const result = await pullCatalogModel({
      config: catalogState.config,
      modelId,
      env,
      catalog,
      onStatus: message => stdout.write(`${message}\n`),
      onProgress: event => progress.update(event)
    });
    progress.done();
    chosen = result.modelId;
    if (!isVoiceModelId(result.modelId) && result.engine !== 'ollama' && !findLlamaServer(env)) {
      const runtime = await prepareLlamaRuntime(env);
      llamaReady = Boolean(runtime.ok) || Boolean(findLlamaServer(env));
    }
    return result;
  };
  let chosen = '';
  try {
    if (importPath) {
      const result = importLocalGgufModel(importPath, env);
      if (!findLlamaServer(env)) {
        const runtime = await prepareLlamaRuntime(env);
        llamaReady = Boolean(runtime.ok) || Boolean(findLlamaServer(env));
      }
      chosen = result.id;
      stdout.write(`Imported ${result.filename} (${formatBytes(result.sizeBytes)}) into ${result.directory}\n`);
      stdout.write(`Selected local model: ${chosen}\n`);
      if (!llamaReady) {
        stderr.write(`Warning: ${chosen} is a GGUF file but llama-server is not available yet. Install llama.cpp or keep the built-in runtime available.\n`);
      }
    } else if (interactive) {
      ui.banner('setup', 'Pick a model, import your own GGUF, or select the worker service.');
      const ollamaIds = await ollamaModels(env).catch(() => []);
      const servingSet = new Set(serving.map(normaliseServingId));
      const hasServableLocal = llamaReady && local.length > 0;
      const options = [];
      if (local.length || ollamaIds.length) {
        const counts = [
          local.length ? `${local.length} GGUF${llamaReady ? '' : ' (needs llama.cpp)'}` : '',
          ollamaIds.length ? `${ollamaIds.length} Ollama` : ''
        ].filter(Boolean).join(' · ');
        options.push({
          label: 'Use an installed local model',
          hint: counts,
          value: 'existing',
          recommended: hasServableLocal || ollamaIds.length > 0
        });
      }
      options.push({
        label: 'Import a local GGUF file',
        hint: llamaReady ? 'Choose a .gguf model already on this PC' : 'Choose a .gguf (install llama.cpp to serve it)',
        value: 'import'
      });
      options.push({
        label: 'Download a model from the Model Hub',
        hint: 'Verified HTTPS download with progress',
        value: 'download',
        recommended: !hasServableLocal && !ollamaIds.length
      });
      if (serving.length) {
        options.push({
          label: 'Keep current serving selection',
          hint: serving.join(', '),
          value: 'keep'
        });
      }
      options.push({
        label: 'Skip model setup',
        hint: 'Only install/start the worker service',
        value: 'skip'
      });
      const defaultIndex = Math.max(0, options.findIndex(option => option.recommended));
      const action = await ui.menu({
        title: 'What should this PC serve?',
        subtitle: 'Change this anytime with: racon-cli models serve <id>',
        options,
        defaultIndex
      });
      if (action === 'existing') {
        const choices = [
          ...local.map(model => ({
            label: model.id,
            hint: `GGUF · ${formatBytes(model.sizeBytes)}${llamaReady ? '' : ' · needs llama.cpp'}`,
            value: model.id,
            recommended: llamaReady && servingSet.has(normaliseServingId(model.id))
          })),
          ...ollamaIds.map(id => ({
            label: id,
            hint: 'Ollama',
            value: id,
            recommended: servingSet.has(normaliseServingId(id)) || (!llamaReady && !servingSet.size)
          }))
        ];
        const recommendedIndex = choices.findIndex(option => option.recommended);
        const fallbackIndex = recommendedIndex >= 0
          ? recommendedIndex
          : (llamaReady ? 0 : Math.max(0, choices.findIndex(option => option.hint === 'Ollama')));
        chosen = await ui.menu({
          title: 'Choose a local model',
          subtitle: 'The worker will advertise this model to the network.',
          options: choices,
          defaultIndex: fallbackIndex
        });
        const chosenLocal = local.find(model => model.id === chosen);
        if (chosenLocal) {
          ensureLocalGgufInModelDir(chosenLocal.path, env);
          if (!findLlamaServer(env)) {
            const runtime = await prepareLlamaRuntime(env);
            llamaReady = Boolean(runtime.ok) || Boolean(findLlamaServer(env));
          }
          if (!llamaReady) {
            stderr.write(`Warning: ${chosen} is selected, but llama-server is not available yet. Install llama.cpp or keep the built-in runtime available.\n`);
          }
        }
        setServingModels([chosen], env);
        stdout.write(`Selected local model: ${chosen}\n`);
      } else if (action === 'import') {
        const source = await ui.ask('Path to GGUF file:');
        if (!source) throw new Error('No GGUF file path provided.');
        const result = importLocalGgufModel(source, env);
        if (!findLlamaServer(env)) {
          const runtime = await prepareLlamaRuntime(env);
          llamaReady = Boolean(runtime.ok) || Boolean(findLlamaServer(env));
        }
        chosen = result.id;
        stdout.write(`Imported ${result.filename} (${formatBytes(result.sizeBytes)}) into ${result.directory}\n`);
        stdout.write(`Selected local model: ${chosen}\n`);
        if (!llamaReady) {
          stderr.write('Warning: llama-server is not available yet; install llama.cpp so this imported GGUF can serve inference.\n');
        }
      } else if (action === 'download') {
        const catalog = await getCatalog();
        if (!catalog.length) throw new Error('No downloadable model found in the model catalog.');
        const recommended = defaultCatalogEntry(catalog);
        const choices = catalog.map(entry => {
          const entryId = entry.id;
          const name = entry.display_name || entryId;
          const runtime = entry.runtime === 'ollama' || entry.ollama_tag ? 'Ollama' : 'llama.cpp';
          const size = entry.size_bytes ? formatBytes(entry.size_bytes) : entry.size_display || '';
          const idHint = name === entryId ? '' : ` · ${entryId}`;
          return {
            label: name,
            hint: `${runtime}${size ? ` · ${size}` : ''}${idHint}`,
            value: entryId,
            recommended: recommended && entryId === recommended.id
          };
        });
        const pickedId = await ui.menu({
          title: 'Choose a model to download',
          subtitle: 'The smallest CPU-friendly model is recommended.',
          options: choices,
          defaultIndex: Math.max(0, choices.findIndex(option => option.recommended))
        });
        await pullSetupModel(pickedId);
        stdout.write(`Selected model for serving: ${chosen}\n`);
      } else if (action === 'keep') {
        chosen = serving[0] || '';
        stdout.write(`Keeping current serving selection: ${serving.join(', ')}\n`);
      } else {
        stdout.write('Skipped model setup.\n');
      }
    } else if (requested) {
      const existing = canonicalLocalId(requested, await availableLocalIds(env));
      if (existing) {
        chosen = existing;
        const requestedLocal = local.find(model => model.id === chosen);
        if (requestedLocal) {
          ensureLocalGgufInModelDir(requestedLocal.path, env);
          if (!findLlamaServer(env)) {
            const runtime = await prepareLlamaRuntime(env);
            llamaReady = Boolean(runtime.ok) || Boolean(findLlamaServer(env));
          }
          if (!llamaReady) {
            stderr.write(`Warning: ${chosen} is a GGUF file but llama-server is not available yet. Install llama.cpp or keep the built-in runtime available.\n`);
          }
        }
        setServingModels([chosen], env);
        stdout.write(`Selected local model: ${chosen}\n`);
      } else {
        const catalog = await getCatalog();
        const entry = findCatalogEntry(catalog, requested);
        if (!entry) throw new Error(`Unknown catalog model: ${requested}. Run "racon-cli models catalog" to list models.`);
        await pullSetupModel(requested);
      }
    } else {
      const ollamaIds = await ollamaModels(env).catch(() => []);
      const servingLocal = serving.some(id => local.some(model => normaliseServingId(id) === normaliseServingId(model.id)));
      const servingOllama = serving.some(id => ollamaIds.some(tag => normaliseServingId(tag) === normaliseServingId(id)));
      if (servingLocal && !findLlamaServer(env)) {
        const runtime = await prepareLlamaRuntime(env);
        llamaReady = Boolean(runtime.ok) || Boolean(findLlamaServer(env));
      }
      if (serving.length && servingOllama) {
        chosen = serving[0];
        stdout.write(`Using already selected Ollama serving model: ${chosen}\n`);
      } else if (serving.length && servingLocal && llamaReady) {
        chosen = serving[0];
        stdout.write(`Using already selected serving model: ${chosen}\n`);
      } else if (llamaReady && local.length) {
        chosen = local[0].id;
        ensureLocalGgufInModelDir(local[0].path, env);
        setServingModels([chosen], env);
        stdout.write(`Selected local model: ${chosen}\n`);
      } else if (ollamaIds.length) {
        const preferred = ['smollm2:360m', 'qwen2.5:0.5b', 'llama3.2:1b']
          .map(normaliseServingId)
          .map(id => ollamaIds.find(tag => normaliseServingId(tag) === id))
          .find(Boolean) || ollamaIds[0];
        chosen = preferred;
        setServingModels([chosen], env);
        stdout.write(`Using installed Ollama model: ${chosen}\n`);
      } else if (await ollamaReachable(env)) {
        await pullSetupModel('smollm2:360m');
      } else if (local.length) {
        chosen = local[0].id;
        ensureLocalGgufInModelDir(local[0].path, env);
        setServingModels([chosen], env);
        if (!findLlamaServer(env)) {
          const runtime = await prepareLlamaRuntime(env);
          llamaReady = Boolean(runtime.ok) || Boolean(findLlamaServer(env));
        }
        if (!llamaReady) {
          stderr.write(`Warning: ${chosen} is selected, but llama-server is not available yet. Install llama.cpp or keep the built-in runtime available.\n`);
        }
        stdout.write(`Selected local model: ${chosen}\n`);
      } else {
        const catalog = await getCatalog();
        const entry = defaultCatalogEntry(catalog);
        if (!entry) throw new Error('No downloadable model found in the model catalog.');
        stdout.write(`No local model found; downloading ${entry.id}...\n`);
        await pullSetupModel(entry.id);
      }
    }
  } finally {
    progress.done();
    ui.close();
  }
  let serviceResult = null;
  if (!values['no-service']) {
    serviceResult = await installService();
    stdout.write(`${serviceResult.message}\n`);
    if (!serviceResult.ok) process.exitCode = 1;
  }
  const runtimeReady = Boolean(findLlamaServer(env)) || await ollamaReachable(env);
  if (!runtimeReady) {
    stderr.write('Runtime note: neither llama-server nor Ollama is reachable. Install Ollama (https://ollama.com) or llama.cpp so this PC can serve inference.\n');
  }
  const activeServing = chosen || (serving.length ? serving.join(', ') : '');
  if (stdout.isTTY && !values.yes) {
    ui.panel('Setup complete', [
      ['Serving', activeServing || 'no model selected'],
      ['Service', serviceResult ? (serviceResult.ok ? 'installed · running' : 'installation failed') : 'skipped'],
      ['Change model', 'racon-cli models serve <id>'],
      ['Interactive', 'racon-cli models serve'],
      ['Import GGUF', 'racon-cli models import <path.gguf>'],
      ['Enrollment', 'racon-cli service status']
    ]);
  } else {
    stdout.write(`\nReady: serving ${activeServing || 'no model selected'}\n`);
    stdout.write('Change serving model: racon-cli models serve <id>  (interactive picker: racon-cli models serve)\n');
    stdout.write('Import local GGUF: racon-cli setup --import <path.gguf>  or  racon-cli models import <path.gguf>\n');
    stdout.write('Check enrollment: racon-cli service status\n');
  }
}

function readMeshHeadSummary(dataDir) {
  try {
    const path = join(dataDir, 'mesh-head.json');
    if (!existsSync(path)) return null;
    const raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    if (!raw || typeof raw !== 'object') return null;
    let alive = false;
    if (raw.pid) {
      try { process.kill(Number(raw.pid), 0); alive = true; } catch { alive = false; }
    }
    return {
      alive,
      pid: Number(raw.pid) || 0,
      alias: String(raw.alias || ''),
      port: Number(raw.port) || 0,
      sessionId: String(raw.session_id || ''),
      modelId: String(raw.model_id || '')
    };
  } catch {
    return null;
  }
}

function readDesktopOwnerId(dataDir) {
  try {
    const path = join(dataDir, 'desktop-auth.json');
    if (!existsSync(path)) return '';
    const raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    return String(raw?.user?.id || '').trim();
  } catch {
    return '';
  }
}

async function runMeshCommand(args, values) {
  const action = String(args[0] || 'status').trim().toLowerCase();
  const env = process.env;
  const dataDir = resolveWorkerDataDir();
  if (!['status', 'share', 'nodes', 'clusters'].includes(action)) {
    throw new Error('Usage: racon-cli mesh [status|share on|off|nodes|clusters]');
  }

  if (action === 'share') {
    const mode = String(args[1] || '').trim().toLowerCase();
    if (mode !== 'on' && mode !== 'off') {
      throw new Error('Usage: racon-cli mesh share on|off [--mesh-host HOST] [--mesh-port PORT] [--mesh-threads N]');
    }
    const enabled = mode === 'on';
    if (enabled) {
      const runtime = meshRuntimeStatus(env);
      if (!runtime.rpcServer) {
        stdout.write('RPC runtime not found — preparing built-in llama.cpp RPC runtime...\n');
        const progress = formatProgress();
        try {
          await ensureLlamaRuntime(env, {
            force: true,
            onStatus: message => stdout.write(`${message}\n`),
            onProgress: event => progress.update(event)
          });
        } finally {
          progress.done();
        }
        const after = meshRuntimeStatus(env);
        if (!after.rpcServer) {
          throw new Error(after.reason || 'rpc-server/ggml-rpc-server is not available on this computer.');
        }
      }
    }
    const updates = { enabled };
    if (values['mesh-host'] !== undefined) updates.host = values['mesh-host'];
    if (values['mesh-port'] !== undefined) updates.port = Number(values['mesh-port']);
    if (values['mesh-threads'] !== undefined) updates.threads = Number(values['mesh-threads']);
    const config = saveMeshShareConfig(dataDir, updates, env);
    if (enabled && (!config.enabled || config.error)) {
      throw new Error(config.error || 'Invalid mesh share settings.');
    }
    const restarted = await restartWorkerIfInstalled();
    if (enabled) {
      stdout.write(`Mesh sharing enabled on ${config.endpoint} (host ${config.host}, port ${config.port}, threads ${config.threads}).\n`);
    } else {
      stdout.write('Mesh sharing disabled.\n');
    }
    if (restarted?.ok) stdout.write(`${restarted.message}\n`);
    else if (!restarted) {
      stdout.write('Worker service is not installed; start it with "racon-cli service install" or "racon-cli worker".\n');
    }
    return;
  }

  if (action === 'clusters' || action === 'nodes') {
    const config = await connect(values, env, AbortSignal.timeout(8000));
    if (action === 'clusters') {
      const status = await apiJson(config, '/api/v1/mesh/status', { signal: AbortSignal.timeout(8000) });
      if (!status.enabled) {
        stdout.write('Mesh is disabled on the coordinator (RACON_MESH_ENABLED).\n');
        return;
      }
      const owner = readDesktopOwnerId(dataDir);
      const query = owner ? `?owner_user_id=${encodeURIComponent(owner)}` : '';
      const payload = await apiJson(config, `/api/v1/mesh/clusters${query}`, { signal: AbortSignal.timeout(12000) });
      const clusters = Array.isArray(payload?.clusters) ? payload.clusters : [];
      if (!clusters.length) {
        stdout.write('No mesh clusters.\n');
        return;
      }
      for (const cluster of clusters) {
        stdout.write(
          `${safe(cluster.id)}  ${safe(cluster.name || '')}  model=${safe(cluster.model?.id || '')}  ` +
          `layers=${cluster.model?.total_layers || '?'}  state=${safe(cluster.state || '')}\n`
        );
      }
      return;
    }
    const owner = readDesktopOwnerId(dataDir);
    const payload = await apiJson(config, '/api/v1/nodes', { signal: AbortSignal.timeout(10000) });
    const nodes = (Array.isArray(payload) ? payload : [])
      .filter(node => !owner || node?.owner?.user_id === owner)
      .sort((left, right) => String(left.name || left.id).localeCompare(String(right.name || right.id)));
    if (!nodes.length) {
      stdout.write('No owned nodes found for this account.\n');
      return;
    }
    for (const node of nodes) {
      const rpc = node.capabilities?.rpc_endpoint || '-';
      stdout.write(
        `${node.online ? 'online ' : 'offline'}  ${safe(node.id)}  ${safe(node.name || '')}  rpc=${safe(rpc)}\n`
      );
    }
    return;
  }

  // status
  const share = readMeshShareConfig(dataDir, env);
  const runtime = meshRuntimeStatus(env);
  const worker = await readWorkerStatus(dataDir).catch(() => ({ running: false, present: false }));
  const head = readMeshHeadSummary(dataDir);
  stdout.write(`Mesh sharing: ${share.enabled ? 'on' : 'off'}\n`);
  stdout.write(`Endpoint: ${share.enabled ? share.endpoint : '-'}\n`);
  stdout.write(`RPC server: ${runtime.rpcServer || '(not found)'}\n`);
  stdout.write(`llama server: ${runtime.llamaServer || '(not found)'}\n`);
  stdout.write(`Worker: ${worker.running ? 'running' : worker.present ? 'stopped' : 'not registered'}${worker.node_id ? ` · ${worker.node_id}` : ''}\n`);
  stdout.write(`Worker mesh: ${worker.mesh?.running ? `listening on ${worker.mesh.endpoint}` : worker.mesh?.error || 'not running'}\n`);
  stdout.write(
    head
      ? `Mesh head: ${head.alive ? 'running' : 'stopped'}${head.alias ? ` · ${head.alias}` : ''}${head.port ? ` · 127.0.0.1:${head.port}` : ''}${head.sessionId ? ` · ${head.sessionId}` : ''}\n`
      : 'Mesh head: not running\n'
  );
  try {
    const config = await connect(values, env, AbortSignal.timeout(6000));
    const status = await apiJson(config, '/api/v1/mesh/status', { signal: AbortSignal.timeout(8000) });
    stdout.write(`Coordinator: ${status.enabled ? 'enabled' : 'disabled'} (${config.base})\n`);
  } catch (error) {
    stdout.write(`Coordinator: ${safe(error.message)}\n`);
  }
}

async function runServiceCommand(action) {
  if (action === 'status') {
    stdout.write(`${JSON.stringify(await serviceStatus(), null, 2)}\n`);
    return;
  }
  const actions = {
    install: installService,
    uninstall: uninstallService,
    start: startService,
    stop: stopService,
    restart: restartService
  };
  const operation = actions[action];
  if (!operation) throw new Error('Service action must be install, uninstall, status, start, stop, or restart.');
  const result = await operation();
  (result.ok ? stdout : stderr).write(`${result.message}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

async function main() {
  const pkg = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
  const dotenv = loadDotenv([join(process.cwd(), '.env'), join(resolveWorkerDataDir(), '.env')]);
  for (const [key, value] of Object.entries(dotenv)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    local: { type: 'boolean' }, url: { type: 'string' }, model: { type: 'string' },
    'serve-model': { type: 'string' }, import: { type: 'string' }, all: { type: 'boolean' }, yes: { type: 'boolean' },
    'no-service': { type: 'boolean' },
    view: { type: 'string' },
    workspace: { type: 'string' }, 'no-tools': { type: 'boolean' },
    plain: { type: 'boolean' }, 'no-tui': { type: 'boolean' },
    tui: { type: 'boolean' }, ascii: { type: 'boolean' },
    coordinator: { type: 'string' }, 'join-code': { type: 'string' }, engine: { type: 'string' },
    'mesh-host': { type: 'string' }, 'mesh-port': { type: 'string' }, 'mesh-threads': { type: 'string' },
    status: { type: 'boolean' }, service: { type: 'boolean' },
    'allow-http': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    version: { type: 'boolean', short: 'v' }
  } });
  if (values.help) { stdout.write(help); return; }
  if (values.version) { stdout.write(`${pkg.version}\n`); return; }
  const [command = stdin.isTTY ? 'chat' : 'ask', ...args] = positionals;
  if (!['chat', 'ask', 'models', 'mesh', 'voice', 'worker', 'service', 'setup', 'login', 'logout'].includes(command)) {
    throw new Error('Invalid command. Run racon-cli --help.');
  }
  if ((command === 'chat' || command === 'worker' || command === 'setup' || command === 'login' || command === 'logout') && args.length) {
    throw new Error('Invalid command. Run racon-cli --help.');
  }
  if (command === 'login') {
    await runLoginCommand(values);
    return;
  }
  if (command === 'logout') {
    await runLogoutCommand();
    return;
  }
  if (command === 'setup') {
    await runSetupCommand(values);
    return;
  }
  if (command === 'models' && args.length) {
    const [action, ...rest] = args;
    if (!['catalog', 'pull', 'serving', 'serve', 'list-local', 'import', 'remove'].includes(action)) {
      throw new Error('Usage: racon-cli models [catalog|pull <id>|serving|serve <id>|list-local|import <path>|remove <id>]');
    }
    await runModelsCommand(action, values, rest);
    return;
  }
  if (command === 'mesh') {
    await runMeshCommand(args, values);
    return;
  }
  if (command === 'voice') {
    const [action, ...rest] = args;
    if (action && !['setup', 'install', 'status'].includes(action)) {
      throw new Error('Usage: racon-cli voice [setup|status]');
    }
    await runVoiceCommand(action || 'status', values, rest);
    return;
  }
  if (command === 'service' && !['install', 'uninstall', 'status', 'start', 'stop', 'restart'].includes(args[0])) {
    throw new Error('Usage: racon-cli service install|uninstall|status|start|stop|restart');
  }
  if (command === 'service') {
    await runServiceCommand(args[0]);
    return;
  }
  if (command === 'worker') {
    await runWorker(values);
    return;
  }
  if (values.local && (values.url || values['allow-http'])) {
    throw new Error('--local cannot be combined with --url or --allow-http.');
  }

  let prompt = args.join(' ').trim();
  if (command === 'ask' && !prompt && !stdin.isTTY) {
    stdin.setEncoding('utf8');
    for await (const chunk of stdin) prompt += chunk;
    prompt = prompt.trim();
  }
  if (command === 'ask' && !prompt) throw new Error('Provide a prompt after ask or via stdin.');
  if (command === 'chat' && !stdin.isTTY) {
    throw new Error('Interactive chat needs a terminal. Use racon-cli ask for piped input.');
  }

  let active;
  let interactive;
  const onInterrupt = () => {
    if (active) { active.abort(); return; }
    process.exitCode = 130;
    interactive?.close();
  };
  const withRequest = async (operation, timeout, controller = null) => {
    const local = controller || new AbortController();
    if (!controller) active = local;
    try {
      return await operation(AbortSignal.any([local.signal, AbortSignal.timeout(timeout)]));
    } catch (error) {
      if (local.signal.aborted) throw local.signal.reason;
      throw error;
    } finally {
      if (!controller) active = undefined;
    }
  };
  process.on('SIGINT', onInterrupt);
  try {
    const config = await withRequest(signal => connect(values, process.env, signal), 15000);
    const models = () => withRequest(signal => listModels(config, signal), 15000);
    if (command === 'models') {
      const ids = await models();
      if (ids.length) stdout.write(`${ids.map(safe).join('\n')}\n`);
      else stderr.write('No models are available.\n');
      return;
    }
    const localModels = config.local ? await models() : [];
    const model = values.model?.trim() || (config.local ? localModels[0] : 'racon');
    if (!model) throw new Error('No local models are available. Install one in RACoN Desktop first.');
    if (config.local && !localModels.includes(model)) {
      throw new Error('That model is not installed in the desktop engine. Run racon-cli models --local.');
    }

    if (command === 'ask') {
      await runAsk(config, model, prompt, withRequest);
      return;
    }

    const usePlain = values.plain || values['no-tui'] || process.env.TERM === 'dumb' || (!stdout.isTTY && !values.tui);
    if (usePlain) {
      await runPlain(config, model, withRequest, onInterrupt, value => { interactive = value; });
    } else {
      await runTui(config, model, values, withRequest, onInterrupt, pkg.version);
    }
  } finally {
    process.off('SIGINT', onInterrupt);
  }
}

main().catch(error => {
  stderr.write(`racon-cli: ${error.name === 'AbortError' ? 'Request cancelled.' : safe(error.message)}\n`);
  process.exitCode = error.name === 'AbortError' ? 130 : 1;
});
