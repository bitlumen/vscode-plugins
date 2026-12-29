const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { request, ApiError } = require('../out/api.js');

const prompt = { system: 'Just code.', user: 'Write a sum.', prefix: 'return ', suffix: ';' };

async function serve(t, handler) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ headers: req.headers, body: JSON.parse(body), url: req.url, method: req.method });
    handler(res, calls.length);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const endpoint = `http://127.0.0.1:${server.address().port}/custom/v1/test`;
  function send(options = {}, signal = new AbortController().signal) {
    return request({
      endpoint, protocol: 'chat', model: 'test-model', maxTokens: 100,
      stream: false, timeoutMs: 2500, ...options
    }, prompt, signal);
  }
  return { calls, send };
}

const chatUsage = { prompt_tokens: 123, completion_tokens: 10 };
const chat = { choices: [{ message: { content: 'a + b' }, finish_reason: 'stop' }], usage: chatUsage };
const expected = { text: 'a + b', usage: { input: 123, output: 10 } };
const output = {
  status: 'completed',
  output: [
    { type: 'reasoning', summary: [] },
    { type: 'message', content: [{ type: 'output_text', text: 'a + b' }] }
  ],
  usage: { input_tokens: 123, output_tokens: 10 }
};
const sse = data => `data: ${JSON.stringify(data)}\r\n\r\n`;

test('Chat uses the configured endpoint, optional Bearer token and model-specific token limit', async t => {
  const { send, calls } = await serve(t, res => res.end(JSON.stringify(chat)));
  assert.deepEqual(await send({ apiKey: 'test-secret' }), expected);
  assert.equal(calls[0].headers.authorization, 'Bearer test-secret');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, '/custom/v1/test');
  assert.deepEqual(calls[0].body, {
    messages: [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }],
    model: 'test-model', stream: false, max_tokens: 100
  });
  await send({ model: 'gpt-5-mini' });
  assert.equal(calls[1].headers.authorization, undefined);
  assert.equal(calls[1].body.max_completion_tokens, 100);
  assert.equal(calls[1].body.max_tokens, undefined);
});

test('Chat SSE preserves split UTF-8 characters and usage without including reasoning', async t => {
  const { send } = await serve(t, res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    const data = Buffer.from(': ping\r\n\r\n' +
      sse({ choices: [{ delta: { reasoning_content: 'internal' } }] }) +
      sse({ choices: [{ delta: { content: '值' } }] }) +
      sse({ choices: [{ delta: { content: ' + 1' }, finish_reason: 'stop' }] }) +
      sse({ choices: [], usage: chatUsage }) + 'data: [DONE]\n\n');
    const split = data.indexOf('值') + 1;
    res.write(data.subarray(0, split));
    setImmediate(() => res.end(data.subarray(split)));
  });
  assert.deepEqual(await send({ stream: true }), { ...expected, text: '值 + 1' });
});

test('Responses handles JSON and completed SSE without duplicating deltas', async t => {
  const { send, calls } = await serve(t, (res, n) => {
    if (n === 1) return res.end(JSON.stringify(output));
    res.setHeader('Content-Type', 'text/event-stream');
    res.end(sse({ type: 'response.output_text.delta', delta: 'a + b' }) +
      sse({ type: 'response.completed', response: output }));
  });
  assert.deepEqual(await send({ protocol: 'responses' }), expected);
  assert.deepEqual(calls[0].body, {
    model: 'test-model', stream: false, store: false,
    instructions: prompt.system, input: prompt.user, max_output_tokens: 100
  });
  assert.deepEqual(await send({ protocol: 'responses', stream: true }), expected);
});

test('FIM sends only prefix and suffix, accepts JSON and SSE', async t => {
  const { send, calls } = await serve(t, (res, n) => {
    if (n === 1) return res.end(JSON.stringify({ choices: [{ text: 'a + b' }], usage: chatUsage }));
    res.setHeader('Content-Type', 'text/event-stream');
    res.end(sse({ choices: [{ text: 'a + b' }] }) +
      sse({ choices: [{ text: '', finish_reason: 'stop' }], usage: chatUsage }) + 'data: [DONE]\n\n');
  });
  assert.deepEqual(await send({ protocol: 'fim' }), expected);
  assert.deepEqual(calls[0].body, {
    model: 'test-model', stream: false, prompt: 'return ', suffix: ';', max_tokens: 100
  });
  assert.deepEqual(await send({ protocol: 'fim', stream: true }), expected);
});

