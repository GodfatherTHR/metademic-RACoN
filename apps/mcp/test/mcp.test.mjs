import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createApp } from '../src/app.mjs';
import { createMcpServer } from '../src/server_core.mjs';
import { makeConfig, openAiResponse, roleNameFromSystem, startFakeOpenAI } from './helpers.mjs';

async function setup() {
  const fake = await startFakeOpenAI(body =>
    openAiResponse({ text: `REPLY:${roleNameFromSystem(body.messages)}` })
  );
  const temp = await makeConfig({ providerUrl: fake.url });
  const app = await createApp(temp.config);
  const server = createMcpServer(app);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'racon-mcp-test', version: '0.0.1' });
  await client.connect(clientTransport);
  return {
    fake,
    temp,
    app,
    server,
    client,
    cleanup: async () => {
      await client.close();
      await server.close();
      await fake.close();
      await temp.cleanup();
    }
  };
}

test('registers role tools, session tools, workflow tools, resources, and prompts', async () => {
  const { client, cleanup } = await setup();
  try {
    const { tools } = await client.listTools();
    const names = tools.map(tool => tool.name);
    assert.equal(names.filter(name => name.startsWith('ask_')).length, 12);
    for (const name of [
      'ask_software_architect',
      'ask_backend_engineer',
      'list_roles',
      'message_agent',
      'start_session',
      'list_sessions',
      'get_session',
      'list_workflows',
      'run_workflow',
      'collaborate'
    ]) {
      assert.ok(names.includes(name), `missing tool ${name}`);
    }
    const architectTool = tools.find(tool => tool.name === 'ask_software_architect');
    assert.match(architectTool.description, /Software Architect/);
    assert.match(architectTool.description, /persistent session/);

    const resources = await client.listResources();
    const uris = resources.resources.map(resource => resource.uri);
    assert.ok(uris.includes('racon://project/brief'));
    assert.ok(uris.includes('racon://roles'));
    assert.ok(uris.includes('racon://workflows'));
    assert.ok(uris.includes('racon://skills'));

    const templates = await client.listResourceTemplates();
    assert.ok(templates.resourceTemplates.some(item => item.uriTemplate.includes('racon://roles/')));
    assert.ok(templates.resourceTemplates.some(item => item.uriTemplate.includes('racon://sessions/')));

    const prompts = await client.listPrompts();
    const promptNames = prompts.prompts.map(prompt => prompt.name);
    assert.ok(promptNames.includes('racon_team_guide'));
    assert.ok(promptNames.includes('racon_role_prompt'));
  } finally {
    await cleanup();
  }
});

