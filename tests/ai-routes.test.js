// @ts-check
/**
 * HTTP contract of the owned /api/providers routes the admin AI
 * Providers page (Providers.jsx) depends on, exercised over
 * real requests against a fake OpenAI-compatible provider on loopback.
 */
const { after, before, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const mountAiRoutes = require('../src/routes/ai-routes');
const { errorMiddleware } = require('../src/gateway/error-middleware');
const { createProviderStore } = require('../src/ai/provider-store');
const { screenshotPng } = require('./helpers/screenshot-image-fixtures');
const { MAX_RESPONSE_BYTES, REDACTED } = require('../src/gateway/ai-security');

/** @param {http.RequestListener} handler */
const listen = async (handler) => {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = /** @type {import('net').AddressInfo} */ (server.address());
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve(undefined)); }),
  };
};

describe('owned AI provider routes', () => {
  /** @type {Record<string, (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void>} */
  let providerBehavior = {};
  /** @type {{ url?: string, method?: string, auth?: string, body?: any }[]} */
  let providerRequests = [];
  let provider, gateway, dataDir, base;
  let providerFetch;

  /** @param {string} route @param {{method?: string, body?: unknown}} [options] */
  const api = async (route, { method = 'GET', body } = {}) => {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* text/plain or empty */ }
    return { status: response.status, json, text };
  };
  const readProvidersFile = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'providers.json'), 'utf8'));
  const writeProvidersFile = (data) => fs.writeFileSync(path.join(dataDir, 'providers.json'), JSON.stringify(data));
  const apiProvider = (overrides = {}) => ({
    name: 'Fixture', type: 'api', endpoint: `${provider.origin}/v1`, apiKey: 'sk-fixture', models: ['m1'], defaultModel: 'm1', ...overrides,
  });

  before(async () => {
    provider = await listen((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        providerRequests.push({ url: req.url, method: req.method, auth: req.headers.authorization, body: body ? JSON.parse(body) : undefined });
        const behavior = providerBehavior[req.url || ''];
        if (behavior) return behavior(req, res, body);
        res.writeHead(404).end('{}');
      });
    });
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-routes-'));
    const app = express();
    app.use(express.json());
    const providers = createProviderStore({ dataDir, fetchImpl: (...args) => (providerFetch || fetch)(...args) });
    mountAiRoutes(app, { providers });
    require('../src/updown').registerFeatureRoutes(app, { DATA_DIR: dataDir, providers, updownService: {}, writeJSON: () => {} });
    app.use(errorMiddleware);
    gateway = await listen(app);
    base = gateway.origin;
  });

  after(async () => {
    await Promise.all([provider.close(), gateway.close()]);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    providerBehavior = {};
    providerRequests = [];
    providerFetch = null;
    fs.rmSync(path.join(dataDir, 'providers.json'), { force: true });
  });

  it('returns the shared { success: false, error } envelope on failures', async () => {
    const missingProvider = await api('/api/providers/does-not-exist/test', { method: 'POST' });
    assert.equal(missingProvider.status, 404);
    assert.equal(missingProvider.json.success, false);
    assert.equal(missingProvider.json.error, 'Provider not found');
    assert.deepEqual(providerRequests, []);

  });

  it('keeps corrupt provider metadata out of errors and logs', async (t) => {
    const key = 'nvapi-fixture';
    const corruptProviders = `{"apiKey":${key}}`;
    const providersPath = path.join(dataDir, 'providers.json');
    fs.writeFileSync(providersPath, corruptProviders);
    const providers = createProviderStore({ dataDir });
    const log = t.mock.method(console, 'error', () => {});
    const failures = [
      { read: () => providers.list(), endpoint: '/api/providers', file: 'providers.json', marker: key },
    ];
    for (const { read, endpoint, file, marker } of failures) {
      const message = `${file}: invalid JSON (ERR_INVALID_JSON)`;
      assert.throws(read, (error) => {
        assert.ok(error instanceof Error);
        assert.ok('code' in error);
        assert.equal(error.code, 'ERR_INVALID_JSON');
        assert.equal(error.message, message);
        assert.ok(!error.stack.includes(marker));
        assert.equal(error.cause, undefined);
        return true;
      });

      const response = await api(endpoint);
      assert.equal(response.status, 500);
      assert.deepEqual(response.json, { success: false, error: 'Internal server error' });
      assert.ok(!response.text.includes(marker));
      const logged = log.mock.calls.at(-1)?.arguments.join(' ') ?? '';
      assert.ok(logged.includes(message));
      assert.ok(!logged.includes(marker));
    }

    const write = await api('/api/providers', { method: 'POST', body: apiProvider() });
    assert.equal(write.status, 500);
    assert.equal(fs.readFileSync(providersPath, 'utf8'), corruptProviders);
  });

  it('retired run routes do not access or delete saved playground history', async () => {
    const runDir = path.join(dataDir, 'runs', 'saved-run');
    fs.mkdirSync(runDir, { recursive: true });
    const savedPrompt = path.join(runDir, 'prompt.txt');
    fs.writeFileSync(savedPrompt, 'saved prompt');
    assert.equal((await api('/api/runs')).status, 404);
    assert.equal((await api('/api/runs/saved-run/prompt')).status, 404);
    assert.equal((await api('/api/runs', { method: 'POST', body: { prompt: 'new' } })).status, 404);
    assert.equal((await api('/api/runs?filter=all', { method: 'DELETE' })).status, 404);
    assert.equal(fs.readFileSync(savedPrompt, 'utf8'), 'saved prompt');
    assert.deepEqual(providerRequests, []);
  });

  it('starts empty without writing a providers file', async () => {
    const res = await api('/api/providers');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { activeProvider: null, providers: [] });
    assert.equal(fs.existsSync(path.join(dataDir, 'providers.json')), false);
    assert.equal((await api('/api/providers/active')).status, 404);
  });

  it('uses the same provider store for UpDown without exposing provider credentials', async () => {
    assert.deepEqual((await api('/api/updown/providers')).json, { success: true, providers: [] });
    const missing = await fetch(`${base}/api/updown/screenshot?providerId=fixture`, {
      method: 'POST', headers: { 'Content-Type': 'image/png' }, body: screenshotPng,
    });
    assert.equal(missing.status, 400);
    assert.deepEqual(await missing.json(), { success: false, error: 'Provider "fixture" not found' });
    assert.deepEqual(providerRequests, []);

    await api('/api/providers', { method: 'POST', body: apiProvider() });
    const { providers } = readProvidersFile();
    writeProvidersFile({ providers: {
      ...providers,
      legacy: { ...providers.fixture, id: undefined, name: undefined },
      disabled: { ...providers.fixture, enabled: false },
      cli: { type: 'cli', enabled: true },
    } });
    assert.deepEqual((await api('/api/updown/providers')).json, { success: true, providers: [
      { id: 'fixture', name: 'Fixture', models: ['m1'], defaultModel: 'm1' },
      { id: 'legacy', name: 'legacy', models: ['m1'], defaultModel: 'm1' },
    ] });
  });

  it('creates, redacts, updates, activates and deletes API providers', async () => {
    const created = await api('/api/providers', { method: 'POST', body: apiProvider({ extra: 'dropped' }) });
    assert.equal(created.status, 201);
    assert.equal(created.json.id, 'fixture');
    assert.equal(created.json.apiKey, REDACTED);
    assert.equal(created.json.extra, undefined);
    assert.equal(readProvidersFile().providers.fixture.apiKey, 'sk-fixture');
    assert.equal(readProvidersFile().activeProvider, 'fixture', 'first provider becomes active');
    assert.equal((await api('/api/providers', { method: 'POST', body: apiProvider() })).status, 409);

    // The admin enable toggle echoes the whole redacted record back.
    const listed = (await api('/api/providers')).json.providers[0];
    assert.equal(listed.apiKey, REDACTED);
    const toggled = await api('/api/providers/fixture', { method: 'PUT', body: { ...listed, enabled: false } });
    assert.equal(toggled.status, 200);
    assert.equal(toggled.json.enabled, false);
    assert.equal(readProvidersFile().providers.fixture.apiKey, 'sk-fixture', 'redaction marker never overwrites the key');

    const beforePartialUpdate = readProvidersFile().providers.fixture;
    const renamed = await api('/api/providers/fixture', { method: 'PUT', body: { name: 'Renamed', apiKey: REDACTED } });
    assert.equal(renamed.status, 200);
    assert.deepEqual(readProvidersFile().providers.fixture, { ...beforePartialUpdate, name: 'Renamed' });

    assert.equal((await api('/api/providers', { method: 'POST', body: apiProvider({ id: 'second', name: 'Second' }) })).status, 201);
    const activated = await api('/api/providers/AcTiVe/', { method: 'PUT', body: { id: 'second' } });
    assert.equal(activated.status, 200);
    assert.equal(activated.json.apiKey, REDACTED);
    assert.equal(readProvidersFile().activeProvider, 'second');
    assert.equal((await api('/api/providers/active', { method: 'PUT', body: {} })).status, 400);
    assert.equal((await api('/api/providers/active', { method: 'PUT', body: { id: 'missing' } })).status, 404);

    assert.equal((await api('/api/providers/second', { method: 'DELETE' })).status, 204);
    assert.equal(readProvidersFile().activeProvider, 'fixture', 'deleting the active provider promotes another');
    assert.equal((await api('/api/providers/second', { method: 'DELETE' })).status, 404);
    assert.equal((await api('/api/providers/second')).status, 404);
  });

  it('moves the default to an enabled API provider as samples are added and toggled', async () => {
    const { providers: samples } = (await api('/api/providers/samples')).json;
    for (const sample of samples) await api('/api/providers', { method: 'POST', body: sample });
    assert.equal(readProvidersFile().activeProvider, 'nvidia-kimi');

    await api('/api/providers/ollama', { method: 'PUT', body: { enabled: true } });
    assert.equal(readProvidersFile().activeProvider, 'ollama');
    await api('/api/providers/lmstudio', { method: 'PUT', body: { enabled: true } });
    assert.equal(readProvidersFile().activeProvider, 'ollama', 'a serving default is kept');
    await api('/api/providers/ollama', { method: 'PUT', body: { enabled: false } });
    assert.equal(readProvidersFile().activeProvider, 'lmstudio');
  });

  it('promotes a newly created enabled provider over a disabled default', async () => {
    await api('/api/providers', { method: 'POST', body: apiProvider({ id: 'off', enabled: false }) });
    await api('/api/providers', { method: 'POST', body: apiProvider({ id: 'on' }) });
    assert.equal(readProvidersFile().activeProvider, 'on');
  });

  it('never promotes a CLI or disabled record ahead of an enabled API provider on delete', async () => {
    writeProvidersFile({ activeProvider: 'gone', providers: {
      cli: { id: 'cli', type: 'cli', enabled: true },
      off: apiProvider({ id: 'off', enabled: false }),
      keyless: apiProvider({ id: 'keyless', endpoint: 'https://api.example.invalid/v1', apiKey: '', enabled: true }),
      on: apiProvider({ id: 'on', enabled: true }),
      gone: apiProvider({ id: 'gone', enabled: true }),
    } });
    assert.equal((await api('/api/providers/gone', { method: 'DELETE' })).status, 204);
    assert.equal(readProvidersFile().activeProvider, 'on');
    for (const id of ['on', 'keyless', 'off']) await api(`/api/providers/${id}`, { method: 'DELETE' });
    assert.equal(readProvidersFile().activeProvider, null, 'only a CLI record remains');
  });

  it('refuses a disabled or CLI provider as the default', async () => {
    writeProvidersFile({ activeProvider: null, providers: {
      cli: { id: 'cli', type: 'cli', enabled: true },
      off: apiProvider({ id: 'off', enabled: false }),
    } });
    for (const id of ['cli', 'off']) {
      assert.equal((await api('/api/providers/active', { method: 'PUT', body: { id } })).status, 400, id);
    }
    assert.equal(readProvidersFile().activeProvider, null);
  });

  it('requires an explicit apiKey when changing a keyed provider endpoint origin', async () => {
    const initialEndpoint = 'https://api.example.invalid/v1';
    const canaryKey = 'canary-api-key-marker-12345678';
    const created = await api('/api/providers', {
      method: 'POST',
      body: apiProvider({ id: 'canary-provider', name: 'Canary', endpoint: initialEndpoint, apiKey: canaryKey }),
    });
    assert.equal(created.status, 201);

    // Same-origin path updates preserve the stored key when omitted or redacted.
    const sameOriginOmit = await api('/api/providers/canary-provider', {
      method: 'PUT',
      body: { endpoint: 'https://api.example.invalid/v2' },
    });
    assert.equal(sameOriginOmit.status, 200);
    assert.equal(readProvidersFile().providers['canary-provider'].endpoint, 'https://api.example.invalid/v2');
    assert.equal(readProvidersFile().providers['canary-provider'].apiKey, canaryKey);

    const sameOriginRedacted = await api('/api/providers/canary-provider', {
      method: 'PUT',
      body: { endpoint: initialEndpoint, apiKey: REDACTED },
    });
    assert.equal(sameOriginRedacted.status, 200);
    assert.equal(readProvidersFile().providers['canary-provider'].endpoint, initialEndpoint);
    assert.equal(readProvidersFile().providers['canary-provider'].apiKey, canaryKey);

    const beforeCrossOrigin = readProvidersFile();
    const expectedError = 'Changing the provider endpoint origin requires providing a new API key or clearing it';

    // Cross-origin updates without an explicit key (redacted, omitted, scheme or port change) fail with 400 and leave providers.json untouched.
    const crossOriginCases = [
      { endpoint: `${provider.origin}/v1`, apiKey: REDACTED },
      { endpoint: `${provider.origin}/v1` },
      { endpoint: 'http://api.example.invalid/v1', apiKey: REDACTED },
      { endpoint: 'https://api.example.invalid:8443/v1' },
    ];
    for (const body of crossOriginCases) {
      const res = await api('/api/providers/canary-provider', { method: 'PUT', body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.json.error, expectedError);
      assert.deepEqual(readProvidersFile(), beforeCrossOrigin);
    }

    // Subsequent test/refresh never contacts the loopback sink with the old key.
    providerBehavior['/v1/models'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'm1' }] }));
    assert.deepEqual(providerRequests, []);

    // Cross-origin update with a new explicit key succeeds and sends the new key to the new origin.
    const replaced = await api('/api/providers/canary-provider', {
      method: 'PUT',
      body: { endpoint: `${provider.origin}/v1`, apiKey: 'sk-new-host-key' },
    });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.json.apiKey, REDACTED);
    assert.equal(readProvidersFile().providers['canary-provider'].endpoint, `${provider.origin}/v1`);
    assert.equal(readProvidersFile().providers['canary-provider'].apiKey, 'sk-new-host-key');
    const testedNew = await api('/api/providers/canary-provider/test', { method: 'POST' });
    assert.equal(testedNew.status, 200);
    assert.equal(testedNew.json.success, true);
    assert.equal(providerRequests.at(-1)?.auth, 'Bearer sk-new-host-key');

    // Cross-origin update with an explicit empty string clears the stored key.
    const cleared = await api('/api/providers/canary-provider', {
      method: 'PUT',
      body: { endpoint: 'http://localhost:11434/v1', apiKey: '' },
    });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.apiKey, '');
    assert.equal(readProvidersFile().providers['canary-provider'].apiKey, '');

    // Keyless providers may change origin without supplying apiKey.
    const movedKeyless = await api('/api/providers/canary-provider', {
      method: 'PUT',
      body: { endpoint: `${provider.origin}/v1` },
    });
    assert.equal(movedKeyless.status, 200);
    const testedKeyless = await api('/api/providers/canary-provider/test', { method: 'POST' });
    assert.equal(testedKeyless.status, 200);
    assert.equal(providerRequests.at(-1)?.auth, undefined);

    // Explicit null also clears the stored key across an origin change.
    assert.equal((await api('/api/providers/canary-provider', {
      method: 'PUT',
      body: { apiKey: 'sk-temp-key' },
    })).status, 200);
    const clearedWithNull = await api('/api/providers/canary-provider', {
      method: 'PUT',
      body: { endpoint: 'http://localhost:1234/v1', apiKey: null },
    });
    assert.equal(clearedWithNull.status, 200);
    assert.equal(readProvidersFile().providers['canary-provider'].apiKey, '');
  });

  it('requires an explicit apiKey when the stored endpoint of a keyed provider cannot be parsed', async () => {
    const endpoint = `${provider.origin}/v1`;
    for (const storedEndpoint of ['not a URL', 'file:///fixture', null]) {
      writeProvidersFile({ activeProvider: 'fixture', providers: { fixture: apiProvider({ endpoint: storedEndpoint }) } });
      const before = readProvidersFile();
      for (const body of [{ endpoint }, { endpoint, apiKey: REDACTED }]) {
        const res = await api('/api/providers/fixture', { method: 'PUT', body });
        assert.equal(res.status, 400, `${storedEndpoint} ${JSON.stringify(body)}`);
        assert.match(res.json.error, /requires providing a new API key or clearing it/);
        assert.deepEqual(readProvidersFile(), before);
      }
      const replaced = await api('/api/providers/fixture', { method: 'PUT', body: { endpoint, apiKey: 'sk-new-host-key' } });
      assert.equal(replaced.status, 200);
      assert.equal(readProvidersFile().providers.fixture.apiKey, 'sk-new-host-key');
    }
    assert.deepEqual(providerRequests, []);
  });

  it('rejects CLI providers and malformed, non-HTTP or credentialed endpoints', async () => {
    /** @type {Array<[object, RegExp]>} */
    const cases = [
      [{ ...apiProvider(), type: 'cli', command: 'sh' }, /CLI providers are not supported/],
      [apiProvider({ endpoint: 'file:///fixture' }), /must use http or https/],
      [apiProvider({ endpoint: 'not a URL' }), /must be a valid URL/],
      [apiProvider({ endpoint: provider.origin.replace('http://', 'http://u:p@') }), /credentials/],
      [apiProvider({ name: '' }), /Name must be/],
      [apiProvider({ timeout: 5 }), /Timeout must be between 1 s and 10 min \(1000-600000 ms\)/],
      [apiProvider({ models: 'm1' }), /Models/],
      [apiProvider({ id: '../escape' }), /Provider ID/],
      [apiProvider({ id: '__proto__' }), /Provider ID/],
    ];
    for (const [body, error] of cases) {
      const res = await api('/api/providers', { method: 'POST', body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(res.json.error, error);
    }
    assert.equal(fs.existsSync(path.join(dataDir, 'providers.json')), false);
  });

  it('lists legacy CLI records for deletion but never contacts them', async () => {
    writeProvidersFile({ activeProvider: 'claude-code', providers: { 'claude-code': { id: 'claude-code', type: 'cli', command: 'claude', enabled: true } } });
    assert.equal((await api('/api/providers')).json.providers[0].id, 'claude-code');
    for (const suffix of ['test', 'TeSt', 'refresh-models', 'ReFrEsH-MoDeLs/']) {
      const res = await api(`/api/providers/claude-code/${suffix}`, { method: 'POST' });
      assert.equal(res.status, 400, suffix);
    }
    assert.equal((await api('/api/providers/claude-code', { method: 'PUT', body: { enabled: false } })).status, 400);
    assert.equal((await api('/api/providers/claude-code', { method: 'DELETE' })).status, 204);
  });

  it('drops stored CLI fields when converting a legacy provider to API mode', async () => {
    const legacy = {
      id: 'legacy',
      type: 'cli',
      name: 'Legacy',
      command: 'legacy-provider',
      args: ['--json'],
      envVars: { LEGACY_TOKEN: 'fixture-token' },
      secretEnvVars: ['LEGACY_TOKEN'],
      enabled: false,
    };
    writeProvidersFile({ activeProvider: legacy.id, providers: { legacy } });
    const listed = await api('/api/providers');
    assert.equal(listed.json.providers[0].envVars.LEGACY_TOKEN, REDACTED);
    assert.ok(!listed.text.includes('fixture-token'));

    const endpoint = `${provider.origin}/v1`;
    const converted = await api('/api/providers/legacy', { method: 'PUT', body: { type: 'api', endpoint } });
    assert.equal(converted.status, 200);
    assert.deepEqual(readProvidersFile(), {
      activeProvider: 'legacy',
      providers: { legacy: { id: 'legacy', type: 'api', name: 'Legacy', endpoint, enabled: false } },
    });
  });

  it('refuses to treat a corrupt providers file as empty', async () => {
    fs.writeFileSync(path.join(dataDir, 'providers.json'), '{ not json');
    assert.equal((await api('/api/providers')).status, 500);
    assert.equal((await api('/api/providers', { method: 'POST', body: apiProvider() })).status, 500);
    assert.equal(fs.readFileSync(path.join(dataDir, 'providers.json'), 'utf8'), '{ not json');
  });

  it('offers built-in API samples and keeps a sample key through the redacted echo', async () => {
    const offered = await api('/api/providers/SaMpLeS/');
    assert.equal(offered.status, 200);
    assert.deepEqual(offered.json.providers.map((sample) => sample.id), ['nvidia-kimi', 'lmstudio', 'ollama']);
    const lmStudio = offered.json.providers.find((sample) => sample.id === 'lmstudio');
    assert.equal(lmStudio.apiKey, REDACTED);

    assert.equal((await api('/api/providers', { method: 'POST', body: lmStudio })).status, 201);
    assert.equal(readProvidersFile().providers.lmstudio.apiKey, 'lm-studio');
    assert.deepEqual((await api('/api/providers/samples')).json.providers.map((sample) => sample.id), ['nvidia-kimi', 'ollama']);
  });

  it('saves a local provider directly', async () => {
    const endpoint = 'http://localhost:11434/v1';
    const created = await api('/api/providers', { method: 'POST', body: apiProvider({ endpoint }) });
    assert.equal(created.status, 201);
    assert.equal(readProvidersFile().providers.fixture.endpoint, endpoint);
  });

  it('tests connectivity and refreshes models through the saved provider', async () => {
    providerBehavior['/v1/models'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'a' }, { id: 'b' }] }));
    await api('/api/providers', { method: 'POST', body: apiProvider({ id: 'MiXeD' }) });

    const tested = await api('/api/providers/MiXeD/TeSt', { method: 'POST' });
    assert.equal(tested.status, 200);
    assert.deepEqual(tested.json, { success: true, endpoint: `${provider.origin}/v1`, models: ['a', 'b'] });
    assert.deepEqual(providerRequests[0], { url: '/v1/models', method: 'GET', auth: 'Bearer sk-fixture', body: undefined });

    const refreshed = await api('/api/providers/MiXeD/refresh-models/', { method: 'POST' });
    assert.equal(refreshed.status, 200);
    assert.deepEqual(refreshed.json.models, ['a', 'b']);
    assert.equal(refreshed.json.apiKey, REDACTED);
    assert.deepEqual(readProvidersFile().providers.MiXeD.models, ['a', 'b']);

    providerBehavior['/v1/models'] = (req, res) => res.writeHead(503).end('down');
    const failedTest = await api('/api/providers/MiXeD/test', { method: 'POST' });
    assert.deepEqual(failedTest.json, { success: false, error: 'API not reachable: HTTP 503' });
    const failedRefresh = await api('/api/providers/MiXeD/refresh-models', { method: 'POST' });
    assert.equal(failedRefresh.status, 502);
    assert.match(failedRefresh.json.error, /Model refresh failed: API not reachable: HTTP 503/);
    assert.deepEqual(readProvidersFile().providers.MiXeD.models, ['a', 'b'], 'a failed refresh keeps the stored list');

    providerBehavior['/v1/models'] = (req, res) => res.writeHead(302, { Location: 'file:///fixture' }).end();
    assert.match((await api('/api/providers/MiXeD/test', { method: 'POST' })).json.error, /redirect must use http or https/);
    assert.equal((await api('/api/providers/missing/test', { method: 'POST' })).status, 404);
  });

  it('redacts caught provider errors in connectivity tests and model refreshes', async () => {
    const apiKey = 'fixture-provider-key';
    providerFetch = async () => { throw new Error(`Rejected ${apiKey} and Bearer opaque-gateway-token`); };
    await api('/api/providers', { method: 'POST', body: apiProvider({ apiKey }) });
    const expected = 'Rejected [REDACTED] and Bearer [REDACTED]';

    assert.equal((await api('/api/providers/fixture/test', { method: 'POST' })).json.error, expected);
    assert.equal((await api('/api/providers/fixture/refresh-models', { method: 'POST' })).json.error, `Model refresh failed: ${expected}`);
  });

  it('scrubs a whitespace-padded key that the upstream echoes trimmed, from responses and logs', async () => {
    const paddedKey = '  nvapi-fixture-padded  ';
    providerFetch = async () => { throw new Error('Invalid key nvapi-fixture-padded'); };
    await api('/api/providers', { method: 'POST', body: apiProvider({ apiKey: paddedKey }) });
    const logged = [];
    const originalError = console.error;
    const originalWarn = console.warn;
    console.error = (...args) => logged.push(args.map(String).join(' '));
    console.warn = (...args) => logged.push(args.map(String).join(' '));
    let responses;
    try {
      responses = [
        await api('/api/providers/fixture/test', { method: 'POST' }),
        await api('/api/providers/fixture/refresh-models', { method: 'POST' }),
        await api('/api/providers/probe', { method: 'POST', body: { endpoint: `${provider.origin}/v1`, apiKey: paddedKey } }),
      ];
    } finally {
      console.error = originalError;
      console.warn = originalWarn;
    }
    for (const response of responses) assert.ok(!response.text.includes('nvapi-fixture-padded'), response.text);
    assert.ok(!logged.join('\n').includes('nvapi-fixture-padded'));
  });

  // Generate responses on demand: no huge preallocated body and no real provider.
  const chunkBytes = 1024 * 1024;
  const oversizedResponse = (payload, { status = 200, type = 'text/event-stream', tail = '' } = {}) => {
    const chunk = Buffer.alloc(chunkBytes, payload);
    const state = { emitted: 0, cancelled: 0, response: null };
    state.response = new Response(new ReadableStream({
      pull(controller) {
        if (state.emitted >= MAX_RESPONSE_BYTES * 2) {
          if (tail) controller.enqueue(Buffer.from(tail));
          controller.close();
          return;
        }
        state.emitted += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() { state.cancelled += 1; },
    }, { highWaterMark: 0 }), { status, headers: { 'Content-Type': type, 'Content-Length': '1' } });
    return state;
  };

  it('fails oversized model probes and refreshes without replacing stored models', async () => {
    await api('/api/providers', { method: 'POST', body: apiProvider() });
    for (const suffix of ['test', 'refresh-models']) {
      const source = oversizedResponse(' ', { type: 'application/json', tail: '{"data":[{"id":"replacement"}]}' });
      providerFetch = async () => source.response;
      const result = await api(`/api/providers/fixture/${suffix}`, { method: 'POST' });
      assert.equal(result.status, suffix === 'test' ? 200 : 502);
      assert.equal(result.json.success, false);
      assert.match(result.json.error, /response exceeded 20971520 bytes/);
      assert.equal(source.cancelled, 1);
      assert.equal(source.emitted, MAX_RESPONSE_BYTES + chunkBytes);
      assert.deepEqual(readProvidersFile().providers.fixture.models, ['m1']);
    }
  });

  it('probes unsaved credentials without writing providers.json and scrubs errors', async () => {
    providerBehavior['/v1/models'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }] }));

    const probed = await api('/api/providers/probe', {
      method: 'POST',
      body: { endpoint: `${provider.origin}/v1/`, apiKey: 'sk-unsaved-secret' },
    });
    assert.equal(probed.status, 200);
    assert.deepEqual(probed.json, {
      success: true,
      endpoint: `${provider.origin}/v1`,
      models: ['gpt-4o', 'gpt-4o-mini'],
      error: null,
    });
    assert.equal(providerRequests.at(-1)?.auth, 'Bearer sk-unsaved-secret');
    assert.equal(fs.existsSync(path.join(dataDir, 'providers.json')), false, 'probe must not create providers.json');

    // Invalid endpoint fails validation with 400.
    const invalid = await api('/api/providers/probe', { method: 'POST', body: { endpoint: 'file:///etc/passwd', apiKey: '' } });
    assert.equal(invalid.status, 400);
    assert.match(invalid.json.error, /must use http or https/);

    // Scrubs raw API keys from probe error responses.
    const secretKey = 'fixture-probe-secret-key';
    providerFetch = async () => { throw new Error(`Auth failed for ${secretKey} with Bearer raw-token`); };
    const failed = await api('/api/providers/probe', {
      method: 'POST',
      body: { endpoint: `${provider.origin}/v1`, apiKey: secretKey },
    });
    assert.equal(failed.status, 200);
    assert.deepEqual(failed.json, {
      success: false,
      endpoint: `${provider.origin}/v1`,
      models: [],
      error: 'Auth failed for [REDACTED] with Bearer [REDACTED]',
    });
    assert.ok(!failed.text.includes(secretKey));
  });

  it('preserves stored key on same-origin probe with providerId and blocks cross-origin key reuse', async () => {
    providerBehavior['/v1/models'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'm1' }] }));
    providerBehavior['/v2/models'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'm2' }] }));

    await api('/api/providers', {
      method: 'POST',
      body: apiProvider({ id: 'stored', endpoint: `${provider.origin}/v1`, apiKey: 'sk-stored-secret' }),
    });
    const beforeProbe = readProvidersFile();

    // Same-origin path edit with REDACTED reuses stored key without modifying providers.json.
    const sameOrigin = await api('/api/providers/probe', {
      method: 'POST',
      body: { providerId: 'stored', endpoint: `${provider.origin}/v2`, apiKey: REDACTED },
    });
    assert.equal(sameOrigin.status, 200);
    assert.deepEqual(sameOrigin.json, { success: true, endpoint: `${provider.origin}/v2`, models: ['m2'], error: null });
    assert.equal(providerRequests.at(-1)?.auth, 'Bearer sk-stored-secret');
    assert.deepEqual(readProvidersFile(), beforeProbe);

    // Cross-origin probe without an explicit key fails with 400 and makes no upstream request.
    const requestsBefore = providerRequests.length;
    const crossOriginBlocked = await api('/api/providers/probe', {
      method: 'POST',
      body: { providerId: 'stored', endpoint: 'https://other.example.invalid/v1', apiKey: REDACTED },
    });
    assert.equal(crossOriginBlocked.status, 400);
    assert.match(crossOriginBlocked.json.error, /requires providing a new API key or clearing it/);
    assert.equal(providerRequests.length, requestsBefore);

    // Cross-origin probe with explicit blank key succeeds without sending stored key.
    const otherServer = await listen((req, res) => {
      providerRequests.push({ url: req.url, method: req.method, auth: req.headers.authorization });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'local-1' }] }));
    });
    try {
      const explicitBlank = await api('/api/providers/probe', {
        method: 'POST',
        body: { providerId: 'stored', endpoint: `${otherServer.origin}/v1`, apiKey: '' },
      });
      assert.equal(explicitBlank.status, 200);
      assert.deepEqual(explicitBlank.json.models, ['local-1']);
      assert.equal(providerRequests.at(-1)?.auth, undefined);
    } finally {
      await otherServer.close();
    }

    // Unknown providerId returns 404.
    const missing = await api('/api/providers/probe', {
      method: 'POST',
      body: { providerId: 'does-not-exist', endpoint: `${provider.origin}/v1`, apiKey: '' },
    });
    assert.equal(missing.status, 404);
  });

  it('rejects secret-bearing model IDs echoed by a provider without returning fake redacted models', async () => {
    const storedKey = 'canary-stored-provider-key-987654';
    await api('/api/providers', {
      method: 'POST',
      body: apiProvider({ id: 'echo-provider', endpoint: `${provider.origin}/v1`, apiKey: storedKey, models: ['initial-model'] }),
    });

    // Mixed response: clean model + echoed stored key + prefixed stored key + Bearer token + literal REDACTED.
    providerBehavior['/v1/models'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      data: [
        { id: 'gpt-4o' },
        { id: storedKey },
        { id: `models/${storedKey}` },
        { id: 'Bearer opaque-echoed-token' },
        { id: 'sk-1234567890abcdef' },
        { id: REDACTED },
      ],
    }));

    const probed = await api('/api/providers/probe', {
      method: 'POST',
      body: { providerId: 'echo-provider', endpoint: `${provider.origin}/v1`, apiKey: REDACTED },
    });
    assert.equal(probed.status, 200);
    assert.equal(probed.json.success, true);
    assert.deepEqual(probed.json.models, ['gpt-4o']);
    assert.ok(!probed.text.includes(storedKey), 'stored key must never appear in probe response');
    assert.ok(!probed.text.includes('opaque-echoed-token'));
    assert.ok(!probed.text.includes(REDACTED), 'probe must not present fake redacted models');

    const tested = await api('/api/providers/echo-provider/test', { method: 'POST' });
    assert.equal(tested.status, 200);
    assert.deepEqual(tested.json.models, ['gpt-4o']);
    assert.ok(!tested.text.includes(storedKey));
    assert.ok(!tested.text.includes(REDACTED));

    // Response containing only an echoed stored key returns empty models on probe and does not overwrite stored models on refresh.
    providerBehavior['/v1/models'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      data: [{ id: storedKey }],
    }));

    const onlySecretProbe = await api('/api/providers/probe', {
      method: 'POST',
      body: { providerId: 'echo-provider', endpoint: `${provider.origin}/v1`, apiKey: REDACTED },
    });
    assert.equal(onlySecretProbe.status, 200);
    assert.deepEqual(onlySecretProbe.json.models, []);
    assert.ok(!onlySecretProbe.text.includes(storedKey));
    assert.ok(!onlySecretProbe.text.includes(REDACTED));

    const onlySecretRefresh = await api('/api/providers/echo-provider/refresh-models', { method: 'POST' });
    assert.equal(onlySecretRefresh.status, 502);
    assert.match(onlySecretRefresh.json.error, /listed no models/);
    assert.deepEqual(readProvidersFile().providers['echo-provider'].models, ['initial-model']);
  });

  it('rejects prefixed short-key model IDs below scrubSecretText length threshold', async () => {
    await api('/api/providers', {
      method: 'POST',
      body: apiProvider({ id: 'short-key-provider', endpoint: `${provider.origin}/v1`, apiKey: 'abc', models: ['initial-model'] }),
    });

    providerBehavior['/v1/models'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      data: [
        { id: 'gpt-4o' },
        { id: 'abc' },
        { id: 'model/abc' },
      ],
    }));

    const probedStored = await api('/api/providers/probe', {
      method: 'POST',
      body: { providerId: 'short-key-provider', endpoint: `${provider.origin}/v1`, apiKey: REDACTED },
    });
    assert.equal(probedStored.status, 200);
    assert.deepEqual(probedStored.json.models, ['gpt-4o']);
    assert.ok(!probedStored.text.includes('abc'));
    assert.ok(!probedStored.text.includes(REDACTED));

    const testedStored = await api('/api/providers/short-key-provider/test', { method: 'POST' });
    assert.equal(testedStored.status, 200);
    assert.deepEqual(testedStored.json.models, ['gpt-4o']);
    assert.ok(!testedStored.text.includes('abc'));

    // Also match both raw and trimmed substrings for whitespace-padded short keys.
    providerBehavior['/v1/models'] = (req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      data: [
        { id: 'gpt-4o' },
        { id: 'model/xyz' },
        { id: 'model/  xyz  ' },
      ],
    }));

    const probedPadded = await api('/api/providers/probe', {
      method: 'POST',
      body: { endpoint: `${provider.origin}/v1`, apiKey: '  xyz  ' },
    });
    assert.equal(probedPadded.status, 200);
    assert.deepEqual(probedPadded.json.models, ['gpt-4o']);
    assert.ok(!probedPadded.text.includes('xyz'));
  });
});

