// @ts-check
// Issue #3162: the ATH comes from the full daily history. A short page does not
// end it, and a failed page is retried instead of kept for a day.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { createIsolatedDataDir } = require('./test-data-dir');
const isolated = createIsolatedDataDir('cm-ath-history');
const { createRegimeEngine } = require('../src/regime/regime-engine');

const DAY = 86400;
const TODAY = Math.floor(Date.now() / 1000 / DAY) * DAY;
/** Daily candles, oldest first: high 60000, except 126000 `athDaysBack` days ago. */
const history = (days, athDaysBack) => Array.from({ length: days }, (_, i) => {
  const daysBack = days - 1 - i;
  return { timestamp: (TODAY - daysBack * DAY) * 1000, open: 50000, high: daysBack === athDaysBack ? 126000 : 60000, low: 49000, close: 50000, volume: 1 };
});
const inRange = (candles, start, end) => candles.filter((c) => c.timestamp >= start * 1000 && c.timestamp <= end * 1000);

const engines = [];
let seq = 0;
after(() => {
  for (const eng of engines) eng._test.clearTimers();
  isolated.cleanup();
});

/** @param {(start: number, end: number, call: number) => Array<{timestamp: number, high: number}>} getPage */
const make = (getPage) => {
  const eng = createRegimeEngine('cryptocom', `__test3162_${++seq}__`, { dryRun: true, productId: 'BTC-USD' }, {});
  engines.push(eng);
  let calls = 0;
  eng._test.setAdapter({ getCandles: async (_product, start, end) => getPage(start, end, ++calls) });
  const market = eng._getMarketState();
  market.lastPrice = 50000;
  return { update: eng._test.updateATH, market, calls: () => calls };
};

describe('updateATH (#3162)', () => {
  it('reads past a 300-candle page cap to an older high', async () => {
    const all = history(1500, 436);
    const { update, market, calls } = make((start, end) => inRange(all, start, end).slice(-300));
    await update();
    assert.equal(market.ath, 126000);
    assert.ok(market.athLastUpdate > 0);
    const fetched = calls();
    assert.ok(fetched <= 7, `${fetched} pages`);
    await update();
    assert.equal(calls(), fetched, 'a complete ATH is kept for the day');
  });

  it('keeps the higher value but stays incomplete when a page fails, then completes on the next update', async () => {
    const all = history(1500, 436);
    let failPage = 2;
    const { update, market } = make((start, end, call) => {
      if (call === failPage) throw new Error('503');
      return inRange(all, start, end);
    });
    await update();
    assert.equal(market.ath, 60000);
    assert.equal(market.athLastUpdate, 0);
    await update();
    assert.equal(market.ath, 126000);
    assert.ok(market.athLastUpdate > 0);
  });

  it('a failed daily refresh keeps the earlier complete ATH and retries', async () => {
    const { update, market, calls } = make((start, end, call) => {
      if (call === 2) throw new Error('503');
      return inRange(history(1500, 436), start, end);
    });
    const yesterday = Date.now() - 25 * 60 * 60 * 1000;
    Object.assign(market, { ath: 126000, athLastUpdate: yesterday });
    await update();
    assert.equal(market.ath, 126000);
    assert.equal(market.athLastUpdate, yesterday);
    const failedAt = calls();
    await update();
    assert.ok(calls() > failedAt);
    assert.ok(market.athLastUpdate > yesterday);
  });

  it('completes for a young listing and for an exchange that returns the same candles for every range', async () => {
    const young = history(12, 5);
    const listing = make((start, end) => inRange(young, start, end));
    await listing.update();
    assert.equal(listing.market.ath, 126000);
    assert.ok(listing.market.athLastUpdate > 0);

    const year = history(365, 200);
    const gemini = make(() => year);
    await gemini.update();
    assert.equal(gemini.market.ath, 126000);
    assert.ok(gemini.market.athLastUpdate > 0);
    assert.equal(gemini.calls(), 2);
  });

  it('stays incomplete when the exchange returns no candles at all', async () => {
    const { update, market } = make(() => []);
    await update();
    assert.equal(market.ath, 0);
    assert.equal(market.athLastUpdate, 0);
  });

  it('paginates a 14-page scan in 4 bounded waves (2 + 4 + 4 + 4)', async () => {
    const all = history(13 * 300 - 10, 2500);
    let inFlight = 0;
    let maxInFlight = 0;
    /** @type {number[]} */
    const waveSizes = [];
    let currentWaveCount = 0;
    let waveSettled = false;

    const eng = createRegimeEngine('cryptocom', `__test3162_${++seq}__`, { dryRun: true, productId: 'BTC-USD' }, {});
    engines.push(eng);
    let calls = 0;
    eng._test.setAdapter({
      getCandles: async (_product, start, end) => {
        calls++;
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        if (waveSettled) {
          currentWaveCount = 0;
          waveSettled = false;
        }
        currentWaveCount++;
        await new Promise((r) => setTimeout(r, 20));
        inFlight--;
        if (inFlight === 0) {
          waveSizes.push(currentWaveCount);
          waveSettled = true;
        }
        return inRange(all, start, end);
      },
    });
    const market = eng._getMarketState();
    market.lastPrice = 50000;

    await eng._test.updateATH();
    assert.equal(market.ath, 126000);
    assert.ok(market.athLastUpdate > 0);
    assert.equal(calls, 14);
    assert.equal(maxInFlight, 4, 'bounded wave concurrency of 4 (fails if serial)');
    assert.deepEqual(waveSizes, [2, 4, 4, 4]);
  });

  it('stops further waves and stays incomplete when a page inside a 4-page wave throws', async () => {
    const all = history(2500, 1800);
    const { update, market, calls } = make((start, end, call) => {
      if (call === 4) throw new Error('503');
      return inRange(all, start, end);
    });
    await update();
    assert.equal(calls(), 6, '2-page probe + 4-page wave, no third wave dispatched');
    assert.equal(market.ath, 60000);
    assert.equal(market.athLastUpdate, 0);
  });

  it('ignores speculative errors on older pages after an earlier page in the same wave ends history', async () => {
    const all = history(650, 400); // spans 3 pages (0, 1, 2); page 3 is empty
    const { update, market, calls } = make((start, end, call) => {
      if (call === 5) throw new Error('timestamp before listing');
      return inRange(all, start, end);
    });
    await update();
    assert.equal(calls(), 6);
    assert.equal(market.ath, 126000);
    assert.ok(market.athLastUpdate > 0);
  });
});
