// @ts-check
const { describe, it, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const { createCandleCache } = require('../../../src/storage/candle-cache');

const FAST = { maxRetries: 2, retryIntervalMs: 1, backgroundInitialMs: 5, backgroundMaxMs: 20 };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const waitFor = async (cond, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(5);
};

/** Coinbase-shaped response: one contiguous candle per interval across the requested window. */
const windowResponse = (url) => {
  const params = new URL(String(url)).searchParams;
  const interval = Number(params.get('granularity'));
  const startSec = Math.ceil(Date.parse(String(params.get('start'))) / 1000 / interval) * interval;
  const endSec = Math.floor(Date.parse(String(params.get('end'))) / 1000 / interval) * interval;
  const rows = [];
  for (let t = endSec; t >= startSec; t -= interval) rows.push([t, 98, 104, 100, 101, 1]);
  return { ok: true, json: async () => rows };
};

describe('candle feed gap reseed (issue #2922)', () => {
  afterEach(() => mock.restoreAll());

  it('reseeds after a gap: unseeded until the seed lands, then contiguous', async () => {
    /** @type {PromiseWithResolvers<void>} */
    const { promise: gate, resolve: release } = Promise.withResolvers();
    let fetches = 0;
    mock.method(global, 'fetch', async (url) => {
      fetches++;
      await gate;
      return windowResponse(url);
    });
    const cache = createCandleCache(FAST);
    try {
      const now = Date.now();
      cache.processTick('coinbase', 100, now - 10 * 60_000, 5000);
      assert.equal(fetches, 0, 'first tick never reseeds');
      cache.processTick('coinbase', 90, now, 5100);
      assert.equal(cache.isSeeded('coinbase'), false, 'unseeded while the reseed is pending');
      release();
      await waitFor(() => cache.isSeeded('coinbase'));
      assert.equal(cache.isSeeded('coinbase'), true);
      const candles = cache.getCandles('coinbase', '1m');
      assert.ok(candles.length > 10);
      for (let i = 1; i < candles.length; i++) {
        assert.equal(candles[i].timestamp - candles[i - 1].timestamp, 60_000, 'no hole in the 1m series');
      }
    } finally {
      cache.stop();
    }
  });

  it('does not book the outage 24h-volume delta into the first post-gap candle', async () => {
    mock.method(global, 'fetch', async (url) => windowResponse(url));
    const cache = createCandleCache(FAST);
    try {
      const now = Date.now();
      cache.processTick('coinbase', 100, now - 10 * 60_000, 5000);
      cache.processTick('coinbase', 100, now, 9000); // +4000 accumulated during the outage
      await waitFor(() => cache.isSeeded('coinbase'));
      cache.processTick('coinbase', 100, now + 1000, 9005);
      const current = cache.getCurrentCandle('coinbase', '1m');
      assert.ok(current);
      assert.ok(current.volume < 100, `outage volume leaked into the candle (${current.volume})`);
    } finally {
      cache.stop();
    }
  });

  it('does not reseed for a gap under the threshold', async () => {
    let fetches = 0;
    mock.method(global, 'fetch', async (url) => { fetches++; return windowResponse(url); });
    const cache = createCandleCache(FAST);
    try {
      const now = Date.now();
      cache.processTick('coinbase', 100, now - 90_000, 5000);
      cache.processTick('coinbase', 101, now, 5010);
      cache.processTrade('coinbase', 102, now + 60_000, 1);
      await sleep(20);
      assert.equal(fetches, 0);
    } finally {
      cache.stop();
    }
  });

  it('reseeds once per gap and never starts a second reseed while one is in flight', async () => {
    let fetches = 0;
    /** @type {PromiseWithResolvers<void>} */
    const { promise: gate, resolve: release } = Promise.withResolvers();
    mock.method(global, 'fetch', async (url) => { fetches++; await gate; return windowResponse(url); });
    const cache = createCandleCache(FAST);
    try {
      const now = Date.now();
      cache.processTick('coinbase', 100, now - 20 * 60_000, 0);
      cache.processTick('coinbase', 100, now - 10 * 60_000, 0); // gap 1 starts the reseed
      const afterFirst = fetches;
      cache.processTick('coinbase', 100, now, 0); // gap 2 while gap 1's reseed is still pending
      cache.processTick('coinbase', 100, now + 1000, 0);
      await sleep(10);
      assert.equal(fetches, afterFirst, 'no second reseed while one is in flight');
      release();
      await waitFor(() => cache.isSeeded('coinbase'));
      const afterSeed = fetches;
      cache.processTick('coinbase', 100, now + 2000, 0);
      await sleep(10);
      assert.equal(fetches, afterSeed, 'ticks after the seed lands do not reseed again');
    } finally {
      cache.stop();
    }
  });

  it('leaves feeds that are not REST-seeded alone', async () => {
    let fetches = 0;
    mock.method(global, 'fetch', async (url) => { fetches++; return windowResponse(url); });
    const cache = createCandleCache(FAST);
    try {
      const now = Date.now();
      cache.processTick('gemini', 100, now - 3_600_000, 0);
      cache.processTick('gemini', 101, now, 0);
      await sleep(10);
      assert.equal(fetches, 0);
    } finally {
      cache.stop();
    }
  });
});
