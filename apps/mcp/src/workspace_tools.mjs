import { execFile, spawn } from 'node:child_process';
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  COMMAND_TOOLS,
  IGNORED_DIRS,
  READ_TOOLS,
  WRITE_TOOLS
} from './constants.mjs';

const execFileAsync = promisify(execFile);
const MAX_READ_BYTES = 5 * 1024 * 1024;
const MAX_SEARCH_BYTES = 1024 * 1024;
const MAX_LIST_LINES = 400;
const MAX_SEARCH_MATCHES = 80;
const COMMAND_TIMEOUT_MS = 120_000;

export class WorkspaceError extends Error {}

const normalize = value => (process.platform === 'win32' ? value.toLowerCase() : value);

export async function workspaceRoot(directory) {
  const requested = resolve(directory || process.cwd());
  try {
    return await realpath(requested);
  } catch {
    return requested;
  }
}

async function insideRoot(root, candidate) {
  const rel = normalize(relative(root, candidate));
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

export async function resolveWorkspacePath(root, requested, { mustExist = false } = {}) {
  const value = String(requested ?? '.').trim() || '.';
  if (value.includes('\0')) throw new WorkspaceError('Path contains a NUL byte.');
  const candidate = resolve(root, value);
  if (!(await insideRoot(root, candidate))) {
    throw new WorkspaceError(`Path is outside the workspace: ${value}`);
  }
  if (mustExist) {
    const actual = await realpath(candidate).catch(() => null);
    if (!actual) throw new WorkspaceError(`Path does not exist: ${value}`);
    if (!(await insideRoot(root, actual))) {
      throw new WorkspaceError(`Path escapes the workspace through a link: ${value}`);
    }
    return actual;
  }
  const parent = await realpath(dirname(candidate)).catch(() => null);
  if (parent && !(await insideRoot(root, parent))) {
    throw new WorkspaceError(`Path escapes the workspace through a link: ${value}`);
  }
  return candidate;
}

export function displayPath(root, absolute) {
  const rel = relative(root, absolute);
  return rel && !rel.startsWith('..') ? rel.split(sep).join('/') : absolute;
}

export function isProtectedRelative(rel) {
  const normalized = String(rel || '').replace(/\\/g, '/');
  const base = basename(normalized).toLowerCase();
  if (base === '.env' || (base.startsWith('.env.') && !base.endsWith('.example'))) return true;
  if (base === 'chat.env' || base === 'racon.env') return true;
  if (base === 'client.json' || base === 'gateway.json' || base === 'cli-auth.json') return true;
  if (base === 'device-id' || base === 'cert.pem' || base === 'credentials.txt') return true;
  if (base === 'id_rsa' || base === 'id_ed25519') return true;
  if (/\.(pem|key|p12|pfx)$/i.test(base)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i.test(base)) return true;
  if (base.endsWith('.json') && normalized.split('/').includes('cloudflared')) return true;
  return false;
}

function trimOutput(value, limit) {
  const text = String(value ?? '');
  if (!limit || text.length <= limit) return text;
  return `${text.slice(0, limit)}\n... truncated ${text.length - limit} chars`;
}

const TOOL_DESCRIPTIONS = {
  list_files: {
    description: 'List files and folders inside the RACoN workspace. Protected credential files are hidden.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Folder path relative to the workspace. Defaults to .' },
        depth: { type: 'integer', minimum: 1, maximum: 4, description: 'Recursion depth. Defaults to 1.' }
      },
      additionalProperties: false
    }
  },
  read_file: {
    description: 'Read a text file inside the RACoN workspace. Returns numbered lines. Secret files are blocked.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the workspace.' },
        start_line: { type: 'integer', minimum: 1, description: 'First line to return.' },
        end_line: { type: 'integer', minimum: 1, description: 'Last line to return.' }
      },
      required: ['path'],
      additionalProperties: false
    }
  },
  search_files: {
    description: 'Search text files in the RACoN workspace for a literal string (case-insensitive) and return matching lines.',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Literal text to search for.' },
        path: { type: 'string', description: 'Folder to search. Defaults to the workspace root.' }
      },
      required: ['pattern'],
      additionalProperties: false
    }
  },
  git_status: {
    description: 'Show the short git status and current branch for the RACoN workspace.',
    parameters: { type: 'object', properties: {}, additionalProperties: false }
  },
  git_diff: {
    description: 'Show the unstaged or staged git diff for the RACoN workspace, optionally for one path or a stat summary.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional file or folder path relative to the workspace.' },
        staged: { type: 'boolean', description: 'Show staged changes (git diff --cached). Defaults to false.' },
        stat: { type: 'boolean', description: 'Show a diff stat summary. Defaults to false.' }
      },
      additionalProperties: false
    }
  },
  write_file: {
    description: 'Create or replace a file inside the RACoN workspace. Only available when server write access is enabled.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the workspace.' },
        content: { type: 'string', description: 'Complete file content.' }
      },
      required: ['path', 'content'],
      additionalProperties: false
    }
  },
  edit_file: {
    description: 'Replace one exact occurrence of old_text with new_text in a workspace file. Only available when server write access is enabled.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path relative to the workspace.' },
        old_text: { type: 'string', description: 'Exact text to replace. Must match once.' },
        new_text: { type: 'string', description: 'Replacement text.' }
      },
      required: ['path', 'old_text', 'new_text'],
      additionalProperties: false
    }
  },
  run_command: {
    description: 'Run a shell command inside the RACoN workspace. Only available when server command execution is explicitly enabled.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command to run.' },
        cwd: { type: 'string', description: 'Working folder relative to the workspace. Defaults to the root.' }
      },
      required: ['command'],
      additionalProperties: false
    }
  }
};

function sanitizedEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/(TOKEN|SECRET|PASSWORD|API_KEY|AUTH_KEY|CREDENTIAL|PRIVATE_KEY|COOKIE)/i.test(key)) continue;
    env[key] = value;
  }
  env.RACON_CLI_TOOL = '1';
  return env;
}

function runCommand(command, cwd, maxChars) {
  return new Promise(resolvePromise => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      env: sanitizedEnv()
    });
    let stdout = '';
    let stderr = '';
    let finished = false;
    const finish = payload => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolvePromise(trimOutput(payload, maxChars));
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(`Command timed out after ${COMMAND_TIMEOUT_MS / 1000}s.`);
    }, COMMAND_TIMEOUT_MS);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (stdout.length < maxChars * 2) stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      if (stderr.length < maxChars * 2) stderr += chunk;
    });
    child.on('error', error => finish(`Command failed: ${error.message}`));
    child.on('close', code => {
      const parts = [`exit_code: ${code ?? 'null'}`];
      if (stdout.trim()) parts.push(`stdout:\n${stdout}`);
      if (stderr.trim()) parts.push(`stderr:\n${stderr}`);
      finish(parts.join('\n'));
    });
  });
}

async function walk(root, start, depth, visitor) {
  let entries;
  try {
    entries = await readdir(start, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const path = join(start, entry.name);
    const rel = displayPath(root, path);
    if (entry.isDirectory()) {
      await visitor(path, true, rel);
      if (depth > 1) await walk(root, path, depth - 1, visitor);
    } else if (entry.isFile()) {
      if (isProtectedRelative(rel)) continue;
      await visitor(path, false, rel);
    }
  }
}

export async function createWorkspaceTools({ workspace, role, config }) {
  const root = await workspaceRoot(workspace);
  const requested = new Set(role?.tools || []);
  const allowed = new Set();
  if (config.enableTools) {
    for (const tool of requested) {
      if (READ_TOOLS.includes(tool)) allowed.add(tool);
      else if (WRITE_TOOLS.includes(tool) && config.allowWrite) allowed.add(tool);
      else if (COMMAND_TOOLS.includes(tool) && config.allowCommands) allowed.add(tool);
    }
  }
  const ordered = [...READ_TOOLS, ...WRITE_TOOLS, ...COMMAND_TOOLS];
  const enabled = ordered.filter(tool => allowed.has(tool));
  const enabledSet = new Set(enabled);
  const denied = [...requested].filter(tool => !enabledSet.has(tool));
  const definitions = enabled.map(name => ({
    type: 'function',
    function: { name, ...TOOL_DESCRIPTIONS[name] }
  }));

  async function listFiles(args) {
    const folder = await resolveWorkspacePath(root, args.path ?? '.', { mustExist: true });
    const info = await stat(folder);
    if (!info.isDirectory()) throw new WorkspaceError('list_files requires a folder path.');
    const depth = Math.max(1, Math.min(4, Number(args.depth) || 1));
    const lines = [];
    await walk(root, folder, depth, (path, directory, rel) => {
      if (lines.length >= MAX_LIST_LINES) return;
      lines.push(`${directory ? 'dir ' : 'file'} ${rel}`);
    });
    return lines.length ? lines.join('\n') : '(empty folder)';
  }

  async function readText(args) {
    const file = await resolveWorkspacePath(root, args.path, { mustExist: true });
    const rel = displayPath(root, file);
    if (isProtectedRelative(rel)) throw new WorkspaceError(`Access denied for protected credential file: ${rel}`);
    const info = await stat(file);
    if (!info.isFile()) throw new WorkspaceError('read_file requires a file path.');
    if (info.size > MAX_READ_BYTES) throw new WorkspaceError(`File is too large to read (${info.size} bytes).`);
    const content = await readFile(file, 'utf8');
    const lines = content.split(/\r?\n/);
    const start = Math.max(1, Number(args.start_line) || 1);
    const end = Math.min(lines.length, Number(args.end_line) || lines.length);
    const selected = lines.slice(start - 1, end).map((line, index) => `${start + index}: ${line}`);
    return trimOutput(selected.join('\n'), config.maxToolResultChars);
  }

  async function searchFiles(args) {
    const folder = await resolveWorkspacePath(root, args.path ?? '.', { mustExist: true });
    const needle = String(args.pattern ?? '');
    if (!needle) throw new WorkspaceError('search_files requires a pattern.');
    const lowered = needle.toLowerCase();
    const matches = [];
    const visit = async path => {
      if (matches.length >= MAX_SEARCH_MATCHES) return;
      const rel = displayPath(root, path);
      if (isProtectedRelative(rel)) return;
      try {
        const info = await stat(path);
        if (!info.isFile() || info.size > MAX_SEARCH_BYTES) return;
        const content = await readFile(path, 'utf8');
        if (content.includes('\0')) return;
        const lines = content.split(/\r?\n/);
        for (let index = 0; index < lines.length && matches.length < MAX_SEARCH_MATCHES; index += 1) {
          if (lines[index].toLowerCase().includes(lowered)) {
            matches.push(`${rel}:${index + 1}: ${lines[index].trim()}`);
          }
        }
      } catch {
        // skip binary or unreadable files
      }
    };
    await walk(root, folder, 4, async (path, directory) => {
      if (!directory) await visit(path);
    });
    return matches.length ? trimOutput(matches.join('\n'), config.maxToolResultChars) : `No matches for ${JSON.stringify(needle)}.`;
  }

  async function gitStatus() {
    const { stdout, stderr } = await execFileAsync('git', ['-C', root, 'status', '--short', '--branch'], {
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024
    });
    const output = `${stdout || ''}${stderr || ''}`.trim();
    return trimOutput(output || '(clean)', config.maxToolResultChars);
  }

  async function gitDiff(args) {
    const argv = ['-C', root, 'diff', '--no-color'];
    if (args.staged) argv.push('--cached');
    if (args.stat) argv.push('--stat');
    if (args.path) {
      const target = await resolveWorkspacePath(root, args.path, { mustExist: false });
      argv.push('--', displayPath(root, target));
    }
    const { stdout, stderr } = await execFileAsync('git', argv, {
      timeout: 20_000,
      maxBuffer: 8 * 1024 * 1024
    });
    const output = `${stdout || ''}${stderr ? `\n${stderr}` : ''}`.trim();
    return trimOutput(output || 'No diff.', Math.min(config.maxDiffChars, config.maxToolResultChars));
  }

  async function write(args) {
    const file = await resolveWorkspacePath(root, args.path);
    const rel = displayPath(root, file);
    if (isProtectedRelative(rel)) throw new WorkspaceError(`Writes to protected credential files are blocked: ${rel}`);
    const content = String(args.content ?? '');
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content, 'utf8');
    return `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${rel}.`;
  }

  async function edit(args) {
    const file = await resolveWorkspacePath(root, args.path, { mustExist: true });
    const rel = displayPath(root, file);
    if (isProtectedRelative(rel)) throw new WorkspaceError(`Edits to protected credential files are blocked: ${rel}`);
    const oldText = String(args.old_text ?? '');
    const newText = String(args.new_text ?? '');
    if (!oldText) throw new WorkspaceError('edit_file requires a non-empty old_text.');
    const content = await readFile(file, 'utf8');
    const first = content.indexOf(oldText);
    if (first === -1) throw new WorkspaceError('old_text was not found in the file.');
    if (content.indexOf(oldText, first + oldText.length) !== -1) {
      throw new WorkspaceError('old_text matches more than once; provide more context.');
    }
    await writeFile(file, content.slice(0, first) + newText + content.slice(first + oldText.length), 'utf8');
    return `Updated ${rel}.`;
  }

  async function command(args) {
    const commandText = String(args.command ?? '').trim();
    if (!commandText) throw new WorkspaceError('run_command requires a command.');
    const cwd = await resolveWorkspacePath(root, args.cwd ?? '.', { mustExist: true });
    return runCommand(commandText, cwd, config.maxToolResultChars);
  }

  async function execute(name, args = {}) {
    if (!enabledSet.has(name)) {
      return `Error: tool "${name}" is not enabled for role ${role?.slug || 'unknown'}. Enabled tools: ${enabled.join(', ') || 'none'}.`;
    }
    const input = args && typeof args === 'object' ? args : {};
    try {
      switch (name) {
        case 'list_files':
          return await listFiles(input);
        case 'read_file':
          return await readText(input);
        case 'search_files':
          return await searchFiles(input);
        case 'git_status':
          return await gitStatus();
        case 'git_diff':
          return await gitDiff(input);
        case 'write_file':
          return await write(input);
        case 'edit_file':
          return await edit(input);
        case 'run_command':
          return await command(input);
        default:
          return `Error: unknown tool "${name}".`;
      }
    } catch (error) {
      return `Error: ${error.message || error}`;
    }
  }

  return { root, enabled, denied, definitions, execute };
}

export async function readGitDiff(workspace, { staged = false, maxChars = 40_000 } = {}) {
  try {
    const root = await workspaceRoot(workspace);
    const argv = ['-C', root, 'diff', '--no-color'];
    if (staged) argv.push('--cached');
    const { stdout } = await execFileAsync('git', argv, { timeout: 20_000, maxBuffer: 8 * 1024 * 1024 });
    return trimOutput(String(stdout || '').trim(), maxChars);
  } catch {
    return '';
  }
}
