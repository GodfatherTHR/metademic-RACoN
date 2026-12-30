import { Agent } from '@earendil-works/pi-agent-core';
import { createModels, createProvider } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { toolSchemas } from './tools.mjs';

const MAX_TOOL_ROUNDS = 12;
const MAX_HISTORY_MESSAGES = 20;
const MAX_HISTORY_CHARS = 48000;
const PROVIDER_ID = 'racon';
const PROVIDER_NAME = 'RACoN';
const ALIASES = ['racon', 'racon-single', 'racon-task', 'racon-agent'];
const TOOL_LABELS = {
  list_files: 'List files',
  read_file: 'Read file',
  search_files: 'Search files',
  write_file: 'Write file',
  edit_file: 'Edit file',
  run_command: 'Run command'
};
const EMPTY_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
};
const RACON_COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: false,
  supportsUsageInStreaming: false,
  supportsFinishReason: true,
  maxTokensField: 'max_tokens',
  requiresNonNullAssistantContent: true,
  promptCacheKeyMode: 'disabled'
};

export function systemPrompt(workspace, toolsEnabled) {
  const lines = [
    'You are the RACoN terminal coding agent.',
    `Workspace: ${workspace}`,
    'Work like a careful senior engineer: inspect the workspace first, plan briefly, then make focused changes.',
    'Answer directly for greetings, explanations, and general questions.',
    'When the user asks for an app, site, API, component, script, or other software deliverable, create real files and verify them with the tools.',
    'Never print a complete file as your only answer when the user asked you to build it. Use write_file or edit_file.',
    'Read a file before editing it. Keep changes focused. Never claim a write or command succeeded without a tool result that says so.',
    'After making changes, run the relevant tests, type checks, or build commands and fix failures before reporting back.',
    'Tool approvals are handled by the client. Do not ask the user for permission in prose; call the tool.'
  ];
  if (!toolsEnabled) {
    lines.push('Local tools are disabled. Answer with text only.');
  }
  return lines.join('\n');
}

export function boundHistory(history) {
  const kept = [];
  let chars = 0;
  for (const message of [...history].reverse()) {
    if (kept.length >= MAX_HISTORY_MESSAGES) break;
    const size = String(message.content ?? '').length;
    if (kept.length && chars + size > MAX_HISTORY_CHARS) break;
    kept.push(message);
    chars += size;
  }
  return kept.reverse();
}

function raconModel(config, id) {
  return {
    id,
    name: id,
    api: 'openai-completions',
    provider: PROVIDER_ID,
    baseUrl: `${config.base}/v1`,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32768,
    maxTokens: 8192,
    compat: RACON_COMPAT
  };
}

function createRaconModels(config, modelId) {
  const ids = [...new Set([modelId, ...ALIASES].filter(Boolean))];
  const models = ids.map(id => raconModel(config, id));
  const provider = createProvider({
    id: PROVIDER_ID,
    name: PROVIDER_NAME,
    baseUrl: `${config.base}/v1`,
    auth: {
      apiKey: {
        name: 'RACoN credentials',
        resolve: async () => ({
          auth: {
            apiKey: config.token,
            headers: {
              ...(config.local ? { 'X-RACON-TOKEN': config.token } : {}),
              ...(config.deviceId ? { 'X-RACoN-Device': config.deviceId } : {})
            }
          },
          source: config.local ? 'RACoN desktop engine' : 'RACoN credentials'
        })
      }
    },
    models,
    api: openAICompletionsApi()
  });
  const collection = createModels();
  collection.setProvider(provider);
  return { collection, model: models[0] };
}

function historyMessage(message, modelId) {
  if (message.role === 'assistant') {
    return {
      role: 'assistant',
      content: [{ type: 'text', text: String(message.content ?? '') }],
      api: 'openai-completions',
      provider: PROVIDER_ID,
      model: modelId,
      usage: EMPTY_USAGE,
      stopReason: 'stop',
      timestamp: Date.now()
    };
  }
  return {
    role: 'user',
    content: [{ type: 'text', text: String(message.content ?? '') }],
    timestamp: Date.now()
  };
}

