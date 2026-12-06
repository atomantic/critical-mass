// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createCandleCache } = require('../../../src/storage/candle-cache');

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

  it('preserves 24h baseline during active trade stream so outage fallback captures outage volume without double-counting (#2819)', () => {
    const cache = createCandleCache();
    cache.processTrade('coinbase', 100, T0, 2);
    // Suppressed ticker during active stream establishes 24h baseline (5000) without feeding price 999.
    cache.processTick('coinbase', 999, T0 + 10_000, 5000);
    // Another real trade adds 3 BTC after the baseline snapshot.
    cache.processTrade('coinbase', 101, T0 + 15_000, 3);
    // Trade stream stalls at T0 + 15s, while regime-status tickers keep arriving inside the 30s window.
    // Baseline must advance ONLY by the 3 BTC actually booked (5000 -> 5003), never swallowing unbooked outage volume.
    cache.processTick('coinbase', 998, T0 + 25_000, 5013);
    cache.processTick('coinbase', 997, T0 + 35_000, 5019);
    // 31s after last trade: fallback fires and recovers all 20 BTC traded during the outage (5023 - 5003).
    cache.processTick('coinbase', 105, T0 + 46_000, 5023);
    cache.processTick('coinbase', 107, T0 + 60_000, 5025); // finalize T0 minute

    const [candle] = cache.getCandles('coinbase', '1m');
    assert.equal(candle.high, 105, 'ignored suppressed ticks while trade stream was active');
    assert.equal(candle.volume, 25, '2 + 3 from trades + 20 outage delta (no lost outage volume, no double-count)');
  });

  it('recovers outage volume on the next ticker even if trades resume right after a >30s stall (#2819)', () => {
    const cache = createCandleCache();
    cache.processTrade('coinbase', 100, T0, 2);
    cache.processTick('coinbase', 100, T0 + 5_000, 5000);
    cache.processTrade('coinbase', 101, T0 + 10_000, 3);
    // Stalls for 35s while 15 BTC trade off-stream (volume24h 5000 -> 5003 -> 5018).
    cache.processTick('coinbase', 102, T0 + 25_000, 5010);
    // Trade stream resumes with 1 BTC BEFORE the post-gap ticker arrives.
    cache.processTrade('coinbase', 104, T0 + 45_000, 1);
    cache.processTick('coinbase', 104, T0 + 46_000, 5019); // 3 + 15 missed + 1 resumed = 19 over 5000
    cache.processTrade('coinbase', 105, T0 + 60_000, 1); // finalize T0 minute

    const [candle] = cache.getCandles('coinbase', '1m');
    assert.equal(candle.volume, 21, '2 + 3 + 1 from trades + 15 missed during stall');
  });

  it('settles sub-30s trade-stream gaps (>10s) and persistent ticker excess before a 24h rolloff without disturbing OHLC (#2819)', () => {
    // Case A: sub-30s reconnect gap (15s) resumes trades before 30s timeout.
    const cacheA = createCandleCache();
    cacheA.processTrade('coinbase', 100, T0, 2);
    cacheA.processTick('coinbase', 999, T0 + 2_000, 5000);
    cacheA.processTrade('coinbase', 101, T0 + 5_000, 3);
    // 15s reconnect gap (>10s, <30s): 8 BTC trade off-stream; trade resumes at T0 + 20s with 1 BTC.
    cacheA.processTrade('coinbase', 102, T0 + 20_000, 1);
    cacheA.processTick('coinbase', 998, T0 + 21_000, 5012); // 3 + 8 missed + 1 resumed = 12 over 5000
    cacheA.processTrade('coinbase', 103, T0 + 60_000, 1); // finalize T0 minute
    const [candleA] = cacheA.getCandles('coinbase', '1m');
    assert.equal(candleA.high, 102, 'settling gap must not inject ticker price 998 into OHLC');
    assert.equal(candleA.volume, 14, '2 + 3 + 1 from trades + 8 from 15s reconnect gap');

    // Case B: persistent unbooked excess (>10s) settles BEFORE a subsequent 24h rolloff shrinks volume24h.
    const cacheB = createCandleCache();
    cacheB.processTrade('coinbase', 100, T0, 2);
    cacheB.processTick('coinbase', 100, T0 + 2_000, 5000);
    // Unbooked +8 BTC appears at T0 + 5s and persists past 10s at T0 + 16s, then 24h rolloff drops volume24h at T0 + 18s.
    cacheB.processTick('coinbase', 999, T0 + 5_000, 5008);
    cacheB.processTick('coinbase', 999, T0 + 16_000, 5008);
    cacheB.processTick('coinbase', 999, T0 + 18_000, 4800);
    cacheB.processTrade('coinbase', 101, T0 + 60_000, 1); // finalize T0 minute
    const [candleB] = cacheB.getCandles('coinbase', '1m');
    assert.equal(candleB.high, 100, 'settling persistent excess keeps trade close without injecting ticker 999');
    assert.equal(candleB.volume, 10, '2 from trade + 8 settled before 24h rolloff');
  });

  it('does not double-count late trades older than the 1m REST seed fetch (#2819)', async (t) => {
    const bucketStart = Math.floor(T0 / 60_000) * 60_000;
    const fetchNow = bucketStart + 20_000;
    t.mock.timers.enable({ apis: ['Date'], now: fetchNow });
    const origFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = origFetch; });
    globalThis.fetch = async (url) => {
      const u = String(url);
      const is1m = u.includes('granularity=60');
      // Coinbase format: [timestampSec, low, high, open, close, volume]
      const body = is1m ? [[bucketStart / 1000, 99, 102, 100, 101, 10]] : [];
      return /** @type {any} */ ({ ok: true, status: 200, json: async () => body });
    };

    const cache = createCandleCache({ maxRetries: 1, retryIntervalMs: 1 });
    t.after(() => cache.stop());
    await cache.seedAll();

    // Late trade from 5s BEFORE the 1m REST fetch: already in REST volume (10), must add 0 and not overwrite close 101.
    cache.processTrade('coinbase', 98, fetchNow - 5_000, 4);
    // Fresh trade AFTER the 1m REST fetch: adds its real volume (2.5) and updates close to 103.
    cache.processTrade('coinbase', 103, fetchNow + 5_000, 2.5);
    cache.processTrade('coinbase', 104, bucketStart + 60_000, 1); // finalize bucketStart

    const [candle] = cache.getCandles('coinbase', '1m');
    assert.equal(candle.timestamp, bucketStart);
    assert.equal(candle.low, 98, 'price extreme still observed');
    assert.equal(candle.close, 103);
    assert.equal(candle.volume, 12.5, 'seed 10 + fresh 2.5 only (late 4 not double-counted)');
  });

  it('does not diff against a stale pre-stream 24h baseline when no ticker arrived during the trade stream (#2819)', () => {
    const cache = createCandleCache();
    // Pre-stream ticker sets baseline 4000 before trade stream ever starts.
    cache.processTick('coinbase', 99, T0 - 60_000, 4000);
    // Trade stream runs without any intervening processTick.
    cache.processTrade('coinbase', 100, T0, 2);
    // 31s after last trade: first post-outage ticker must set a fresh baseline (0 delta), not add 5000 - 4000.
    cache.processTick('coinbase', 105, T0 + 31_000, 5000);
    cache.processTick('coinbase', 106, T0 + 32_000, 5004);
    cache.processTick('coinbase', 107, T0 + 60_000, 5004); // finalize T0 minute

    const candle = cache.getCandles('coinbase', '1m').find(c => c.timestamp === T0);
    assert.equal(candle.volume, 6, '2 from trade + 4 from post-baseline delta (no stale +1000 spike)');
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
