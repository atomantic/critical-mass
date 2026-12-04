// @ts-check
/**
 * Child process for tests/legacy-dca-upgrade.test.js. It runs against the
 * fixture data dir named by CRITICAL_MASS_DATA_DIR and prints one
 * `RESULT <json>` line. Steps:
 *   inspect          - config load, inventory, startup report and read routes
 *   convert-gemini   - Convert DCA on the fund with a buy awaiting fill recovery
 *   convert-coinbase - Convert DCA on the fixed-strategy fund, then re-inventory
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
  const { getConfiguredFunds, getFundConfig } = require('../../src/config-utils');
  const { inventoryLegacyDca, reportDcaDeprecation } = require('../../src/dca-deprecation');
  const { previewConversion } = require('../../src/dca-converter');
  const { inspectLegacyLayout } = require('../../src/layout-preflight');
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
    exchanges: { status: exchangesRes.statusCode, funds: exchangesRes.body.exchanges.map(({ exchange, pair, strategy }) => ({ exchange, pair, strategy })), simpleDcaEnabled: exchangesRes.body.simpleDcaEnabled },
    warnings,
    inventory,
    legacyRoute: { status: legacyRes.statusCode, body: legacyRes.body },
    stateReads,
    previews,
    layout,
  };
};

const convertGemini = () => {
  const { executeConversion } = require('../../src/dca-converter');
  try {
    executeConversion('gemini', 'ETHUSD');
    return { refused: false };
  } catch (error) {
    return { refused: true, error: error.message };
  }
};

const convertCoinbase = () => {
  const { executeConversion } = require('../../src/dca-converter');
  const { inventoryLegacyDca } = require('../../src/dca-deprecation');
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

const steps = { inspect, 'convert-gemini': convertGemini, 'convert-coinbase': convertCoinbase };

Promise.resolve(steps[process.argv[2]]()).then((result) => {
  process.stdout.write(`\nRESULT ${JSON.stringify(result)}\n`);
}, (error) => {
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
});
