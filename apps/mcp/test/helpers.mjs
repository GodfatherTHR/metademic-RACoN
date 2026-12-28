import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';

export function openAiResponse({
  text = 'OK',
  toolCalls = null,
  usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  finishReason = null
} = {}) {
  const message = { role: 'assistant', content: text };
  if (toolCalls?.length) message.tool_calls = toolCalls;
  return {
    status: 200,
    body: {
      id: 'chatcmpl-test',
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          message,
          finish_reason: finishReason || (toolCalls?.length ? 'tool_calls' : 'stop')
        }
      ],
      usage
    }
  };
}

export async function startFakeOpenAI(handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url?.endsWith('/v1/models')) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'racon-single' }, { id: 'racon' }] }));
      return;
    }
    if (req.method !== 'POST' || !req.url?.endsWith('/v1/chat/completions')) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    const record = { url: req.url, headers: req.headers, body, at: requests.length + 1 };
    requests.push(record);
    try {
      const result = await handler(body, record, requests.length);
      const status = result?.status ?? 200;
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json');
      for (const [key, value] of Object.entries(result?.headers || {})) res.setHeader(key, value);
      res.end(JSON.stringify(result?.body ?? result ?? {}));
    } catch (error) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

export async function makeTempWorkspace() {
  const root = await mkdtemp(join(tmpdir(), 'racon-mcp-test-'));
  const workspace = join(root, 'workspace');
  await mkdir(join(workspace, 'backend', 'racon'), { recursive: true });
  await mkdir(join(workspace, 'racon'), { recursive: true });
  return { root, workspace, cleanup: () => rm(root, { recursive: true, force: true }) };
}

export async function makeConfig({
  providerUrl,
  workspace,
  root,
  env = {},
  overrides = {}
} = {}) {
  let temp = null;
  if (!root) {
    temp = await makeTempWorkspace();
    workspace = temp.workspace;
    root = temp.root;
  }
  const config = loadConfig(
    {
      PATH: process.env.PATH,
      RACON_MCP_ENABLE_TOOLS: '1',
      ...env
    },
    {
      workspace,
      home: join(root, 'home'),
      baseUrl: providerUrl,
      apiKey: 'rk_test_key_123456',
      deviceId: 'test-device',
      eccRoots: [],
      ...overrides
    }
  );
  return {
    config,
    root,
    workspace,
    cleanup: async () => {
      await temp?.cleanup();
    }
  };
}

export function roleNameFromSystem(messages) {
  const system = String(messages?.[0]?.content ?? '');
  const match = /^You are the (.+?) for RACoN\./m.exec(system);
  return match ? match[1] : 'unknown';
}
