// @ts-check
/**
 * Tests for issue #215-A — PUT /api/sentinel/config must reject feed URLs
 * that point at private/reserved addresses (cloud metadata, loopback,
 * engine IPC ports, etc.) at config-write time, before they are ever
 * persisted or handed to the feed poller.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const registerSentinelRoutes = require('../src/routes/sentinel-routes');
const { createSentinelService } = require('../src/sentinel/sentinel-service');
const os = require('node:os');

const createFakeApp = () => {
  const handlers = {};
  const register = (method) => (route, handler) => { handlers[`${method} ${route}`] = handler; };
  return { handlers, get: register('GET'), put: register('PUT'), post: register('POST'), delete: register('DELETE') };
};

const createRes = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
});

const setup = () => {
  let updatedWith = null;
  let applied = false;
  const app = createFakeApp();
  registerSentinelRoutes(app, {
    sentinelService: {
      getStatus: () => ({}),
      applyConfig: () => { applied = true; },
    },
    getSentinelConfig: () => ({ feeds: [] }),
    updateSentinelConfig: (updates) => { updatedWith = updates; },
  });
  return { app, getUpdatedWith: () => updatedWith, wasApplied: () => applied };
};

const invoke = async (app, body) => {
  const res = createRes();
  await app.handlers['PUT /api/sentinel/config']({ body }, res);
  return res;
};

describe('PUT /api/sentinel/config rejects unsafe feed URLs (issue #215-A)', () => {
  it('rejects a feed pointing at cloud metadata', async () => {
    const { app, getUpdatedWith } = setup();
    const res = await invoke(app, { feeds: [{ name: 'evil', url: 'http://169.254.169.254/latest/meta-data/' }] });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.equal(getUpdatedWith(), null, 'must not persist config containing an unsafe feed URL');
  });

  it('rejects a feed pointing at loopback / engine IPC ports', async () => {
    const { app, getUpdatedWith } = setup();
    const res = await invoke(app, { feeds: [{ name: 'internal', url: 'http://127.0.0.1:5571/' }] });
    assert.equal(res.statusCode, 400);
    assert.equal(getUpdatedWith(), null);
  });

  it('rejects a local RSS feed on a common AI provider port', async () => {
    const { app, getUpdatedWith } = setup();
    const res = await invoke(app, { feeds: [{ name: 'local', url: 'http://localhost:11434/rss' }] });
    assert.equal(res.statusCode, 400);
    assert.equal(getUpdatedWith(), null);
  });

  it('rejects a non-string feed url', async () => {
    const { app } = setup();
    const res = await invoke(app, { feeds: [{ name: 'bad', url: 12345 }] });
    assert.equal(res.statusCode, 400);
  });

  it('rejects if any one feed in a multi-feed array is unsafe', async () => {
    const { app, getUpdatedWith } = setup();
    const res = await invoke(app, {
      feeds: [
        { name: 'ok', url: 'http://1.1.1.1/rss' },
        { name: 'evil', url: 'http://169.254.169.254/' },
      ],
    });
    assert.equal(res.statusCode, 400);
    assert.equal(getUpdatedWith(), null);
  });

  it('accepts a config update with safe feed URLs and persists it', async () => {
    const { app, getUpdatedWith, wasApplied } = setup();
    const res = await invoke(app, { feeds: [{ name: 'ok', url: 'http://1.1.1.1/rss' }] });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.deepEqual(res.body.persistence, { configSaved: true, alertStateSaved: true });
    assert.ok(getUpdatedWith(), 'expected updateSentinelConfig to have been called');
    assert.equal(getUpdatedWith().feeds[0].url, 'http://1.1.1.1/rss');
    assert.equal(wasApplied(), true, 'the service applies the saved configuration');
  });

  it('saves opted-in LAN and Tailscale feed IPs, including tailnet IPv6', async () => {
    const { app, getUpdatedWith } = setup();
    const feeds = ['192.168.1.10:1200', '100.101.102.103', '[fd7a:115c:a1e0::1]']
      .map((host) => ({ name: host, url: `http://${host}/rss`, allowPrivate: true }));
    const res = await invoke(app, { feeds });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(getUpdatedWith().feeds, feeds);
  });

  it('does not grant the private exception to other network destinations or non-boolean opt-ins', async () => {
    const { app, getUpdatedWith } = setup();
    for (const host of ['192.168.1.10.example.invalid', '127.0.0.1', '169.254.1.1', '100.100.100.100', '[fe80::1]']) {
      const res = await invoke(app, { feeds: [{ name: 'test', url: `http://${host}/rss`, allowPrivate: true }] });
      assert.equal(res.statusCode, 400, host);
    }
    const res = await invoke(app, { feeds: [{ name: 'test', url: 'http://192.168.1.10/rss', allowPrivate: 'true' }] });
    assert.equal(res.statusCode, 400);
    assert.equal(getUpdatedWith(), null);
  });

  it('accepts a config update that has no feeds key at all', async () => {
    const { app, getUpdatedWith } = setup();
    const res = await invoke(app, { enabled: false });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(getUpdatedWith(), { enabled: false });
  });
});

describe('GET /api/sentinel/status response structure (issue #456)', () => {
  it('returns config at top level with enabled=true fixture (regression check for Dashboard toggle)', async () => {
    const app = createFakeApp();
    registerSentinelRoutes(app, {
      sentinelService: { getStatus: () => ({ running: true, pollCount: 5 }) },
      getSentinelConfig: () => ({ enabled: true, feeds: [] }),
      updateSentinelConfig: () => {},
    });
    const res = createRes();
    await app.handlers['GET /api/sentinel/status']({}, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.config.enabled, true, 'config must be at top level');
    assert.equal(res.body.running, true);
  });

  it('returns config at top level with enabled=false fixture (regression check for Dashboard toggle)', async () => {
    const app = createFakeApp();
    registerSentinelRoutes(app, {
      sentinelService: { getStatus: () => ({ running: false, pollCount: 0 }) },
      getSentinelConfig: () => ({ enabled: false, feeds: [] }),
      updateSentinelConfig: () => {},
    });
    const res = createRes();
    await app.handlers['GET /api/sentinel/status']({}, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.config.enabled, false, 'config must be at top level');
    assert.equal(res.body.running, false);
  });
});

describe('PUT /api/sentinel/config lifecycle', () => {
  const setupService = ({ writeJSON = () => {}, fetchAllFeeds = async () => [] } = {}) => {
    let config = { enabled: true, pollIntervalMs: 60_000, feeds: [] };
    const service = createSentinelService({ to: () => ({ emit: () => {} }) }, {
      getSentinelConfig: () => config,
      readJSON: () => null,
      writeJSON,
      fetchAllFeeds,
      DATA_DIR: os.tmpdir(),
    });
    const app = createFakeApp();
    registerSentinelRoutes(app, {
      // Config saves are delegated to the service; the route cannot call start or stop.
      sentinelService: { applyConfig: service.applyConfig },
      getSentinelConfig: () => config,
      updateSentinelConfig: (updates) => { config = { ...config, ...updates }; },
    });
    service.start();
    return { app, service };
  };

  it('replaces the running poll interval with the one saved by the route', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    let fetches = 0;
    const { app, service } = setupService({ fetchAllFeeds: async () => { fetches++; return []; } });
    t.after(() => service.stop());
    const res = await invoke(app, { pollIntervalMs: 120_000 });
    assert.equal(res.statusCode, 200);
    assert.equal(service.getStatus().running, true);
    t.mock.timers.tick(5000);
    assert.equal(fetches, 1, 'runs the initial poll');
    t.mock.timers.tick(55_000);
    assert.equal(fetches, 1, 'the original interval was cleared');
    // Let the initial request settle before driving the new interval.
    await service.forcePoll();
    t.mock.timers.tick(60_000);
    assert.equal(fetches, 2, 'runs on the updated interval');
  });

  it('still restarts Sentinel and names the failed state save', async (t) => {
    let failing = true;
    const { app, service } = setupService({
      writeJSON: () => { if (failing) throw new Error('ENOSPC disk full'); },
    });
    t.after(() => { failing = false; service.stop(); });
    const res = await invoke(app, { pollIntervalMs: 120_000 });
    assert.equal(service.getStatus().running, true, 'Sentinel must be running after the restart');
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.success, false);
    assert.match(res.body.error, /saved and Sentinel restarted/);
    assert.match(res.body.error, /alert state could not be written/);
    assert.deepEqual(res.body.persistence, { configSaved: true, alertStateSaved: false });
    assert.deepEqual(res.body.config, { enabled: true, pollIntervalMs: 120_000, feeds: [] });
  });
});
