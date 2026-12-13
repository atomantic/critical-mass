// @ts-check
/**
 * PUT /api/sentinel/config must reject unusable feed URLs (non-http(s)
 * schemes, embedded credentials, unparseable text) at config-write time.
 * Local, LAN and Tailscale feed addresses are intentionally allowed.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const registerSentinelRoutes = require('../src/routes/sentinel-routes');
const { createSentinelService } = require('../src/sentinel/sentinel-service');
const os = require('node:os');
const { createFakeApp, createRes } = require('./helpers/route-harness');

const setup = () => {
  let updatedWith = null;
  let applied = false;
  const app = createFakeApp();
  registerSentinelRoutes(app, {
    sentinelService: {
      getAlerts: () => [], dismissAlert: () => false, dismissAllAlerts: () => 0, clearAlerts: () => 0,
      getStatus: () => ({}),
      forcePoll: async () => {},
      applyConfig: () => { applied = true; },
    },
    getSentinelConfig: () => ({ feeds: [] }),
    updateSentinelConfig: (updates) => { updatedWith = updates; },
  });
  return { app, getUpdatedWith: () => updatedWith, wasApplied: () => applied };
};

// Local: takes a request body and always targets PUT /api/sentinel/config (the shared invoke takes a route key).
const invoke = async (app, body) => {
  const res = createRes();
  await app.handlers['PUT /api/sentinel/config']({ body }, res);
  return res;
};

describe('PUT /api/sentinel/config feed URL checks', () => {
  it('rejects non-http(s) schemes, credentials and unparseable URLs', async () => {
    for (const url of ['file:///etc/passwd', 'ftp://example.com/rss', 'http://user:pass@example.com/rss', 'not a url']) {
      const { app, getUpdatedWith } = setup();
      const res = await invoke(app, { feeds: [{ name: 'bad', url }] });
      assert.equal(res.statusCode, 400, url);
      assert.equal(res.body.success, false);
      assert.equal(getUpdatedWith(), null, 'must not persist config containing an unusable feed URL');
    }
  });

  it('rejects a non-string feed url', async () => {
    const { app } = setup();
    const res = await invoke(app, { feeds: [{ name: 'bad', url: 12345 }] });
    assert.equal(res.statusCode, 400);
  });

  it('rejects if any one feed in a multi-feed array is unusable', async () => {
    const { app, getUpdatedWith } = setup();
    const res = await invoke(app, {
      feeds: [
        { name: 'ok', url: 'http://1.1.1.1/rss' },
        { name: 'bad', url: 'ftp://example.com/' },
      ],
    });
    assert.equal(res.statusCode, 400);
    assert.equal(getUpdatedWith(), null);
  });

  it('accepts and persists public, loopback, LAN and Tailscale feeds', async () => {
    const hosts = ['1.1.1.1', 'localhost:1200', '127.0.0.1:1200', '192.168.1.10:1200', '100.101.102.103', '[fd7a:115c:a1e0::1]'];
    const { app, getUpdatedWith, wasApplied } = setup();
    const feeds = hosts.map((host) => ({ name: host, url: `http://${host}/rss` }));
    const res = await invoke(app, { feeds });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(Object.hasOwn(res.body, 'warning'), false);
    assert.deepEqual(getUpdatedWith().feeds, feeds);
    assert.equal(wasApplied(), true, 'the service applies the saved configuration');
  });

  it('still accepts the legacy allowPrivate flag on saved feeds', async () => {
    const { app, getUpdatedWith } = setup();
    const feeds = [{ name: 'LAN', url: 'http://192.168.1.10/rss', allowPrivate: true }];
    const res = await invoke(app, { feeds });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(getUpdatedWith().feeds, feeds);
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
      sentinelService: { getStatus: () => ({ running: true, pollCount: 5 }), getAlerts: () => [], forcePoll: async () => {}, dismissAlert: () => false, dismissAllAlerts: () => 0, clearAlerts: () => 0, applyConfig: async () => {} },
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
      sentinelService: { getStatus: () => ({ running: false, pollCount: 0 }), getAlerts: () => [], forcePoll: async () => {}, dismissAlert: () => false, dismissAllAlerts: () => 0, clearAlerts: () => 0, applyConfig: async () => {} },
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
      sentinelService: { ...service, applyConfig: service.applyConfig },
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
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.match(res.body.warning, /saved and Sentinel restarted/);
    assert.match(res.body.warning, /alert state could not be written/);
    assert.equal(Object.hasOwn(res.body, 'error'), false);
    assert.equal(Object.hasOwn(res.body, 'persistence'), false);
    assert.deepEqual(res.body.config, { enabled: true, pollIntervalMs: 120_000, feeds: [] });
  });
});
