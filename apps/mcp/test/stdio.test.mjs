import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { makeConfig, openAiResponse, roleNameFromSystem, startFakeOpenAI } from './helpers.mjs';

test('real stdio server handshakes and answers a role message', async () => {
  const fake = await startFakeOpenAI(body =>
    openAiResponse({ text: `REPLY:${roleNameFromSystem(body.messages)}` })
  );
  const temp = await makeConfig({ providerUrl: fake.url });
  const serverEntry = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    cwd: temp.workspace,
    stderr: 'pipe',
    env: {
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || '',
      RACON_DATA_DIR: join(temp.root, 'racon-data'),
      RACON_MCP_WORKSPACE: temp.workspace,
      RACON_MCP_HOME: temp.config.home,
      RACON_MCP_BASE_URL: fake.url,
      RACON_MCP_API_KEY: 'rk_test_key_123456',
      RACON_MCP_ENABLE_TOOLS: '0'
    }
  });
  const client = new Client({ name: 'racon-mcp-stdio-test', version: '0.0.1' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.ok(tools.some(tool => tool.name === 'ask_software_architect'));
    assert.ok(tools.some(tool => tool.name === 'run_workflow'));
    const result = await client.callTool({
      name: 'ask_software_architect',
      arguments: { message: 'Smoke test through stdio.' }
    });
    assert.ok(!result.isError);
    assert.match(result.content[0].text, /REPLY:Software Architect/);
    assert.match(result.structuredContent.session_id, /^sess_/);
    assert.equal(fake.requests.length, 1);
  } finally {
    await client.close().catch(() => {});
    await fake.close();
    await temp.cleanup();
  }
});
