import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const MAX_READ_CHARS = 12000;
const MAX_OUTPUT_CHARS = 20000;
const MAX_SEARCH_BYTES = 1024 * 1024;
const COMMAND_TIMEOUT_MS = 120000;
const IGNORED = new Set(['.git', 'node_modules', '.venv', 'dist', 'build', '__pycache__', '.pytest_cache']);

export class WorkspaceError extends Error {}

const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;

export async function workspaceRoot(directory = process.cwd()) {
  try {
    return await realpath(resolve(directory));
  } catch {
    return resolve(directory);
  }
}

async function insideRoot(root, candidate) {
  const rel = normalize(relative(root, candidate));
  return (
    rel === '' ||
    (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
  );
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

export const toolSchemas = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files and folders inside the workspace. Use depth 1 for a quick view.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Folder path relative to the workspace. Defaults to .' },
          depth: { type: 'integer', minimum: 1, maximum: 4, description: 'Recursion depth. Defaults to 1.' }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file inside the workspace. Returns numbered lines.',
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
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: 'Search text files in the workspace for a literal string and return matching lines.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Text to search for.' },
          path: { type: 'string', description: 'Folder to search. Defaults to the workspace root.' }
        },
        required: ['pattern'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or replace a file inside the workspace. Requires user approval.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to the workspace.' },
          content: { type: 'string', description: 'Complete file content.' }
        },
        required: ['path', 'content'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace one exact occurrence of old_text with new_text in a workspace file. Requires user approval.',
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
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a shell command inside the workspace. Requires user approval.',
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
  }
];

function trim(text, limit = MAX_OUTPUT_CHARS) {
  const value = String(text ?? '');
  return value.length <= limit ? value : `${value.slice(0, limit)}\n... truncated ${value.length - limit} chars`;
}

async function walk(root, start, depth, visitor) {
  const entries = await readdir(start, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (IGNORED.has(entry.name)) continue;
    const path = join(start, entry.name);
    if (entry.isDirectory()) {
      await visitor(path, true);
      if (depth > 1) await walk(root, path, depth - 1, visitor);
    } else if (entry.isFile()) {
      await visitor(path, false);
    }
  }
}

