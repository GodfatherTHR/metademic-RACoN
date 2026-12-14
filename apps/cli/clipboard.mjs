import { spawn } from 'node:child_process';

const TIMEOUT_MS = 4000;

function run(command, args, text) {
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    } catch (error) {
      finish({ ok: false, error: error.message });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ ok: false, error: 'clipboard command timed out' });
    }, TIMEOUT_MS);
    timer.unref?.();
    child.on('error', error => {
      clearTimeout(timer);
      finish({ ok: false, error: error.message });
    });
    child.on('close', code => {
      clearTimeout(timer);
      finish(code === 0 ? { ok: true } : { ok: false, error: `exit ${code}` });
    });
    try {
      child.stdin.on('error', () => {});
      child.stdin.end(String(text), 'utf8');
    } catch (error) {
      clearTimeout(timer);
      finish({ ok: false, error: error.message });
    }
  });
}

export function clipboardCommands(platform = process.platform) {
  if (platform === 'win32') return [['clip', []]];
  if (platform === 'darwin') return [['pbcopy', []]];
  return [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']]
  ];
}

export async function copyText(text, platform = process.platform) {
  const value = String(text ?? '');
  if (!value) return { ok: false, error: 'nothing to copy' };
  const errors = [];
  for (const [command, args] of clipboardCommands(platform)) {
    const result = await run(command, args, value);
    if (result.ok) return { ok: true, method: command, length: value.length };
    errors.push(`${command}: ${result.error}`);
  }
  return { ok: false, error: errors.join('; '), length: value.length };
}

export function osc52(text) {
  const encoded = Buffer.from(String(text ?? ''), 'utf8').toString('base64');
  return `\x1b]52;c;${encoded}\x07`;
}
