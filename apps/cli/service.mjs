import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readWorkerStatus, resolveWorkerDataDir } from './worker.mjs';

const execFileAsync = promisify(execFile);

export const SERVICE_TASK_NAME = 'RACoN CLI Worker';
export const SERVICE_LABEL = 'org.metademic.racon.worker';
const SCRIPT_PATH = fileURLToPath(new URL('./worker-service.mjs', import.meta.url));

async function run(command, args, options = {}) {
  try {
    const { stdout = '', stderr = '' } = await execFileAsync(command, args, {
      windowsHide: true,
      timeout: options.timeout || 15000,
      maxBuffer: 1024 * 1024,
      ...options
    });
    return { ok: true, code: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (error) {
    return {
      ok: false,
      code: typeof error.code === 'number' ? error.code : 1,
      stdout: String(error.stdout || ''),
      stderr: String(error.stderr || error.message || '')
    };
  }
}

function isTermux() {
  if (process.platform !== 'linux' && process.platform !== 'android') return false;
  if (process.env.TERMUX_VERSION) return true;
  const prefix = process.env.PREFIX || '';
  return prefix.includes('com.termux') || prefix.includes('/data/data/com.termux');
}

function paths() {
  const dataDir = resolveWorkerDataDir();
  const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  return {
    dataDir,
    script: process.env.RACON_SERVICE_SCRIPT || SCRIPT_PATH,
    node: process.env.RACON_SERVICE_NODE || process.execPath,
    log: join(dataDir, 'worker-service.log'),
    vbs: join(dataDir, 'worker-service.vbs'),
    startup: join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'RACoN CLI Worker.vbs'),
    systemd: join(homedir(), '.config', 'systemd', 'user', 'racon-cli-worker.service'),
    launchd: join(homedir(), 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`),
    termuxLauncher: join(dataDir, 'worker-service.sh'),
    termuxPid: join(dataDir, 'worker-service.pid')
  };
}

function termuxLauncherScript() {
  const info = paths();
  const shell = join(process.env.PREFIX || '/data/data/com.termux/files/usr', 'bin', 'sh');
  return [
    `#!${shell}`,
    '# RACoN worker launcher (Termux: no systemd — wake-lock + nohup).',
    'command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock',
    `nohup "${info.node}" "${info.script}" worker --service >>"${info.log}" 2>&1 &`,
    'echo $! > "' + info.termuxPid + '"',
    ''
  ].join('\n');
}

function vbsQuote(value) {
  return String(value).replaceAll('"', '""');
}

function windowsLauncher() {
  const info = paths();
  const command = `"${info.node}" "${info.script}" worker --service`;
  return [
    'Set shell = CreateObject("WScript.Shell")',
    `shell.Run "${vbsQuote(command)}", 0, False`,
    ''
  ].join('\r\n');
}

export function servicePaths() {
  return paths();
}

export async function installService() {
  const info = paths();
  mkdirSync(info.dataDir, { recursive: true });
  if (process.platform === 'win32') {
    const launcher = windowsLauncher();
    writeFileSync(info.vbs, launcher, 'utf8');
    mkdirSync(dirname(info.startup), { recursive: true });
    writeFileSync(info.startup, launcher, 'utf8');
    await startService();
    return {
      ok: true,
      message: `Installed startup launcher at ${info.startup}; worker starting hidden in the background.\nLog: ${info.log}`
    };
  }
  if (isTermux()) {
    writeFileSync(info.termuxLauncher, termuxLauncherScript(), { encoding: 'utf8', mode: 0o755 });
    await startService();
    return {
      ok: true,
      message: `Installed Termux launcher at ${info.termuxLauncher}; worker starting in the background (wake-lock held).\nLog: ${info.log}`
    };
  }
  if (process.platform === 'linux') {
    mkdirSync(dirname(info.systemd), { recursive: true });
    writeFileSync(info.systemd, [
      '[Unit]',
      'Description=RACoN CLI Worker',
      'After=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      `ExecStart="${info.node}" "${info.script}" worker --service`,
      'Restart=on-failure',
      'RestartSec=5',
      `StandardOutput=append:${info.log}`,
      `StandardError=append:${info.log}`,
      '',
      '[Install]',
      'WantedBy=default.target',
      ''
    ].join('\n'), 'utf8');
    await run('systemctl', ['--user', 'daemon-reload']);
    const enabled = await run('systemctl', ['--user', 'enable', '--now', 'racon-cli-worker.service']);
    if (!enabled.ok) return { ok: false, message: enabled.stderr || 'systemctl enable failed' };
    await run('loginctl', ['enable-linger', process.env.USER || '']);
    return {
      ok: true,
      message: `Installed systemd user service racon-cli-worker.service (enabled at login).\nLog: ${info.log}`
    };
  }
  if (process.platform === 'darwin') {
    mkdirSync(dirname(info.launchd), { recursive: true });
    writeFileSync(info.launchd, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${SERVICE_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${info.node}</string>
    <string>${info.script}</string>
    <string>worker</string>
    <string>--service</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${info.log}</string>
  <key>StandardErrorPath</key><string>${info.log}</string>
</dict>
</plist>
`, 'utf8');
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    const domain = `gui/${uid}`;
    const label = `${domain}/${SERVICE_LABEL}`;
    await run('launchctl', ['bootout', label]);
    let loaded = await run('launchctl', ['bootstrap', domain, info.launchd]);
    if (!loaded.ok) loaded = await run('launchctl', ['load', '-w', info.launchd]);
    if (!loaded.ok) return { ok: false, message: loaded.stderr || 'launchctl bootstrap failed' };
    await run('launchctl', ['enable', label]);
    await run('launchctl', ['kickstart', '-k', label]);
    return { ok: true, message: `Installed and started launch agent ${SERVICE_LABEL} (starts at login).\nLog: ${info.log}` };
  }
  return { ok: false, message: `Unsupported platform: ${process.platform}` };
}

export async function uninstallService() {
  const info = paths();
  await stopService();
  if (process.platform === 'win32') {
    try { rmSync(info.startup, { force: true }); } catch {}
    try { rmSync(info.vbs, { force: true }); } catch {}
    return { ok: true, message: 'Removed the startup launcher and stopped the worker.' };
  }
  if (isTermux()) {
    try { rmSync(info.termuxLauncher, { force: true }); } catch {}
    try { rmSync(info.termuxPid, { force: true }); } catch {}
    return { ok: true, message: 'Removed the Termux worker launcher and stopped the worker.' };
  }
  if (process.platform === 'linux') {
    await run('systemctl', ['--user', 'disable', '--now', 'racon-cli-worker.service']);
    try { rmSync(info.systemd, { force: true }); } catch {}
    await run('systemctl', ['--user', 'daemon-reload']);
    return { ok: true, message: 'Removed racon-cli-worker.service.' };
  }
  if (process.platform === 'darwin') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    await run('launchctl', ['bootout', `gui/${uid}/${SERVICE_LABEL}`]);
    await run('launchctl', ['unload', '-w', info.launchd]);
    try { rmSync(info.launchd, { force: true }); } catch {}
    return { ok: true, message: `Removed ${SERVICE_LABEL}.` };
  }
  return { ok: false, message: `Unsupported platform: ${process.platform}` };
}

export async function startService() {
  if (process.platform === 'win32') {
    const info = paths();
    if (!existsSync(info.vbs)) writeFileSync(info.vbs, windowsLauncher(), 'utf8');
    try {
      const child = spawn('wscript.exe', ['//B', info.vbs], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      child.unref();
      return { ok: true, message: 'Worker started hidden in the background.' };
    } catch (error) {
      return { ok: false, message: `Could not start the worker: ${error.message}` };
    }
  }
  if (isTermux()) {
    const info = paths();
    if (!existsSync(info.termuxLauncher)) {
      writeFileSync(info.termuxLauncher, termuxLauncherScript(), { encoding: 'utf8', mode: 0o755 });
    }
    const result = await run('sh', [info.termuxLauncher]);
    return result.ok
      ? { ok: true, message: 'Worker started in the background (Termux wake-lock held).' }
      : { ok: false, message: result.stderr || 'Termux launcher failed' };
  }
  if (process.platform === 'linux') {
    const result = await run('systemctl', ['--user', 'start', 'racon-cli-worker.service']);
    return result.ok ? { ok: true, message: 'Worker service started.' } : { ok: false, message: result.stderr };
  }
  if (process.platform === 'darwin') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    let result = await run('launchctl', ['kickstart', '-k', `gui/${uid}/${SERVICE_LABEL}`]);
    if (!result.ok) result = await run('launchctl', ['start', SERVICE_LABEL]);
    return result.ok ? { ok: true, message: 'Worker agent started.' } : { ok: false, message: result.stderr };
  }
  return { ok: false, message: `Unsupported platform: ${process.platform}` };
}

export async function restartService() {
  if (process.platform === 'win32') {
    await stopService();
    await new Promise(resolve => setTimeout(resolve, 400));
    return startService();
  }
  if (isTermux()) {
    await stopService();
    await new Promise(resolve => setTimeout(resolve, 400));
    return startService();
  }
  if (process.platform === 'linux') {
    const result = await run('systemctl', ['--user', 'restart', 'racon-cli-worker.service']);
    return result.ok
      ? { ok: true, message: 'Worker service restarted.' }
      : { ok: false, message: result.stderr || 'systemctl restart failed' };
  }
  if (process.platform === 'darwin') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    const kicked = await run('launchctl', ['kickstart', '-k', `gui/${uid}/${SERVICE_LABEL}`]);
    if (kicked.ok) return { ok: true, message: 'Worker agent restarted.' };
    await stopService();
    return startService();
  }
  return { ok: false, message: `Unsupported platform: ${process.platform}` };
}

export async function stopService() {
  const worker = await readWorkerStatus();
  if (worker.running && worker.pid) {
    const pid = Number(worker.pid);
    try { process.kill(pid); } catch {}
    const deadline = Date.now() + 1200;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
        await new Promise(resolve => setTimeout(resolve, 100));
      } catch {
        alive = false;
        break;
      }
    }
    if (alive) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  }
  if (process.platform === 'win32') {
    try {
      if (worker.path && existsSync(worker.path)) {
        const stoppedState = { ...worker, running: false, pid: 0, updated_at: Math.floor(Date.now() / 1000) };
        delete stoppedState.path;
        delete stoppedState.present;
        writeFileSync(worker.path, `${JSON.stringify(stoppedState, null, 2)}\n`, 'utf8');
      }
    } catch {
      /* best effort status cleanup */
    }
    return worker.running
      ? { ok: true, message: 'Worker stopped.' }
      : { ok: true, message: 'Worker is not running.' };
  }
  if (isTermux()) {
    // The pid kill above already stopped the worker; release the wake-lock.
    await run('termux-wake-unlock', []);
    return { ok: true, message: worker.running ? 'Worker stopped.' : 'Worker is not running.' };
  }
  if (process.platform === 'linux') {
    const result = await run('systemctl', ['--user', 'stop', 'racon-cli-worker.service']);
    return result.ok ? { ok: true, message: 'Worker service stopped.' } : { ok: false, message: result.stderr };
  }
  if (process.platform === 'darwin') {
    const result = await run('launchctl', ['stop', SERVICE_LABEL]);
    return result.ok ? { ok: true, message: 'Worker agent stopped.' } : { ok: false, message: result.stderr };
  }
  return { ok: false, message: `Unsupported platform: ${process.platform}` };
}

export async function serviceStatus() {
  const info = paths();
  const worker = await readWorkerStatus(info.dataDir);
  const platformName = process.platform;
  let installed = false;
  let running = false;
  let detail = '';
  if (platformName === 'win32') {
    installed = existsSync(info.startup) || existsSync(info.vbs);
    running = Boolean(worker.running);
    detail = installed
      ? `startup folder launcher · ${running ? 'worker running' : 'worker stopped'}`
      : 'not installed';
  } else if (isTermux()) {
    installed = existsSync(info.termuxLauncher);
    running = Boolean(worker.running);
    detail = installed
      ? `Termux launcher (wake-lock) · ${running ? 'worker running' : 'worker stopped'}`
      : 'not installed';
  } else if (platformName === 'linux') {
    installed = existsSync(info.systemd);
    const active = await run('systemctl', ['--user', 'is-active', 'racon-cli-worker.service']);
    running = worker.running || active.stdout.trim() === 'active';
    detail = installed ? `systemd user unit · ${active.stdout.trim() || 'inactive'}` : 'not installed';
  } else if (platformName === 'darwin') {
    installed = existsSync(info.launchd);
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    let listed = await run('launchctl', ['print', `gui/${uid}/${SERVICE_LABEL}`]);
    if (!listed.ok) listed = await run('launchctl', ['list', SERVICE_LABEL]);
    running = worker.running || listed.ok;
    detail = installed ? `launch agent · ${running ? 'loaded' : 'loaded, not running'}` : 'not installed';
  } else {
    detail = `unsupported platform: ${platformName}`;
  }
  return {
    platform: platformName,
    name: SERVICE_TASK_NAME,
    installed,
    running,
    detail,
    log: info.log,
    script: info.script,
    worker
  };
}

export function serviceSummary(status) {
  const worker = status.worker || {};
  return [
    `service    ${status.installed ? 'installed' : 'not installed'} · ${status.running ? 'running' : 'stopped'}`,
    `detail     ${status.detail}`,
    worker.present
      ? `worker     ${worker.node_id || 'unknown'} · ${worker.trust_state || 'offline'} · ${worker.engine || 'no engine'} · ${worker.completed_tasks || 0} done / ${worker.failed_tasks || 0} failed`
      : 'worker     no status yet (start the service to enroll this PC)',
    status.log ? `log        ${status.log}` : ''
  ].filter(Boolean).join('\n');
}
