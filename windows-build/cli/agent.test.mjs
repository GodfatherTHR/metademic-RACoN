import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runAgentTurn } from './agent.mjs';
import { streamTurn } from './client.mjs';
import { createToolRegistry, resolveWorkspacePath } from './tools.mjs';
import {
  composerCursor,
  composerReduce,
  createTui,
  displayWidth,
  renderFrame,
  sanitizeText,
  selectionText,
  truncateVisible,
  wrapText
} from './tui.mjs';
import { EventEmitter } from 'node:events';

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'racon-agent-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function sse(res, frames) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

async function fixture(t, handler) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = body ? JSON.parse(body) : null;
    calls.push(parsed);
    await handler(parsed, res, calls.length);
  }).listen(0, '127.0.0.1');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  await once(server, 'listening');
  return { calls, config: { base: `http://127.0.0.1:${server.address().port}`, token: 'test', local: false } };
}

test('display width handles ascii, CJK, emoji, and combining marks', () => {
  assert.equal(displayWidth('hello'), 5);
  assert.equal(displayWidth('你好'), 4);
  assert.equal(displayWidth('🚀'), 2);
  assert.equal(displayWidth('e\u0301'), 1);
  assert.equal(displayWidth('\x1b[31mred\x1b[0m'), 3);
});

test('sanitizeText removes terminal control sequences', () => {
  assert.equal(sanitizeText('hello\x1b[31mred\x1b[0m'), 'hellored');
  assert.equal(sanitizeText('a\x1b]0;title\x07b'), 'ab');
  assert.equal(sanitizeText('keep\nnewlines\tand tabs'), 'keep\nnewlines\tand tabs');
});

test('wrapText respects width and hard-breaks long words', () => {
  assert.deepEqual(wrapText('one two three', 7), ['one two', 'three']);
  assert.deepEqual(wrapText('abcdefgh', 4), ['abcd', 'efgh']);
  assert.deepEqual(wrapText('a\n\nb', 10), ['a', '', 'b']);
});

