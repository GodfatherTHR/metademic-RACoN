#!/usr/bin/env node
/**
 * Stages the self-contained runtime used by the Tauri bundle:
 *   src-tauri/resources/racon_bridge.mjs
 *   src-tauri/resources/cli/{client,models,worker,worker-service,voice,service}.mjs
 *   src-tauri/resources/cli/scripts/voice_runtime.py
 *   src-tauri/resources/node[.exe] + NODE-LICENSE.txt
 *
 * Relative layout works in both places:
 *   repo:          apps/desktop -> ../cli
 *   windows-build: windows-build/app -> ../cli
 */
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cliDir = resolve(appRoot, '..', 'cli');
const resourceDir = join(appRoot, 'src-tauri', 'resources');
const cliTarget = join(resourceDir, 'cli');

const CORE_FILES = [
  'client.mjs',
  'models.mjs',
  'worker.mjs',
  'worker-service.mjs',
  'voice.mjs',
  'llama.mjs',
  'mesh.mjs',
  'service.mjs'
];
const EXTRA_FILES = ['scripts/voice_runtime.py'];

function copyFile(source, target, mode) {
  if (!existsSync(source)) throw new Error(`Missing runtime input: ${source}`);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
  if (mode) {
    try { chmodSync(target, mode); } catch { /* Windows ignores POSIX modes */ }
  }
}

function findNodeLicense(nodePath) {
  const candidates = [
    join(dirname(nodePath), 'LICENSE'),
    join(dirname(nodePath), '..', 'LICENSE'),
    join(dirname(nodePath), '..', '..', 'LICENSE'),
    '/usr/share/doc/nodejs/copyright'
  ];
  return candidates.find(candidate => existsSync(candidate)) || '';
}

function findVendoredNode() {
  const vendorRoot = resolve(appRoot, '..', 'vendor');
  if (!existsSync(vendorRoot)) return '';
  const candidates = [join(vendorRoot, 'node.exe'), join(vendorRoot, 'node', 'node.exe')];
  try {
    for (const entry of readdirSync(vendorRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      candidates.push(join(vendorRoot, entry.name, 'node.exe'));
      const nested = join(vendorRoot, entry.name);
      if (existsSync(nested)) {
        for (const child of readdirSync(nested, { withFileTypes: true })) {
          if (child.isDirectory() && /^node-v/i.test(child.name)) {
            candidates.push(join(nested, child.name, 'node.exe'));
          }
        }
      }
    }
  } catch {
    /* vendor discovery is best-effort */
  }
  return candidates.find(candidate => existsSync(candidate)) || '';
}

function main() {
  if (!existsSync(cliDir)) {
    throw new Error(`CLI source directory not found: ${cliDir}`);
  }
  const bridgeSource = join(appRoot, 'bridge', 'racon_bridge.mjs');
  if (!existsSync(bridgeSource)) {
    throw new Error(`Desktop bridge not found: ${bridgeSource}`);
  }
  const nodeSource =
    process.env.RACON_NODE_BIN ||
    (process.platform === 'win32' ? findVendoredNode() : '') ||
    process.execPath;
  if (!nodeSource || !existsSync(nodeSource)) {
    throw new Error(`Node runtime not found: ${nodeSource}`);
  }

  rmSync(resourceDir, { recursive: true, force: true });
  mkdirSync(cliTarget, { recursive: true });
  mkdirSync(join(cliTarget, 'scripts'), { recursive: true });

  copyFile(bridgeSource, join(resourceDir, 'racon_bridge.mjs'));
  for (const file of CORE_FILES) {
    copyFile(join(cliDir, file), join(cliTarget, file));
  }
  for (const file of EXTRA_FILES) {
    copyFile(join(cliDir, file), join(cliTarget, file));
  }

  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
  copyFile(nodeSource, join(resourceDir, nodeName), process.platform === 'win32' ? 0 : 0o755);
  const licensePath = findNodeLicense(nodeSource);
  if (licensePath) {
    copyFile(licensePath, join(resourceDir, 'NODE-LICENSE.txt'));
  } else {
    writeFileSync(
      join(resourceDir, 'NODE-LICENSE.txt'),
      'Node.js is distributed under the MIT license and third-party licenses.\nSee https://github.com/nodejs/node/blob/main/LICENSE\n'
    );
  }

  const staged = [nodeName, 'racon_bridge.mjs', ...CORE_FILES.map(file => `cli/${file}`), ...EXTRA_FILES.map(file => `cli/${file}`)];
  writeFileSync(
    join(resourceDir, 'runtime-manifest.json'),
    `${JSON.stringify({ staged, platform: process.platform, arch: process.arch }, null, 2)}\n`
  );
  console.log(`RACoN runtime staged: ${staged.length} files in ${resourceDir}`);
  console.log(`  node: ${nodeSource}`);
  console.log(`  cli:  ${cliDir}`);
}

main();
