const assert = require('node:assert/strict');
const test = require('node:test');
const { checkMarketplaceVersion } = require('./marketplace-version.cjs');

const edit = { publisher: 'bitlumen', name: 'editlume-ai', version: '0.1.1' };
const git = { ...edit, name: 'gitlume-scm' };

function gallery(plugin, versions = []) {
  const extensions = versions.length ? [{
    publisher: { publisherName: plugin.publisher }, extensionName: plugin.name,
    versions: versions.map(version => ({ version }))
  }] : [];
  return { results: [{
    extensions, resultMetadata: [{ metadataType: 'ResultCount', metadataItems: [{ name: 'TotalCount', count: extensions.length }] }]
  }] };
}

function query(plugin, ...replies) {
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, options });
    const next = replies.shift();
    if (next instanceof Error) throw next;
    if (typeof next === 'number') return new Response(null, { status: next });
    if (next instanceof Response) return next;
    return Response.json(next);
  };
  return { calls, result: checkMarketplaceVersion(plugin, request, async () => {}) };
}

test('use the exact Marketplace ID and check historical and platform versions before publication', async () => {
  for (const plugin of [edit, git]) {
    const { calls, result } = query(plugin, gallery(plugin, ['1.0.0', '0.1.1', '0.1.1', '0.1.0']));
    await assert.rejects(result, { message: `bitlumen.${plugin.name} v0.1.1 is already published on Marketplace. Choose a new version.` });
    assert.equal(calls.length, 1);
    const [{ url, options }] = calls;
    assert.equal(url, 'https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.headers.Authorization, undefined);
    const body = JSON.parse(options.body);
    assert.equal(body.flags, 1);
    assert.deepEqual(body.filters[0].criteria, [{ filterType: 7, value: 'bitlumen.' + plugin.name }]);
  }
});

test('confirm first publication and detect a version that becomes visible between checks', async () => {
  const empty = gallery(git);
  const first = query(git, empty, empty);
  await first.result;
  assert.equal(first.calls.length, 2);
  const other = gallery(git, ['0.1.0']);
  await query(git, other).result;
  const published = gallery(git, ['0.1.1']);
  await assert.rejects(query(git, empty, published).result, /already published/);
  await assert.rejects(query(git, published).result, /already published/);
  await assert.rejects(query(git, empty, 500, 500).result, /HTTP 500/);
});

test('a wrong extension, incomplete data, error response or invalid JSON never means first publication', async () => {
  const wrongCount = gallery(edit);
  wrongCount.results[0].resultMetadata[0].metadataItems[0].count = 1;
  const missingVersions = gallery(edit, ['0.1.0']);
  missingVersions.results[0].extensions[0].versions = [];
  for (const value of [
    {}, { errorCode: 1, ...gallery(edit) }, { results: [{ extensions: [] }] }, wrongCount,
    gallery(git, ['0.1.0']), gallery({ ...edit, publisher: 'other' }, ['0.1.0']),
    gallery({ ...edit, name: 'editlume' }, ['0.1.1']),
    missingVersions, gallery(edit, ['1.2']), gallery(edit, [['0.1.1']]), new Response('not JSON'), 401, 403, 404
  ]) {
    const { result, calls } = query(edit, value);
    await assert.rejects(result);
    assert.equal(calls.length, 1);
  }
});

test('retry transient Marketplace failures with a bound, never assume a timeout is an empty result', async () => {
  const timeout = new DOMException('Timed out', 'TimeoutError');
  const interrupted = new Response(new ReadableStream({ start(controller) { controller.error(timeout); } }));
  await assert.rejects(query(edit, interrupted, gallery(edit, ['0.1.1'])).result, /already published/);
  const retry = query(edit, timeout, 429, gallery(edit, ['0.1.0']));
  await retry.result;
  assert.equal(retry.calls.length, 3);
  await assert.rejects(query(edit, 503, 503, timeout).result, /Timed out/);
  await assert.rejects(query(edit, 408, 503, gallery(edit)).result, /Could not confirm/);
  await assert.rejects(query(edit, new Error('offline'), gallery(edit, ['0.1.1'])).result, /already published/);
});