export function createToolRegistry({ workspace, approve, onEvent }) {
  const root = resolve(workspace);
  const alwaysAllowed = new Set();

  const emit = (type, payload) => onEvent?.({ type, ...payload });

  async function allowed(tool, details) {
    if (alwaysAllowed.has(tool)) return true;
    if (typeof approve !== 'function') return false;
    const verdict = await approve({ tool, ...details });
    if (verdict === 'always') alwaysAllowed.add(tool);
    return verdict === 'once' || verdict === 'always';
  }

  async function listFiles(args) {
    const folder = await resolveWorkspacePath(root, args.path ?? '.', { mustExist: true });
    const info = await stat(folder);
    if (!info.isDirectory()) throw new WorkspaceError('list_files requires a folder path.');
    const depth = Math.max(1, Math.min(4, Number(args.depth) || 1));
    const lines = [];
    await walk(root, folder, depth, (path, directory) => {
      if (lines.length >= 500) return;
      const rel = displayPath(root, path);
      lines.push(`${directory ? 'dir ' : 'file'} ${rel}`);
    });
    return lines.length ? lines.join('\n') : '(empty folder)';
  }

  async function readText(args) {
    const file = await resolveWorkspacePath(root, args.path, { mustExist: true });
    const info = await stat(file);
    if (!info.isFile()) throw new WorkspaceError('read_file requires a file path.');
    const content = await readFile(file, 'utf8');
    const lines = content.split(/\r?\n/);
    const start = Math.max(1, Number(args.start_line) || 1);
    const end = Math.min(lines.length, Number(args.end_line) || lines.length);
    const selected = lines.slice(start - 1, end).map((line, index) => `${start + index}: ${line}`);
    return trim(selected.join('\n'), MAX_READ_CHARS);
  }

  async function search(args) {
    const folder = await resolveWorkspacePath(root, args.path ?? '.', { mustExist: true });
    const needle = String(args.pattern ?? '');
    if (!needle) throw new WorkspaceError('search_files requires a pattern.');
    const lowered = needle.toLowerCase();
    const matches = [];
    await walk(root, folder, 4, (path, directory) => {
      if (directory || matches.length >= 100) return;
      return (async () => {
        try {
          const info = await stat(path);
          if (info.size > MAX_SEARCH_BYTES) return;
          const content = await readFile(path, 'utf8');
          content.split(/\r?\n/).forEach((line, index) => {
            if (matches.length < 100 && line.toLowerCase().includes(lowered)) {
              matches.push(`${displayPath(root, path)}:${index + 1}: ${line.trim()}`);
            }
          });
        } catch {
          // Binary or unreadable files are skipped.
        }
      })();
    });
    return matches.length ? matches.join('\n') : `No matches for ${JSON.stringify(needle)}.`;
  }

  async function write(args) {
    const file = await resolveWorkspacePath(root, args.path);
    const content = String(args.content ?? '');
    if (!(await allowed('write_file', { path: displayPath(root, file), content }))) {
      return 'Permission denied by user. Do not retry the same action; ask what to do instead.';
    }
    emit('tool', { message: `write ${displayPath(root, file)}` });
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content, 'utf8');
    return `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${displayPath(root, file)}.`;
  }

  async function edit(args) {
    const file = await resolveWorkspacePath(root, args.path, { mustExist: true });
    const oldText = String(args.old_text ?? '');
    const newText = String(args.new_text ?? '');
    if (!oldText) throw new WorkspaceError('edit_file requires a non-empty old_text.');
    const content = await readFile(file, 'utf8');
    const first = content.indexOf(oldText);
    if (first === -1) throw new WorkspaceError('old_text was not found in the file.');
    if (content.indexOf(oldText, first + oldText.length) !== -1) {
      throw new WorkspaceError('old_text matches more than once; provide more context.');
    }
    if (!(await allowed('edit_file', { path: displayPath(root, file), old_text: oldText, new_text: newText }))) {
      return 'Permission denied by user. Do not retry the same action; ask what to do instead.';
    }
    emit('tool', { message: `edit ${displayPath(root, file)}` });
    await writeFile(file, content.slice(0, first) + newText + content.slice(first + oldText.length), 'utf8');
    return `Updated ${displayPath(root, file)}.`;
  }

  async function command(args) {
    const commandText = String(args.command ?? '').trim();
    if (!commandText) throw new WorkspaceError('run_command requires a command.');
    const cwd = await resolveWorkspacePath(root, args.cwd ?? '.', { mustExist: true });
    if (!(await allowed('run_command', { command: commandText, cwd: displayPath(root, cwd) }))) {
      return 'Permission denied by user. Do not retry the same action; ask what to do instead.';
    }
    emit('tool', { message: `run ${commandText}` });
    return runCommand(commandText, cwd);
  }

  return {
    root,
    async execute(name, args) {
      const input = args && typeof args === 'object' ? args : {};
      try {
        switch (name) {
          case 'list_files': return await listFiles(input);
          case 'read_file': return await readText(input);
          case 'search_files': return await search(input);
          case 'write_file': return await write(input);
          case 'edit_file': return await edit(input);
          case 'run_command': return await command(input);
          default: return `Unknown tool: ${name}`;
        }
      } catch (error) {
        return `Error: ${error.message || error}`;
      }
    }
  };
}

function runCommand(command, cwd) {
  return new Promise(resolvePromise => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      env: { ...process.env, RACON_CLI_TOOL: '1' }
    });
    let stdout = '';
    let stderr = '';
    let finished = false;
    const finish = payload => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolvePromise(payload);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(`Command timed out after ${COMMAND_TIMEOUT_MS / 1000}s.`);
    }, COMMAND_TIMEOUT_MS);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', error => finish(`Command failed: ${error.message}`));
    child.on('close', code => {
      const parts = [`exit_code: ${code ?? 'null'}`];
      if (stdout.trim()) parts.push(`stdout:\n${trim(stdout)}`);
      if (stderr.trim()) parts.push(`stderr:\n${trim(stderr)}`);
      finish(parts.join('\n'));
    });
  });
}
