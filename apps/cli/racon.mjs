#!/usr/bin/env node
import { appendFileSync, mkdirSync } from 'node:fs';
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
import { installService, serviceStatus, startService, stopService, uninstallService } from './service.mjs';
import { createWorker, discoverCoordinator, readWorkerStatus, resolveWorkerDataDir } from './worker.mjs';

const help = `Usage: racon-cli [chat|ask|models|worker|service] [prompt] [options]

  racon-cli                    Start the interactive agent UI
  racon-cli ask "Hello"        Stream one answer and exit (also accepts stdin)
  racon-cli models             List models available on the selected endpoint
  racon-cli worker             Run this PC as a network worker
  racon-cli service install    Start the worker automatically at sign-in
  racon-cli service status     Show startup service and worker state
  racon-cli service start|stop|uninstall

  --local                      Use the running RACoN Desktop engine only
  --url URL                    Set the network API base URL (with or without /v1)
  --model ID                   Pick a model (network default: racon)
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
  --status                     Print the worker status file as JSON
  -h, --help                   Show help
  -v, --version                Show version

Network credentials come from RACON_API_KEY, RACON_CLIENT_TOKEN, or desktop connection files.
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
        duration_ms: event.duration_ms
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
          tui.setViewData('models', { ids, fetchedAt: Date.now() });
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
    onCopy: text => copyText(text),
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

async function runServiceCommand(action) {
  if (action === 'status') {
    stdout.write(`${JSON.stringify(await serviceStatus(), null, 2)}\n`);
    return;
  }
  const actions = {
    install: installService,
    uninstall: uninstallService,
    start: startService,
    stop: stopService
  };
  const operation = actions[action];
  if (!operation) throw new Error('Service action must be install, uninstall, status, start, or stop.');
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
    view: { type: 'string' },
    workspace: { type: 'string' }, 'no-tools': { type: 'boolean' },
    plain: { type: 'boolean' }, 'no-tui': { type: 'boolean' },
    tui: { type: 'boolean' }, ascii: { type: 'boolean' },
    coordinator: { type: 'string' }, 'join-code': { type: 'string' }, engine: { type: 'string' },
    status: { type: 'boolean' }, service: { type: 'boolean' },
    'allow-http': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    version: { type: 'boolean', short: 'v' }
  } });
  if (values.help) { stdout.write(help); return; }
  if (values.version) { stdout.write(`${pkg.version}\n`); return; }
  const [command = stdin.isTTY ? 'chat' : 'ask', ...args] = positionals;
  if (!['chat', 'ask', 'models', 'worker', 'service'].includes(command)) {
    throw new Error('Invalid command. Run racon-cli --help.');
  }
  if ((command === 'chat' || command === 'models' || command === 'worker') && args.length) {
    throw new Error('Invalid command. Run racon-cli --help.');
  }
  if (command === 'service' && !['install', 'uninstall', 'status', 'start', 'stop'].includes(args[0])) {
    throw new Error('Usage: racon-cli service install|uninstall|status|start|stop');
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
