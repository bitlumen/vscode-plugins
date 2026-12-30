const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');

const endpoint = 'https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery';
const validVersion = value => typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value);

function versionsFor(id, data) {
  const invalid = () => { throw new Error(`Invalid Marketplace version response for ${id}.`); };
  if (data?.errorCode !== undefined || !Array.isArray(data?.results) || data.results.length !== 1) invalid();
  const result = data.results[0];
  if (!Array.isArray(result?.extensions) || !Array.isArray(result.resultMetadata)) invalid();
  const items = result.resultMetadata.find(entry => entry?.metadataType === 'ResultCount')?.metadataItems;
  const total = Array.isArray(items) && items.find(item => item?.name === 'TotalCount')?.count;
  if (total !== result.extensions.length || total > 1) invalid();
  if (total === 0) return [];

  const extension = result.extensions[0];
  const actual = `${extension?.publisher?.publisherName}.${extension?.extensionName}`;
  if (actual.toLowerCase() !== id.toLowerCase() || !Array.isArray(extension.versions) ||
      !extension.versions.length || extension.versions.some(v => !validVersion(v?.version))) invalid();
  return extension.versions.map(v => v.version);
}

async function checkMarketplaceVersion({ publisher, name, version }, request = fetch, wait = delay) {
  const id = `${publisher}.${name}`;
  if (!publisher || !name || !validVersion(version)) throw new Error('Invalid extension identity or version.');
  // Same public Gallery query as vsce. Name = 7, IncludeVersions = 1 (all versions, all platforms).
  const body = JSON.stringify({
    filters: [{ pageNumber: 1, pageSize: 1, criteria: [{ filterType: 7, value: id }] }],
    assetTypes: [], flags: 1
  });
  let empty = false;
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) await wait(1000);
    let response, data;
    try {
      response = await request(endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { Accept: 'application/json;api-version=3.0-preview.1', 'Content-Type': 'application/json' },
        body
      });
      if (response.status === 200) data = await response.json();
    } catch (error) {
      if (attempt < 3 && !(error instanceof SyntaxError)) continue;
      throw new Error(`Marketplace query failed for ${id}: ${error.message}`);
    }
    if (response.status !== 200) {
      if (attempt < 3 && ([408, 429].includes(response.status) || response.status >= 500)) continue;
      throw new Error(`Marketplace query failed for ${id} (HTTP ${response.status}).`);
    }
    const versions = versionsFor(id, data);
    if (versions.includes(version)) {
      throw new Error(`${id} v${version} is already published on Marketplace. Choose a new version.`);
    }
    // Confirm a possible first release. A single empty result can be transient.
    if (versions.length || empty) return;
    empty = true;
  }
  throw new Error(`Could not confirm Marketplace availability for ${id} v${version}.`);
}

if (require.main === module) {
  const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  checkMarketplaceVersion(manifest).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { checkMarketplaceVersion };
