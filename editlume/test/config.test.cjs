const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  boundKey, ConfigError, connectionFor, endpointFor, exclusionFilter, RequestLimit, validKey
} = require('../out/config.js');

test('base URLs retain version and proxy paths, complete endpoints are never doubled', () => {
  assert.equal(endpointFor('https://example.org/gateway/v1/', 'chat'), 'https://example.org/gateway/v1/chat/completions');
  assert.equal(endpointFor('https://example.org/v1/chat/completions', 'chat'), 'https://example.org/v1/chat/completions');
  assert.equal(endpointFor('https://example.org/beta/completions/', 'fim'), 'https://example.org/beta/completions');
  assert.equal(endpointFor('http://127.0.0.1:8080/v1', 'responses'), 'http://127.0.0.1:8080/v1/responses');
  assert.equal(endpointFor('http://[::1]:8080', 'chat'), 'http://[::1]:8080/chat/completions');
  assert.equal(endpointFor('https://proxy.example/tools/infer', 'chat', true), 'https://proxy.example/tools/infer');
  assert.throws(() => endpointFor('http://proxy.example/infer', 'responses', true), ConfigError);
  assert.throws(() => endpointFor('https://example.org/chat/completions', 'fim'), ConfigError);
});

test('unsafe endpoints and suspicious credentials are blocked', () => {
  for (const url of ['file:///tmp/key', 'https://user:pass@api.example', 'https://example.org?a=b',
    'https://example.org/path#token', 'http://localhost.example.org', 'http://127.0.0.1.example.com',
    'http://example.org', 'http://192.168.0.1', 'https://bad host/path', 'https://bad\\host/path']) {
    assert.throws(() => endpointFor(url, 'chat'), ConfigError);
  }
  assert.equal(validKey('Bearer token'), false);
  assert.equal(validKey('a\nb'), false);
  assert.equal(validKey('sk-local-example'), true);
  const endpoint = 'https://example.org/v1/chat/completions';
  const raw = JSON.stringify({ endpoint, key: 'key1' });
  assert.equal(boundKey(raw, endpoint), 'key1');
  assert.equal(boundKey(raw, 'https://example.org/v1/responses'), undefined);
  assert.equal(boundKey(raw, 'https://elsewhere.org/v1/chat/completions'), undefined);
  assert.equal(boundKey('not-json', endpoint), undefined);
});

test('roles have distinct models, token limits and protocols; FIM is completion-only', () => {
  const settings = {
    'completion.baseUrl': 'https://a.example/beta',
    'completion.protocol': 'fim',
    'completion.model': 'fast',
    'completion.stream': false,
    'nextEdit.baseUrl': 'https://b.example/v1',
    'nextEdit.protocol': 'responses',
    'nextEdit.model': 'editor',
    'nextEdit.maxTokens': 2048,
  };
  const get = key => settings[key];
  assert.deepEqual(connectionFor('completion', get), {
    endpoint: 'https://a.example/beta/completions', protocol: 'fim', stream: false,
    model: 'fast', maxTokens: 256, timeoutMs: 6000
  });
  assert.deepEqual(connectionFor('nextEdit', get), {
    endpoint: 'https://b.example/v1/responses', protocol: 'responses', stream: true,
    model: 'editor', maxTokens: 2048, timeoutMs: 12000
  });
  settings['nextEdit.protocol'] = 'fim';
  assert.throws(() => connectionFor('nextEdit', get), ConfigError);
  assert.throws(() => connectionFor('completion', () => undefined), ConfigError);
});

test('sensitive file rules apply on Windows, POSIX and nested directories, even with extra globs', () => {
  const excluded = exclusionFilter(['**/private/**', '**/*.internal.*', '!**/.env']);
  for (const file of ['.env', 'C:\\x\\.ENV.development', '/work/web/site.env', '/home/u/.ssh/config',
    '/work/credentials.json', 'secrets/staging.yaml', 'x/id_ed25519', 'x/server.PEM', 'x/app.p12',
    'folder/.npmrc', '.aws/credentials', 'folder/.vscode/settings.json', 'x/private/a.ts', 'src/service.internal.ts']) {
    assert.ok(excluded(file), file);
  }
  for (const file of ['src/index.ts', 'src/environment.ts', 'src/public/app.py']) assert.ok(!excluded(file), file);
  const absolute = exclusionFilter(['/home/me/work/**', 'C:/Users/me/work/**', '\\\\files\\docs\\**']);
  for (const file of ['/home/me/work/private.ts', '/C:/Users/me/work/private.ts', 'C:\\Users\\me\\work\\app.js',
    '/root/.docker/config.json', '//files/docs/notes.md']) assert.ok(absolute(file), file);
  assert.throws(() => exclusionFilter([{}]), ConfigError);
  assert.throws(() => exclusionFilter(['[bad']));
});

test('one sliding window covers all roles and backoff never switches services', () => {
  const limit = new RequestLimit();
  assert.equal(limit.wait('a', 2, 100), 0);
  limit.sent(100);
  limit.sent(200);
  assert.equal(limit.wait('b', 2, 300), 59800);
  limit.cooldown('a', 80000);
  limit.cooldown('a', 61000);
  assert.equal(limit.wait('b', 2, 60100), 0);
  assert.equal(limit.wait('a', 2, 60100), 19900);
  assert.equal(limit.wait('a', 2, 80000), 0);
});

test('EditLume AI keeps its Marketplace identity separate from the existing command and settings namespace', () => {
  const pkg = require('../package.json');
  const lock = require('../package-lock.json');
  assert.equal(pkg.publisher + '.' + pkg.name, 'bitlumen.editlume-ai');
  assert.equal(pkg.displayName, 'EditLume AI');
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.packages[''].name, pkg.name);
  const { commands, configuration, keybindings, menus } = pkg.contributes;
  assert.equal(configuration.title, 'EditLume');
  for (const { command, category } of commands) {
    assert.ok(command.startsWith('editlume.'), command);
    assert.equal(category, 'EditLume');
  }
  for (const entry of [...keybindings, ...menus.commandPalette]) {
    assert.ok(commands.some(item => item.command === entry.command), entry.command);
  }
  for (const name of Object.keys(configuration.properties)) assert.ok(name.startsWith('editlume.'), name);
});

test('manifest keeps all endpoint and privacy settings outside workspace control', () => {
  const { contributes, capabilities } = require('../package.json');
  assert.equal(capabilities.untrustedWorkspaces.supported, false);
  for (const [name, property] of Object.entries(contributes.configuration.properties)) {
    assert.equal(property.scope, 'machine', name);
    assert.doesNotMatch(name, /apikey|password/i);
  }
  for (const binding of contributes.keybindings.filter(binding => binding.key === 'tab')) {
    assert.match(binding.when, /!inlineSuggestionVisible/);
    assert.match(binding.when, /!suggestWidgetVisible/);
    assert.match(binding.when, /!inSnippetMode/);
    assert.match(binding.when, /editlume.nextEdit(Pending|Ready)/);
  }
});
