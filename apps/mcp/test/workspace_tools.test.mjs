import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspaceTools, readGitDiff } from '../src/workspace_tools.mjs';

const baseConfig = {
  enableTools: true,
  allowWrite: false,
  allowCommands: false,
  maxToolResultChars: 4000,
  maxDiffChars: 4000
};

const readRole = {
  slug: 'tester',
  tools: ['list_files', 'read_file', 'search_files', 'git_status', 'git_diff']
};

const fullRole = {
  slug: 'tester',
  tools: ['list_files', 'read_file', 'search_files', 'git_status', 'git_diff', 'write_file', 'edit_file', 'run_command']
};

async function makeWorkspace() {
  const root = await mkdtemp(join(tmpdir(), 'racon-tools-test-'));
  const workspace = join(root, 'workspace');
  await mkdir(join(workspace, 'src'), { recursive: true });
  await mkdir(join(workspace, 'node_modules'), { recursive: true });
  await writeFile(join(workspace, 'README.md'), '# Test\nneedle in readme\n');
  await writeFile(join(workspace, 'src', 'app.py'), 'def hello():\n    return "needle"\n');
  await writeFile(join(workspace, '.env'), 'SECRET=value\n');
  await writeFile(join(workspace, '.env.example'), 'SECRET=placeholder\n');
  await writeFile(join(workspace, 'node_modules', 'hidden.js'), 'needle should be hidden\n');
  await writeFile(join(workspace, 'creds.pem'), 'private\n');
  return { root, workspace, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('read tools list, read, and search without leaking credentials or ignored dirs', async () => {
  const { workspace, cleanup } = await makeWorkspace();
  try {
    const tools = await createWorkspaceTools({ workspace, role: readRole, config: baseConfig });
    assert.deepEqual(tools.enabled.sort(), ['git_diff', 'git_status', 'list_files', 'read_file', 'search_files']);
    const listing = await tools.execute('list_files', { depth: 2 });
    assert.match(listing, /file README.md/);
    assert.match(listing, /file src\/app.py/);
    assert.match(listing, /file .env.example/);
    assert.doesNotMatch(listing, /\.env$/m);
    assert.doesNotMatch(listing, /node_modules/);
    assert.doesNotMatch(listing, /creds\.pem/);

    const read = await tools.execute('read_file', { path: 'src/app.py' });
    assert.match(read, /1: def hello\(\):/);
    const denied = await tools.execute('read_file', { path: '.env' });
    assert.match(denied, /protected credential file/);
    const escaped = await tools.execute('read_file', { path: '../outside.txt' });
    assert.match(escaped, /outside the workspace/);

    const search = await tools.execute('search_files', { pattern: 'needle' });
    assert.match(search, /src\/app\.py:2:/);
    assert.match(search, /README\.md:2:/);
    assert.doesNotMatch(search, /hidden\.js/);

    const notEnabled = await tools.execute('write_file', { path: 'new.txt', content: 'x' });
    assert.match(notEnabled, /not enabled/);
  } finally {
    await cleanup();
  }
});

test('rejects symlinks that escape the workspace', async () => {
  const { root, workspace, cleanup } = await makeWorkspace();
  try {
    const outside = join(root, 'outside.txt');
    await writeFile(outside, 'outside');
    await symlink(outside, join(workspace, 'link.txt'));
    const tools = await createWorkspaceTools({ workspace, role: readRole, config: baseConfig });
    const result = await tools.execute('read_file', { path: 'link.txt' });
    assert.match(result, /escapes the workspace/);
  } finally {
    await cleanup();
  }
});

test('write and edit require explicit server permission', async () => {
  const { workspace, cleanup } = await makeWorkspace();
  try {
    const config = { ...baseConfig, allowWrite: true };
    const tools = await createWorkspaceTools({ workspace, role: fullRole, config });
    assert.ok(tools.enabled.includes('write_file'));
    assert.ok(!tools.enabled.includes('run_command'));

    const wrote = await tools.execute('write_file', { path: 'notes/new.md', content: 'alpha beta\n' });
    assert.match(wrote, /Wrote 11 bytes/);
    const edited = await tools.execute('edit_file', { path: 'notes/new.md', old_text: 'beta', new_text: 'gamma' });
    assert.match(edited, /Updated notes\/new\.md/);
    const content = await tools.execute('read_file', { path: 'notes/new.md' });
    assert.match(content, /1: alpha gamma/);
    const duplicate = await tools.execute('edit_file', { path: 'README.md', old_text: 'e', new_text: 'E' });
    assert.match(duplicate, /matches more than once/);
    const blocked = await tools.execute('write_file', { path: '.env', content: 'SECRET=x\n' });
    assert.match(blocked, /protected credential files/);
  } finally {
    await cleanup();
  }
});

test('run_command is gated, bounded, and strips credential variables', async () => {
  const { workspace, cleanup } = await makeWorkspace();
  const previous = process.env.RACON_MCP_API_KEY;
  process.env.RACON_MCP_API_KEY = 'topsecretvalue';
  try {
    const config = { ...baseConfig, allowWrite: true, allowCommands: true };
    const tools = await createWorkspaceTools({ workspace, role: fullRole, config });
    const result = await tools.execute('run_command', { command: 'echo hi' });
    assert.match(result, /exit_code: 0/);
    assert.match(result, /hi/);
    const envCheck = await tools.execute('run_command', {
      command: `node -e "console.log(process.env.RACON_MCP_API_KEY || 'hidden')"`
    });
    assert.match(envCheck, /hidden/);
    assert.doesNotMatch(envCheck, /topsecretvalue/);
  } finally {
    if (previous === undefined) delete process.env.RACON_MCP_API_KEY;
    else process.env.RACON_MCP_API_KEY = previous;
    await cleanup();
  }
});

function git(cwd, args) {
  return execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();
}

test('git status and diff work in a repository', async t => {
  const { workspace, cleanup } = await makeWorkspace();
  try {
    try {
      git(workspace, ['init', '-q']);
      git(workspace, ['config', 'user.email', 'test@example.com']);
      git(workspace, ['config', 'user.name', 'Test']);
      await writeFile(join(workspace, 'src', 'app.py'), 'one\n');
      git(workspace, ['add', '.']);
      git(workspace, ['commit', '-q', '-m', 'init']);
      await writeFile(join(workspace, 'src', 'app.py'), 'two\n');
    } catch {
      t.skip('git is not available');
      return;
    }
    const tools = await createWorkspaceTools({ workspace, role: readRole, config: baseConfig });
    const status = await tools.execute('git_status', {});
    assert.match(status, /M src\/app\.py/);
    const diff = await tools.execute('git_diff', {});
    assert.match(diff, /-one/);
    assert.match(diff, /\+two/);
    const direct = await readGitDiff(workspace, { maxChars: 4000 });
    assert.match(direct, /\+two/);
  } finally {
    await cleanup();
  }
});