test('list_roles describes the RACoN team', async () => {
  const { client, cleanup } = await setup();
  try {
    const result = await client.callTool({ name: 'list_roles', arguments: {} });
    assert.ok(!result.isError);
    assert.equal(result.structuredContent.roles.length, 12);
    assert.match(result.content[0].text, /ask_software_architect/);
    assert.match(result.content[0].text, /ask_backend_engineer/);
    const detailed = await client.callTool({ name: 'list_roles', arguments: { detailed: true } });
    assert.match(detailed.content[0].text, /## Software Architect/);
    assert.match(detailed.content[0].text, /Handoffs:/);
  } finally {
    await cleanup();
  }
});

test('ask_software_architect starts a session with the role prompt and context', async () => {
  const { client, app, fake, cleanup } = await setup();
  try {
    const result = await client.callTool({
      name: 'ask_software_architect',
      arguments: { message: 'Draft a design for a new scheduler objective.', context: 'Current score weights are in selector.py.' }
    });
    assert.ok(!result.isError);
    assert.match(result.content[0].text, /REPLY:Software Architect/);
    const sessionId = result.structuredContent.session_id;
    assert.match(sessionId, /^sess_/);
    assert.equal(result.structuredContent.role, 'software_architect');
    assert.equal(result.structuredContent.usage.total_tokens, 15);

    const loaded = await app.store.getSession(sessionId);
    assert.equal(loaded.role, 'software_architect');
    assert.equal(loaded.messages.length, 2);
    assert.match(loaded.messages[0].content, /Current score weights/);
    assert.match(loaded.messages[0].content, /Draft a design/);

    const request = fake.requests[0].body;
    assert.equal(request.model, 'racon-single');
    const system = request.messages[0].content;
    assert.match(system, /You are the Software Architect for RACoN/);
    assert.match(system, /Shared RACoN project brief/);
    assert.match(system, /Loaded skills/);
    assert.match(system, /racon-architecture/);
    assert.match(system, /Enabled workspace tools: list_files, read_file, search_files, git_status, git_diff/);
    assert.equal(request.messages.at(-1).role, 'user');
    assert.match(request.messages.at(-1).content, /Draft a design/);
  } finally {
    await cleanup();
  }
});

test('message_agent continues a session and list/get expose it', async () => {
  const { client, app, fake, cleanup } = await setup();
  try {
    const first = await client.callTool({
      name: 'ask_software_architect',
      arguments: { message: 'First question.' }
    });
    const sessionId = first.structuredContent.session_id;
    const second = await client.callTool({
      name: 'message_agent',
      arguments: { role: 'software_architect', message: 'Second question.', session_id: sessionId }
    });
    assert.ok(!second.isError);
    assert.equal(second.structuredContent.session_id, sessionId);
    assert.match(second.content[0].text, /REPLY:Software Architect/);

    const request = fake.requests[1].body;
    assert.equal(request.messages.length, 4);
    assert.equal(request.messages[2].role, 'assistant');
    assert.equal(request.messages[2].content, 'REPLY:Software Architect');

    const session = await app.store.getSession(sessionId);
    assert.equal(session.messages.length, 4);

    const listed = await client.callTool({
      name: 'list_sessions',
      arguments: { role: 'software_architect' }
    });
    assert.equal(listed.structuredContent.sessions.length, 1);
    assert.equal(listed.structuredContent.sessions[0].session_id, sessionId);

    const fetched = await client.callTool({
      name: 'get_session',
      arguments: { session_id: sessionId }
    });
    assert.match(fetched.content[0].text, /First question/);
    assert.match(fetched.content[0].text, /Second question/);

    const wrongRole = await client.callTool({
      name: 'message_agent',
      arguments: { role: 'backend_engineer', message: 'Wrong owner', session_id: sessionId }
    });
    assert.equal(wrongRole.isError, true);
    assert.match(wrongRole.content[0].text, /belongs to role software_architect/);
  } finally {
    await cleanup();
  }
});

test('start_session creates an empty session that message_agent can use', async () => {
  const { client, app, cleanup } = await setup();
  try {
    const started = await client.callTool({
      name: 'start_session',
      arguments: { role: 'backend_engineer', title: 'Lease review' }
    });
    assert.ok(!started.isError);
    const sessionId = started.structuredContent.session_id;
    assert.equal(started.structuredContent.role, 'backend_engineer');
    assert.match(started.structuredContent.tools.join(','), /read_file/);
    assert.match(started.content[0].text, /message_agent/);

    const empty = await app.store.getSession(sessionId);
    assert.equal(empty.messages.length, 0);
    assert.equal(empty.title, 'Lease review');

    const message = await client.callTool({
      name: 'message_agent',
      arguments: { role: 'backend_engineer', message: 'Review the lease ledger.', session_id: sessionId }
    });
    assert.ok(!message.isError);
    assert.match(message.content[0].text, /REPLY:Backend Engineer/);
    assert.equal((await app.store.getSession(sessionId)).messages.length, 2);

    const badRole = await client.callTool({
      name: 'message_agent',
      arguments: { role: 'does_not_exist', message: 'hello' }
    });
    assert.equal(badRole.isError, true);
    assert.match(badRole.content[0].text, /Unknown role/);
  } finally {
    await cleanup();
  }
});

test('run_workflow and collaborate work through the MCP layer', async () => {
  const { client, cleanup } = await setup();
  try {
    const workflow = await client.callTool({
      name: 'run_workflow',
      arguments: { workflow: 'software_design', task: 'Add a new metric for queue wait time.' }
    });
    assert.ok(!workflow.isError);
    assert.equal(workflow.structuredContent.groups.length, 3);
    assert.equal(workflow.structuredContent.final, 'REPLY:Software Architect');
    assert.match(workflow.structuredContent.team_id, /^team_/);
    assert.match(workflow.content[0].text, /Final answer/);
    assert.equal(Object.keys(workflow.structuredContent.sessions).length, 5);

    const collab = await client.callTool({
      name: 'collaborate',
      arguments: {
        task: 'Review the cache change',
        roles: ['software_architect', 'backend_engineer'],
        mode: 'pipeline'
      }
    });
    assert.ok(!collab.isError);
    assert.equal(collab.structuredContent.groups.length, 2);
    assert.equal(collab.structuredContent.final, 'REPLY:Backend Engineer');

    const workflows = await client.callTool({ name: 'list_workflows', arguments: { detailed: true } });
    assert.match(workflows.content[0].text, /software_design/);
    assert.match(workflows.content[0].text, /code_review/);
  } finally {
    await cleanup();
  }
});

test('resources and prompts expose role prompts and the team guide', async () => {
  const { client, cleanup } = await setup();
  try {
    const role = await client.readResource({ uri: 'racon://roles/software_architect' });
    assert.match(role.contents[0].text, /Composed system prompt/);
    assert.match(role.contents[0].text, /Software Architect/);
    const brief = await client.readResource({ uri: 'racon://project/brief' });
    assert.match(brief.contents[0].text, /Resource-Aware Collaborative Network/);
    const skills = await client.readResource({ uri: 'racon://skills' });
    assert.match(skills.contents[0].text, /racon-architecture/);

    const guide = await client.getPrompt({ name: 'racon_team_guide', arguments: {} });
    assert.match(guide.messages[0].content.text, /ask_software_architect/);
    assert.match(guide.messages[0].content.text, /run_workflow/);
    const rolePrompt = await client.getPrompt({
      name: 'racon_role_prompt',
      arguments: { role: 'code_reviewer' }
    });
    assert.match(rolePrompt.messages[0].content.text, /Code Reviewer/);
  } finally {
    await cleanup();
  }
});
