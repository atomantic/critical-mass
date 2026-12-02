// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { computeEntryBid, isTpUpdateBelowThreshold } = require('../src/executor-order-math');

describe('computeEntryBid', () => {
  it('applies the offset and rounds at the configured tick', () => {
    assert.deepEqual(computeEntryBid({
      bestBid: 100,
      bestAsk: 101,
      offsetBps: 30,
      priceIncrement: 0.25,
    }), { price: 99.75 });
  });

  it('backs off from the ask on a locked book', () => {
    assert.deepEqual(computeEntryBid({
      bestBid: 100,
      bestAsk: 100,
      offsetBps: 0,
      priceIncrement: 0.01,
    }), { price: 99.9 });
  });

  it('rejects zero, crossed or missing quotes', () => {
    for (const [bestBid, bestAsk] of [[0, 0], [0, 100], [100, 0], [101, 100], [NaN, 100]]) {
      assert.deepEqual(computeEntryBid({ bestBid, bestAsk, offsetBps: 0, priceIncrement: 0.01 }), {
        rejected: 'invalid bid/ask',
      });
    }
  });
});

describe('isTpUpdateBelowThreshold', () => {
  const config = { currentSize: 100, nextSize: 100.5, tpUpdateThresholdPct: 0.5 };

  it('skips an update when both changes are strictly below threshold', () => {
    assert.equal(isTpUpdateBelowThreshold(100, 100.25, config), true);
    assert.equal(isTpUpdateBelowThreshold(100, 99.75, { ...config, nextSize: 99.5 }), true);
  });

  it('keeps an update when either change reaches threshold', () => {
    assert.equal(isTpUpdateBelowThreshold(100, 100.5, config), false);
    assert.equal(isTpUpdateBelowThreshold(100, 100.25, { ...config, nextSize: 101 }), false);
  });

  it('cannot skip an update without a positive current price and size', () => {
    assert.equal(isTpUpdateBelowThreshold(0, 0, config), false);
    assert.equal(isTpUpdateBelowThreshold(100, 100, { ...config, currentSize: 0, nextSize: 0 }), false);
  });
});
