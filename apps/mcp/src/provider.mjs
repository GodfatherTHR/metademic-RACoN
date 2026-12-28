import { boundHistory } from './sessions.mjs';
import { boundText } from './prompts.mjs';

export class ProviderError extends Error {
  constructor(message, { status = null, code = null, retryable = false } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

function redact(value, token) {
  const text = String(value ?? '');
  if (!token || token.length < 6) return text;
  return text.split(token).join('[redacted]');
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function mergeUsage(target, usage) {
  if (!usage) return target;
  const next = target || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, reported: false };
  if (Number.isFinite(usage.prompt_tokens)) {
    next.prompt_tokens = (next.prompt_tokens || 0) + usage.prompt_tokens;
    next.reported = true;
  }
  if (Number.isFinite(usage.completion_tokens)) {
    next.completion_tokens = (next.completion_tokens || 0) + usage.completion_tokens;
    next.reported = true;
  }
  if (Number.isFinite(usage.total_tokens)) {
    next.total_tokens = (next.total_tokens || 0) + usage.total_tokens;
    next.reported = true;
  }
  return next;
}

export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const prompt = Number(raw.prompt_tokens ?? raw.input_tokens ?? raw.input);
  const completion = Number(raw.completion_tokens ?? raw.output_tokens ?? raw.output);
  const total = Number(
    raw.total_tokens ??
      raw.totalTokens ??
      (Number.isFinite(prompt) && Number.isFinite(completion) ? prompt + completion : Number.NaN)
  );
  if (![prompt, completion, total].some(Number.isFinite)) return null;
  const positive = [prompt, completion, total].some(value => Number.isFinite(value) && value > 0);
  if (!positive) return null;
  return {
    prompt_tokens: Number.isFinite(prompt) ? prompt : null,
    completion_tokens: Number.isFinite(completion) ? completion : null,
    total_tokens: Number.isFinite(total) ? total : null,
    reported: true
  };
}

export function extractMessageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') return String(part.text ?? part.content ?? '');
        return '';
      })
      .join('');
  }
  return '';
}

export function normalizeToolCalls(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((call, index) => {
      const fn = call?.function || {};
      const name = String(fn.name || call?.name || '').trim();
      let args = fn.arguments ?? call?.arguments ?? '{}';
      if (args && typeof args === 'object') args = JSON.stringify(args);
      return {
        id: String(call?.id || `call_${index}`),
        type: String(call?.type || 'function'),
        function: { name, arguments: String(args ?? '{}') }
      };
    })
    .filter(call => call.function.name);
}

function connectionHeaders(config, connection) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json'
  };
  if (connection.apiKey) {
    headers.Authorization = `Bearer ${connection.apiKey}`;
    if (connection.local) headers['X-RACON-TOKEN'] = connection.apiKey;
  }
  if (connection.deviceId) headers['X-RACoN-Device'] = connection.deviceId;
  return headers;
}

function retryAfterMs(response) {
  const value = response.headers.get('retry-after');
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.min(5000, Math.max(0, seconds * 1000));
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.min(5000, Math.max(0, date - Date.now()));
  return null;
}

export async function requestCompletion({
  config,
  connection = config.connection,
  model,
  messages,
  tools = [],
  temperature = 0.3,
  maxTokens = config.maxTokens,
  signal
}) {
  if (!connection.apiKey && !connection.local) {
    throw new ProviderError(
      'No RACoN API key found. Set RACON_MCP_API_KEY or RACON_API_KEY, run `racon-cli login`, or point RACON_MCP_BASE_URL at a local OpenAI-compatible server.',
      { code: 'missing_credentials' }
    );
  }
  const body = {
    model,
    messages,
    stream: false,
    temperature
  };
  if (maxTokens) body.max_tokens = maxTokens;
  if (tools?.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
    body.parallel_tool_calls = false;
  }
  const headers = connectionHeaders(config, connection);
  let lastError = null;
  for (let attempt = 0; attempt <= 2; attempt += 1) {
    const signals = [AbortSignal.timeout(config.timeoutMs)];
    if (signal) signals.push(signal);
    let response;
    try {
      response = await fetch(connection.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.any(signals)
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      const message =
        error?.name === 'TimeoutError'
          ? `The RACoN API did not respond within ${Math.round(config.timeoutMs / 1000)}s.`
          : `Could not reach the RACoN API at ${connection.baseUrl}: ${error.message || error}`;
      lastError = new ProviderError(message, { retryable: true });
      if (attempt < 2) {
        await wait(500 * (attempt + 1));
        continue;
      }
      throw lastError;
    }

    if (!response.ok) {
      const rawText = await response.text().catch(() => '');
      let payload = null;
      try {
        payload = JSON.parse(rawText);
      } catch {
        // keep raw text
      }
      const message = redact(
        payload?.error?.message || payload?.detail || rawText || response.statusText || `HTTP ${response.status}`,
        connection.apiKey
      );
      const code = payload?.error?.code || payload?.error?.type || null;
      const retryable = [429, 500, 502, 503, 504].includes(response.status);
      const error = new ProviderError(`RACoN API ${response.status}: ${message}`, {
        status: response.status,
        code,
        retryable
      });
      if (retryable && attempt < 2) {
        await wait(retryAfterMs(response) ?? 750 * (attempt + 1));
        lastError = error;
        continue;
      }
      throw error;
    }

    let data;
    try {
      data = await response.json();
    } catch (error) {
      throw new ProviderError(`RACoN returned invalid JSON: ${error.message}`, { status: response.status });
    }
    if (data?.error) {
      throw new ProviderError(`RACoN API error: ${redact(data.error.message || data.error, connection.apiKey)}`, {
        status: response.status,
        code: data.error.code || null
      });
    }
    const choice = data?.choices?.[0];
    if (!choice) {
      throw new ProviderError('RACoN returned no choices.', { status: response.status });
    }
    const message = choice.message || {};
    const text = extractMessageText(message);
    const toolCalls = normalizeToolCalls(message.tool_calls || message.toolCalls || []);
    return {
      text,
      toolCalls,
      finishReason: choice.finish_reason || null,
      usage: normalizeUsage(data.usage),
      message,
      raw: data
    };
  }
  throw lastError || new ProviderError('RACoN request failed.');
}

function previewArgs(name, args) {
  if (!args || typeof args !== 'object') return {};
  const preview = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === 'string' && value.length > 200) {
      preview[key] = `<${value.length} chars>`;
    } else {
      preview[key] = value;
    }
  }
  if (name === 'write_file' && typeof args.content === 'string') {
    preview.content = `<${args.content.length} chars>`;
  }
  return preview;
}