test('truncated, failed, malformed and oversized outputs are never returned as suggestions', async t => {
  const samples = [
    ['chat', true, sse({ choices: [{ delta: { content: 'partial' } }] })],
    ['chat', true, sse({ choices: [{ delta: { content: 'partial' }, finish_reason: 'length' }] }) + 'data: [DONE]\n\n'],
    ['responses', true, sse({ type: 'response.output_text.delta', delta: 'partial' }) + sse({ type: 'response.failed' })],
    ['responses', false, JSON.stringify({ ...output, status: 'incomplete' })],
    ['fim', false, JSON.stringify({ choices: [{ text: 'partial', finish_reason: 'length' }] })],
    ['chat', false, 'private data'],
    ['chat', false, JSON.stringify({ choices: [{ message: { content: 'A'.repeat(1024 * 1024) } }] })]
  ];
  const { send } = await serve(t, (res, n) => {
    const [, stream, body] = samples[n - 1];
    if (stream) res.setHeader('Content-Type', 'text/event-stream');
    res.end(body);
  });
  for (const [protocol, stream] of samples) {
    await assert.rejects(send({ protocol, stream }), error =>
      error instanceof ApiError && !error.message.includes('private data'));
  }
});

test('incomplete messages and refusal events never turn partial text into edits', async t => {
  const samples = [
    JSON.stringify({ ...output, output: [{ ...output.output[1], status: 'incomplete' }] }),
    sse({ type: 'response.output_text.delta', delta: 'partial code' }) +
      sse({ type: 'response.refusal.delta', delta: 'private refusal' }) +
      sse({ type: 'response.completed', response: { status: 'completed' } })
  ];
  const { send } = await serve(t, (res, n) => {
    if (n === 2) res.setHeader('Content-Type', 'text/event-stream');
    res.end(samples[n - 1]);
  });
  for (const stream of [false, true]) {
    await assert.rejects(send({ protocol: 'responses', stream }), error =>
      error instanceof ApiError && !error.message.includes('private refusal'));
  }
});

test('discard the bound key in either decoded edit field, including escaped JSON', async t => {
  const apiKey = 'test-key-marker';
  const { send } = await serve(t, (res, n) => {
    const content = JSON.stringify({ edit: {
      candidateId: 'c1', oldText: n === 1 ? apiKey : 'a', newText: n === 2 ? apiKey : 'b'
    } }).replace('test-', '\\u0074est-');
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  for (let i = 0; i < 2; i++) await assert.rejects(send({ apiKey }), error =>
    error instanceof ApiError && !error.message.includes(apiKey) && error.message.includes('API Key'));
  assert.equal(JSON.parse((await send({ apiKey })).text).edit.newText, 'b');
});

test('discard echoed credentials even when the text arrives in separate chunks', async t => {
  const apiKey = 'dummy-private-test-key';
  const { send } = await serve(t, (res, n) => {
    if (n === 1) return res.end(JSON.stringify({ choices: [{ message: { content: 'const key = "' + apiKey + '";' } }] }));
    res.setHeader('Content-Type', 'text/event-stream');
    res.end(sse({ choices: [{ delta: { content: apiKey.slice(0, 7) } }] }) +
      sse({ choices: [{ delta: { content: apiKey.slice(7) }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n');
  });
  for (const stream of [false, true]) {
    await assert.rejects(send({ apiKey, stream }), error =>
      error instanceof ApiError && !error.message.includes(apiKey));
  }
});

test('redirects are never followed, rate limits are honored and errors exclude response bodies', async t => {
  const { send, calls } = await serve(t, (res, n) => {
    if (n === 1) res.writeHead(307, { Location: '/redirect' });
    else if (n === 2) res.writeHead(429, { 'Retry-After': '17' });
    else res.writeHead(401);
    res.end('private data');
  });
  await assert.rejects(send({ apiKey: 'test-secret' }), /重定向/);
  assert.equal(calls.length, 1);
  await assert.rejects(send(), { name: 'ApiError', retryAfterMs: 17_000 });
  await assert.rejects(send(), e => e instanceof ApiError && /401/.test(e.message) && !/private data/.test(e.message));
});

test('timeout and caller cancellation also stop a partially received stream', async t => {
  const controller = new AbortController();
  const { send } = await serve(t, (res, n) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(sse({ choices: [{ delta: { content: 'partial' } }] }));
    if (n === 1) setImmediate(() => controller.abort());
  });
  await assert.rejects(send({ stream: true }, controller.signal), { name: 'AbortError' });
  await assert.rejects(send({ stream: true, timeoutMs: 100 }), e => e instanceof ApiError && e.retryAfterMs > 0);
});
