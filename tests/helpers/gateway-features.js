// Load the production gateway (src/gateway/gateway-app.js) and its feature factories
// with fakes seeded into require.cache. Production code takes no test hooks.
const Module = require('node:module');
const path = require('node:path');
const { createGatewayFeatures } = require('../../src/gateway/gateway-features');

const SRC = path.join(__dirname, '..', '..', 'src');
const resolve = (id) => require.resolve(path.join(SRC, id));
const GATEWAY_APP = resolve('gateway/gateway-app');

// These capture their dependencies when they load, so each harness reloads
// them over its own fakes.
const RELOADED = ['gateway/gateway-app', 'btc-feed', 'updown', 'sentinel', 'arbitrage'].map(resolve);

const cached = (file, exports) => {
  const entry = new Module(file);
  entry.filename = file;
  entry.loaded = true;
  entry.exports = exports;
  return entry;
};

/**
 * Run `load` while each `fakes[id]` (a src-relative module id) replaces that
 * module; a fake is `(actual) => exports`, given the real module's exports.
 * Modules first loaded under the fakes are evicted afterwards and the previous
 * cache entries come back, so a fake never leaks into another harness.
 * @template T
 * @param {Record<string, (actual: any) => any>} fakes
 * @param {() => T} load
 * @returns {T}
 */
const withFakes = (fakes, load) => {
  // Load the real dependency graph first, so only the reloaded modules and
  // the modules they require lazily see the fakes.
  require(GATEWAY_APP);
  const seeded = Object.entries(fakes).map(([id, fake]) => {
    const file = resolve(id);
    return [file, fake(require(file))];
  });
  const before = new Set(Object.keys(require.cache));
  const saved = new Map();
  for (const file of [...RELOADED, ...seeded.map(([file]) => file)]) {
    if (!saved.has(file)) saved.set(file, require.cache[file]);
    delete require.cache[file];
  }
  for (const [file, exports] of seeded) require.cache[file] = cached(file, exports);
  try {
    return load();
  } finally {
    for (const file of Object.keys(require.cache)) {
      if (!before.has(file)) delete require.cache[file];
    }
    for (const [file, entry] of saved) {
      if (entry) require.cache[file] = entry;
      else delete require.cache[file];
    }
  }
};

/**
 * Fakes for every service the gateway features construct.
 * @param {Record<string, any>} services
 * @param {() => boolean} [maintenanceActive]
 */
const featureFakes = (services, maintenanceActive = () => false) => {
  const feed = { subscribeIndex() {}, ...services.btcFeedService };
  return {
    'btc-feed/btc-feed-service': (actual) => ({ ...actual, createBtcFeedService: () => feed }),
    'updown/updown-service': (actual) => ({ ...actual, createUpDownService: () => services.updownService }),
    'updown/price-source': (actual) => ({ ...actual, createPriceSources: () => ({}) }),
    'updown/cryptocom-candles': (actual) => ({ ...actual, createCryptocomCandles: () => services.cryptocomCandles ?? {} }),
    'updown/up-dip-paper': (actual) => ({ ...actual, createUpDipPaper: ({ label }) => (label === 'up-dip swing' ? services.upDipSwing : label ? services.upDipShadow : services.upDipPaper) }),
    'updown/up-dip-held': (actual) => ({ ...actual, createUpDipHeld: () => ({}) }),
    'updown/app-quotes': (actual) => ({ ...actual, createAppQuotes: () => ({}) }),
    'sentinel/sentinel-service': (actual) => ({ ...actual, createSentinelService: () => services.Sentinel }),
    'arbitrage/arbitrage-service': (actual) => ({ ...actual, createArbitrageService: () => services.Arbitrage }),
    'backup/restore-maintenance': (actual) => ({ ...actual, isMaintenanceActive: maintenanceActive }),
    'gateway/monitor-feature': (actual) => ({ ...actual, monitorLifecycle: (name, service) => actual.monitorLifecycle(name, service, maintenanceActive) }),
  };
};

/** Run createGateway() over `fakes`; nothing starts until its start(). */
const createTestGateway = (fakes = {}) => withFakes(fakes, () => require(GATEWAY_APP).createGateway());

/** The production feature list, registered in order over inert services. */
const gatewayFeatures = (services, maintenanceActive = () => false) => {
  const { GATEWAY_FEATURES } = withFakes(featureFakes(services, maintenanceActive), () => require(GATEWAY_APP));
  return createGatewayFeatures(GATEWAY_FEATURES, {
    DATA_DIR: '/fixture', log() {}, onIpcEvent() {}, track: (p) => Promise.resolve(p),
  });
};

module.exports = { withFakes, featureFakes, createTestGateway, gatewayFeatures };