test('truncateVisible preserves ANSI and fits the width', () => {
  const value = '\x1b[31mhello world\x1b[0m';
  const clipped = truncateVisible(value, 6);
  assert.ok(displayWidth(clipped) <= 6);
  assert.match(clipped, /\x1b\[31m/);
});

test('composer reducer handles submit, newline, history, and scroll', () => {
  const state = {
    composer: 'hello',
    cursor: 5,
    history: [],
    historyIndex: null,
    busy: false,
    scroll: 0
  };
  assert.equal(composerReduce(state, 'enter').submit, 'hello');
  composerReduce(state, 'ctrl+j');
  assert.equal(state.composer, 'hello\n');

  const recalled = {
    composer: '',
    cursor: 0,
    history: ['first', 'second'],
    historyIndex: null,
    busy: false,
    scroll: 0
  };
  composerReduce(recalled, 'up');
  assert.equal(recalled.composer, 'second');
  composerReduce(recalled, 'up');
  assert.equal(recalled.composer, 'first');
  composerReduce(recalled, 'down');
  assert.equal(recalled.composer, 'second');

  const scrolled = {
    composer: '',
    cursor: 0,
    history: [],
    historyIndex: null,
    busy: false,
    scroll: 0
  };
  composerReduce(scrolled, 'pageup');
  assert.ok(scrolled.scroll > 0);
  composerReduce(scrolled, 'ctrl+end');
  assert.equal(scrolled.scroll, 0);
});

test('renderFrame fits the terminal and shows composer, tasks, and jump hint', () => {
  const state = {
    version: '1.5.2',
    mode: 'network',
    model: 'racon',
    workspace: 'F:\\work',
    toolsEnabled: true,
    messages: [
      { role: 'user', text: 'make a todo app' },
      { role: 'assistant', text: 'Working on it.' },
      { role: 'status', text: 'planning' }
    ],
    composer: 'hello',
    cursor: 5,
    history: [],
    historyIndex: null,
    busy: false,
    busySince: Date.now(),
    spinner: '⠋',
    activity: '',
    tasks: new Map([['task-1', { task_id: 'task-1', title: 'Build app', status: 'running', worker_id: 'node-1' }]]),
    usage: { prompt_tokens: 10, completion_tokens: 4 },
    scroll: 0,
    showHelp: false,
    notice: '',
    permission: null
  };

  for (const [width, height] of [[80, 24], [40, 12]]) {
    const frame = renderFrame(state, { width, height, colors: false });
    assert.equal(frame.length, height);
    for (const line of frame) assert.ok(displayWidth(line) <= width, `${width}x${height}: ${line}`);
    const text = frame.join('\n');
    assert.match(text, /RACoN/);
    if (height >= 24) assert.match(text, /you>/);
    assert.match(text, /Tasks/);
    assert.match(text, /> hello/);
  }
  const colored = renderFrame(state, { width: 80, height: 24, colors: true }).join('\n');
  assert.doesNotMatch(colored, /undefined/);
  const scrolled = renderFrame({ ...state, scroll: 1 }, { width: 80, height: 24, colors: false }).join('\n');
  assert.match(scrolled, /Jump to latest/);

  const slash = renderFrame(
    { ...state, composer: '/ta', cursor: 3, scroll: 0 },
    { width: 80, height: 24, colors: false }
  ).join('\n');
  assert.match(slash, /Commands/);
  assert.match(slash, /\/task/);
});

test('composer cursor advances through spaces and wrapped lines', () => {
  const state = { composer: 'ab', cursor: 2 };
  assert.equal(composerCursor(state, 40).col, 2);
  state.composer = 'ab ';
  state.cursor = 3;
  assert.equal(composerCursor(state, 40).col, 3);
  state.composer = 'ab    x';
  state.cursor = 7;
  assert.equal(composerCursor(state, 40).col, 7);
  state.composer = '  indented';
  state.cursor = 2;
  assert.equal(composerCursor(state, 40).col, 2);
  state.composer = 'line one\nline two';
  state.cursor = 15;
  const second = composerCursor(state, 40);
  assert.equal(second.line, 1);
  assert.equal(second.col, 6);
  state.composer = 'x'.repeat(40);
  state.cursor = 40;
  const wrapped = composerCursor(state, 40);
  assert.equal(wrapped.line, 1);
  assert.equal(wrapped.col, 6);
});

test('mouse wheel and modifier arrows scroll the transcript', async () => {
  class FakeInput extends EventEmitter {
    setRawMode() {}
    setEncoding() {}
    resume() {}
    pause() {}
  }
  class FakeOutput extends EventEmitter {
    constructor() {
      super();
      this.columns = 80;
      this.rows = 24;
      this.isTTY = true;
      this.chunks = '';
    }
    write(chunk) { this.chunks += chunk; return true; }
  }
  const input = new FakeInput();
  const output = new FakeOutput();
  const tui = createTui({
    input,
    output,
    version: '1.5.2',
    mode: 'network',
    model: 'racon',
    workspace: 'F:\\work',
    onSubmit: () => {}
  });
  assert.match(output.chunks, /\?1002h/);
  assert.match(output.chunks, /\?1006h/);
  input.emit('data', '\x1b[<64;20;10M');
  assert.equal(tui.state.scroll, 3);
  input.emit('data', '\x1b[<64;20;10M');
  assert.equal(tui.state.scroll, 6);
  input.emit('data', '\x1b[<65;20;10M');
  assert.equal(tui.state.scroll, 3);
  input.emit('data', '\x1b[1;2B');
  assert.equal(tui.state.scroll, 2);
  input.emit('data', '\x1b[1;5A');
  assert.equal(tui.state.scroll, 7);
  input.emit('data', '\x02');
  assert.equal(tui.state.scroll, 12);
  input.emit('data', '\x06');
  assert.equal(tui.state.scroll, 7);
  input.emit('data', '\x07');
  assert.equal(tui.state.scroll, 0);
  tui.close(0);
  await tui.done;
  assert.match(output.chunks, /\?1002l/);
});

test('selection extraction respects columns and line ranges', () => {
  const lines = ['you> hello world', '  second line'];
  assert.equal(
    selectionText(lines, 0, { start: { line: 0, col: 5 }, end: { line: 0, col: 10 } }),
    'hello'
  );
  assert.equal(
    selectionText(lines, 0, { start: { line: 0, col: 5 }, end: { line: 1, col: 8 } }),
    'hello world\n  second'
  );
  assert.equal(
    selectionText(lines, 0, { start: { line: 1, col: 8 }, end: { line: 0, col: 5 } }),
    'hello world\n  second'
  );
});

test('dashboard, models, workers, and service views render live data', () => {
  const dashboard = frameState({
    view: 'dashboard',
    viewData: {
      dashboard: {
        fetchedAt: Date.now(),
        endpoint: 'https://racon.metademic.org',
        health: { status: 'ok', service: 'racon-local-engine', version: '1.5.1' },
        workerHealth: { nodes: 2, status: 'healthy' },
        overview: {
          server: { version: '1.5.1', uptime_seconds: 3725, database: { backend: 'postgres' } },
          nodes: { total: 3, online: 2, approved: 2, pending: 1 },
          scheduler: { jobs_running: 1, jobs_completed: 7, jobs_failed: 0 },
          routing: { last_event: { timestamp: '2026-11-26 19:00:00', event_type: 'task_claimed', source_node: 'node-a', target_node: 'coordinator', state: 'running' } }
        },
        models: ['racon', 'gemma-3-1b'],
        adminError: '',
        errors: []
      }
    }
  });
  const dashFrame = renderFrame(dashboard, { width: 100, height: 30, colors: false }).join('\n');
  assert.match(dashFrame, /Dashboard/);
  assert.match(dashFrame, /postgres/);
  assert.match(dashFrame, /2 online/);
  assert.match(dashFrame, /task_claimed/);

  const models = frameState({ view: 'models', viewData: { models: { ids: ['racon', 'gemma-3-1b'] } } });
  const modelsFrame = renderFrame(models, { width: 100, height: 30, colors: false }).join('\n');
  assert.match(modelsFrame, /Models/);
  assert.match(modelsFrame, /gemma-3-1b/);

  const workers = frameState({
    view: 'workers',
    viewData: {
      workers: {
        workerHealth: { status: 'healthy', nodes: 1 },
        nodes: [{ id: 'node-abc', name: 'DESKTOP · node-abc', online: true, trust_state: 'approved', cpu: { utilization_pct: 12 }, ram_available_mb: 4096, ram_total_mb: 16384, models: ['a'], heartbeat_age_s: 3 }],
        adminError: ''
      }
    }
  });
  const workersFrame = renderFrame(workers, { width: 100, height: 30, colors: false }).join('\n');
  assert.match(workersFrame, /Workers/);
  assert.match(workersFrame, /node-abc/);
  assert.match(workersFrame, /cpu 12%/);

  const service = frameState({
    view: 'service',
    viewData: {
      service: {
        service: {
          platform: 'win32',
          name: 'RACoN CLI Worker',
          installed: true,
          running: true,
          detail: 'scheduled task · Running',
          log: 'C:\\log',
          worker: { present: true, node_id: 'node-abc', trust_state: 'approved', engine: 'ollama', models: ['a'], completed_tasks: 3, failed_tasks: 0, last_heartbeat: Math.floor(Date.now() / 1000) }
        }
      }
    }
  });
  const serviceFrame = renderFrame(service, { width: 100, height: 30, colors: false }).join('\n');
  assert.match(serviceFrame, /Startup service/);
  assert.match(serviceFrame, /node-abc/);
  assert.match(serviceFrame, /\[i\]/);
});

test('tabs switch views and Ctrl+Y copies the last answer', async () => {
  class FakeInput extends EventEmitter {
    setRawMode() {}
    setEncoding() {}
    resume() {}
    pause() {}
  }
  class FakeOutput extends EventEmitter {
    constructor() {
      super();
      this.columns = 100;
      this.rows = 30;
      this.isTTY = true;
      this.chunks = '';
    }
    write(chunk) { this.chunks += chunk; return true; }
  }
  const input = new FakeInput();
  const output = new FakeOutput();
  const copied = [];
  const views = [];
  const tui = createTui({
    input,
    output,
    version: '1.5.2',
    mode: 'network',
    model: 'racon',
    workspace: 'F:\\work',
    onSubmit: () => {},
    onCopy: text => { copied.push(text); return { ok: true, method: 'test' }; },
    onViewChange: view => views.push(view)
  });
  tui.startAssistant();
  tui.appendAssistant('the answer to copy');
  tui.finishAssistant();
  input.emit('data', '\x19');
  assert.deepEqual(copied, ['the answer to copy']);
  const span = (tui.state._tabSpans || []).find(item => item.view === 'dashboard');
  assert.ok(span);
  input.emit('data', `\x1b[<0;${span.start + 1};3M`);
  assert.equal(tui.state.view, 'dashboard');
  assert.deepEqual(views, ['dashboard']);
  const serviceSpan = (tui.state._tabSpans || []).find(item => item.view === 'service');
  assert.ok(serviceSpan);
  input.emit('data', `\x1b[<0;${serviceSpan.start + 1};3M`);
  assert.equal(tui.state.view, 'service');
  assert.deepEqual(views, ['dashboard', 'service']);
  tui.close(0);
  await tui.done;
});

test('drag selection copies transcript text', async () => {
  class FakeInput extends EventEmitter {
    setRawMode() {}
    setEncoding() {}
    resume() {}
    pause() {}
  }
  class FakeOutput extends EventEmitter {
    constructor() {
      super();
      this.columns = 80;
      this.rows = 24;
      this.isTTY = true;
      this.chunks = '';
    }
    write(chunk) { this.chunks += chunk; return true; }
  }
  const input = new FakeInput();
  const output = new FakeOutput();
  const copied = [];
  const tui = createTui({
    input,
    output,
    version: '1.5.2',
    mode: 'network',
    model: 'racon',
    workspace: 'F:\\work',
    onSubmit: () => {},
    onCopy: text => { copied.push(text); return { ok: true, method: 'test' }; }
  });
  tui.state.messages.push({ role: 'user', text: 'hello world' });
  tui.render();
  await new Promise(resolve => setTimeout(resolve, 80));
  const layout = tui.state._layout;
  assert.equal(layout.chat, true);
  const row = layout.bodyTop + 1;
  input.emit('data', `\x1b[<0;1;${row + 1}M`);
  input.emit('data', `\x1b[<32;11;${row + 1}M`);
  input.emit('data', '\x1b[<0;11;' + (row + 1) + 'm');
  assert.equal(copied.length, 1);
  assert.match(copied[0], /hello/);
  tui.close(0);
  await tui.done;
});

function frameState(overrides = {}) {
  return {
    version: '1.5.2',
    mode: 'network',
    model: 'racon',
    workspace: 'F:\\work',
    endpoint: 'https://racon.metademic.org',
    toolsEnabled: true,
    messages: [],
    composer: '',
    cursor: 0,
    history: [],
    historyIndex: null,
    busy: false,
    busySince: Date.now(),
    spinner: '⠋',
    activity: '',
    tasks: new Map(),
    usage: null,
    scroll: 0,
    showHelp: false,
    helpScroll: 0,
    expandTools: false,
    notice: '',
    permission: null,
    ...overrides
  };
}

test('transcript stays anchored to the newest output', () => {
  const state = frameState({
    messages: [
      { role: 'user', text: 'start' },
      {
        role: 'assistant',
        text: `EARLY-MARKER\n${Array.from({ length: 40 }, (_, index) => `body line ${index + 1}`).join('\n')}\nLATE-MARKER`,
        complete: true
      }
    ]
  });
  const frame = renderFrame(state, { width: 80, height: 20, colors: false }).join('\n');
  assert.match(frame, /LATE-MARKER/);
  assert.doesNotMatch(frame, /EARLY-MARKER/);
});

test('tool messages render names, summaries, and diffs', () => {
  const state = frameState({
    messages: [
      {
        role: 'tool',
        name: 'write_file',
        args: JSON.stringify({ path: 'a.py', content: 'x = 1' }),
        output: 'Wrote 5 bytes to a.py.',
        pending: false
      },
      {
        role: 'tool',
        name: 'edit_file',
        args: JSON.stringify({ path: 'a.py', old_text: 'x = 1', new_text: 'x = 2' }),
        output: 'Updated a.py.',
        pending: false
      }
    ]
  });
  const frame = renderFrame(state, { width: 90, height: 24, colors: false }).join('\n');
  assert.match(frame, /write_file/);
  assert.match(frame, /\+ x = 1/);
  assert.match(frame, /edit_file/);
  assert.match(frame, /- x = 1/);
  assert.match(frame, /\+ x = 2/);
});

test('help panel scrolls to the end', () => {
  const state = frameState({ showHelp: true });
  const top = renderFrame(state, { width: 90, height: 20, colors: false }).join('\n');
  assert.match(top, /Keys/);
  const bottom = renderFrame({ ...state, helpScroll: 80 }, { width: 90, height: 20, colors: false }).join('\n');
  assert.match(bottom, /Press Esc or Ctrl\+O to close help/);
});

test('TUI submits text and resolves permission prompts', async () => {
  class FakeInput extends EventEmitter {
    setRawMode() {}
    setEncoding() {}
    resume() {}
    pause() {}
  }
  class FakeOutput extends EventEmitter {
    constructor() {
      super();
      this.columns = 80;
      this.rows = 24;
      this.isTTY = true;
      this.chunks = '';
    }
    write(chunk) { this.chunks += chunk; return true; }
  }

  const input = new FakeInput();
  const output = new FakeOutput();
  const submitted = [];
  const tui = createTui({
    input,
    output,
    version: '1.5.2',
    mode: 'network',
    model: 'racon',
    workspace: 'F:\\work',
    toolsEnabled: true,
    onSubmit: text => submitted.push(text)
  });

  input.emit('data', 'hello\r');
  assert.deepEqual(submitted, ['hello']);

  const verdict = tui.requestPermission({ tool: 'write_file', path: 'a.txt', content: 'hello' });
  input.emit('data', 'a');
  assert.equal(await verdict, 'always');

  tui.close(0);
  await tui.done;
  assert.match(output.chunks, /RACoN/);
});

test('workspace path guard rejects escapes', async t => {
  const root = await workspace(t);
  await writeFile(join(root, 'ok.txt'), 'hello');
  assert.equal(await resolveWorkspacePath(root, 'ok.txt'), join(root, 'ok.txt'));
  const escape = process.platform === 'win32' ? '..\\outside.txt' : '../outside.txt';
  await assert.rejects(resolveWorkspacePath(root, escape), /outside|escapes/);
  await assert.rejects(
    resolveWorkspacePath(root, join(root, '..', 'outside.txt')),
    /outside|escapes/
  );
});

test('tool registry writes, edits, searches, and runs commands', async t => {
  const root = await workspace(t);
  const registry = createToolRegistry({
    workspace: root,
    approve: () => 'once',
    onEvent: () => {}
  });

  const written = await registry.execute('write_file', { path: 'src/app.js', content: 'const a = 1;\n' });
  assert.match(written, /Wrote/);
  assert.equal(await readFile(join(root, 'src', 'app.js'), 'utf8'), 'const a = 1;\n');

  const edited = await registry.execute('edit_file', {
    path: 'src/app.js',
    old_text: 'const a = 1;',
    new_text: 'const a = 2;'
  });
  assert.match(edited, /Updated/);
  assert.equal(await readFile(join(root, 'src', 'app.js'), 'utf8'), 'const a = 2;\n');

  const read = await registry.execute('read_file', { path: 'src/app.js' });
  assert.match(read, /1: const a = 2;/);

  const found = await registry.execute('search_files', { pattern: 'a = 2' });
  assert.match(found, /src\/app\.js:1/);

  const listed = await registry.execute('list_files', { path: '.', depth: 2 });
  assert.match(listed, /src\/app\.js/);

  const result = await registry.execute('run_command', { command: 'node -e "console.log(\'ok\')"' });
  assert.match(result, /exit_code: 0/);
  assert.match(result, /ok/);
});

test('tool registry denies writes and blocks workspace escapes', async t => {
  const root = await workspace(t);
  const registry = createToolRegistry({
    workspace: root,
    approve: () => 'deny',
    onEvent: () => {}
  });
  const denied = await registry.execute('write_file', { path: 'nope.txt', content: 'x' });
  assert.match(denied, /Permission denied/);
  await assert.rejects(readFile(join(root, 'nope.txt')), /ENOENT/);

  const escaped = await registry.execute('write_file', {
    path: join(root, '..', 'escaped.txt'),
    content: 'x'
  });
  assert.match(escaped, /outside|escapes/);
});

test('agent loop executes a write_file tool and sends the result back', async t => {
  const root = await workspace(t);
  const { calls, config } = await fixture(t, (body, res, count) => {
    if (count === 1) {
      sse(res, [
        { choices: [{ delta: { role: 'assistant' } }] },
        {
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: 'call_1',
                type: 'function',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({ path: 'hello.txt', content: 'hello from the agent' })
                }
              }]
            }
          }]
        },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }
      ]);
      return;
    }
    sse(res, [
      { choices: [{ delta: { content: 'Saved hello.txt.' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] }
    ]);
  });

  const registry = createToolRegistry({
    workspace: root,
    approve: () => 'once',
    onEvent: () => {}
  });
  const result = await runAgentTurn({
    config,
    model: 'racon',
    history: [],
    message: 'make a hello file',
    toolsEnabled: true,
    registry,
    signal: AbortSignal.timeout(8000)
  });

  assert.equal(await readFile(join(root, 'hello.txt'), 'utf8'), 'hello from the agent');
  assert.equal(result.text, 'Saved hello.txt.');
  assert.equal(result.history.length, 2);
  assert.ok(Array.isArray(calls[0].tools));
  const second = calls[1].messages;
  assert.ok(second.some(message => message.role === 'tool' && /Wrote/.test(message.content)));
  assert.ok(second.some(message => message.role === 'assistant' && message.tool_calls?.length));
});