function piTools(registry, toolsEnabled) {
  if (!toolsEnabled || !registry) return [];
  return toolSchemas.map(schema => {
    const fn = schema.function;
    const mutates = fn.name === 'write_file' || fn.name === 'edit_file' || fn.name === 'run_command';
    return {
      name: fn.name,
      label: TOOL_LABELS[fn.name] || fn.name.replaceAll('_', ' '),
      description: fn.description,
      parameters: fn.parameters,
      executionMode: mutates ? 'sequential' : 'parallel',
      async execute(toolCallId, args) {
        let output;
        try {
          output = await registry.execute(fn.name, args || {});
        } catch (error) {
          output = `Error: ${error.message || error}`;
        }
        return {
          content: [{ type: 'text', text: String(output ?? '') }],
          details: undefined,
          isError: false
        };
      }
    };
  });
}

function messageText(message) {
  if (!message || !Array.isArray(message.content)) return '';
  return message.content
    .filter(block => block && block.type === 'text')
    .map(block => block.text || '')
    .join('');
}

function mapUsage(usage) {
  if (!usage) return {};
  const prompt = Number(usage.input || 0);
  const completion = Number(usage.output || 0);
  const total = Number(usage.totalTokens || prompt + completion);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
    reported: true
  };
}

export async function runAgentTurn({
  config,
  model,
  history = [],
  message,
  toolsEnabled = true,
  registry,
  signal,
  handlers = {}
}) {
  if (signal?.aborted) return { text: '', aborted: true, usage: {}, history };
  const { collection, model: piModel } = createRaconModels(config, model);
  const toolCalls = new Map();
  let partial = '';
  let lastAssistant = null;
  let usage = {};
  let turns = 0;
  let aborted = false;
  let streamError = null;

  const agent = new Agent({
    initialState: {
      systemPrompt: systemPrompt(registry?.root || process.cwd(), toolsEnabled),
      model: piModel,
      thinkingLevel: 'off',
      tools: piTools(registry, toolsEnabled),
      messages: boundHistory(history).map(item => historyMessage(item, model))
    },
    streamFn: (selectedModel, context, options) => collection.streamSimple(selectedModel, context, {
      ...(options || {}),
      maxRetries: 1
    }),
    toolExecution: 'sequential',
    finishTurn: async () => {
      turns += 1;
      return turns >= MAX_TOOL_ROUNDS ? { action: 'end' } : undefined;
    }
  });

  const unsubscribe = agent.subscribe(event => {
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
      const delta = event.assistantMessageEvent.delta || '';
      partial += delta;
      handlers.onDelta?.(delta, { status: false });
      return;
    }
    if (event.type === 'message_update' && event.assistantMessageEvent.type === 'error') {
      streamError = event.assistantMessageEvent.error?.errorMessage || 'RACoN agent request failed.';
      return;
    }
    if (event.type === 'tool_execution_start') {
      const call = {
        id: event.toolCallId,
        type: 'function',
        function: { name: event.toolName, arguments: JSON.stringify(event.args ?? {}) }
      };
      toolCalls.set(event.toolCallId, call);
      handlers.onToolStart?.(call);
      return;
    }
    if (event.type === 'tool_execution_end') {
      const call = toolCalls.get(event.toolCallId) || {
        id: event.toolCallId,
        type: 'function',
        function: { name: event.toolName, arguments: '{}' }
      };
      const content = Array.isArray(event.result?.content)
        ? event.result.content.filter(block => block?.type === 'text').map(block => block.text || '').join('\n')
        : String(event.result ?? '');
      handlers.onToolResult?.(call, content);
      toolCalls.delete(event.toolCallId);
      return;
    }
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      lastAssistant = event.message;
      if (event.message.stopReason === 'error' && event.message.errorMessage) {
        streamError = event.message.errorMessage;
      }
      if (event.message.usage) {
        usage = mapUsage(event.message.usage);
        handlers.onUsage?.(usage);
      }
    }
  });

  const onAbort = () => {
    aborted = true;
    agent.abort();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await agent.prompt(message);
  } catch (error) {
    if (aborted || signal?.aborted) {
      return { text: partial, aborted: true, usage, history };
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    unsubscribe();
  }

  if (aborted || signal?.aborted || lastAssistant?.stopReason === 'aborted') {
    return { text: partial, aborted: true, usage, history };
  }
  if (streamError && !messageText(lastAssistant).trim()) {
    throw new Error(streamError);
  }

  const answer = (messageText(lastAssistant) || partial).trim();
  const nextHistory = boundHistory([
    ...history,
    { role: 'user', content: message },
    { role: 'assistant', content: answer }
  ]);
  return { text: answer, usage, history: nextHistory };
}
