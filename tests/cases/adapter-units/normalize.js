// @ts-check
const { it } = require('node:test');
const assert = require('node:assert/strict');
const { createCoinbaseAdapter } = require('../../../src/adapters/coinbase/api');
const { createCryptocomAdapter } = require('../../../src/adapters/cryptocom/api');
const { createGeminiAdapter } = require('../../../src/adapters/gemini/api');
const { prepareLimitOrder, buildRejectedLimitOrderResult, validateProductIncrements } = require('../../../src/adapters/normalize');

it('buildRejectedLimitOrderResult constructs the standard rejected payload and merges extra fields', () => {
  const prepared = prepareLimitOrder(
    { baseIncrement: '0.001', quoteIncrement: '0.01', baseMinSize: '0.002' },
    0.0019,
    100.019,
  );
  assert.deepEqual(buildRejectedLimitOrderResult(prepared, 'cid-1'), {
    orderId: '',
    status: 'REJECTED',
    clientOrderId: 'cid-1',
    success: false,
    errorMessage: prepared.rejected,
    baseSize: 0.001,
    limitPrice: 100.01,
  });
  assert.deepEqual(buildRejectedLimitOrderResult(prepared, 'cid-2', { postOnly: true }), {
    orderId: '',
    status: 'REJECTED',
    clientOrderId: 'cid-2',
    success: false,
    errorMessage: prepared.rejected,
    baseSize: 0.001,
    limitPrice: 100.01,
    postOnly: true,
  });
});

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

it('rejects non-finite or non-positive increments, quantities and prices without formatting them', () => {
  const product = { baseIncrement: '0.001', quoteIncrement: '0.01', baseMinSize: '0.002' };
  /** @type {[object, number, number][]} */
  const cases = [
    [{ ...product, baseIncrement: undefined }, 1.6, 100.5],
    [{ ...product, quoteIncrement: undefined }, 1.6, 100.5],
    [{ ...product, baseIncrement: '0' }, 1.6, 100.5],
    [{ ...product, quoteIncrement: 'abc' }, 1.6, 100.5],
    [product, NaN, 100.5],
    [product, Infinity, 100.5],
    [product, -1, 100.5],
    [product, 1.6, NaN],
    [product, 1.6, 0],
    [product, 1.6, 0.001],
  ];
  for (const [details, amount, price] of cases) {
    const prepared = prepareLimitOrder(/** @type {any} */ (details), amount, price);
    const label = JSON.stringify([details, String(amount), String(price)]);
    assert.ok(prepared.rejected, label);
    assert.equal(prepared.size, undefined, label);
    assert.equal(prepared.price, undefined, label);
  }
});

it('validateProductIncrements keeps valid string and numeric ticks and omits an absent minimum', () => {
  assert.deepEqual(
    validateProductIncrements({ baseIncrement: 1e-8, quoteIncrement: '0.01' }, 'coinbase', 'BTC-USD', '/p'),
    { baseIncrement: '1e-8', quoteIncrement: '0.01' },
  );
  assert.throws(
    () => validateProductIncrements({ baseIncrement: '0.1', quoteIncrement: '0.01', baseMinSize: '0' }, 'coinbase', 'BTC-USD', '/p'),
    (/** @type {any} */ err) => err.status === 'network' && /baseMinSize/.test(err.message),
  );
});
