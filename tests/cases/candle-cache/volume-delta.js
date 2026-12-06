// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createCandleCache } = require('../../../src/candle-cache');

// issue #161 — exchange ticker `volume24h` is the rolling 24-hour total, not the
// per-tick increment. candle-cache.processTick must feed the aggregator the DELTA
// since the previous tick (clamped to >= 0), or every tick adds the whole 24h volume
// and live candle volumes balloon into a meaningless sum of snapshots.
describe('candle-cache feeds incremental volume, not the rolling 24h total (issue #161)', () => {
  const T0 = 1_700_000_040_000; // fixed 1m bucket start (divisible by 60_000)

  const vol = (cache, exchange) => {
    cache.processTick(exchange, 100, T0 + 60_000);
    return cache.getCandles(exchange, '1m')[0].volume;
  };

  it('the first tick contributes 0 incremental volume (no baseline yet)', () => {
    const cache = createCandleCache();
    cache.processTick('coinbase', 100, T0, 5000);
    assert.equal(vol(cache, 'coinbase'), 0, 'first tick has no baseline -> 0');
  });

  it('subsequent ticks add only the delta of the 24h volume', () => {
    const cache = createCandleCache();
    cache.processTick('coinbase', 100, T0, 5000);       // baseline
    cache.processTick('coinbase', 101, T0 + 1000, 5030); // +30
    cache.processTick('coinbase', 102, T0 + 2000, 5045); // +15
    assert.equal(vol(cache, 'coinbase'), 45, 'candle volume = sum of deltas, not 5000+...');
  });

  it('clamps a shrinking 24h window (day rollover / reconnect) to 0, never negative', () => {
    const cache = createCandleCache();
    cache.processTick('coinbase', 100, T0, 5000);
    cache.processTick('coinbase', 101, T0 + 1000, 4800); // window shed older trades
    assert.equal(vol(cache, 'coinbase'), 0, 'negative delta clamps to 0');
  });

  it('tracks the baseline independently per exchange', () => {
    const cache = createCandleCache();
    cache.processTick('coinbase', 100, T0, 5000);
    cache.processTick('cryptocom', 50, T0, 9000);
    cache.processTick('coinbase', 101, T0 + 1000, 5010);  // +10
    cache.processTick('cryptocom', 51, T0 + 1000, 9025);  // +25
    assert.equal(vol(cache, 'coinbase'), 10);
    assert.equal(vol(cache, 'cryptocom'), 25);
  });

  it('a transient 0 reading between two real readings does not produce a full-24h spike', () => {
    const cache = createCandleCache();
    cache.processTick('coinbase', 100, T0, 5000);       // baseline
    cache.processTick('coinbase', 101, T0 + 1000, 0);    // parse glitch -> 0, no baseline write
    cache.processTick('coinbase', 102, T0 + 2000, 5010); // delta vs 5000 (not vs 0) -> +10
    assert.equal(vol(cache, 'coinbase'), 10, 'glitch tick contributes 0 and preserves the baseline');
  });

  it('an exchange that always reports volume24h: 0 (Gemini L2) contributes 0 live volume', () => {
    const cache = createCandleCache();
    cache.processTick('gemini', 100, T0, 0);
    cache.processTick('gemini', 101, T0 + 1000, 0);
    cache.processTick('gemini', 102, T0 + 2000, 0);
    assert.equal(vol(cache, 'gemini'), 0, 'no usable ticker volume -> 0, not corruption');
  });
});

describe('candle-cache live trade-stream volume via processTrade (#2819)', () => {
  const T0 = 1_700_000_040_000;

  it('accumulates exact per-trade volume and ignores rolling-24h ticker rolloffs while trade stream is active', () => {
    const cache = createCandleCache();
    cache.processTrade('coinbase', 100, T0, 1.5);
    // Simulate a rolling-24h ticker tick whose volume24h SHRANK as a large prior minute rolled off.
    cache.processTick('coinbase', 100, T0 + 500, 5000);
    cache.processTick('coinbase', 101, T0 + 1000, 4200);
    cache.processTrade('coinbase', 102, T0 + 2000, 2.25);
    cache.processTrade('coinbase', 103, T0 + 60_000, 0.5); // finalize T0 minute

    const [candle] = cache.getCandles('coinbase', '1m');
    assert.equal(candle.timestamp, T0);
    assert.equal(candle.open, 100);
    assert.equal(candle.high, 102);
    assert.equal(candle.low, 100);
    assert.equal(candle.close, 102);
    assert.equal(candle.volume, 3.75, 'exact trade-stream volume preserved despite shrinking volume24h');
  });

  it('falls back to processTick deltas only after the trade stream has been silent for >30s', () => {
    const cache = createCandleCache();
    cache.processTrade('coinbase', 100, T0, 2);
    // 10s later: trade stream still active -> processTick ignored.
    cache.processTick('coinbase', 999, T0 + 10_000, 5000);
    // 31s after last trade: trade stream stale -> processTick establishes baseline cleanly.
    cache.processTick('coinbase', 105, T0 + 31_000, 5000);
    cache.processTick('coinbase', 106, T0 + 32_000, 5012);
    cache.processTick('coinbase', 107, T0 + 60_000, 5015); // finalize T0 minute

    const [candle] = cache.getCandles('coinbase', '1m');
    assert.equal(candle.high, 106, 'ignored 999 tick while trade stream was active');
    assert.equal(candle.volume, 14, '2 from trades + 12 from fallback delta after 30s silence');
  });

  it('clears trade-stream tracking on invalidate', async () => {
    const cache = createCandleCache();
    cache.processTrade('coinbase', 100, T0, 5);
    await cache.invalidate({ reseed: false });
    cache.processTick('coinbase', 200, T0 + 1000, 1000);
    cache.processTick('coinbase', 201, T0 + 2000, 1007);
    cache.processTick('coinbase', 202, T0 + 60_000, 1007);
    assert.equal(cache.getCandles('coinbase', '1m')[0].volume, 7);
  });
});
