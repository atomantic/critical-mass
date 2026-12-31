// @ts-check
/**
 * The gateway owns every HTTP listener before it starts anything with side
 * effects: engine IPC connections, the UpDown/Sentinel writers, the notifier,
 * the log rotator and the backup scheduler. A second gateway
 * on the same port (`node server.js` or `npm run dev` beside the PM2 process)
 * must therefore exit on EADDRINUSE without having touched state
 * or sent a notification — the gateway-side counterpart of the engines'
 * bind-first rule (issue #816).
 *
 * Drives the production createGateway()/start() from src/gateway/gateway-app.js with
 * fakes, seeded through require.cache, for the bind and every service it starts;
 * no socket, file or exchange is reachable.
 */
const { describe, it } = require('node:test');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DATA_DIR } = require('../src/config/paths');
const exchanges = require('../src/config/exchanges');
const { createTestGateway, featureFakes } = require('./helpers/gateway-features');
const assert = require('node:assert/strict');
const { deferred } = require('./helpers/deferred');
const settle = () => new Promise((resolve) => setImmediate(resolve));
const ORIGINAL_HOST = process.env.HOST;

/**
 * @param {import('node:test').TestContext} t
 * @param {{ stopping?: boolean, host?: string, allowRemote?: boolean, seedCache?: boolean }} [options]
 */
const runStartBlock = (t, { stopping = false, host, allowRemote = true, seedCache = false } = {}) => {
  const bind = deferred();
  const cacheSeeded = deferred();
  /** @type {string[]} */
  const started = [];
  /** @type {string[]} */
  const logs = [];
  /** @type {number[]} */
  const exits = [];
  /** @type {any[]} */
  const bindArgs = [];
  /** @type {any[]} */
  const watchArgs = [];
  /** @type {string[]} */
  const scans = [];
  let hasPassword = allowRemote;
  /** @type {() => void} */
  let passwordChanged = () => {};
  /** @param {string} name */
  const recorder = (name) => () => { started.push(name); };

  if (host === undefined) delete process.env.HOST;
  else process.env.HOST = host;
  t.after(() => {
    if (ORIGINAL_HOST === undefined) delete process.env.HOST;
    else process.env.HOST = ORIGINAL_HOST;
  });
  t.mock.method(process, 'exit', (/** @type {number} */ code) => { exits.push(code); });

  const gateway = createTestGateway({
    ...featureFakes({
      updownService: { start: () => { started.push('updown.start'); return Promise.resolve(); } },
      Sentinel: { start: recorder('sentinel.start') },
      Arbitrage: { start: recorder('arbitrage.start') },
      btcFeedService: { start: recorder('btcFeed.start') },
      cryptocomCandles: { start: recorder('cryptocomCandles.start') },
      upDipPaper: { start: recorder('upDipPaper.start') },
      upDipShadow: { start: recorder('upDipShadow.start') },
    }),
    logger: (actual) => ({ ...actual, log: (/** @type {string} */ level, /** @type {string} */ message) => logs.push(`${level} ${message}`) }),
    'gateway/operator-auth': (actual) => ({ ...actual, createOperatorAuth: (/** @type {any} */ options) => {
      passwordChanged = options.onPasswordChanged;
      return {
        hasPassword: () => hasPassword, hasRemoteBootstrap: () => false,
        registerSessionRoutes() {}, requireAuth: (/** @type {any} */ _req, /** @type {any} */ _res, /** @type {() => void} */ next) => next(), authorizeUpgrade: async () => false,
      };
    } }),
    'gateway/gateway-listen': (actual) => ({
      ...actual,
      resolveListenHosts: () => ['127.0.0.1'],
      bindGatewayListeners: (/** @type {any} */ args) => { bindArgs.push(args); return bind.promise; },
      watchTailscaleListeners: (/** @type {any} */ args) => {
        watchArgs.push(args);
        return {
          scan: async () => { if (!args.isStopping()) scans.push('scan'); },
          stop: () => {},
        };
      },
    }),
    'gateway/gateway-shutdown': (actual) => ({ ...actual, createGatewayShutdown: (/** @type {any} */ options) => {
      const coordinator = actual.createGatewayShutdown(options);
      return { ...coordinator, isStopping: () => stopping || coordinator.isStopping() };
    } }),
    'gateway/realtime-bus': (actual) => ({ ...actual, createRealtimeBus: (/** @type {any} */ options) => ({
      ...actual.createRealtimeBus(options), attach: recorder('io.attach'), disconnectSockets: recorder('io.disconnectSockets'),
    }) }),
    'trade-events': (actual) => ({ ...actual, tradeEvents: new EventEmitter() }),
    'config/config-utils': (actual) => ({
      ...actual, getConfiguredExchanges: () => ['fake'],
    }),
    'gateway/notifier': (actual) => ({ ...actual, createNotifier: () => ({ start: recorder('notifier.start'), stop() {}, flush() {} }) }),
    'ipc/ipc-client': (actual) => ({ ...actual, createIPCClient: (/** @type {string} */ _url, /** @type {string} */ name) => ({
      connect: recorder(`ipc.connect:${name}`), disconnect() {}, isConnected: () => false,
    }) }),
    'storage/candle-cache': (actual) => ({ ...actual, createCandleCache: () => {
      if (!seedCache) return { seedAll: recorder('candleCache.seedAll'), stop() {} };
      const cache = actual.createCandleCache();
      return {
        ...cache,
        seedAll: async () => {
          started.push('candleCache.seedAll');
          await cache.seedAll();
          cacheSeeded.resolve(cache.isSeeded('coinbase'));
        },
      };
    } }),
    'gateway/log-rotator': (actual) => ({ ...actual, createLogRotator: () => ({ start: recorder('logRotator.start'), stop: async () => {} }) }),
    'backup/backup-scheduler': (actual) => ({ ...actual, createBackupScheduler: () => ({
      reschedule: recorder('rescheduleBackupTimer'), stop() {}, getStatus: () => ({}),
    }) }),
    'dca-legacy/dca-deprecation': (actual) => ({ ...actual, reportDcaDeprecation: recorder('reportDcaDeprecation') }),
  });
  // Only what start() does is under test; construction logs its sign-in mode.
  logs.length = 0;
  gateway.start();
  return { gateway, bind, cacheSeeded, started, logs, exits, bindArgs, watchArgs, scans, enroll: () => { hasPassword = true; passwordChanged(); } };
};

