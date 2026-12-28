import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderError, requestCompletion, runRoleTurn } from '../src/provider.mjs';
import { makeConfig, openAiResponse, startFakeOpenAI } from './helpers.mjs';

const role = {
  slug: 'test_role',
  name: 'Test Role',
  model: null,
  temperature: 0.2,
  maxToolRounds: null
};

const fakeTools = {
  definitions: [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
      }
    }
  ],
  execute: async (name, args) => `content of ${args.path} via ${name}`
};

test('requestCompletion sends RACoN headers and normalizes the response', async () => {
  const fake = await startFakeOpenAI(() => openAiResponse({ text: 'Hello from RACoN' }));
  const temp = await makeConfig({ providerUrl: fake.url });
  try {
    const result = await requestCompletion({
      config: temp.config,
      model: 'racon-single',
      messages: [{ role: 'user', content: 'hi' }],
      temperature: 0.2,
      maxTokens: 128
    });
    assert.equal(result.text, 'Hello from RACoN');
    assert.deepEqual(result.toolCalls, []);
    assert.equal(result.usage.total_tokens, 15);
    assert.equal(fake.requests.length, 1);
    const request = fake.requests[0];
    assert.equal(request.body.model, 'racon-single');
    assert.equal(request.body.stream, false);
    assert.equal(request.body.max_tokens, 128);
    assert.equal(request.headers.authorization, 'Bearer rk_test_key_123456');
    assert.equal(request.headers['x-racon-device'], 'test-device');
    assert.equal(request.headers['x-racon-token'], 'rk_test_key_123456');
  } finally {
    await fake.close();
    await temp.cleanup();
  }
});

test('API errors are typed and redact the token', async () => {
  const fake = await startFakeOpenAI(() => ({
    status: 401,
    body: { error: { message: 'bad key rk_test_key_123456', code: 'invalid_api_key' } }
  }));
  const temp = await makeConfig({ providerUrl: fake.url });
  try {
    await assert.rejects(
      () =>
        requestCompletion({
          config: temp.config,
          model: 'racon-single',
          messages: [{ role: 'user', content: 'hi' }]
        }),
      error => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.status, 401);
        assert.equal(error.code, 'invalid_api_key');
        assert.match(error.message, /\[redacted\]/);
        assert.doesNotMatch(error.message, /rk_test_key_123456/);
        return true;
      }
    );
  } finally {
    await fake.close();
    await temp.cleanup();
  }
});

test('retries transient rate limits', async () => {
  const fake = await startFakeOpenAI((body, record, count) => {
    if (count === 1) {
      return {
        status: 429,
        headers: { 'Retry-After': '0' },
        body: { error: { message: 'slow down' } }
      };
    }
    return openAiResponse({ text: 'after retry' });
  });
  const temp = await makeConfig({ providerUrl: fake.url });
  try {
    const result = await requestCompletion({
      config: temp.config,
      model: 'racon-single',
      messages: [{ role: 'user', content: 'hi' }]
    });
    assert.equal(result.text, 'after retry');
    assert.equal(fake.requests.length, 2);
  } finally {
    await fake.close();
    await temp.cleanup();
  }
});

test('all-zero usage is treated as unreported', async () => {
  const fake = await startFakeOpenAI(() =>
    openAiResponse({ text: 'No usage', usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })
  );
  const temp = await makeConfig({ providerUrl: fake.url });
  try {
    const result = await requestCompletion({
      config: temp.config,
      model: 'racon-single',
      messages: [{ role: 'user', content: 'hi' }]
    });
    assert.equal(result.text, 'No usage');
    assert.equal(result.usage, null);
  } finally {
    await fake.close();
    await temp.cleanup();
  }
});

