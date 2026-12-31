// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  createCandleAggregator, createRollingCandleWindow, aggregateCandles, floorTimestamp, TIMEFRAMES,
} = require('../src/storage/candle-aggregator');

describe('aggregateCandles', () => {
  const newestFirst = [
    { timestamp: 360_000, open: 9, high: 9, low: 9, close: 9, volume: 1 },
    { timestamp: 120_000, open: 3, high: 8, low: 2, close: 4, volume: 2 },
    { timestamp: 60_000, open: 1, high: 5, low: 1, close: 2, volume: 3 },
  ];

  it('takes open from the earliest and close from the latest bar whatever the input order', () => {
    const before = structuredClone(newestFirst);
    assert.deepEqual(aggregateCandles(newestFirst, 300_000), [
      { timestamp: 0, open: 1, high: 8, low: 1, close: 4, volume: 5 },
      { timestamp: 300_000, open: 9, high: 9, low: 9, close: 9, volume: 1 },
    ]);
    assert.deepEqual(newestFirst, before, 'source bars are not modified');
  });
});

describe('rolling 1m metrics window (issue #3628)', () => {
  const MINUTE = 60_000;
  // 130 s into a 5-minute bucket, so the 4 h window starts mid-bucket.
  const START_NOW = 1_800_000_000_000 + 130_000;

  /** An exchange that honors start/end unless told to ignore them (Gemini). */
  const makeExchange = ({ ignoresRange = false } = {}) => {
    const bars = new Map();
    const exchange = {
      /** @type {Array<{start: number, end: number, granularity: string}>} */
      requests: [],
      tamper: /** @type {((out: any[]) => any[]) | null} */ (null),
      fail: false,
      /** @param {number} from @param {number} to @param {number} [close] */
      print: (from, to, close = 100) => {
        for (let t = floorTimestamp(from, MINUTE); t <= to; t += MINUTE) {
          bars.set(t, { timestamp: t, open: 100, high: Math.max(101, close), low: 99, close, volume: 1 });
        }
      },
      getCandles: async (_productId, start, end, granularity) => {
        exchange.requests.push({ start, end, granularity });
        if (exchange.fail) throw new Error('offline');
        const out = [...bars.values()]
          .filter(c => ignoresRange || (c.timestamp >= start * 1000 && c.timestamp <= end * 1000))
          .reverse();
        return exchange.tamper ? exchange.tamper(out) : out;
      },
    };
    return exchange;
  };

  const setup = (t, options) => {
    t.mock.timers.enable({ apis: ['Date'], now: START_NOW });
    const exchange = makeExchange(options);
    exchange.print(START_NOW - 24 * 3600_000, START_NOW);
    return { exchange, window: createRollingCandleWindow() };
  };

  const advance = (t, exchange, ms, close) => {
    const from = Date.now();
    t.mock.timers.setTime(from + ms);
    exchange.print(from, Date.now(), close);
  };

  const span = ({ start, end }) => end - start;

  it('reads the whole window once, then only the tail, replacing the forming bar', async (t) => {
    const { exchange, window } = setup(t);
    const cold = await window.refresh(exchange, 'BTC-USD');
    assert.equal(span(exchange.requests[0]), 14400);
    assert.equal(cold.candles1m.length, 240);

    advance(t, exchange, 60_000, 150);
    const warm = await window.refresh(exchange, 'BTC-USD');
    assert.equal(exchange.requests.length, 2);
    assert.ok(span(exchange.requests[1]) <= 250, `tail only, got ${span(exchange.requests[1])} s`);
    assert.equal(warm.candles1m.length, 240, 'trimmed back to the window');
    assert.equal(new Set(warm.candles1m.map(c => c.timestamp)).size, 240, 'no duplicate minute');
    assert.equal(warm.candles1m.at(-2).close, 150, 'the formerly forming bar was replaced');
    assert.equal(warm.candles5m.at(-1).close, 150);
    assert.ok(exchange.requests.every(r => r.granularity === 'ONE_MINUTE'));
  });

  it('drops the partial leading 5m bucket, as the exchange 5m query does', async (t) => {
    const { exchange, window } = setup(t);
    const { candles5m } = await window.refresh(exchange, 'BTC-USD');
    const windowStart = START_NOW - 14400_000;
    assert.equal(candles5m[0].timestamp, floorTimestamp(windowStart, 300_000) + 300_000);
    assert.equal(candles5m[0].volume, 5);
    assert.equal(candles5m.length, 48);
  });

  it('omits the unfinished 5m bucket for a feed that publishes only closed bars (Gemini)', async (t) => {
    const { exchange, window } = setup(t);
    // The newest closed bar is the minute before the one now forming.
    const forming = floorTimestamp(START_NOW, MINUTE);
    exchange.tamper = (out) => out.filter(c => c.timestamp < forming);
    const adapter = { getCandles: exchange.getCandles, closedCandlesOnly: true };
    const open = floorTimestamp(START_NOW, 300_000);

    const before = await window.refresh(adapter, 'BTCUSD');
    assert.equal(before.candles5m.at(-1).timestamp, open - 300_000);

    // Once its fifth minute has closed, the bucket is complete and included.
    advance(t, exchange, open + 300_000 - START_NOW);
    exchange.tamper = (out) => out.filter(c => c.timestamp < Date.now());
    const after = await window.refresh(adapter, 'BTCUSD');
    assert.equal(after.candles5m.at(-1).timestamp, open);
    assert.equal(after.candles5m.at(-1).volume, 5);
  });

  it('trims the whole history Gemini returns to the window, cold and warm', async (t) => {
    const { exchange, window } = setup(t, { ignoresRange: true });
    assert.equal((await window.refresh(exchange, 'BTCUSD')).candles1m.length, 240);
    advance(t, exchange, 60_000);
    assert.equal((await window.refresh(exchange, 'BTCUSD')).candles1m.length, 240);
    assert.equal(exchange.requests.length, 2, 'the full reply still joins up as a tail');
  });

  it('refetches the whole window when the newest bar is over 5 minutes old', async (t) => {
    const { exchange, window } = setup(t);
    await window.refresh(exchange, 'BTC-USD');
    advance(t, exchange, 7 * 60_000);
    await window.refresh(exchange, 'BTC-USD');
    assert.deepEqual(exchange.requests.map(span).slice(1), [14400]);
  });

  /** @type {Array<[string, (out: any[]) => any[]]>} */
  const brokenTails = [
    ['has a hole', (out) => out.filter((_, i) => i !== 1)],
    ['misses the newest held bar', (out) => out.slice(0, 1)],
  ];
  for (const [name, tamper] of brokenTails) {
    it(`refetches the whole window when the tail ${name}`, async (t) => {
      const { exchange, window } = setup(t);
      await window.refresh(exchange, 'BTC-USD');
      advance(t, exchange, 60_000);
      exchange.tamper = (out) => {
        exchange.tamper = null;
        return tamper(out);
      };
      const { candles1m } = await window.refresh(exchange, 'BTC-USD');
      assert.equal(exchange.requests.length, 3);
      assert.equal(span(exchange.requests[2]), 14400);
      assert.equal(candles1m.length, 240);
    });
  }

  it('reports nothing for an empty or failed fetch and keeps the held bars', async (t) => {
    const { exchange, window } = setup(t);
    await window.refresh(exchange, 'BTC-USD');
    advance(t, exchange, 60_000);

    exchange.tamper = () => [];
    assert.deepEqual(await window.refresh(exchange, 'BTC-USD'), { candles1m: [], candles5m: [] });
    exchange.tamper = null;
    exchange.fail = true;
    await assert.rejects(window.refresh(exchange, 'BTC-USD'), /offline/);
    exchange.fail = false;

    const { candles1m } = await window.refresh(exchange, 'BTC-USD');
    assert.equal(candles1m.length, 240);
    assert.ok(span(exchange.requests.at(-1)) <= 250, 'still warm');
  });

  it('hands out copies a consumer cannot use to change the window', async (t) => {
    const { exchange, window } = setup(t);
    const first = await window.refresh(exchange, 'BTC-USD');
    first.candles1m[0].close = -1;
    first.candles1m.reverse();
    exchange.tamper = (out) => out.slice(0, 4);
    const second = await window.refresh(exchange, 'BTC-USD');
    assert.equal(second.candles1m[0].close, 100);
    assert.ok(second.candles1m[0].timestamp < second.candles1m[1].timestamp);
  });

  it('starts cold after reset, an adapter change or a product change', async (t) => {
    const { exchange, window } = setup(t);
    await window.refresh(exchange, 'BTC-USD');
    window.reset();
    await window.refresh(exchange, 'BTC-USD');
    await window.refresh(exchange, 'ETH-USD');
    await window.refresh({ getCandles: exchange.getCandles }, 'ETH-USD');
    assert.deepEqual(exchange.requests.map(span), [14400, 14400, 14400, 14400]);
  });

  for (const [name, shorten] of /** @type {Array<[string, (out: any[]) => any[]]>} */ ([
    ['truncated', (out) => out.slice(0, 10)],
    ['gapped', (out) => out.filter((_, i) => i !== 100)],
  ])) {
    it(`asks for the whole window again after a ${name} reply, keeping a good one`, async (t) => {
      const { exchange, window } = setup(t);
      exchange.tamper = shorten;
      await window.refresh(exchange, 'BTC-USD');
      exchange.tamper = null;
      assert.equal((await window.refresh(exchange, 'BTC-USD')).candles1m.length, 240);
      assert.deepEqual(exchange.requests.map(span), [14400, 14400], 'the short reply was not held');

      // A short reply to the fallback read does not replace the good window either.
      advance(t, exchange, 60_000);
      exchange.tamper = (out) => {
        exchange.tamper = shorten;
        return out.slice(0, 1);
      };
      await window.refresh(exchange, 'BTC-USD');
      exchange.tamper = null;
      assert.equal((await window.refresh(exchange, 'BTC-USD')).candles1m.length, 240);
      assert.ok(span(exchange.requests.at(-1)) <= 250, 'still warm from the good window');
    });
  }

  it('asks for nothing more when reset runs during a tail read that does not connect', async (t) => {
    const { exchange, window } = setup(t);
    await window.refresh(exchange, 'BTC-USD');
    advance(t, exchange, 60_000);
    exchange.tamper = (out) => out.slice(0, 1);
    const inFlight = window.refresh(exchange, 'BTC-USD');
    window.reset();
    assert.deepEqual(await inFlight, { candles1m: [], candles5m: [] });
    assert.equal(exchange.requests.length, 2, 'no whole-window request after the stop');
  });

  it('neither stores nor returns a fetch that finishes after reset', async (t) => {
    const { exchange, window } = setup(t);
    const inFlight = window.refresh(exchange, 'BTC-USD');
    window.reset();
    assert.deepEqual(await inFlight, { candles1m: [], candles5m: [] });
    await window.refresh(exchange, 'BTC-USD');
    assert.deepEqual(exchange.requests.map(span), [14400, 14400]);
  });
});