describe('gateway startup order', () => {
  it('starts no writer, scheduler or engine connection until every listener is bound', async (t) => {
    const { bind, started, exits, bindArgs } = runStartBlock(t);
    assert.equal(bindArgs.length, 1);
    assert.deepEqual(bindArgs[0].hosts, ['127.0.0.1']);
    assert.equal(bindArgs[0].port, 5570);
    await settle();
    assert.deepEqual(started, [], 'nothing with side effects runs before the bind resolves');

    bind.resolve([]);
    await settle();
    assert.deepEqual(exits, []);
    assert.equal(started[0], 'notifier.start', 'the notifier subscribes before any producer can emit');
    assert.deepEqual(started, [
      'notifier.start', ...exchanges.map(({ name }) => `ipc.connect:${name}`), 'candleCache.seedAll',
      'updown.start', 'sentinel.start', 'arbitrage.start', 'btcFeed.start',
      'cryptocomCandles.start', 'upDipPaper.start', 'upDipShadow.start',
      'logRotator.start', 'rescheduleBackupTimer', 'reportDcaDeprecation',
    ]);
    assert.ok(!started.includes('interval:60000'), 'exchange validation needs no refresh timer');
  });

  it('seeds five Coinbase timeframes and makes no other candle requests from the gateway cache', async (t) => {
    const requests = [];
    t.mock.method(global, 'fetch', async (/** @type {string} */ url) => {
      const request = new URL(url);
      requests.push(request);
      const granularity = Number(request.searchParams.get('granularity')) || 60;
      const timestamp = (Math.floor(Date.now() / 1000 / granularity) - 2) * granularity;
      return Response.json([[timestamp, 98, 104, 100, 101, 7]]);
    });

    const { gateway, bind, cacheSeeded } = runStartBlock(t, { seedCache: true });
    bind.resolve([]);
    try {
      assert.equal(await cacheSeeded.promise, true);
      assert.deepEqual(new Set(requests.map(url => url.origin + url.pathname)),
        new Set(['https://api.exchange.coinbase.com/products/BTC-USD/candles']));
      assert.deepEqual(new Set(requests.map(url => url.searchParams.get('granularity'))),
        new Set(['60', '300', '900', '3600', '86400']));
    } finally {
      await gateway.shutdown('SIGTERM');
    }
  });

  it('leaves price-cache and optimizer-cache files already on disk untouched across start and shutdown', async (t) => {
    const dir = path.join(DATA_DIR, 'coinbase');
    const files = {
      'btc-usdc-price-cache-1hour.json': '{"candles":[{"timestamp":0,"close":1}]}\n',
      'optimizer-cache-btc-usdc.json': '{"cached":true,"topResults":[]}\n',
    };
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
    t.after(() => { for (const name of Object.keys(files)) fs.rmSync(path.join(dir, name), { force: true }); });

    const { gateway, bind, exits } = runStartBlock(t);
    bind.resolve([]);
    await settle();
    await gateway.shutdown('SIGTERM');
    assert.equal(exits.length, 1, 'shutdown ran to its exit');
    for (const [name, body] of Object.entries(files)) {
      assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), body, `${name} is unchanged`);
    }
  });

  it('exits non-zero on a bind failure without starting anything', async (t) => {
    const { bind, started, exits, logs } = runStartBlock(t);
    bind.reject(Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE', host: '127.0.0.1', port: 5570 }));
    await settle();
    assert.deepEqual(started, []);
    assert.deepEqual(exits, [1]);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^ERROR .*127\.0\.0\.1:5570.*EADDRINUSE/);
  });

  it('starts nothing when shutdown began while the bind was pending', async (t) => {
    const { bind, started, exits } = runStartBlock(t, { stopping: true });
    bind.resolve([]);
    await settle();
    assert.deepEqual(started, []);
    assert.deepEqual(exits, []);
  });

  it('leaves the exit to the shutdown coordinator when it closed the servers mid-bind', async (t) => {
    const { bind, started, exits, logs } = runStartBlock(t, { stopping: true });
    bind.reject(Object.assign(new Error('Server is not running'), { code: 'ERR_SERVER_NOT_RUNNING', host: '127.0.0.1', port: 5570 }));
    await settle();
    assert.deepEqual(started, []);
    assert.deepEqual(exits, [], 'the coordinator owns the exit code');
    assert.deepEqual(logs, []);
  });

  it('attaches the realtime bus to every extra host listener before it binds', (t) => {
    const { bindArgs, started } = runStartBlock(t);
    const extra = bindArgs[0].createServer();
    bindArgs[0].onExtra(extra);
    assert.deepEqual(started, ['io.attach']);
  });

  describe('late Tailscale address watcher', () => {
    it('starts only after the bind resolves, with the bound hosts and the shutdown check', async (t) => {
      const { bind, watchArgs } = runStartBlock(t);
      await settle();
      assert.deepEqual(watchArgs, []);
      bind.resolve([]);
      await settle();
      assert.equal(watchArgs.length, 1);
      assert.deepEqual(watchArgs[0].bound, ['127.0.0.1']);
      assert.equal(watchArgs[0].port, 5570);
    });

    it('keeps explicit HOST unchanged after password enrollment', async (t) => {
      for (const host of ['127.0.0.1,100.64.0.9', '0.0.0.0']) {
        const { bind, watchArgs, scans, enroll } = runStartBlock(t, { host, allowRemote: false });
        bind.resolve([]);
        await settle();
        enroll();
        assert.deepEqual(watchArgs, []);
        assert.deepEqual(scans, []);
      }
    });

    it('gates periodic scans before enrollment and scans immediately after password persistence', async (t) => {
      const { bind, watchArgs, scans, enroll } = runStartBlock(t, { allowRemote: false });
      bind.resolve([]);
      await settle();
      assert.equal(watchArgs.length, 1);
      assert.equal(watchArgs[0].isStopping(), true);
      assert.deepEqual(scans, []);
      enroll();
      assert.equal(watchArgs[0].isStopping(), false);
      assert.deepEqual(scans, ['scan']);
    });

    it('scans after startup if enrollment completed while the loopback binds were pending', async (t) => {
      const { bind, scans, enroll } = runStartBlock(t, { allowRemote: false });
      enroll();
      assert.deepEqual(scans, []);
      bind.resolve([]);
      await settle();
      assert.deepEqual(scans, ['scan']);
    });
  });
});