test('runRoleTurn executes a tool loop and sends tool results back', async () => {
  const fake = await startFakeOpenAI(body => {
    const hasToolResult = body.messages.some(message => message.role === 'tool');
    if (!hasToolResult) {
      return openAiResponse({
        text: '',
        toolCalls: [
          { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }
        ]
      });
    }
    return openAiResponse({ text: 'Final answer' });
  });
  const temp = await makeConfig({ providerUrl: fake.url });
  try {
    const session = { id: 'sess_test_00000000', role: 'test_role', messages: [] };
    const result = await runRoleTurn({
      config: temp.config,
      role,
      session,
      systemPrompt: 'SYSTEM PROMPT',
      promptText: 'Check the README',
      tools: fakeTools
    });
    assert.equal(result.text, 'Final answer');
    assert.deepEqual(result.toolsUsed, ['read_file']);
    assert.equal(result.usage.total_tokens, 30);
    assert.equal(fake.requests.length, 2);
    const first = fake.requests[0].body;
    assert.equal(first.tools.length, 1);
    assert.equal(first.tool_choice, 'auto');
    assert.equal(first.parallel_tool_calls, false);
    assert.equal(first.messages[0].role, 'system');
    assert.equal(first.messages[0].content, 'SYSTEM PROMPT');
    const second = fake.requests[1].body;
    const assistant = second.messages.find(message => message.role === 'assistant' && message.tool_calls);
    assert.equal(assistant.tool_calls[0].function.name, 'read_file');
    const toolMessage = second.messages.find(message => message.role === 'tool');
    assert.equal(toolMessage.content, 'content of README.md via read_file');
  } finally {
    await fake.close();
    await temp.cleanup();
  }
});

test('runRoleTurn rejects an empty visible response', async () => {
  const fake = await startFakeOpenAI(() => openAiResponse({ text: '   ' }));
  const temp = await makeConfig({ providerUrl: fake.url });
  try {
    await assert.rejects(
      () =>
        runRoleTurn({
          config: temp.config,
          role,
          session: { id: 'sess_test_00000000', role: 'test_role', messages: [] },
          systemPrompt: 'SYS',
          promptText: 'hello',
          tools: null
        }),
      error => error.code === 'empty_response'
    );
  } finally {
    await fake.close();
    await temp.cleanup();
  }
});

test('runRoleTurn falls back to no tools when the provider rejects the tool schema', async () => {
  const fake = await startFakeOpenAI(body => {
    if (body.tools?.length) {
      return { status: 400, body: { error: { message: 'tools are not supported by this model' } } };
    }
    return openAiResponse({ text: 'Fallback answer' });
  });
  const temp = await makeConfig({ providerUrl: fake.url });
  try {
    const result = await runRoleTurn({
      config: temp.config,
      role,
      session: { id: 'sess_test_00000000', role: 'test_role', messages: [] },
      systemPrompt: 'SYS',
      promptText: 'hello',
      tools: fakeTools
    });
    assert.equal(result.text, 'Fallback answer');
    assert.match(result.warnings.join(' '), /retried without tools/);
    assert.equal(fake.requests.length, 2);
    assert.equal(fake.requests[1].body.tools, undefined);
  } finally {
    await fake.close();
    await temp.cleanup();
  }
});

test('runRoleTurn stops at the configured tool round limit', async () => {
  const fake = await startFakeOpenAI(() =>
    openAiResponse({
      text: '',
      toolCalls: [{ id: 'call_loop', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }]
    })
  );
  const temp = await makeConfig({ providerUrl: fake.url });
  try {
    const result = await runRoleTurn({
      config: temp.config,
      role: { ...role, maxToolRounds: 1 },
      session: { id: 'sess_test_00000000', role: 'test_role', messages: [] },
      systemPrompt: 'SYS',
      promptText: 'loop',
      tools: fakeTools
    });
    assert.equal(result.stopped, true);
    assert.match(result.warnings.join(' '), /Stopped after 1 tool rounds/);
    assert.equal(fake.requests.length, 2);
  } finally {
    await fake.close();
    await temp.cleanup();
  }
});
