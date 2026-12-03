// Run the production registration and feature factories with inert services.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { createGatewayFeatures } = require('../../src/gateway-features');

const source = fs.readFileSync(require.resolve('../../server'), 'utf8');
const match = /const features = createGatewayFeatures\((\[[\s\S]*?\n\]), \{/.exec(source);
assert.ok(match, 'gateway registers its ordered feature factories');
const factories = vm.runInNewContext(match[1], {
  require(moduleName) {
    const file = require.resolve('../..' + moduleName.slice(1));
    return { createFeature: { source: fs.readFileSync(file, 'utf8'), load: createRequire(file) } };
  },
});

const gatewayFeatures = (services, maintenanceActive = () => false) => {
  const feed = { subscribeIndex() {}, ...services.btcFeedService };
  const overrides = {
    './btc-feed-service': { createBtcFeedService: () => feed },
    './updown-service': { createUpDownService: () => services.updownService },
    './price-source': { createPriceSources: () => ({}) },
    './cryptocom-candles': { createCryptocomCandles: () => services.cryptocomCandles ?? {} },
    './up-dip-candles': { createUpDipCandles: () => services.upDipCandles ?? {} },
    './up-dip-paper': { createUpDipPaper: ({ label }) => label ? services.upDipShadow : services.upDipPaper },
    './up-dip-held': { createUpDipHeld: () => ({}) },
    './app-quotes': { createAppQuotes: () => ({}) },
    './sentinel-service': { createSentinelService: () => services.Sentinel },
    './arbitrage-service': { createArbitrageService: () => services.Arbitrage },
    '../restore-maintenance': { isMaintenanceActive: maintenanceActive },
    '../monitor-feature': { monitorLifecycle: (name, service) => require('../../src/monitor-feature').monitorLifecycle(name, service, maintenanceActive) },
  };
  const loaded = factories.map(({ source, load }) => {
    const module = { exports: {} };
    vm.runInNewContext(source, { module, process, require: (id) => overrides[id] ?? load(id) });
    return module.exports.createFeature;
  });
  return createGatewayFeatures(loaded, {
    DATA_DIR: '/fixture', log() {}, onIpcEvent() {}, track: (p) => Promise.resolve(p),
  });
};

module.exports = { gatewayFeatures };
