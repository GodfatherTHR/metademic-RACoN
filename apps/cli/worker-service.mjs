#!/usr/bin/env node
/**
 * Lightweight worker entry used by the startup service and the desktop app.
 *
 * Kept free of the pi-agent/TUI imports in racon.mjs so a packaged desktop app can
 * bundle the worker core (worker.mjs/voice.mjs/llama.mjs/models.mjs) without the agent
 * runtime and its dependency tree.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  createWorker,
  discoverCoordinator,
  readWorkerStatus,
  resolveWorkerDataDir
} from './worker.mjs';

function parseArgs(argv) {
  const args = { service: false, status: false, coordinator: '', 'join-code': '', engine: '' };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--service') args.service = true;
    else if (value === '--status') args.status = true;
    else if (value === '--coordinator') args.coordinator = argv[++index] || '';
    else if (value === '--join-code') args['join-code'] = argv[++index] || '';
    else if (value === '--engine') args.engine = argv[++index] || '';
    else if (value.startsWith('--coordinator=')) args.coordinator = value.slice('--coordinator='.length);
    else if (value.startsWith('--join-code=')) args['join-code'] = value.slice('--join-code='.length);
    else if (value.startsWith('--engine=')) args.engine = value.slice('--engine='.length);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dataDir = resolveWorkerDataDir();
  if (args.status) {
    const status = await readWorkerStatus(dataDir);
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return;
  }
  const coordinatorUrl = await discoverCoordinator({ explicit: args.coordinator });
  if (args.engine) process.env.RACON_WORKER_ENGINE_URL = args.engine;
  const serviceMode = args.service || process.env.RACON_WORKER_SERVICE === '1';
  const logPath = join(dataDir, 'worker-service.log');
  const log = message => {
    const line = `[${new Date().toISOString()}] ${message}\n`;
    if (serviceMode) {
      try {
        mkdirSync(dataDir, { recursive: true });
        appendFileSync(logPath, line);
      } catch {
        /* logging must never crash the worker */
      }
    } else {
      process.stderr.write(line);
    }
  };
  const worker = createWorker({
    coordinatorUrl,
    joinCode: args['join-code'],
    dataDir,
    log
  });
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  log(`RACoN worker · ${worker.state.nodeId} → ${coordinatorUrl}`);
  try {
    await worker.run({ signal: controller.signal });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    log('worker stopped');
  }
}

main().catch(error => {
  process.stderr.write(`racon worker: ${error.message || error}\n`);
  process.exitCode = 1;
});
