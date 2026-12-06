// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { computeEntryBid } = require('../src/engine/executor-order-math');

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
