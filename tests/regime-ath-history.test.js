// @ts-check
// Issue #3162: the ATH comes from the full daily history. A short page does not
// end it, and a failed page is retried instead of kept for a day.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { createIsolatedDataDir } = require('./test-data-dir');
const isolated = createIsolatedDataDir('cm-ath-history');
const { createRegimeEngine } = require('../src/regime/regime-engine');
const { saveFundRegimeState, loadFundRegimeState, createInitialRegimePositionState, createInitialRegimeState } = require('../src/regime/regime-state-store');
const { omitBodyHistory } = require('../src/regime/celestial-hierarchy');
const dryRunState = require('../src/engine/dry-run-state');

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
      if (call === 1) throw new Error('503');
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

const HOUR_MS = 60 * 60 * 1000;
const staleAt = () => Date.now() - 25 * HOUR_MS;

/** An engine holding a complete ATH read `ageMs` ago, recording each requested window. */
const makeKnown = (getPage, { ath = 126000, ageMs = 25 * HOUR_MS } = {}) => {
  /** @type {Array<{start: number, end: number}>} */
  const windows = [];
  const made = make((start, end, call) => {
    windows.push({ start, end });
    return getPage(start, end, call);
  });
  const athLastUpdate = Date.now() - ageMs;
  Object.assign(made.market, { ath, athLastUpdate });
  return { ...made, windows, athLastUpdate };
};

describe('updateATH incremental refresh (#3629)', () => {
  it('reads one short window and keeps the known ATH when prices are lower', async () => {
    const all = history(1500, 436);
    const { update, market, calls, windows, athLastUpdate } = makeKnown((start, end) => inRange(all, start, end));
    await update();
    assert.equal(calls(), 1);
    assert.equal(windows[0].start, (Math.floor(athLastUpdate / 1000 / DAY) - 2) * DAY);
    assert.equal(market.ath, 126000);
    assert.ok(market.athLastUpdate > athLastUpdate);
  });

  it('raises the ATH on a new high', async () => {
    const all = history(1500, 0);
    const { update, market } = makeKnown((start, end) => inRange(all, start, end), { ath: 100000 });
    await update();
    assert.equal(market.ath, 126000);
    assert.ok(Math.abs(market.athDistance - (50000 - 126000) / 126000) < 1e-12);
  });

  it('covers a gap longer than one page', async () => {
    const all = history(1500, 650);
    const { update, market, calls, windows, athLastUpdate } = makeKnown(
      (start, end) => inRange(all, start, end), { ath: 100000, ageMs: 700 * DAY * 1000 });
    await update();
    assert.equal(calls(), 3);
    assert.ok(windows.at(-1).start * 1000 <= athLastUpdate - 2 * DAY * 1000);
    assert.equal(market.ath, 126000);
    assert.ok(market.athLastUpdate > athLastUpdate);
  });

  it('completes for an exchange that returns the same candles for every range', async () => {
    const year = history(365, 200);
    const { update, market, calls, athLastUpdate } = makeKnown(() => year, { ath: 100000, ageMs: 700 * DAY * 1000 });
    await update();
    assert.equal(calls(), 2);
    assert.equal(market.ath, 126000);
    assert.ok(market.athLastUpdate > athLastUpdate);
  });

  /** @type {Array<[string, () => Array<{timestamp: number, high: number}>]>} */
  const failingPages = [
    ['an error', () => { throw new Error('503'); }],
    ['no candles', () => []],
    ['no usable candle', () => [{ timestamp: TODAY * 1000, high: NaN }]],
  ];
  for (const [name, failingPage] of failingPages) {
    it(`leaves both values alone when an older page returns ${name}`, async () => {
      const all = history(1500, 10);
      const { update, market, athLastUpdate } = makeKnown(
        (start, end, call) => (call === 2 ? failingPage() : inRange(all, start, end)),
        { ath: 100000, ageMs: 400 * DAY * 1000 });
      await update();
      assert.equal(market.ath, 100000);
      assert.equal(market.athLastUpdate, athLastUpdate);
      await update();
      assert.equal(market.ath, 126000, 'retried on the next update');
      assert.ok(market.athLastUpdate > athLastUpdate);
    });
  }

  it('does not report success when the page limit stops short of the gap', async () => {
    const all = history(6300, 436);
    const { update, market, calls, athLastUpdate } = makeKnown(
      (start, end) => inRange(all, start, end), { ath: 100000, ageMs: 6100 * DAY * 1000 });
    await update();
    assert.equal(calls(), 20);
    assert.equal(market.ath, 100000);
    assert.equal(market.athLastUpdate, athLastUpdate);
  });

  it('brings athDistance up to date once a price is known, without reading candles', async () => {
    const { update, market, calls } = makeKnown(() => [], { ageMs: HOUR_MS });
    market.lastPrice = 63000;
    await update();
    assert.equal(calls(), 0);
    assert.equal(market.athDistance, -0.5);
  });
});