// issue #145 — seedCandles set buffers[tf] but never current[tf]. The seed fetch
// includes the in-progress bucket as a partial candle in the buffer; when the
// first live tick arrived, aggregation started a fresh candle for the SAME bucket
// and pushCandle appended it with no timestamp dedup — leaving two candles with
// identical timestamp at every seed/live boundary, and under-reporting the live
// candle (which only covered ticks since service start).
describe('candle-aggregator seed/live boundary (issue #145)', () => {
  // now sits 20s into the 1m bucket that starts at 300000 → in-progress bucket = 300000
  const now = 320_000;

  it('promotes the in-progress seeded bucket to current so it is not duplicated', () => {
    const agg = createCandleAggregator();
    agg.seedCandles('1m', [
      { open: 1, high: 1, low: 1, close: 1, volume: 5, timestamp: 180_000 },
      { open: 2, high: 2, low: 2, close: 2, volume: 5, timestamp: 240_000 },
      { open: 3, high: 4, low: 3, close: 3, volume: 7, timestamp: 300_000 }, // in-progress
    ], now);

    // The in-progress bucket is held in `current`, not the completed buffer.
    assert.equal(agg.getCandles('1m').length, 2);
    assert.deepEqual(agg.getCandles('1m').map(c => c.timestamp), [180_000, 240_000]);
    const cur = agg.getCurrentCandle('1m');
    assert.equal(cur.timestamp, 300_000);
    assert.equal(cur.volume, 7);
  });

  it('continues the seeded in-progress candle with live ticks (no duplicate, no under-report)', () => {
    const agg = createCandleAggregator();
    agg.seedCandles('1m', [
      { open: 1, high: 1, low: 1, close: 1, volume: 5, timestamp: 180_000 },
      { open: 2, high: 2, low: 2, close: 2, volume: 5, timestamp: 240_000 },
      { open: 3, high: 4, low: 3, close: 3, volume: 7, timestamp: 300_000 }, // in-progress
    ], now);

    // A live tick inside the in-progress bucket merges into the seeded partial.
    agg.processTick(10, 320_000, 2);
    // A tick in the next bucket finalizes the 300000 candle.
    agg.processTick(11, 360_000, 1);

    const candles = agg.getCandles('1m');
    const timestamps = candles.map(c => c.timestamp);
    // No duplicate timestamps anywhere.
    assert.equal(new Set(timestamps).size, timestamps.length);
    assert.deepEqual(timestamps, [180_000, 240_000, 300_000]);

    const boundary = candles.find(c => c.timestamp === 300_000);
    assert.equal(boundary.open, 3, 'open preserved from seed');
    assert.equal(boundary.high, 10, 'high reflects live tick');
    assert.equal(boundary.close, 10, 'close reflects live tick');
    assert.equal(boundary.volume, 9, 'volume = seed 7 + live 2 (no double count)');
  });

  it('leaves fully-completed seeds in the buffer and current null', () => {
    const agg = createCandleAggregator();
    // newest seeded candle (240000) is older than the in-progress bucket (300000)
    agg.seedCandles('1m', [
      { open: 1, high: 1, low: 1, close: 1, volume: 5, timestamp: 180_000 },
      { open: 2, high: 2, low: 2, close: 2, volume: 5, timestamp: 240_000 },
    ], now);

    assert.equal(agg.getCandles('1m').length, 2);
    assert.equal(agg.getCurrentCandle('1m'), null);

    // Live ticks for the current bucket append without duplicating.
    agg.processTick(9, 320_000, 1);
    agg.processTick(9, 360_000, 1);
    const timestamps = agg.getCandles('1m').map(c => c.timestamp);
    assert.equal(new Set(timestamps).size, timestamps.length);
    assert.deepEqual(timestamps, [180_000, 240_000, 300_000]);
  });

  it('promotes the in-progress bucket for higher timeframes too', () => {
    const agg = createCandleAggregator();
    // 5m interval = 300000; floor(320000, 300000) = 300000 (in-progress)
    agg.seedCandles('5m', [
      { open: 1, high: 2, low: 1, close: 2, volume: 10, timestamp: 0 },
      { open: 2, high: 3, low: 2, close: 3, volume: 8, timestamp: 300_000 }, // in-progress
    ], now);

    assert.deepEqual(agg.getCandles('5m').map(c => c.timestamp), [0]);
    assert.equal(agg.getCurrentCandle('5m').timestamp, 300_000);
  });

  it('does not double-count the boundary minute for a directly-seeded higher timeframe', () => {
    const agg = createCandleAggregator();
    // now=200000: in-progress 1m bucket = 180000, in-progress 5m bucket = 0 (which
    // contains the boundary 1m@180000). This is codex's reproduction scenario.
    const t = 200_000;
    // 1m seeded first (establishes the boundary, vol 7).
    agg.seedCandles('1m', [
      { open: 1, high: 1, low: 1, close: 1, volume: 5, timestamp: 120_000 },
      { open: 2, high: 2, low: 2, close: 2, volume: 7, timestamp: 180_000 }, // in-progress
    ], t);
    // 5m directly fetched: its in-progress @0 candle ALREADY includes the 1m@180000
    // partial (vol 7 of the 100). boundaryInclusive deducts it at promotion.
    agg.seedCandles('5m', [
      { open: 1, high: 3, low: 1, close: 2, volume: 100, timestamp: 0 },
    ], t, { boundaryInclusive: true });
    assert.equal(agg.getCurrentCandle('5m').volume, 93, 'seeded 5m volume minus boundary 1m (100-7)');

    // Live ticks: continue the 1m, then finalize it so it rolls up into 5m@0.
    agg.processTick(9, 200_000, 2); // 1m@180000 volume 7 -> 9
    agg.processTick(9, 240_000, 1); // finalize 1m@180000 (vol 9) -> aggregateUp into 5m@0
    // 5m@0 = 93 + 9 = 102 (NOT 109) — the boundary minute is counted once.
    assert.equal(agg.getCurrentCandle('5m').volume, 102, 'no double count: 93 + full 1m(9)');
  });

  it('keeps full boundary volume for a derived (boundary-exclusive) higher timeframe', () => {
    const agg = createCandleAggregator();
    const t = 200_000;
    agg.seedCandles('1m', [
      { open: 2, high: 2, low: 2, close: 2, volume: 7, timestamp: 180_000 },
    ], t);
    // Derived 5m built from COMPLETED 1m only, so its partial excludes the boundary
    // minute — no deduction (default boundaryInclusive=false).
    agg.seedCandles('5m', [
      { open: 1, high: 3, low: 1, close: 2, volume: 40, timestamp: 0 },
    ], t);
    assert.equal(agg.getCurrentCandle('5m').volume, 40, 'derived seed volume untouched');
  });

  it('skips the boundary deduction when live ticks advanced past the seeded 1m minute', () => {
    const agg = createCandleAggregator();
    const t = 200_000;
    // 1m REST seed: boundary minute 180000, vol 7.
    agg.seedCandles('1m', [
      { open: 2, high: 2, low: 2, close: 2, volume: 7, timestamp: 180_000 },
    ], t);
    // A live tick advances 1m to the NEXT minute (240000), rolling 180000 up. The seeded
    // boundary (180000) is now stale — already counted.
    agg.processTick(9, 240_000, 100);
    // 5m seed arrives now (still 5m bucket 0). Deduction must be skipped, not subtract the
    // already-rolled 180000 minute (which would undercount).
    agg.seedCandles('5m', [
      { open: 1, high: 9, low: 1, close: 9, volume: 100, timestamp: 0 },
    ], 240_000, { boundaryInclusive: true });
    assert.equal(agg.getCurrentCandle('5m').volume, 100, 'no stale deduction of an already-rolled minute');
  });

  it('does not destroy a live in-progress candle when a seed arrives mid-fetch', () => {
    const agg = createCandleAggregator();
    const t = 200_000; // in-progress 1m bucket = 180000
    // A live tick builds current['1m']@180000 before the (non-blocking) seed returns,
    // carrying a large non-comparable ticker volume (e.g. 24h rolling volume).
    agg.processTick(50, 200_000, 5_000_000); // open/high/close 50
    // Seed arrives with the same in-progress bucket (an older snapshot).
    agg.seedCandles('1m', [
      { open: 1, high: 40, low: 1, close: 40, volume: 7, timestamp: 180_000 },
    ], t);
    const cur = agg.getCurrentCandle('1m');
    assert.equal(cur.timestamp, 180_000);
    assert.equal(cur.open, 1, 'seed open kept (true bucket open, earlier than first live tick)');
    assert.equal(cur.high, 50, 'live high preserved (max of live 50, seed 40)');
    assert.equal(cur.low, 1, 'seed low folded in (min of live 50, seed 1)');
    assert.equal(cur.close, 50, 'live close kept (newest)');
    assert.equal(cur.volume, 7, 'seed per-bucket REST volume wins over non-comparable live ticker volume');
  });

  it('deducts the 1m REST seed volume, not non-comparable live ticker volume', () => {
    const agg = createCandleAggregator();
    const t = 200_000;
    // 1m REST seed: boundary minute volume 7 (comparable to higher-tf REST seeds).
    agg.seedCandles('1m', [
      { open: 2, high: 2, low: 2, close: 2, volume: 7, timestamp: 180_000 },
    ], t);
    // A live ticker tick carrying cumulative volume (e.g. 24h rolling volume per
    // server.js) balloons current['1m'] — this must NOT be subtracted from the REST
    // seed, or it would clamp the higher-tf seed to zero.
    agg.processTick(3, 200_000, 5_000_000);
    agg.seedCandles('5m', [
      { open: 1, high: 3, low: 1, close: 2, volume: 100, timestamp: 0 },
    ], t, { boundaryInclusive: true });
    assert.equal(agg.getCurrentCandle('5m').volume, 93,
      'deducts the REST seed boundary (100-7=93), not the 5,000,000 ticker volume');
  });

  it('keeps a live in-progress candle when the seed carries only completed buckets', () => {
    const agg = createCandleAggregator();
    agg.processTick(50, 200_000, 3); // current['1m']@180000
    // Seed's newest (120000) is older than the in-progress bucket at now=200000.
    agg.seedCandles('1m', [
      { open: 1, high: 1, low: 1, close: 1, volume: 9, timestamp: 120_000 },
    ], 200_000);
    assert.equal(agg.getCurrentCandle('1m').timestamp, 180_000, 'live candle not cleared');
    assert.equal(agg.getCurrentCandle('1m').high, 50);
  });

  it('clears a stale live current that overlaps a completed seed (fetch crossed a boundary)', () => {
    const agg = createCandleAggregator();
    // A live tick builds current['1m']@180000 (in-progress at the time).
    agg.processTick(50, 180_000, 3);
    // The seed fetch returns just after the 180000 bucket closed: now is in the 240000
    // bucket and the seed's newest candle is the now-COMPLETED 180000 candle.
    agg.seedCandles('1m', [
      { open: 1, high: 9, low: 1, close: 9, volume: 99, timestamp: 180_000 },
    ], 240_000);
    // The live partial @180000 overlaps the completed seed and must be cleared — otherwise
    // the next tick finalizes it and the backstop replaces the full seeded candle.
    assert.equal(agg.getCurrentCandle('1m'), null, 'stale overlapping live current cleared');
    assert.deepEqual(agg.getCandles('1m').map(c => [c.timestamp, c.volume]), [[180_000, 99]],
      'completed seeded candle left intact');
    // A later tick starts a fresh current; no duplicate of 180000.
    agg.processTick(8, 240_000, 1);
    assert.equal(agg.getCurrentCandle('1m').timestamp, 240_000);
    const ts = agg.getCandles('1m').map(c => c.timestamp);
    assert.equal(new Set(ts).size, ts.length, 'no duplicate timestamps');
  });

  it('never emits two candles with the same timestamp via pushCandle backstop', () => {
    const agg = createCandleAggregator();
    // Defensive: even if a seed leaves an in-progress bucket in the buffer (e.g.
    // a caller bypassing the `now` promotion), aggregation must not duplicate it.
    // Seed with now=0 so nothing is promoted, then drive a tick into bucket 300000.
    agg.seedCandles('1m', [
      { open: 3, high: 4, low: 3, close: 3, volume: 7, timestamp: 300_000 },
    ], 0);
    assert.deepEqual(agg.getCandles('1m').map(c => c.timestamp), [300_000]);

    agg.processTick(10, 320_000, 2); // builds current 1m for bucket 300000
    agg.processTick(11, 360_000, 1); // finalizes bucket 300000 -> would dup without backstop

    const timestamps = agg.getCandles('1m').map(c => c.timestamp);
    assert.equal(new Set(timestamps).size, timestamps.length, 'no duplicate timestamps');
    assert.deepEqual(timestamps, [300_000]);
  });
});

