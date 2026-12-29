import type { Connection, Prompt, Protocol, Result } from './contracts';

export class ApiError extends Error {
  constructor(message: string, readonly retryAfterMs?: number) {
    super(message);
    this.name = 'ApiError';
  }
}

function payload({ protocol, endpoint, model, stream, maxTokens }: Connection, prompt: Prompt) {
  const base = { model, stream };
  if (protocol === 'fim') {
    if (prompt.prefix === undefined) throw new ApiError('FIM 仅适用于自动补全。');
    return { ...base, prompt: prompt.prefix, suffix: prompt.suffix ?? '', max_tokens: maxTokens };
  }
  if (protocol === 'responses') {
    return {
      ...base, instructions: prompt.system, input: prompt.user, store: false, max_output_tokens: maxTokens
    };
  }
  // Newer OpenAI models reject max_tokens, while many compatible servers require it.
  const openAI = new URL(endpoint).hostname === 'api.openai.com';
  const modern = openAI || /^(?:gpt-[56]|o\d)(?:[.-]|$)/i.test(model);
  return {
    ...base,
    messages: [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }],
    [modern ? 'max_completion_tokens' : 'max_tokens']: maxTokens,
    ...(openAI && stream && { stream_options: { include_usage: true } })
  };
}

function httpError(response: Response): ApiError {
  const { status } = response;
  if (status >= 300 && status < 400) return new ApiError('已阻止重定向，请填写最终 API 地址。');
  if (status === 401 || status === 403) return new ApiError(`API 鉴权失败（HTTP ${status}），请检查密钥和权限。`);
  if (status === 429 || status === 503 || status === 408) {
    const value = response.headers.get('retry-after')?.trim() ?? '';
    const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    const fallback = status === 429 ? 30_000 : 5_000;
    return new ApiError(`API 暂不可用（HTTP ${status}），请稍后重试。`, Number.isFinite(delay) && delay >= 0 ? delay : fallback);
  }
  return new ApiError(`API 请求失败（HTTP ${status}），请检查地址、协议和模型。`);
}

function invalid(): never {
  throw new ApiError('API 响应格式异常，请检查接口协议。');
}

function incomplete(): never {
  throw new ApiError('模型输出不完整或被拒绝，已丢弃本次建议。');
}

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Fields;
}

function parse(data: string): Fields {
  try {
    return fields(JSON.parse(data));
  } catch {
    invalid();
  }
}

function readUsage(result: Result, raw: unknown) {
  if (!raw) return;
  const usage = fields(raw);
  const input = usage.input_tokens ?? usage.prompt_tokens;
  const output = usage.output_tokens ?? usage.completion_tokens;
  if (typeof input === 'number' && Number.isSafeInteger(input) && input >= 0 &&
      typeof output === 'number' && Number.isSafeInteger(output) && output >= 0) {
    result.usage = { input, output };
  }
}

function responseResult(data: Fields, fallback?: string): Result {
  if (data.error || (data.status && data.status !== 'completed') || data.incomplete_details) incomplete();
  const parts: string[] = [];
  if (Array.isArray(data.output)) {
    for (const item of data.output.map(fields)) {
      if (item.type !== 'message') continue;
      if (item.status != null && item.status !== 'completed') incomplete();
      if (!Array.isArray(item.content)) invalid();
      for (const part of item.content.map(fields)) {
        if (part.type === 'refusal') incomplete();
        if (part.type === 'output_text' && typeof part.text === 'string') parts.push(part.text);
      }
    }
  }
  const text = parts.length ? parts.join('') : data.output_text ?? fallback;
  if (typeof text !== 'string') invalid();
  const result = { text };
  readUsage(result, data.usage);
  return result;
}