describe('athCache persistence (#3629)', () => {
  for (const dryRun of [false, true]) {
    describe(dryRun ? 'dry-run state' : 'live state', () => {
      const newPair = () => `__test3629_${++seq}__`;
      const open = (pair) => {
        const eng = createRegimeEngine('cryptocom', pair, { dryRun, productId: 'BTC-USD' }, {});
        engines.push(eng);
        return eng;
      };
      const load = (eng) => (dryRun ? eng._test.loadDryRunState() : eng._test.loadLiveState());
      const readSaved = (pair) => (dryRun
        ? dryRunState.loadState('cryptocom', pair).position
        : loadFundRegimeState('cryptocom', pair).position);
      const writeSaved = (pair, athCache) => {
        const position = { ...createInitialRegimePositionState(), athCache };
        if (athCache === undefined) delete position.athCache;
        if (dryRun) {
          const executor = { pendingOrders: [], filledOrders: [], simulatedTotalBought: 0, simulatedTotalSold: 0, orderIdCounter: 0 };
          dryRunState.forceSave('cryptocom', { isDryRun: true, executor, position }, pair);
        } else {
          saveFundRegimeState('cryptocom', pair, { position, regime: createInitialRegimeState() });
        }
      };

      it('saves a complete ATH and restores it on the next engine', async () => {
        const pair = newPair();
        const first = open(pair);
        const athLastUpdate = Date.now() - HOUR_MS;
        Object.assign(first._getMarketState(), { ath: 126000, athLastUpdate });
        first.flushForBackup();
        assert.deepEqual(readSaved(pair).athCache, { ath: 126000, athLastUpdate, productId: 'BTC-USD' });

        const next = open(pair);
        let calls = 0;
        next._test.setAdapter({ getCandles: async () => { calls++; return []; } });
        assert.equal(load(next), true);
        const market = next._getMarketState();
        assert.equal(market.ath, 126000);
        assert.equal(market.athLastUpdate, athLastUpdate);
        market.lastPrice = 63000;
        await next._test.updateATH();
        assert.equal(calls, 0);
        assert.equal(market.athDistance, -0.5);
        assert.equal('athCache' in omitBodyHistory(next._getPositionState()), false, 'not published in status');
      });

      it('reads only the gap when the restored ATH is over a day old', async () => {
        const pair = newPair();
        writeSaved(pair, { ath: 126000, athLastUpdate: staleAt(), productId: 'BTC-USD' });
        const eng = open(pair);
        let calls = 0;
        eng._test.setAdapter({ getCandles: async (_p, start, end) => { calls++; return inRange(history(1500, 436), start, end); } });
        load(eng);
        await eng._test.updateATH();
        assert.equal(calls, 1);
        assert.equal(eng._getMarketState().ath, 126000);
      });

      it('never saves an incomplete scan as complete', () => {
        const pair = newPair();
        const eng = open(pair);
        Object.assign(eng._getMarketState(), { ath: 60000, athLastUpdate: 0 });
        eng.flushForBackup();
        assert.equal(readSaved(pair).athCache, null);
      });

      it('ignores a cache for another product or with unusable values', () => {
        const good = { ath: 126000, athLastUpdate: staleAt(), productId: 'BTC-USD' };
        for (const bad of [
          { productId: 'BTC-USDC' }, { ath: 0 }, { ath: -1 }, { ath: '126000' },
          { athLastUpdate: 0 }, { athLastUpdate: null }, { athLastUpdate: Date.now() + DAY * 1000 },
        ]) {
          const pair = newPair();
          writeSaved(pair, { ...good, ...bad });
          const eng = open(pair);
          load(eng);
          assert.equal(eng._getMarketState().ath, 0, JSON.stringify(bad));
          assert.equal(eng._getMarketState().athLastUpdate, 0, JSON.stringify(bad));
        }
      });

      it('loads a state file written without athCache', () => {
        const pair = newPair();
        writeSaved(pair, undefined);
        const eng = open(pair);
        assert.equal(load(eng), true);
        assert.equal(eng._getMarketState().athLastUpdate, 0);
        assert.equal(eng._getPositionState().athCache, null);
      });
    });
  }
});
