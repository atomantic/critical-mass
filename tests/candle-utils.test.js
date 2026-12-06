const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { upsertCandles } = require('../src/storage/long-term-candle-store');

describe('upsertCandles', () => {
  it('replaces whole rows, sorts, and leaves both input arrays and rows unchanged', () => {
    const old = Object.freeze({ timestamp: 2, close: 10, legacy: true });
    const replacement = Object.freeze({ timestamp: 2, open: 11, high: 15, low: 8, close: 13, volume: 50 });
    const existing = Object.freeze([old, Object.freeze({ timestamp: 1, close: 5 })]);
    const incoming = Object.freeze([Object.freeze({ timestamp: 3, close: 20 }), replacement]);
    assert.deepEqual(upsertCandles(existing, incoming), [existing[1], replacement, incoming[0]]);
    assert.equal(existing[0], old);
    assert.equal(incoming[1], replacement);
  });

  it('keeps the last duplicate and supports empty inputs and timestamp zero', () => {
    const rows = [{ timestamp: 0, close: 1 }, { timestamp: 0, close: 2 }];
    assert.deepEqual(upsertCandles(null, rows), [rows[1]]);
    assert.deepEqual(upsertCandles(rows, undefined), [rows[1]]);
    assert.deepEqual(upsertCandles([], []), []);
  });

  it('upsertCandles REPLACES a stale partial with the completed same-timestamp candle', () => {
    const HOUR = 60 * 60 * 1000;
    const partial = [
      { timestamp: 0, open: 1, high: 1, low: 1, close: 1, volume: 1 },
      { timestamp: HOUR, open: 2, high: 2, low: 2, close: 2, volume: 1 }, // partial boundary bucket
    ];
    const completed = [
      { timestamp: HOUR, open: 2, high: 9, low: 1, close: 8, volume: 50 }, // same ts, full range
    ];
    const merged = upsertCandles(partial, completed);
    assert.equal(merged.length, 2, 'no duplicate timestamps');
    const boundary = merged.find(c => c.timestamp === HOUR);
    assert.equal(boundary.high, 9, 'completed candle must overwrite the partial');
    assert.equal(boundary.volume, 50);
  });
});
