// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { roundPrice } = require('../src/regime/volatility-utils');
const { computeEntryBid, computeTakerBuy, fillUnitCost, newFillCost } = require('../src/engine/executor-order-math');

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

describe('computeTakerBuy', () => {
  it('prices a buy at most 10 bps above the ask, on a tick, and never below the ask', () => {
    assert.deepEqual(computeTakerBuy({ bestAsk: 50_000, lowestOwnSell: null, priceIncrement: 0.01 }), { price: 50_050 });
    assert.deepEqual(computeTakerBuy({ bestAsk: 0.07, lowestOwnSell: null, priceIncrement: 0.001 }), { price: 0.07 });
    // The tick is still the 0.01 default until the product's own has loaded.
    assert.deepEqual(computeTakerBuy({ bestAsk: 0.07123, lowestOwnSell: null, priceIncrement: 0.01 }), { price: 0.07123 });
  });

  it('stays one tick below the fund\'s own lowest sell', () => {
    assert.deepEqual(computeTakerBuy({ bestAsk: 50_000, lowestOwnSell: 50_020, priceIncrement: 0.01 }), { price: 50_019.99 });
    assert.deepEqual(computeTakerBuy({ bestAsk: 50_000, lowestOwnSell: 50_050, priceIncrement: 0.01 }), { price: 50_049.99 });
    assert.deepEqual(computeTakerBuy({ bestAsk: 50_000, lowestOwnSell: 50_050.01, priceIncrement: 0.01 }), { price: 50_050 });
  });

  it('refuses when the ask is the fund\'s own sell, or a sell has no readable price', () => {
    assert.equal(computeTakerBuy({ bestAsk: 50_000, lowestOwnSell: 50_000, priceIncrement: 0.01 }).ownSell, true);
    for (const lowestOwnSell of [49_000, 0, NaN]) {
      const result = computeTakerBuy({ bestAsk: 50_000, lowestOwnSell, priceIncrement: 0.01 });
      assert.equal('price' in result, false, `a sell at ${lowestOwnSell}`);
      assert.equal(result.ownSell, true, `a sell at ${lowestOwnSell}`);
    }
  });

  it('refuses a missing or unusable ask without blaming an own sell', () => {
    assert.ok('rejected' in computeTakerBuy({ bestAsk: 0, lowestOwnSell: null, priceIncrement: 0.01 }));
    for (const bestAsk of [0, -1, NaN, Infinity]) {
      assert.deepEqual(computeTakerBuy({ bestAsk, lowestOwnSell: null, priceIncrement: 0.01 }), { rejected: 'invalid ask' });
    }
  });

  it('holds both limits across prices and ticks whose products carry float dust', () => {
    for (const [increment, decimals] of [[0.01, 2], [0.1, 1], [0.001, 3], [0.00001, 5], [0.25, 2], [5, 0]]) {
      for (let ticks = 3; ticks < 60_000; ticks += 37) {
        const bestAsk = Number((ticks * increment).toFixed(decimals));
        const label = `ask ${bestAsk} tick ${increment}`;
        const open = computeTakerBuy({ bestAsk, lowestOwnSell: null, priceIncrement: increment });
        assert.ok('price' in open, label);
        assert.equal(open.price, Number(open.price.toFixed(decimals)), `${label}: on a tick`);
        assert.ok(open.price >= bestAsk, `${label}: not below the ask`);
        assert.ok(open.price - bestAsk <= bestAsk * 0.001 + bestAsk * 1e-12, `${label}: at most 10 bps above`);

        // Take-profits are tracked as roundPrice leaves them, dust included.
        const ownSell = roundPrice(open.price, increment);
        const held = computeTakerBuy({ bestAsk, lowestOwnSell: ownSell, priceIncrement: increment });
        if ('price' in held) {
          assert.equal(held.price, Number((open.price - increment).toFixed(decimals)), `${label}: one tick below its own sell`);
          assert.ok(held.price >= bestAsk, `${label}: not below the ask next to its own sell`);
        } else {
          assert.equal(open.price, bestAsk, `${label}: refused only when its own sell is the ask`);
          assert.equal(held.ownSell, true, label);
        }
      }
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