describe('providerStore.chat() timeout and abort composition', () => {
  const provider = {
    id: 'fixture',
    type: 'api',
    endpoint: 'https://api.example.invalid/v1',
    apiKey: 'sk-chat-secret-key',
    enabled: true,
  };

  /** Wait until `init.signal` aborts, then reject with its reason. */
  const stalledFetch = () => {
    /** @type {AbortSignal[]} */
    const signals = [];
    let markEntered;
    const entered = new Promise((resolve) => { markEntered = resolve; });
    /** @type {typeof fetch} */
    const fetchImpl = async (_input, init) => {
      const signal = init?.signal;
      if (signal) signals.push(signal);
      markEntered();
      return new Promise((_resolve, reject) => {
        if (!signal) return;
        if (signal.aborted) return reject(signal.reason);
        // Mirror an open socket: AbortSignal.timeout() uses an unref'd timer.
        const keepAlive = setInterval(() => {}, 1000);
        signal.addEventListener('abort', () => {
          clearInterval(keepAlive);
          reject(signal.reason);
        }, { once: true });
      });
    };
    return { fetchImpl, signals, entered };
  };

  it('aborts a stalled chat request with TimeoutError when timeoutMs elapses', async () => {
    const { fetchImpl, signals } = stalledFetch();
    const store = createProviderStore({ dataDir: os.tmpdir(), fetchImpl });
    const result = await store.chat({
      provider,
      model: 'm1',
      messages: [{ role: 'user', content: 'ping' }],
      timeoutMs: 25,
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, null);
    assert.equal(result.content, null);
    assert.equal(result.kind, 'request');
    assert.equal(signals.length, 1);
    assert.equal(signals[0].aborted, true);
    assert.equal(signals[0].reason?.name, 'TimeoutError');
    assert.match(result.error, /aborted due to timeout/i);
  });

  it('composes a caller AbortSignal with the timeout signal and scrubs secrets on abort', async () => {
    const { fetchImpl, signals, entered } = stalledFetch();
    const store = createProviderStore({ dataDir: os.tmpdir(), fetchImpl });
    const caller = new AbortController();
    const pending = store.chat({
      provider,
      model: 'm1',
      messages: [{ role: 'user', content: 'ping' }],
      timeoutMs: 60_000,
      signal: caller.signal,
    });
    await entered;
    caller.abort(new Error(`cancelled with ${provider.apiKey}`));
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.status, null);
    assert.equal(result.content, null);
    assert.equal(result.kind, 'request');
    assert.equal(signals.length, 1);
    assert.equal(signals[0].aborted, true);
    assert.equal(result.error, 'cancelled with [REDACTED]');
  });
});
