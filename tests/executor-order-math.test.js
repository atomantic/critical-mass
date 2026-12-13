// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { computeEntryBid, fillUnitCost, newFillCost } = require('../src/engine/executor-order-math');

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

describe('fillUnitCost', () => {
  it('takes the highest of the average, implied and limit price, then adds fees per unit', () => {
    assert.equal(fillUnitCost({ price: 100 }, { filledSize: 2, filledValue: 190, averageFilledPrice: 95, totalFees: 1 }), 100.5);
    assert.equal(fillUnitCost({ price: 100 }, { filledSize: 2, filledValue: 220, totalFees: 0 }), 110);
  });

  it('falls back to the limit price when the result reports no fill', () => {
    assert.equal(fillUnitCost({ price: 100 }, {}), 100);
  });
});

describe('newFillCost', () => {
  const result = { filledSize: 4, filledValue: 400, totalFees: 2 };

  it('prorates value and fees over the part not already booked', () => {
    assert.equal(newFillCost({ price: 100 }, result, 0), 402);
    assert.equal(newFillCost({ price: 100 }, result, 3), 100.5);
    assert.equal(newFillCost({ price: 100 }, result, 4), 0);
  });

  it('never reports less than the new size at the limit price', () => {
    assert.equal(newFillCost({ price: 110 }, result, 2), 221);
  });
});
