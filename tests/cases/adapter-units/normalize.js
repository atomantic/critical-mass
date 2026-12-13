// @ts-check
const { it } = require('node:test');
const assert = require('node:assert/strict');
const { createCoinbaseAdapter } = require('../../../src/adapters/coinbase/api');
const { createCryptocomAdapter } = require('../../../src/adapters/cryptocom/api');
const { createGeminiAdapter } = require('../../../src/adapters/gemini/api');

it('rejects below-minimum limit orders locally and returns the caller client order ID', async (t) => {
  t.mock.method(global, 'fetch', async () => assert.fail('a local rejection must not send an exchange request'));
  const adapters = [createCoinbaseAdapter(), createGeminiAdapter(), createCryptocomAdapter()];

  for (const adapter of adapters) {
    await t.test(adapter.name, async () => {
      adapter.getProductIncrements = async () => ({
        baseIncrement: '0.001', quoteIncrement: '0.01', baseMinSize: '0.002',
      });
      adapter.getCurrentPrice = async () => 100;
      const clientOrderId = 'below-minimum-2422';
      for (const placeLimit of [adapter.placeLimitBuy, adapter.placeLimitSell]) {
        const result = await placeLimit('ETH-USD', 0.0019, 100.019, { clientOrderId });
        assert.equal(result.clientOrderId, clientOrderId);
        assert.equal(result.orderId, '');
        assert.equal(result.status, 'REJECTED');
        assert.equal(result.success, false);
        assert.equal(result.baseSize, 0.001);
        assert.equal(result.limitPrice, 100.01);
        assert.match(result.errorMessage, /below minimum 0\.002/);
      }
    });
  }
});