test('visible status does not leak into the assistant answer', async t => {
  const { config } = await fixture(t, (body, res) => {
    sse(res, [
      {
        choices: [{ delta: { content: 'planning now' } }],
        racon: { mode: 'agent', event: 'visible_status', message: 'planning now' }
      },
      { choices: [{ delta: { content: 'final answer' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] }
    ]);
  });
  const statuses = [];
  const result = await streamTurn(
    config,
    'racon',
    [{ role: 'user', content: 'hello' }],
    AbortSignal.timeout(5000),
    { onStatus: value => statuses.push(value) },
    { maxTokens: 8192 }
  );
  assert.equal(result.text, 'final answer');
  assert.deepEqual(statuses, ['planning now']);
});

test('denied tool permission is returned to the model', async t => {
  const root = await workspace(t);
  const { calls, config } = await fixture(t, (body, res, count) => {
    if (count === 1) {
      sse(res, [{
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_1',
              type: 'function',
              function: {
                name: 'write_file',
                arguments: JSON.stringify({ path: 'denied.txt', content: 'nope' })
              }
            }]
          }
        }]
      }, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }]);
      return;
    }
    sse(res, [
      { choices: [{ delta: { content: 'I did not write the file.' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] }
    ]);
  });

  const registry = createToolRegistry({ workspace: root, approve: () => 'deny', onEvent: () => {} });
  const result = await runAgentTurn({
    config,
    model: 'racon',
    history: [],
    message: 'write a file',
    toolsEnabled: true,
    registry,
    signal: AbortSignal.timeout(8000)
  });

  assert.equal(result.text, 'I did not write the file.');
  await assert.rejects(readFile(join(root, 'denied.txt')), /ENOENT/);
  const toolMessage = calls[1].messages.find(message => message.role === 'tool');
  assert.match(toolMessage.content, /Permission denied/);
});
