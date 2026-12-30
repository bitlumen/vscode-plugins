const objectId = /^[0-9a-f]{40}$/;

// Both checks and the final write use the tag and commit of this workflow run.
async function releaseTag(mode, env, request = fetch) {
  const { GITHUB_EVENT_NAME: event, GITHUB_REPOSITORY: repo, GITHUB_TOKEN: token,
    GITHUB_SHA: sha, RELEASE_TAG: tag } = env;
  if (event !== 'workflow_dispatch' || !['check', 'create'].includes(mode) ||
      !repo || !token || !objectId.test(sha) || !/^(editlume|gitlume)-v\d+\.\d+\.\d+$/.test(tag)) {
    throw new Error('Expected a manual release with a validated tag and commit.');
  }

  const base = `https://api.github.com/repos/${repo}/git`;
  const ref = 'refs/tags/' + tag;
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' };
  const options = { headers, redirect: 'error' };
  async function lookup() {
    // A missing tag yields a successful list, possibly including longer tag names.
    // Even a 404 can indicate an inaccessible repository, so fail on any API error.
    const response = await request(`${base}/matching-refs/tags/${tag}`, options);
    if (response.status !== 200) throw new Error(`Could not check ${tag} (HTTP ${response.status}).`);
    const refs = await response.json();
    if (!Array.isArray(refs) || refs.some(item => !item?.ref?.startsWith(ref) || !objectId.test(item.object?.sha))) {
      throw new Error(`Invalid response while checking ${tag}.`);
    }
    return refs.find(item => item.ref === ref);
  }

  let existing = await lookup();
  if (mode === 'check') {
    if (existing) throw new Error(`${tag} already exists. Stopping before publication.`);
    return;
  }

  if (!existing) {
    const result = await request(`${base}/refs`, {
      ...options, method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref, sha })
    });
    if (result.status === 201) existing = await result.json();
    else if ([409, 422].includes(result.status)) existing = await lookup();
    else throw new Error(`Could not create ${tag} (HTTP ${result.status}).`);
  }
  // A retry after a lost response can find our own lightweight tag. Never update a ref.
  if (existing?.ref !== ref || existing.object?.type !== 'commit' || existing.object.sha !== sha) {
    throw new Error(`Could not confirm ${tag} at ${sha}. No existing tag was overwritten.`);
  }
}

if (require.main === module) {
  releaseTag(process.argv[2], process.env).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { releaseTag };