// Chat and FIM share the choices envelope. Only read actual answer text, never reasoning fields.
function readChoice(data: Fields, result: Result, stream: boolean): boolean {
  if (data.error) incomplete();
  readUsage(result, data.usage);
  if (!Array.isArray(data.choices)) invalid();
  if (!data.choices.length && stream) return false; // Usage-only chunk.
  const choice = fields(data.choices[0]);
  if (choice.finish_reason != null && choice.finish_reason !== 'stop') incomplete();
  const message = fields(choice.delta ?? choice.message ?? {});
  if (message.refusal || message.tool_calls || message.function_call) incomplete();
  const text = choice.text ?? message.content;
  if (typeof text === 'string') result.text += text;
  else if (!stream || text != null) invalid();
  return choice.finish_reason === 'stop';
}

async function* chunks(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) invalid();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1024 * 1024) throw new ApiError('API 响应超过 1 MiB，已停止接收。');
      yield decoder.decode(value, { stream: true });
    }
    yield decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function* events(response: Response) {
  let pending = '';
  let data: string[] = [];
  for await (const chunk of chunks(response)) {
    const lines = (pending + chunk).split(/\r?\n/);
    pending = lines.pop()!;
    for (const line of lines) {
      if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      if (line === '' && data.length) {
        yield data.join('\n');
        data = [];
      }
    }
  }
  if (pending.startsWith('data:')) data.push(pending.slice(5).trimStart());
  if (data.length) yield data.join('\n');
}

async function read(response: Response, protocol: Protocol): Promise<Result> {
  const result: Result = { text: '' };
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    let raw = '';
    for await (const chunk of chunks(response)) raw += chunk;
    const data = parse(raw);
    if (protocol === 'responses') return responseResult(data);
    readChoice(data, result, false);
    return result;
  }
  let stopped = false;
  for await (const data of events(response)) {
    if (!data) continue;
    if (data.trim() === '[DONE]') {
      if (protocol === 'responses' || (!result.text && !stopped)) incomplete();
      return result;
    }
    const event = parse(data);
    if (event.error || event.type === 'error') incomplete();
    if (protocol !== 'responses') {
      stopped = readChoice(event, result, true) || stopped;
    } else if (event.type === 'response.output_text.delta') {
      if (typeof event.delta !== 'string') invalid();
      result.text += event.delta;
    } else if (event.type === 'response.completed') {
      return responseResult(fields(event.response), result.text || undefined);
    } else if (event.type === 'response.failed' || event.type === 'response.incomplete' ||
               event.type === 'response.refusal.delta' || event.type === 'response.refusal.done') {
      incomplete();
    }
  }
  if (!stopped) incomplete();
  return result;
}

// The edit reply is itself JSON inside the protocol envelope. Escapes are decoded twice.
function echoesKey(text: string, key: string): boolean {
  if (text.includes(key)) return true;
  if (!text.includes('\\')) return false;
  let edit;
  try { edit = JSON.parse(text)?.edit; }
  catch { return false; } // Plain inline output or an invalid edit (rejected by parseEdit).
  return [edit?.oldText, edit?.newText].some(value => typeof value === 'string' && value.includes(key));
}

export async function request(connection: Connection, prompt: Prompt, signal: AbortSignal): Promise<Result> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), connection.timeoutMs);
  try {
    const response = await fetch(connection.endpoint, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.any([signal, timeout.signal]),
      headers: {
        'Content-Type': 'application/json',
        ...(connection.apiKey && { Authorization: `Bearer ${connection.apiKey}` })
      },
      body: JSON.stringify(payload(connection, prompt))
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw httpError(response);
    }
    const result = await read(response, connection.protocol);
    if (connection.apiKey && echoesKey(result.text, connection.apiKey)) {
      throw new ApiError('模型回复包含当前 API Key，已丢弃本次建议。');
    }
    return result;
  } catch (error) {
    if (signal.aborted) throw Object.assign(new Error('请求已取消。'), { name: 'AbortError' });
    if (timeout.signal.aborted) throw new ApiError('API 请求超时。', 5_000);
    if (error instanceof ApiError) throw error;
    // Never forward raw fetch/decoder errors: they can contain credentials or source text.
    throw new ApiError('API 连接或读取失败，请检查网络和服务地址。');
  } finally {
    clearTimeout(timer);
  }
}