export async function runRoleTurn({
  config,
  connection = config.connection,
  role,
  session,
  systemPrompt,
  promptText,
  tools,
  signal,
  model,
  onToolEvent
}) {
  const effectiveModel = model || role.model || config.model || 'racon-single';
  const history = boundHistory(
    (session.messages || []).filter(message => message.role === 'user' || message.role === 'assistant'),
    config.historyMessages,
    config.historyChars
  ).map(message => ({ role: message.role, content: String(message.content ?? '') }));

  const messages = [
    { role: 'system', content: systemPrompt },
    ...history,
    { role: 'user', content: promptText }
  ];

  let toolDefinitions = tools?.definitions || [];
  const maxRounds = Math.min(20, Math.max(0, role.maxToolRounds ?? config.maxToolRounds));
  const warnings = [];
  const trace = [];
  let usage = null;
  let toolFallbackUsed = false;

  for (let round = 0; round <= maxRounds; round += 1) {
    let response;
    try {
      response = await requestCompletion({
        config,
        connection,
        model: effectiveModel,
        messages,
        tools: toolDefinitions,
        temperature: role.temperature ?? 0.3,
        maxTokens: config.maxTokens,
        signal
      });
    } catch (error) {
      const toolProblem =
        toolDefinitions.length &&
        !toolFallbackUsed &&
        round === 0 &&
        (error.status === 400 || error.status === 422) &&
        /tool|function/i.test(error.message || '');
      if (toolProblem) {
        toolFallbackUsed = true;
        toolDefinitions = [];
        warnings.push('The provider rejected the tool schema; retried without tools.');
        round -= 1;
        continue;
      }
      throw error;
    }

    usage = mergeUsage(usage, response.usage);

    if (!response.toolCalls.length) {
      const answer = response.text.trim();
      if (!answer) {
        throw new ProviderError(
          'The model returned no visible text. Raise RACON_MCP_MAX_TOKENS or check the worker model.',
          { status: 200, code: 'empty_response' }
        );
      }
      return {
        text: answer,
        usage: usage?.reported ? usage : null,
        toolTrace: trace,
        toolsUsed: [...new Set(trace.map(item => item.name))],
        warnings,
        model: effectiveModel,
        rounds: round + 1,
        stopped: false
      };
    }

    if (round === maxRounds) {
      const partial = response.text.trim();
      warnings.push(`Stopped after ${maxRounds} tool rounds without a final answer.`);
      return {
        text: partial || `(stopped after ${maxRounds} tool rounds without a final answer)`,
        usage: usage?.reported ? usage : null,
        toolTrace: trace,
        toolsUsed: [...new Set(trace.map(item => item.name))],
        warnings,
        model: effectiveModel,
        rounds: round + 1,
        stopped: true
      };
    }

    messages.push({
      role: 'assistant',
      content: response.text || '',
      tool_calls: response.toolCalls
    });

    for (const call of response.toolCalls) {
      const name = call.function.name;
      let args = {};
      let parseError = null;
      try {
        const parsed = JSON.parse(call.function.arguments || '{}');
        args = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch (error) {
        parseError = error;
      }
      let output;
      if (parseError) {
        output = `Error: invalid JSON arguments for ${name}: ${parseError.message}`;
      } else if (!tools) {
        output = `Error: tool "${name}" is not available.`;
      } else {
        onToolEvent?.({ type: 'start', name, args: previewArgs(name, args) });
        output = await tools.execute(name, args);
      }
      output = boundText(String(output ?? ''), config.maxToolResultChars);
      trace.push({
        round: round + 1,
        name,
        args: previewArgs(name, args),
        output_preview: String(output).slice(0, 600),
        output_chars: String(output).length
      });
      onToolEvent?.({ type: 'end', name, outputChars: String(output).length });
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        name,
        content: String(output)
      });
    }
  }

  throw new ProviderError('The tool loop ended unexpectedly.', { code: 'tool_loop_failed' });
}