it('validates custom exchange params against additions and removals on the next request', async () => {
  let configured = ['alpha'];
  const { app } = createTestGateway({
    'gateway/operator-auth': (actual) => ({ ...actual, createOperatorAuth: (/** @type {any} */ options) => ({
      ...actual.createOperatorAuth(options), requireAuth: (/** @type {any} */ _req, /** @type {any} */ _res, /** @type {() => void} */ next) => next(),
    }) }),
    'config/config-utils': (actual) => ({ ...actual, getConfiguredExchanges: () => configured }),
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  try {
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    // GET /api/:exchange/keys answers from the test's own data directory.
    const check = async (/** @type {string} */ exchange) => (await fetch(`http://127.0.0.1:${port}/api/${exchange}/keys`)).status;
    assert.equal(await check('alpha'), 200);
    assert.equal(await check('beta'), 400);
    configured = ['beta'];
    assert.equal(await check('alpha'), 400);
    assert.equal(await check('beta'), 200);
    // Supported exchanges need no config entry.
    assert.equal(await check('coinbase'), 200);
    assert.equal(await check('Gemini'), 400);

    // The Simple DCA Backtest and Optimizer routes are gone and answer the gateway's JSON 404.
    for (const route of ['/api/coinbase/backtest/run', '/api/coinbase/optimizer/run']) {
      const res = await fetch(`http://127.0.0.1:${port}${route}`, { method: 'POST' });
      assert.equal(res.status, 404, route);
      assert.deepEqual(await res.json(), { success: false, error: 'Not found' });
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  }
});
