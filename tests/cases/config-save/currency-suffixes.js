const { test } = require('node:test');
const assert = require('node:assert/strict');
const backend = require('../../../src/config/config-utils');

// Exercise the exported pure UI helpers without loading React or mounting the app.
const adminHelpers = import('../../../admin/src/utils/productId.mjs');
const parsers = { gateway: async () => backend, 'admin UI': () => adminHelpers };

for (const [name, load] of Object.entries(parsers)) {
  test(`${name} parses concatenated fiat and crypto quote suffixes`, async () => {
    const parser = await load();
    for (const [product, base, quote] of [
      ['BTCEUR', 'BTC', 'EUR'],
      ['ETHGBP', 'ETH', 'GBP'],
      ['SOLSGD', 'SOL', 'SGD'],
      ['ETHBTC', 'ETH', 'BTC'],
      ['SOLETH', 'SOL', 'ETH'],
      ['etheur', 'ETH', 'EUR'],
      ['BTCUSD', 'BTC', 'USD'],
      ['ETHUSDC', 'ETH', 'USDC'],
      ['SOLUSDT', 'SOL', 'USDT'],
      ['BTC-USDC', 'BTC', 'USDC'],
      ['CRO_USD', 'CRO', 'USD'],
    ]) {
      assert.equal(parser.getBaseCurrency(product), base, `${product} base`);
      assert.equal(parser.getQuoteCurrency(product), quote, `${product} quote`);
    }
  });

  test(`${name} retains standalone asset and missing-product defaults`, async () => {
    const parser = await load();
    for (const product of ['BTC', 'ETH', 'EUR', 'GBP', 'SGD', 'UNKNOWN']) {
      assert.equal(parser.getBaseCurrency(product), product);
      assert.equal(parser.getQuoteCurrency(product), 'USD');
    }
    assert.equal(parser.getBaseCurrency(undefined), 'BTC');
    assert.equal(parser.getQuoteCurrency(undefined), name === 'admin UI' ? 'USDC' : 'USD');
  });
}
