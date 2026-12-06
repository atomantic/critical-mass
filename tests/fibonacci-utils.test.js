// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const fibonacciUtils = require('../src/regime/fibonacci-utils');
const { FIBONACCI, getFibonacciMultiplier, getLegacyFibCycleSoldAsset } = fibonacciUtils;

describe('fibonacci-utils exports', () => {
  it('keeps only the sequence lookup and the legacy state reader helper', () => {
    assert.deepEqual(Object.keys(fibonacciUtils).sort(), ['FIBONACCI', 'getFibonacciMultiplier', 'getLegacyFibCycleSoldAsset']);
  });
});

// ============================================================================
// FIBONACCI constant
// ============================================================================
describe('FIBONACCI constant', () => {
  it('has 20 pre-computed entries', () => {
    assert.equal(FIBONACCI.length, 20);
  });

  it('starts with [1, 1] per standard Fibonacci', () => {
    assert.equal(FIBONACCI[0], 1);
    assert.equal(FIBONACCI[1], 1);
  });

  it('each entry equals the sum of the two preceding entries', () => {
    for (let i = 2; i < FIBONACCI.length; i++) {
      assert.equal(FIBONACCI[i], FIBONACCI[i - 1] + FIBONACCI[i - 2],
        `FIBONACCI[${i}] should be ${FIBONACCI[i - 1] + FIBONACCI[i - 2]} but got ${FIBONACCI[i]}`);
    }
  });

  it('ends with 6765 at index 19', () => {
    assert.equal(FIBONACCI[19], 6765);
  });
});

// ============================================================================
// getFibonacciMultiplier
// ============================================================================
describe('getFibonacciMultiplier', () => {
  it('returns 1 for position 0', () => {
    assert.equal(getFibonacciMultiplier(0), 1);
  });

  it('returns 1 for position 1', () => {
    assert.equal(getFibonacciMultiplier(1), 1);
  });

  it('returns correct values for mid-range positions', () => {
    assert.equal(getFibonacciMultiplier(5), 8);
    assert.equal(getFibonacciMultiplier(10), 89);
  });

  it('returns 1 for negative positions', () => {
    assert.equal(getFibonacciMultiplier(-1), 1);
    assert.equal(getFibonacciMultiplier(-100), 1);
  });

  it('returns the last pre-computed value at position 19', () => {
    assert.equal(getFibonacciMultiplier(19), 6765);
  });

  it('computes on-the-fly for positions beyond pre-computed range', () => {
    // Position 20 should be FIBONACCI[18] + FIBONACCI[19] = 4181 + 6765 = 10946
    assert.equal(getFibonacciMultiplier(20), 10946);
  });

  it('computes correctly for a large position beyond pre-computed range', () => {
    // Position 21 = 6765 + 10946 = 17711
    assert.equal(getFibonacciMultiplier(21), 17711);
    // Position 22 = 10946 + 17711 = 28657
    assert.equal(getFibonacciMultiplier(22), 28657);
  });
});

// ============================================================================
// getLegacyFibCycleSoldAsset
// ============================================================================
describe('getLegacyFibCycleSoldAsset', () => {
  const active = { fibActiveSellOrderId: 'sell-1', fibSellOrderCoveredAsset: 1, fibPendingHoldback: 0.1, outstandingOrdersAsset: 0.6 };

  it('recovers the sold partial as coverage less holdback less the outstanding remainder', () => {
    assert.ok(Math.abs(getLegacyFibCycleSoldAsset(active) - 0.3) < 1e-12);
  });

  it('reads nothing sold without an active sell or a coverage snapshot', () => {
    assert.equal(getLegacyFibCycleSoldAsset({ ...active, fibActiveSellOrderId: null }), 0);
    const { fibSellOrderCoveredAsset: _omit, ...legacy } = active;
    assert.equal(getLegacyFibCycleSoldAsset(legacy), 0);
  });

  it('reads dust and negative remainders as zero', () => {
    assert.equal(getLegacyFibCycleSoldAsset({ ...active, outstandingOrdersAsset: 0.9 - 5e-9 }), 0);
    assert.equal(getLegacyFibCycleSoldAsset({ ...active, outstandingOrdersAsset: 2 }), 0);
  });
});
