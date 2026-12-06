// @ts-check
/**
 * Child process for tests/legacy-dca-upgrade.test.js. It runs against the
 * fixture data dir named by CRITICAL_MASS_DATA_DIR and prints one
 * `RESULT <json>` line. Steps:
 *   inspect          - config load, inventory, startup report and read routes
 *   convert-gemini   - Convert DCA on the fund with a buy awaiting fill recovery
 *   convert-coinbase - Convert DCA on the fixed-strategy fund, then re-inventory
 *   gateway          - start the production gateway, then call each removed Simple DCA route
 */
const fs = require('node:fs');
const path = require('node:path');

// The legacy (v3.1.0) config format resolves against the checkout's seed
// config.json. Keep any local one out of the fixture: fall back to the
// committed config.example.json, as a fresh clone does.
const SEED_CONFIG_FILE = path.join(__dirname, '..', '..', 'config.json');
const existsSync = fs.existsSync;
fs.existsSync = (file) => (path.resolve(String(file)) === SEED_CONFIG_FILE ? false : existsSync(file));

const { createFakeApp, invoke } = require('./route-harness');

const DCA_FUNDS = [['coinbase', 'BTC-USDC'], ['gemini', 'ETHUSD']];
const DCA_KEYS = ['enabled', 'intervalsToSpread', 'daysToSpread', 'intervalType', 'sellMarkupPercent', 'holdbackPercent', 'maxBuyPrice',
  'dcaStrategy', 'fibBaseAmount', 'consolidateAfterOrders', 'consolidateInterval'];

const readJson = (relative) => JSON.parse(fs.readFileSync(path.join(process.env.CRITICAL_MASS_DATA_DIR, relative), 'utf8'));

const inspect = async () => {
  const { getConfiguredFunds, getFundConfig } = require('../../src/config/config-utils');
  const { inventoryLegacyDca, reportDcaDeprecation } = require('../../src/dca-legacy/dca-deprecation');
  const { previewConversion } = require('../../src/dca-legacy/dca-converter');
  const { inspectLegacyLayout } = require('../../src/config/layout-preflight');
  const app = createFakeApp();
  require('../../src/routes/exchange-routes')(app, { exchangeIPCMap: {} });
  require('../../src/routes/legacy-dca-routes')(app);

  const funds = getConfiguredFunds();
  const fundConfigs = Object.fromEntries(funds.map(({ exchange, pair }) => {
    const config = getFundConfig(exchange, pair);
    return [`${exchange}/${pair}`, Object.fromEntries(DCA_KEYS.filter((key) => key in config).map((key) => [key, config[key]]))];
  }));
  const exchangesRes = await invoke(app, 'GET /api/exchanges');
  const warnings = [];
  reportDcaDeprecation({ log: (level, message) => warnings.push({ level, message }) });
  const inventory = inventoryLegacyDca();
  const legacyRes = await invoke(app, 'GET /api/legacy-dca');
  const stateReads = {};
  for (const { exchange, pair } of funds) {
    const res = await invoke(app, 'GET /api/:exchange/state', { params: { exchange }, query: { pair } });
    stateReads[`${exchange}/${pair}`] = { status: res.statusCode, orders: res.body?.orders?.length ?? null };
  }
  const previews = Object.fromEntries(DCA_FUNDS.map(([exchange, pair]) => {
    const { pending, filled, skipped, merge } = previewConversion(exchange, pair);
    return [`${exchange}/${pair}`, { pending, filled, skipped, merge }];
  }));
  // Only the data dir is under test: point the app-root check at a path that does not exist.
  const layout = inspectLegacyLayout({ appRoot: path.join(process.env.CRITICAL_MASS_DATA_DIR, '.no-app-root') });
  return {
    funds,
    fundConfigs,
    exchanges: {
      status: exchangesRes.statusCode,
      funds: exchangesRes.body.exchanges.map(({ exchange, pair }) => ({ exchange, pair })),
      bodyKeys: Object.keys(exchangesRes.body).sort(),
      fundsWithStrategy: exchangesRes.body.exchanges.filter((fund) => 'strategy' in fund).length,
    },
    warnings,
    inventory,
    legacyRoute: { status: legacyRes.statusCode, body: legacyRes.body },
    stateReads,
    previews,
    layout,
  };
};

const convertGemini = () => {
  const { executeConversion } = require('../../src/dca-legacy/dca-converter');
  try {
    executeConversion('gemini', 'ETHUSD');
    return { refused: false };
  } catch (error) {
    return { refused: true, error: error.message };
  }
};

const convertCoinbase = () => {
  const { executeConversion } = require('../../src/dca-legacy/dca-converter');
  const { inventoryLegacyDca } = require('../../src/dca-legacy/dca-deprecation');
  const { summary } = executeConversion('coinbase', 'BTC-USDC');
  const state = readJson('coinbase/BTC-USDC/state.json');
  const regime = readJson('coinbase/BTC-USDC/regime-state.json');
  return {
    summary: { pendingOrders: summary.pendingOrders, filledOrders: summary.filledOrders, celestialBodies: summary.celestialBodies },
    statuses: state.orders.map(({ buyOrderId, status }) => ({ buyOrderId, status })),
    bodies: regime.position.celestialBodies.length,
    inventory: inventoryLegacyDca(),
  };
};

