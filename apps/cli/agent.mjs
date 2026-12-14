import { streamTurn } from './client.mjs';
import { toolSchemas } from './tools.mjs';

const MAX_TOOL_ROUNDS = 12;
const MAX_HISTORY_MESSAGES = 20;
const MAX_HISTORY_CHARS = 48000;

export function systemPrompt(workspace, toolsEnabled) {
  const lines = [
    'You are the RACoN terminal coding agent.',
    `Workspace: ${workspace}`,
    'Answer directly for greetings, explanations, and general questions.',
    'When the user asks for an app, site, API, component, script, or other software deliverable, create real files and verify them with the tools.',
    'Never print a complete file as your only answer when the user asked you to build it. Use write_file or edit_file.',
    'Read a file before editing it. Keep changes focused. Never claim a write or command succeeded without a tool result that says so.',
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

function parseArguments(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new Error('Tool arguments were not valid JSON. The call may have been truncated.');
  }
}

export async function runAgentTurn({
  config,
  model,
  history,
  message,
  toolsEnabled = true,
  registry,
  signal,
  handlers = {}
}) {
  const working = [
    { role: 'system', content: systemPrompt(registry?.root || process.cwd(), toolsEnabled) },
    ...boundHistory(history),
    { role: 'user', content: message }
  ];
  let partial = '';
  let usage = {};

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    if (signal?.aborted) return { text: partial, aborted: true, usage, history };
    const result = await streamTurn(
      config,
      model,
      working,
      signal,
      {
        onDelta: (delta, meta) => {
          partial += delta;
          handlers.onDelta?.(delta, meta);
        },
        onProgress: (text, racon) => handlers.onStatus?.(text, racon),
        onEvent: event => handlers.onEvent?.(event)
      },
      {
        maxTokens: 8192,
        tools: toolsEnabled ? toolSchemas : undefined
      }
    );
    usage = result.usage || usage;
    handlers.onUsage?.(usage);

    if (!result.toolCalls.length) {
      const answer = result.text.trim();
      const nextHistory = boundHistory([
        ...history,
        { role: 'user', content: message },
        { role: 'assistant', content: answer }
      ]);
      return { text: answer, usage, history: nextHistory };
    }

    working.push({
      role: 'assistant',
      content: result.text || null,
      tool_calls: result.toolCalls
    });

    for (const call of result.toolCalls) {
      if (signal?.aborted) return { text: partial, aborted: true, usage, history };
      const name = call.function?.name || 'unknown';
      handlers.onToolStart?.(call);
      let output;
      try {
        const args = parseArguments(call.function?.arguments);
        output = await registry.execute(name, args);
      } catch (error) {
        output = `Error: ${error.message || error}`;
      }
      handlers.onToolResult?.(call, output);
      working.push({
        role: 'tool',
        tool_call_id: call.id || `call_${name}`,
        content: String(output ?? '')
      });
    }
  }

  const notice = `Stopped after ${MAX_TOOL_ROUNDS} tool rounds. ${partial ? 'The last partial answer is shown above.' : ''}`.trim();
  return {
    text: partial ? `${partial}\n\n${notice}` : notice,
    usage,
    history: boundHistory([
      ...history,
      { role: 'user', content: message },
      { role: 'assistant', content: notice }
    ])
  };
}
