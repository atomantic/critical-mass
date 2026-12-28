// @ts-check
const { describe, it, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { createCandleCache } = require('../../../src/storage/candle-cache');

const FAST = { maxRetries: 2, retryIntervalMs: 1, backgroundInitialMs: 5, backgroundMaxMs: 20 };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const waitFor = async (cond, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(5);
};

const granularityOf = (url) => Number(new URL(String(url)).searchParams.get('granularity'));

/** Coinbase-shaped OK response with one completed candle. */
const okResponse = (url) => {
  const interval = granularityOf(url);
  const timestamp = (Math.floor(Date.now() / 1000 / interval) - 2) * interval;
  return {
    ok: true,
    json: async () => [[timestamp, 98, 104, 100, 101, 7]],
  };
};

describe('candle seed retry', () => {
  // The cache's timers are unref'd; a ref'd handle keeps the test runner's loop alive while they run.
  let keepAlive;
  beforeEach(() => { keepAlive = setInterval(() => {}, 1000); });
  afterEach(() => { clearInterval(keepAlive); mock.restoreAll(); });

  it('keeps retrying in the background after the boot attempts are exhausted', async () => {
    let failing = true;
    mock.method(global, 'fetch', async (url) => {
      if (failing) return { ok: false, status: 503, json: async () => null };
      return okResponse(url);
    });
    const cache = createCandleCache(FAST);
    try {
      await cache.seedAll();
      assert.equal(cache.getCandles('coinbase', '1h').length, 0, 'boot attempts all failed');
      failing = false;
      await waitFor(() => cache.getCandles('coinbase', '1h').length > 0);
      assert.ok(cache.getCandles('coinbase', '1h').length > 0, 'background retry seeded the buffer');
    } finally {
      cache.stop();
    }
  });

  it('retries only the timeframes that came back empty', async () => {
    const calls = {};
    let failOneHour = true;
    mock.method(global, 'fetch', async (url) => {
      const tf = granularityOf(url);
      calls[tf] = (calls[tf] || 0) + 1;
      if (tf === 3600 && failOneHour) return { ok: false, status: 503, json: async () => null };
      return okResponse(url);
    });
    const cache = createCandleCache(FAST);
    try {
      await cache.seedAll();
      assert.equal(cache.getCandles('coinbase', '1h').length, 0);
      assert.ok(cache.getCandles('coinbase', '1m').length > 0);
      failOneHour = false;
      await waitFor(() => cache.getCandles('coinbase', '1h').length > 0);
      assert.ok(cache.getCandles('coinbase', '1h').length > 0, 'failed timeframe was retried');
      assert.equal(calls[60], 1, 'successful timeframe was not re-fetched');
      assert.equal(calls[86400], 2);
    } finally {
      cache.stop();
    }
  });

  // Daily history (365 candles) is two Coinbase pages: the newest starts 300 days back and the
  // older one starts 365 days back. A threshold 332.5 days back tells them apart.
  const DAILY = 86400;
  const DAY_MS = 86_400_000;
  const SPLIT_DAYS = 332.5;
  const startMsOf = (url) => Date.parse(new URL(String(url)).searchParams.get('start'));

  for (const [label, failSide] of [['newest', 'newer'], ['older', 'older']]) {
    it(`does not seed daily history when the ${label} daily page fails, and retries only the daily pages`, async () => {
      let failing = false;
      const calls = {};
      mock.method(global, 'fetch', async (url) => {
        const tf = granularityOf(url);
        calls[tf] = (calls[tf] || 0) + 1;
        if (tf === DAILY && failing) {
          const split = Date.now() - SPLIT_DAYS * DAY_MS;
          const isNewer = startMsOf(url) > split;
          if (isNewer === (failSide === 'newer')) return { ok: false, status: 503, json: async () => null };
        }
        return okResponse(url);
      });
      const cache = createCandleCache(FAST);
      try {
        failing = true;
        await cache.seedAll();
        assert.equal(cache.isSeeded('coinbase'), false, 'a failed daily page keeps the cache unseeded');
        assert.equal(cache.getCandles('coinbase', '1d').length, 0, 'no partial daily candles served');
        assert.equal(cache.getCandles('coinbase', '1w').length, 0, 'no weekly candles derived from partial daily');
        assert.ok(cache.getCandles('coinbase', '1m').length > 0, 'other timeframes still seeded');

        const before = { ...calls };
        failing = false;
        await waitFor(() => cache.isSeeded('coinbase'));
        assert.equal(cache.isSeeded('coinbase'), true, 'retry loads the missing daily page');
        assert.ok(cache.getCandles('coinbase', '1d').length > 0, 'daily candles served after retry');
        assert.equal(calls[DAILY] - before[DAILY], 2, 'retry re-requests the two daily pages');
        for (const tf of [60, 300, 900, 3600]) {
          assert.equal(calls[tf], before[tf], `timeframe ${tf} not re-fetched`);
        }
      } finally {
        cache.stop();
      }
    });
  }

  it('stop() cancels pending background retries', async () => {
    let calls = 0;
    mock.method(global, 'fetch', async () => {
      calls++;
      return { ok: false, status: 503, json: async () => null };
    });
    const cache = createCandleCache(FAST);
    await cache.seedAll();
    cache.stop();
    const before = calls;
    await sleep(60);
    assert.equal(calls, before, 'no fetches after stop()');
  });

  it('invalidate() cancels old retries and does not leave timers holding the process', async () => {
    mock.method(global, 'fetch', async () => ({ ok: false, status: 503, json: async () => null }));
    const cache = createCandleCache(FAST);
    await cache.seedAll();
    await cache.invalidate({ reseed: false });
    let calls = 0;
    mock.method(global, 'fetch', async () => { calls++; return { ok: false, status: 503, json: async () => null }; });
    await sleep(60);
    assert.equal(calls, 0, 'retries from before invalidate are dropped');
    cache.stop();
  });

  it('fetches all 6 timeframe/page requests with bounded concurrency 3 and preserves seeded1mAsOf and derived timeframes', async () => {
    // Pin Date.now() mid-minute so pre-seed (fetched1mAt - 5) and post-seed (fetched1mAt + 100)
    // trades stay inside the same 1m bucket and strictly on either side of seeded1mAsOf.
    const fixedNow = Date.UTC(2026, 8, 9, 12, 0, 30);
    mock.method(Date, 'now', () => fixedNow);
    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;
    let fetched1mAt = 0;
    mock.method(global, 'fetch', async (url) => {
      calls++;
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await sleep(25);
      inFlight--;
      if (granularityOf(url) === 60) fetched1mAt = Date.now();
      return okResponse(url);
    });
    const cache = createCandleCache(FAST);
    try {
      await cache.seedAll();
      assert.equal(calls, 6, 'all 5 timeframes (with 2 daily pages) fetched');
      assert.equal(maxInFlight, 3, 'bounded concurrency of 3 (fails if serial or unbounded)');
      assert.equal(cache.isSeeded('coinbase'), true);
      for (const tf of ['1m', '5m', '15m', '1h', '1d']) {
        assert.ok(cache.getCandles('coinbase', tf).length > 0, `timeframe ${tf} seeded`);
      }
      for (const tf of ['3m', '10m', '30m', '2h', '4h', '1w']) {
        assert.ok(
          cache.getCandles('coinbase', tf).length > 0 || cache.getCurrentCandle('coinbase', tf) !== null,
          `timeframe ${tf} derived`,
        );
      }
      // Verify seeded1mAsOf suppresses volume for trades older than the 1m fetch
      assert.equal(fetched1mAt, fixedNow);
      cache.processTrade('coinbase', 100, fetched1mAt - 5, 50);
      assert.equal(cache.getCurrentCandle('coinbase', '1m')?.volume ?? 0, 0, 'pre-seed trade volume suppressed');
      cache.processTrade('coinbase', 101, fetched1mAt + 100, 12);
      assert.equal(cache.getCurrentCandle('coinbase', '1m')?.volume, 12, 'post-seed trade volume booked');
    } finally {
      cache.stop();
    }
  });
});