/** The Simple DCA fund routes this release removed, and the one GET it removed. */
const REMOVED_FUND_ROUTES = [
  ['POST', 'sync'], ['POST', 'trade'], ['POST', 'resume-pending-buy'], ['POST', 'consolidate'],
  ['POST', 'reconcile-placement-intent'], ['POST', 'retry-failed-sell'], ['GET', 'status'],
];

/**
 * Start the production gateway (createGateway() then start()) over the
 * fixture, with fakes only for the bind, engine IPC, the notifier, public
 * candle seeding, log rotation, backups and the gateway features. Records every
 * interval timer start() creates and every log line, then calls each removed
 * Simple DCA route for every DCA fund over real HTTP.
 */
const gatewayStart = async () => {
  const http = require('node:http');
  const { createTestGateway, featureFakes } = require('./gateway-features');
  const { getPendingWrites } = require('../../src/storage/pending-writes');
  const logs = [];
  const capture = (level, message) => { logs.push({ level, message: String(message) }); };
  const inert = { start() {}, stop() {}, getStatus: () => ({ running: false }), isRunning: () => false };

  // Installed before construction: a scheduler captures setInterval when it is built.
  const intervals = [];
  const realSetInterval = global.setInterval;
  global.setInterval = /** @type {any} */ ((fn, ms, ...args) => { intervals.push(ms); return realSetInterval(fn, ms, ...args); });
  const gateway = createTestGateway({
    ...featureFakes({
      updownService: { ...inert, start: async () => {} }, Sentinel: inert, Arbitrage: inert,
      btcFeedService: inert, cryptocomCandles: inert, upDipPaper: inert, upDipShadow: inert,
    }),
    logger: (actual) => ({ ...actual, log: capture }),
    'dca-legacy/dca-deprecation': (actual) => ({ ...actual, reportDcaDeprecation: (options = {}) => actual.reportDcaDeprecation({ ...options, log: capture }) }),
    'gateway/operator-auth': (actual) => ({ ...actual, createOperatorAuth: (options) => ({
      ...actual.createOperatorAuth(options), requireAuth: (_req, _res, next) => next(),
    }) }),
    'gateway/gateway-listen': (actual) => ({
      ...actual,
      resolveListenHosts: () => ['127.0.0.1'],
      bindGatewayListeners: async () => [],
      watchTailscaleListeners: () => ({ scan: async () => {}, stop() {} }),
    }),
    'gateway/notifier': (actual) => ({ ...actual, createNotifier: () => ({ start() {}, stop() {}, flush() {} }) }),
    'ipc/ipc-client': (actual) => ({ ...actual, createIPCClient: () => ({ connect() {}, disconnect() {}, isConnected: () => false }) }),
    'storage/candle-cache': (actual) => ({ ...actual, createCandleCache: () => ({ seedAll() {}, stop() {} }) }),
    'gateway/log-rotator': (actual) => ({ ...actual, createLogRotator: () => ({ start() {}, stop: async () => {} }) }),
    'backup/backup-scheduler': (actual) => ({ ...actual, createBackupScheduler: () => ({ reschedule() {}, stop() {}, getStatus: () => ({}) }) }),
  });

  logs.length = 0;
  try {
    gateway.start();
    // Several macrotask turns: start() runs once the (faked) bind resolves.
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    global.setInterval = realSetInterval;
  }
  const pendingWrites = getPendingWrites().map(({ label }) => label);

  const server = http.createServer(gateway.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const routes = [];
  try {
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    for (const [exchange, pair] of DCA_FUNDS) {
      for (const [method, route] of REMOVED_FUND_ROUTES) {
        const res = await fetch(`http://127.0.0.1:${port}/api/${exchange}/${route}?pair=${encodeURIComponent(pair)}`, {
          method,
          ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ orderId: 'fixture-pending-buy-1', buyOrderId: 'fixture-buy-3', intentId: 'fixture-intent-1', action: 'discard' }) } : {}),
        });
        routes.push({ fund: `${exchange}/${pair}`, method, route, status: res.status, body: await res.json() });
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  }
  const removedModules = Object.keys(require.cache).filter((file) => /[\\/]src[\\/](dca-engine|dca-scheduler|order-manager|fund-status)\.js$/.test(file));
  return { logs, intervals, pendingWrites, routes, removedModules, pendingWritesAfterRoutes: getPendingWrites().map(({ label }) => label) };
};

const steps = { inspect, 'convert-gemini': convertGemini, 'convert-coinbase': convertCoinbase, gateway: gatewayStart };

Promise.resolve(steps[process.argv[2]]()).then((result) => {
  // The gateway step leaves the (inert) realtime bus open; exit once the result is written.
  process.stdout.write(`\nRESULT ${JSON.stringify(result)}\n`, () => process.exit(0));
}, (error) => {
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
});