describe('candle-aggregator pushMinute (finished 1m candles)', () => {
  const minute = (i, open, high, low, close, volume) => ({
    timestamp: i * 60_000, open, high, low, close, volume,
  });

  it('pushMinute rolls five minutes into one 5m candle immediately at bucket close (#2818)', () => {
    const agg = createCandleAggregator();
    const done = [];
    done.push(agg.pushMinute(minute(0, 10, 12, 9, 11, 1)));
    done.push(agg.pushMinute(minute(1, 11, 15, 10, 14, 2)));
    done.push(agg.pushMinute(minute(2, 14, 14, 8, 9, 3)));
    done.push(agg.pushMinute(minute(3, 9, 13, 7, 12, 4)));
    done.push(agg.pushMinute(minute(4, 12, 16, 11, 13, 5)));
    // The 3m bucket [0, 180000) closes immediately on minute 2; the 5m bucket [0, 300000)
    // closes immediately on minute 4 with zero lag.
    assert.deepEqual(done, [[], [], ['3m'], [], ['5m']]);
    assert.equal(agg.getCurrentCandle('5m'), null, 'completed 5m bucket cleared from current');
    const [fiveM] = agg.getCandles('5m');
    assert.equal(fiveM.timestamp, 0);
    assert.equal(fiveM.open, 10, 'open from first minute');
    assert.equal(fiveM.high, 16, 'high across minutes');
    assert.equal(fiveM.low, 7, 'low across minutes');
    assert.equal(fiveM.close, 13, 'close from last minute');
    assert.equal(fiveM.volume, 15, 'volume sum 1+2+3+4+5');

    // Minute 5 opens the next 5m bucket and closes the second 3m bucket [180000, 360000).
    assert.deepEqual(agg.pushMinute(minute(5, 13, 13, 13, 13, 1)), ['3m']);
    assert.equal(agg.getCandles('5m').length, 1, 'previous 5m candle not re-emitted');
    assert.equal(agg.getCurrentCandle('5m').timestamp, 300_000);
    assert.deepEqual(agg.getCandles('1m').map(c => c.timestamp), [0, 60_000, 120_000, 180_000, 240_000, 300_000]);
  });

  it('processTick flushes completed higher-TF buckets immediately at bucket close without 1m lag (#2818)', () => {
    const agg = createCandleAggregator();
    for (let m = 0; m < 5; m++) agg.processTick(100 + m, m * 60_000, 1);
    assert.deepEqual(agg.getCandles('5m'), []);
    // First tick of minute 5 (300_000) finalizes 1m@240_000 and immediately emits 5m@0.
    const completed = agg.processTick(105, 300_000, 1);
    assert.ok(completed.includes('1m'));
    assert.ok(completed.includes('5m'));
    assert.deepEqual(agg.getCandles('5m').map(c => c.timestamp), [0]);
    assert.equal(agg.getCandles('5m')[0].volume, 5);
    assert.equal(agg.getCurrentCandle('5m'), null);
  });

  it('pushMinute ignores out-of-order minutes', () => {
    const agg = createCandleAggregator();
    assert.deepEqual(agg.pushMinute(minute(0, 1, 1, 1, 1, 1)), []);
    assert.deepEqual(agg.pushMinute(minute(1, 2, 2, 2, 2, 1)), []);
    // Same timestamp as the last completed 1m candle: ignored.
    assert.deepEqual(agg.pushMinute(minute(1, 9, 9, 9, 9, 9)), []);
    // Older than the last completed 1m candle: ignored.
    assert.deepEqual(agg.pushMinute(minute(0, 9, 9, 9, 9, 9)), []);
    assert.deepEqual(agg.getCandles('1m').map(c => [c.timestamp, c.volume]), [[0, 1], [60_000, 1]]);
  });

  it('a missing minute leaves a gap and the higher candle still closes', () => {
    const agg = createCandleAggregator();
    agg.pushMinute(minute(0, 10, 10, 10, 10, 1));
    agg.pushMinute(minute(1, 10, 12, 10, 12, 1));
    // minute 2 (closing minute of 3m@0) is missing: 3m@0 flushes when minute 3 starts the next 3m bucket.
    assert.deepEqual(agg.pushMinute(minute(3, 12, 14, 12, 13, 1)), ['3m']);
    // minute 4 is the closing minute of 5m@0, so 5m@0 flushes immediately with the four real minutes.
    assert.deepEqual(agg.pushMinute(minute(4, 13, 13, 9, 9, 1)), ['5m']);
    assert.deepEqual(agg.getCandles('1m').map(c => c.timestamp), [0, 60_000, 180_000, 240_000]);
    const [fiveM] = agg.getCandles('5m');
    assert.equal(fiveM.timestamp, 0);
    assert.equal(fiveM.volume, 4);
    assert.equal(fiveM.high, 14);
    assert.equal(fiveM.low, 9);
    assert.equal(fiveM.close, 9);

    // If the closing minute of a 5m bucket (minute 9) is missing, minute 10 still flushes 5m@300_000.
    agg.pushMinute(minute(5, 9, 11, 9, 10, 2));
    assert.deepEqual(agg.getCandles('5m').map(c => c.timestamp), [0]);
    const completed = agg.pushMinute(minute(10, 10, 10, 10, 10, 1));
    assert.ok(completed.includes('5m'));
    assert.deepEqual(agg.getCandles('5m').map(c => c.timestamp), [0, 300_000]);
  });

  it('aligns 1w buckets to Monday 00:00 UTC and flushes on Sunday 23:59 UTC (#2818)', () => {
    const WEEK = TIMEFRAMES['1w'].intervalMs;
    const monday = Date.UTC(2026, 0, 5, 0, 0);     // Monday 2026-01-05T00:00:00Z
    const thursday = Date.UTC(2026, 0, 8, 12, 0);  // Thursday 2026-01-08T12:00:00Z
    const sundayEnd = Date.UTC(2026, 0, 11, 23, 59);
    const nextMonday = Date.UTC(2026, 0, 12, 0, 0);

    assert.equal(floorTimestamp(monday, WEEK), monday);
    assert.equal(floorTimestamp(thursday, WEEK), monday);
    assert.equal(floorTimestamp(sundayEnd, WEEK), monday);
    assert.equal(floorTimestamp(nextMonday, WEEK), nextMonday);

    const agg = createCandleAggregator();
    agg.pushMinute({ timestamp: thursday, open: 100, high: 120, low: 95, close: 110, volume: 3 });
    assert.equal(agg.getCurrentCandle('1w').timestamp, monday);
    assert.equal(agg.getCandles('1w').length, 0);

    const completed = agg.pushMinute({ timestamp: sundayEnd, open: 110, high: 125, low: 105, close: 122, volume: 2 });
    assert.ok(completed.includes('1w'), '1w completes immediately on Sunday 23:59 UTC');
    assert.equal(agg.getCurrentCandle('1w'), null);
    const [week] = agg.getCandles('1w');
    assert.equal(week.timestamp, monday);
    assert.equal(new Date(week.timestamp).getUTCDay(), 1);
    assert.equal(week.open, 100);
    assert.equal(week.high, 125);
    assert.equal(week.low, 95);
    assert.equal(week.close, 122);
    assert.equal(week.volume, 5);
  });

  it('orders same-minute open/close by exchange timestamp rather than arrival order (#2819)', () => {
    const agg = createCandleAggregator();
    agg.processTick(102, 60_000 + 5_000, 1);  // arrives first, at +5s
    agg.processTick(105, 60_000 + 10_000, 2); // newer (+10s) -> becomes close
    agg.processTick(98, 60_000 + 2_000, 1.5); // earlier (+2s) -> becomes open & low, must NOT overwrite close
    agg.processTick(101, 60_000 + 7_000, 0.5); // middle (+7s) -> must NOT overwrite open or close
    agg.processTick(106, 120_000, 1); // finalize 60_000

    const [candle] = agg.getCandles('1m');
    assert.equal(candle.open, 98);
    assert.equal(candle.high, 105);
    assert.equal(candle.low, 98);
    assert.equal(candle.close, 105);
    assert.equal(candle.volume, 5);
  });

  it('folds a late trade from the just-finalized minute into 1m and higher timeframes without rewinding current (#2819)', () => {
    const agg = createCandleAggregator();
    // Fill minutes 0..4 (closing 5m@0 on minute 4 @ 240_000) and open minute 5 @ 300_000.
    for (let m = 0; m < 5; m++) agg.processTick(100 + m, m * 60_000 + 1_000, 2);
    agg.processTick(105, 300_000 + 500, 3); // finalizes 1m@240_000 and 5m@0, opens current['1m'] @ 300_000

    // Late trade from 240_000 arrives after 300_000 opened: must NOT rewind current['1m'],
    // and must fold volume/high/low/close into both 1m@240_000 and just-closed 5m@0 (plus current 15m@0).
    assert.deepEqual(agg.processTick(112, 240_000 + 59_900, 5), []);
    assert.equal(agg.getCurrentCandle('1m').timestamp, 300_000);
    assert.equal(agg.getCurrentCandle('1m').volume, 3);

    const last1m = agg.getCandles('1m').at(-1);
    assert.equal(last1m.timestamp, 240_000);
    assert.equal(last1m.high, 112);
    assert.equal(last1m.close, 112);
    assert.equal(last1m.volume, 7);

    const [fiveM] = agg.getCandles('5m');
    assert.equal(fiveM.timestamp, 0);
    assert.equal(fiveM.high, 112);
    assert.equal(fiveM.close, 112);
    assert.equal(fiveM.volume, 15); // 5 * 2 + 5

    assert.equal(agg.getCurrentCandle('15m').high, 112);
    assert.equal(agg.getCurrentCandle('15m').close, 112);
    assert.equal(agg.getCurrentCandle('15m').volume, 15);

    // An even older trade (from minute 0, earlier than last completed minute 240_000) is ignored.
    assert.deepEqual(agg.processTick(50, 500, 99), []);
    assert.equal(agg.getCandles('1m')[0].volume, 2);
  });

  it('prevents trades older than seededAsOf from overwriting a promoted 1m REST close (#2819)', () => {
    const agg = createCandleAggregator();
    const bucketStart = 300_000;
    const fetchedAt = 320_000;
    agg.seedCandles('1m', [
      { open: 100, high: 102, low: 99, close: 101, volume: 10, timestamp: bucketStart },
    ], fetchedAt, { boundaryInclusive: true, seededAsOf: fetchedAt });

    // Late trade from 5s before the REST fetch must not overwrite close 101.
    agg.processTick(98, fetchedAt - 5_000, 0);
    assert.equal(agg.getCurrentCandle('1m').close, 101);
    assert.equal(agg.getCurrentCandle('1m').low, 98);

    // Newer trade after fetchedAt updates close.
    agg.processTick(103, fetchedAt + 2_000, 1);
    assert.equal(agg.getCurrentCandle('1m').close, 103);
  });

  it('pins completed 1m seed tail timestamps so late trades cannot rewrite its REST open/close (#2819)', () => {
    const agg = createCandleAggregator();
    // Seed a completed 1m tail @ 240_000 and an in-progress 1m @ 300_000.
    agg.seedCandles('1m', [
      { open: 100, high: 105, low: 98, close: 104, volume: 10, timestamp: 240_000 },
      { open: 104, high: 106, low: 103, close: 105, volume: 3, timestamp: 300_000 },
    ], 310_000, { boundaryInclusive: true, seededAsOf: 310_000 });

    // Late trade landing inside the seeded completed tail @ 240_000 must NOT rewrite its REST open/close.
    agg.processTick(99, 240_000 + 30_000, 0);
    const tail = agg.getCandles('1m').at(-1);
    assert.equal(tail.timestamp, 240_000);
    assert.equal(tail.open, 100);
    assert.equal(tail.close, 104);
  });
});
