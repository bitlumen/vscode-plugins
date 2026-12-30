const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Cancelled, UserError } = require('../out/git/client');
const { complete, endpoint, ModelError } = require('../out/ai/model');

const key = 'sample-key-marker';
const payload = { model: 'sample-model-marker', stream: false, messages: [{ role: 'user', content: 'sample-diff-marker' }] };

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  return (path, timeout = 3000, signal = new AbortController().signal) =>
    complete(base + '/' + path + '/sample-address-marker', key, payload, timeout, signal);
}

function failure(reason, status, message) {
  return error => {
    assert.ok(error instanceof UserError && error instanceof ModelError);
    assert.equal(error.reason, reason);
    assert.equal(error.status, status);
    assert.match(error.message, message);
    assert.doesNotMatch(error.message + JSON.stringify(error), /marker|127\.0\.0\.1/);
    return true;
  };
}

test('服务错误说明认证、权限、地址、限流及超时原因，只保留脱敏分类和 HTTP 状态', async t => {
  const send = await serve(t, (req, res) => {
    const code = Number(req.url.split('/')[1]);
    res.writeHead(code, 'sample-status-marker');
    res.end(JSON.stringify({ error: { message: 'sample-service-marker', detail: req.headers.authorization } }));
  });
  for (const [code, reason, message] of [
    [302, 'redirect', /重定向/],
    [400, 'invalid_request', /模型/],
    [401, 'authentication', /认证.*本机.*管理模型配置.*密钥/],
    [403, 'permission', /权限/],
    [404, 'endpoint', /地址.*模型/],
    [413, 'invalid_request', /内容过大/],
    [429, 'rate_limit', /限流/],
    [500, 'server', /服务/],
    [504, 'timeout', /超时/],
  ]) {
    await assert.rejects(send(code), failure(reason, code, message));
  }
});

test('无效回复、密钥回显和网络失败不会暴露服务地址、请求、草稿或密钥', async t => {
  const send = await serve(t, (req, res) => {
    if (req.url.startsWith('/network/')) return req.socket.destroy();
    if (req.url.startsWith('/stall/')) return;
    if (req.url.startsWith('/echo/')) {
      return res.end(JSON.stringify({ choices: [{ message: { content: key } }] }));
    }
    res.end('sample-response-marker');
  });
  assert.throws(() => endpoint('sample-address-marker'), failure('endpoint', undefined, /地址/));
  await assert.rejects(send('invalid'), failure('invalid_response', 200, /JSON/));
  await assert.rejects(send('echo'), failure('credential_echo', 200, /凭据/));
  await assert.rejects(send('network'), failure('network', undefined, /网络/));
  await assert.rejects(send('stall', 50), failure('timeout', undefined, /超时/));
  const abort = new AbortController();
  const pending = send('stall', 3000, abort.signal);
  abort.abort();
  await assert.rejects(pending, Cancelled);
});
