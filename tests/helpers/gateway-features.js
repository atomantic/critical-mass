// Instantiate the server's registered feature order with inert monitor services.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createGatewayFeatures } = require('../../src/gateway-features');
const { monitorLifecycle } = require('../../src/monitor-feature');

const source = fs.readFileSync(require.resolve('../../server'), 'utf8');
const start = source.indexOf('const features = createGatewayFeatures([');
assert.notEqual(start, -1);
const registration = source.slice(start, source.indexOf('\n]);', start) + '\n]);'.length);

const gatewayFeatures = (services, maintenanceActive = () => false) => vm.runInNewContext(`${registration}\nfeatures`, {
  createGatewayFeatures,
  featureContext: {},
  require(path) {
    const name = { './src/sentinel': 'Sentinel', './src/arbitrage': 'Arbitrage' }[path];
    assert.ok(name && services[name], `missing service for ${path}`);
    return { createFeature: () => ({ name, ...monitorLifecycle(name, services[name], maintenanceActive) }) };
  },
});

module.exports = { gatewayFeatures };
