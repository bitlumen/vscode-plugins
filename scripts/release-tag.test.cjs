const assert = require('node:assert/strict');
const test = require('node:test');
const { releaseTag } = require('./release-tag.cjs');

const env = {
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REPOSITORY: 'test/plugins',
  GITHUB_TOKEN: 'test-only', GITHUB_SHA: 'a'.repeat(40), RELEASE_TAG: 'gitlume-v0.1.1'
};
const tagRef = (tag = env.RELEASE_TAG, sha = env.GITHUB_SHA) => ({
  ref: 'refs/tags/' + tag, object: { type: 'commit', sha }
});

// The fake API supports listing and creating only. No tests use real credentials or Git refs.
function api(...responses) {
  const calls = [];
  const request = async (url, { method = 'GET', body, headers }) => {
    const base = 'https://api.github.com/repos/test/plugins/git/';
    assert.ok(url.startsWith(base));
    assert.equal(headers.Authorization, 'Bearer test-only');
    calls.push([method, url.slice(base.length), body && JSON.parse(body)]);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    const [status, value] = next;
    return Response.json(value, { status });
  };
  return { calls, request };
}

test('check exact tag names and stop on errors even when a lookup returns 404', async () => {
  const { request, calls } = api([200, [tagRef('gitlume-v0.1.10')]]);
  await releaseTag('check', env, request);
  assert.deepEqual(calls, [['GET', 'matching-refs/tags/gitlume-v0.1.1', undefined]]);
  for (const result of [[200, [tagRef()]], [200, {}], [200, [{}]], [200, [tagRef('gitlume-v0.1.10', 'bad')]], [401, {}], [403, {}],
    [404, {}], [429, {}], [500, {}], new Error('offline')]) {
    const mock = api(result);
    await assert.rejects(releaseTag('check', env, mock.request), /already exists|Invalid response|HTTP|offline/);
    assert.equal(mock.calls.length, 1);
  }
});

test('only manual releases can create a tag at the exact run commit, never at branch HEAD', async () => {
  for (const tag of ['editlume-v0.1.1', 'gitlume-v0.1.1']) {
    const mock = api([200, []], [201, tagRef(tag)]);
    await releaseTag('create', { ...env, RELEASE_TAG: tag, GITHUB_REF: 'refs/heads/main' }, mock.request);
    assert.deepEqual(mock.calls, [
      ['GET', 'matching-refs/tags/' + tag, undefined],
      ['POST', 'refs', { ref: 'refs/tags/' + tag, sha: env.GITHUB_SHA }]
    ]);
  }
  for (const invalid of [{ GITHUB_EVENT_NAME: 'push' }, { GITHUB_SHA: 'main' },
    { RELEASE_TAG: 'editlume-ai-v0.1.1' }, { RELEASE_TAG: 'gitlume-scm-v0.1.1' },
    { RELEASE_TAG: '../other' }, { GITHUB_TOKEN: '' }]) {
    const mock = api();
    await assert.rejects(releaseTag('create', { ...env, ...invalid }, mock.request), /manual release/);
    assert.deepEqual(mock.calls, []);
  }
});

test('a tag-only retry accepts the original commit and never overwrites existing tags', async () => {
  const existing = api([200, [tagRef()]]);
  await releaseTag('create', env, existing.request);
  assert.deepEqual(existing.calls.map(call => call[0]), ['GET']);
  const other = tagRef(env.RELEASE_TAG, 'b'.repeat(40));
  for (const conflict of [other, { ...tagRef(), object: { type: 'tag', sha: env.GITHUB_SHA } }]) {
    const mock = api([200, [conflict]]);
    await assert.rejects(releaseTag('create', env, mock.request), /Could not confirm/);
    assert.equal(mock.calls.length, 1);
  }
  for (const status of [409, 422]) {
    for (const current of [[tagRef()], [other], []]) {
      const mock = api([200, []], [status, {}], [200, current]);
      const attempt = releaseTag('create', env, mock.request);
      if (current[0]?.object.sha === env.GITHUB_SHA) await attempt;
      else await assert.rejects(attempt, /Could not confirm/);
      assert.deepEqual(mock.calls.map(call => call[0]), ['GET', 'POST', 'GET']);
    }
  }
  await assert.rejects(releaseTag('create', env, api([200, []], [403, {}]).request), /HTTP 403/);
  await assert.rejects(releaseTag('create', env, api([200, []], [201, other]).request), /Could not confirm/);
});
