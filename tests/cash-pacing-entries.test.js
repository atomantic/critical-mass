// @ts-check
// Cash Pacing on real buy orders: reactive size and waits, and the share of
// remaining cash a ladder may use. Drives the real engine entry, preview and
// rebuild paths and the real aggressiveness controller, with a fake macro
// regime (mode, multiplier, daily closes), wallet and order executor. No
// engine start, network or exchange orders.
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { createIsolatedDataDir } = require('./test-data-dir');
const isolated = createIsolatedDataDir('cm-cash-pacing-entries');
const configUtils = require('../src/config/config-utils');
const oldUpdate = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();
const { createRegimeEngine } = require('../src/regime/regime-engine');
const { DEFAULT_AGGRESSIVENESS_PRESETS } = require('../src/config/regime-preset-contract');

const engines = [];
after(() => {
  for (const eng of engines) eng._test.clearTimers();
  configUtils.updateRegimeConfig = oldUpdate;
  isolated.cleanup();
});

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Completed daily closes ending yesterday. */
const series = (/** @type {number[]} */ closes) => {
  const last = Math.floor(Date.now() / DAY) * DAY - DAY;
  return closes.map((close, i) => ({ timestamp: last - (closes.length - 1 - i) * DAY, close }));
};
const range = (/** @type {number} */ n, /** @type {(i: number) => number} */ f) => Array.from({ length: n }, (_, i) => f(i));
// Same shapes as the controller tests: 3 votes (up), price 28% under SMA200
// (down), and 2 of 3 votes (neither).
const TRENDS = {
  up: series(range(240, i => 100 + i)),
  down: series(range(240, i => 1000 - 2 * i)),
  mixed: series([...range(235, i => 100 + i), ...range(5, () => 230)]),
};

let seq = 0;
/**
 * @param {{level?: 'conservative'|'moderate'|'aggressive'|'maximum', pacing?: boolean, trend?: keyof typeof TRENDS,
 *   mode?: string, sizeMult?: number, wallet?: number, config?: Record<string, any>, position?: Record<string, any>,
 *   pair?: string, refresh?: 'ok'|'failed'|'none'}} [options] - `pair` reuses another engine's saved state, as a
 *   restart does. `refresh`: the first controller refresh reads the wallet ('ok'), fails to ('failed'), or has
 *   not run yet ('none', just after a start).
 */
const setup = async ({
  level = 'moderate', pacing = false, trend = 'mixed', mode = 'RANGING', sizeMult = 1,
  wallet = 100_000, config = {}, position = {}, pair = `__pacing_${seq++}__`, refresh = 'ok',
} = {}) => {
  const eng = createRegimeEngine('coinbase', pair, { dryRun: false, productId: 'BTC-USDC' }, {});
  engines.push(eng);
  Object.assign(eng._getConfig(), {
    ...DEFAULT_AGGRESSIVENESS_PRESETS[level], aggressiveness: level,
    entryMode: 'reactive', ladderAutoSwitch: false,
    macroEnabled: true, longTermBiasEnabled: true, cashPacingEnabled: pacing,
    maxUsdcDeployed: 1000, depositedCapital: 1000, baseSizeUsdc: 200, minOrderSizeUsdc: 25,
    maxAssetExposure: 0, maxCycleBuys: 100, maxOpenOrders: 50, cycleResetHours: 0,
    ladderSizeMode: 'fibonacci', ladderMaxAthDropPct: 80,
    ...config,
  });
  // An engine created from this config would start on its level.
  eng._test.aggressivenessConfigUpdated();
  const pos = eng._getPositionState();
  Object.assign(pos, { totalCostBasis: 0, celestialBodies: [], ...position });
  Object.assign(eng._getMarketState(), {
    lastPrice: 100, bid: 99.99, ask: 100.01, atr1m: 0.5, volBaseline: 0.01, realizedVol: 0.01,
    ath: 120, athLastUpdate: Date.now(),
  });
  Object.assign(eng._test.getHealth(), { mode: 'ACTIVE', reason: null });
  const state = {
    wallet, reads: 0, failReads: false, mode, sizeMult, candles: TRENDS[trend],
    /** @type {{total?: number, hold?: number}} */ walletExtra: {},
    /** Report placed orders as resting holds (they are never counted as pending entries). */
    trackHolds: false,
    /** @type {() => void} Runs when the ladder is cancelled, before the cancel returns */
    onCancel: () => {},
  };
  eng._test.setMacroRegime({
    getState: () => ({}),
    restoreState: () => {},
    getMode: () => state.mode,
    getMultipliers: () => ({ sizeMult: state.sizeMult, tpMult: 1, offsetMult: 1 }),
    getDailyCandles: () => state.candles,
  });
  eng._test.setAdapter({
    getAccountBalance: async () => {
      state.reads++;
      if (state.failReads) throw new Error('wallet read failed');
      return { available: state.wallet, ...state.walletExtra };
    },
  });
  /** @type {number[]} */
  const bids = [];
  /** @type {any[][]} */
  const ladders = [];
  let cancels = 0;
  eng._test.setOrderExecutor({
    getPendingCounts: () => ({ total: 0, entries: 0, ladderEntries: 0, bodies: 0 }),
    getPendingEntries: () => new Map(state.trackHolds ? bids.map((sizeUsdc, i) => [`bid-${i + 1}`, { sizeUsdc }]) : []),
    getPendingLadderOrders: () => (state.trackHolds ? ladders.flat() : []),
    placeEntryBid: async (sizeUsdc, _bid, _ask, _retry, _offset, _staleMs, options) => {
      bids.push(sizeUsdc);
      const accepted = { orderId: `bid-${bids.length}`, price: 99.9, assetQty: sizeUsdc / 99.9 };
      options?.onAccepted?.(accepted);
      return { success: true, ...accepted };
    },
    placeLadderOrders: async (levels, options) => {
      ladders.push(levels);
      const orders = levels.map((level, i) => ({ ...level, orderId: `rung-${ladders.length}-${i}`, ladderIndex: level.index, placedAt: Date.now() }));
      for (const rung of orders) options?.onAccepted?.(rung);
      return { orders, failedCount: 0 };
    },
    cancelAllLadderOrders: async () => {
      cancels++;
      state.onCancel();
      return { cancelled: pos.pendingLadderOrders.length, remainingTracked: 0 };
    },
  });
  eng._test.setRunning(true);
  eng.getFillLedger().startNewCycle();
  state.failReads = refresh === 'failed';
  if (refresh !== 'none') await eng._test.refreshAggressiveness(true);
  state.failReads = false;
  state.reads = 0;

  /** One reactive evaluation, `sinceLastMs` after the last entry, with a fresh anchor. */
  const enter = async (sinceLastMs = 10 * DAY) => {
    Object.assign(pos, { lastEntryTime: Date.now() - sinceLastMs, anchorPrice: 0 });
    const before = bids.length;
    await eng._test.evaluateEntryTrigger();
    return bids.length > before ? bids[bids.length - 1] : null;
  };
  /** True when a bid goes out `sinceLastMs` after the last entry: volatility trigger, or the timer alone with atr 0. */
  const firesAfter = async (/** @type {number} */ sinceLastMs, { timerOnly = false } = {}) => {
    // The fake wallet never pays for a placed bid: re-read it, as the macro
    // refresh would, so the used fraction stays where the test set it.
    await eng._test.refreshAggressiveness(true);
    eng._getMarketState().atr1m = timerOnly ? 0 : 0.5;
    return (await enter(sinceLastMs)) !== null;
  };
  const clearLadder = () => Object.assign(pos, { ladderActive: false, pendingLadderOrders: [] });
  return { eng, pos, state, bids, ladders, enter, firesAfter, clearLadder, cancels: () => cancels };
};

// The pacing-off ladder for $1,000 at a $50 base size, recorded before Cash Pacing.
const EXPECTED_LADDER = [[99.60000000000001, 50], [65.79, 50], [51.79, 100], [41.04, 150], [31.98, 250], [24, 400]];

const sum = (/** @type {{sizeUsdc: number}[]} */ levels) => Math.round(levels.reduce((s, l) => s + l.sizeUsdc, 0) * 100) / 100;
const view = (/** @type {any[]} */ levels) => levels.map(({ price, sizeUsdc }) => [price, sizeUsdc]);
/** The refusal when Cash Pacing leaves a Moderate ladder less than the $200 base size. */
const tooSmall = (/** @type {string} */ share, /** @type {string} */ left) => `Cash Pacing allows $${share} of the $${left} left at Moderate, below the $200 base size. Raise the level or turn off Cash Pacing to build a ladder.`;
/** A resting one-rung ladder holding $300. */
const restingLadder = (/** @type {{pos: any}} */ fund) => Object.assign(fund.pos, {
  ladderActive: true, ladderPlacedAt: Date.now(), ladderLowerBound: 90,
  pendingLadderOrders: [{ orderId: 'resting', price: 90, sizeUsdc: 300, assetQty: 300 / 90, ladderIndex: 0 }],
});
/** The used-cash fraction the controller reports. */
const usedOf = (/** @type {{eng: any}} */ fund) => fund.eng.getStatus().aggressiveness.used;

describe('with Cash Pacing off nothing changes', () => {
  // Values recorded from the code before Cash Pacing. `off()` is a
  // Conservative fund in a downtrend with 90% of its cash used, which would
  // pace its single order, both waits and the small ladder if the switch were
  // on. The size and ladder checks use a full wallet so the cap and the
  // one-third limit do not cut them first.
  const off = (/** @type {Parameters<typeof setup>[0]} */ options = {}) => setup({
    level: 'conservative', trend: 'down', wallet: 101, ...options, pacing: false,
  });

  it('with pacing off, reactive size, both intervals and ladder rungs match the previous behaviour', async () => {
    const reactive = await off();
    assert.equal(await reactive.enter(), 100);
    const sizes = await setup({ level: 'conservative', trend: 'down', wallet: 100_000 });
    assert.equal(await sizes.enter(), 200);
    sizes.state.mode = 'ACCUMULATION';
    sizes.state.sizeMult = 1.3;
    assert.equal(await sizes.enter(), 260);
    sizes.state.sizeMult = 0.001;
    assert.equal(await sizes.enter(), 25);
    sizes.state.sizeMult = 0.00001;
    assert.equal(await sizes.enter(), null);

    // Conservative waits: 3 minutes between buys, 2 hours on the timer alone.
    const waits = await off();
    assert.equal(await waits.firesAfter(180_000 - 1000), false);
    assert.equal(await waits.firesAfter(180_000 + 1000), true);
    assert.equal(await waits.firesAfter(2 * HOUR - 1000, { timerOnly: true }), false);
    assert.equal(await waits.firesAfter(2 * HOUR + 1000, { timerOnly: true }), true);

    const ladder = await off({ wallet: 100_000, config: { entryMode: 'ladder', baseSizeUsdc: 50 } });
    const preview = await ladder.eng.previewLadder();
    assert.equal(preview.success, true);
    const expected = EXPECTED_LADDER;
    assert.deepEqual(view(preview.preview.levels), expected);
    await ladder.eng._test.evaluateLadderEntry();
    assert.deepEqual(view(ladder.ladders[0]), expected);
    ladder.clearLadder();
    assert.equal((await ladder.eng.rebuildLadder()).success, true);
    assert.deepEqual(view(ladder.ladders[1]), expected);

    // Below the base size: the same refusal, and no single order instead.
    const small = await off({ wallet: 151, config: { entryMode: 'ladder' } });
    assert.equal((await small.eng.previewLadder()).message, 'Exchange USDC balance ($151.00) below min order ($200) after fee headroom. Budget shows $1000.00 remaining but exchange only has $151.00 USDC.');
    await small.eng._test.evaluateLadderEntry();
    await small.eng._test.evaluateEntryTrigger();
    assert.deepEqual([small.ladders.length, small.bids.length], [0, 0]);
  });
});


describe('reactive entries while pacing', () => {
  it('multiplies reactive size by the level curve', async () => {
    // $500 spendable of a $1,000 cap: 50% used. Moderate pays r = 0.5.
    const paced = await setup({ level: 'moderate', pacing: true, wallet: 505 });
    /** @type {any[]} */
    const placed = [];
    const { tradeEvents } = require('../src/trade-events');
    const listener = (/** @type {any} */ e) => { if (e.type === 'entry_placed') placed.push(e.data); };
    tradeEvents.on('trade', listener);
    try {
      assert.equal(await paced.enter(), 100);
    } finally {
      tradeEvents.off('trade', listener);
    }
    assert.equal(placed.at(-1).paceMult, 0.5);
    assert.equal('autoSizeMult' in placed.at(-1), false);
    const off = await setup({ level: 'moderate', wallet: 505 });
    assert.equal(await off.enter(), 200);
  });

  it('floors at the minimum and stretches both intervals', async () => {
    // Conservative at 90% used: 200 × 0.1^1.5 = 6.32, so $25 every 3.95× the wait.
    const paced = await setup({ level: 'conservative', pacing: true, trend: 'down', wallet: 101 });
    assert.equal(await paced.enter(), 25);
    const stretch = 25 / (200 * Math.pow(0.1, 1.5));
    assert.ok(Math.abs(stretch - 3.95) < 0.01);
    const minWait = 180_000 * stretch;
    const maxWait = 2 * HOUR * stretch;
    assert.equal(await paced.firesAfter(minWait - 5000), false);
    assert.equal(await paced.firesAfter(minWait + 5000), true);
    assert.equal(await paced.firesAfter(maxWait - 10_000, { timerOnly: true }), false);
    assert.equal(await paced.firesAfter(maxWait + 10_000, { timerOnly: true }), true);
  });

  it('stretches only the pacing part when the unpaced size is already below the minimum', async () => {
    // $10 unpaced is raised to $25 at the normal wait today; Moderate at 50%
    // used halves it to $5, so the $25 order comes half as often.
    const paced = await setup({ level: 'moderate', pacing: true, wallet: 505, config: { baseSizeUsdc: 10 } });
    assert.equal(await paced.enter(), 25);
    assert.equal(await paced.firesAfter(2 * 120_000 - 5000), false);
    assert.equal(await paced.firesAfter(2 * 120_000 + 5000), true);
    const off = await setup({ level: 'moderate', wallet: 505, config: { baseSizeUsdc: 10 } });
    assert.equal(await off.firesAfter(120_000 + 1000), true);
  });

  it('still places a minimum order when the paced size rounds to zero', async () => {
    // $100 left of a $1,000,000 cap: 200 × 0.0001^1.5 = $0.0002.
    const paced = await setup({
      level: 'conservative', pacing: true, trend: 'down', wallet: 101, config: { maxUsdcDeployed: 1_000_000 },
    });
    assert.equal(await paced.enter(), 25);
    // Both waits stop at 24 hours.
    assert.equal(await paced.firesAfter(24 * HOUR - 60_000), false);
    assert.equal(await paced.firesAfter(24 * HOUR + 60_000), true);
    assert.equal(await paced.firesAfter(24 * HOUR - 60_000, { timerOnly: true }), false);
    assert.equal(await paced.firesAfter(24 * HOUR + 60_000, { timerOnly: true }), true);
  });

  it('places nothing when the size rounds to zero before pacing', async () => {
    // 200 × 0.00001 = $0.002 places nothing today; pacing must not raise it to the minimum.
    const paced = await setup({ level: 'moderate', pacing: true, trend: 'down', wallet: 505, sizeMult: 0.00001 });
    assert.equal(await paced.enter(), null);
    // $0.20 places the minimum order today, and still does while pacing.
    paced.state.sizeMult = 0.001;
    assert.equal(await paced.enter(), 25);
  });

  it('keeps a configured wait above 24 hours as the stretch limit', async () => {
    const paced = await setup({
      level: 'conservative', pacing: true, trend: 'down', wallet: 101,
      config: { maxUsdcDeployed: 1_000_000, maxIntervalMs: 30 * HOUR },
    });
    assert.equal(await paced.enter(), 25);
    assert.equal(await paced.firesAfter(30 * HOUR - 60_000, { timerOnly: true }), false);
    assert.equal(await paced.firesAfter(30 * HOUR + 60_000, { timerOnly: true }), true);
    // The 3-minute wait still stops at 24 hours.
    assert.equal(await paced.firesAfter(24 * HOUR + 60_000), true);
  });

  it('counts a placed order once: the noted reading drops by the quote it holds', async () => {
    // $500 spendable of $1,000: 50% used before and after the $100 order rests.
    const fund = await setup({ level: 'moderate', pacing: true, wallet: 505 });
    fund.state.trackHolds = true;
    assert.equal(usedOf(fund), 0.5);
    assert.equal(await fund.enter(), 100);
    assert.equal(usedOf(fund), 0.5);
  });

  it('keeps a zero-size regime at zero', async () => {
    // Conservative trendScale is 0: TREND places nothing, paced or not.
    const trend = await setup({ level: 'conservative', pacing: true, trend: 'down', wallet: 101 });
    trend.eng._test.forceRegimeMode('TREND', 'test');
    assert.equal(await trend.enter(), null);
    // A zero regime scale that reaches sizing, and a macro multiplier of 0.
    const caution = await setup({ level: 'moderate', pacing: true, trend: 'down', wallet: 101, config: { cautionScale: 0 } });
    caution.eng._test.forceRegimeMode('CAUTION', 'test');
    assert.equal(await caution.enter(), null);
    const paused = await setup({ level: 'conservative', pacing: true, trend: 'down', wallet: 101, sizeMult: 0 });
    assert.equal(await paused.enter(), null);
  });

  it('caps macro × liquidity boosts at 1 in a downtrend only while pacing', async () => {
    // Price 4.8% under the average cost: the sizer's liquidity factor is 1.95.
    const position = { cycleBuys: 1, avgCostBasis: 105 };
    const config = { maxUsdcDeployed: 10_000, depositedCapital: 10_000 };
    const boosted = { level: /** @type {const} */ ('aggressive'), mode: 'ACCUMULATION', sizeMult: 1.3, position, config };
    const unpaced = await (await setup({ ...boosted, trend: 'down' })).enter();
    assert.ok(/** @type {number} */ (unpaced) > 500);
    assert.equal(await (await setup({ ...boosted, trend: 'mixed', pacing: true })).enter(), unpaced);
    assert.equal(await (await setup({ ...boosted, trend: 'down', pacing: true })).enter(), 200);
    // Liquidity alone is capped too.
    assert.equal(await (await setup({ ...boosted, sizeMult: 1, trend: 'down', pacing: true })).enter(), 200);
  });

  it('does not slow Aggressive or Maximum buys or intervals at 95% used', async () => {
    const config = { baseSizeUsdc: 10, minOrderSizeUsdc: 5 };
    for (const [level, minWait, maxWait] of /** @type {const} */ ([['aggressive', 90_000, 2_400_000], ['maximum', 60_000, 1_200_000]])) {
      const fund = await setup({ level, pacing: true, trend: 'down', wallet: 50.5, config });
      assert.equal(await fund.enter(), 10, level);
      assert.equal(await fund.firesAfter(minWait + 1000), true, level);
      assert.equal(await fund.firesAfter(maxWait + 1000, { timerOnly: true }), true, level);
    }
    const moderate = await setup({ level: 'moderate', pacing: true, trend: 'down', wallet: 50.5, config });
    assert.equal(await moderate.enter(), 5);
    assert.equal(await moderate.firesAfter(120_000 + 1000), false);
  });

  it('does not slow any level in an uptrend: Conservative at 95% used gets multiplier 1, stretch 1, ladder share 1', async () => {
    const config = { baseSizeUsdc: 10, minOrderSizeUsdc: 5 };
    const fund = await setup({ level: 'conservative', pacing: true, trend: 'up', wallet: 50.5, config });
    assert.equal(await fund.enter(), 10);
    assert.equal(await fund.firesAfter(180_000 + 1000), true);
    assert.equal(await fund.firesAfter(2 * HOUR + 1000, { timerOnly: true }), true);
    const ladder = await setup({ level: 'conservative', pacing: true, trend: 'up', wallet: 50.5, config: { ...config, entryMode: 'ladder' } });
    assert.equal((await ladder.eng.previewLadder()).preview.totalBudget, 50);
    const down = await setup({ level: 'conservative', pacing: true, trend: 'down', wallet: 50.5, config: { ...config, entryMode: 'ladder' } });
    assert.equal((await down.eng.previewLadder()).preview.totalBudget, 12.5);
  });

  it('lifts a MARKUP size cut to normal in an uptrend only while pacing', async () => {
    const markup = { mode: 'MARKUP', sizeMult: 0.7 };
    assert.equal(await (await setup({ ...markup, trend: 'up', pacing: true })).enter(), 200);
    assert.equal(await (await setup({ ...markup, trend: 'up' })).enter(), 140);
    assert.equal(await (await setup({ ...markup, trend: 'mixed', pacing: true })).enter(), 140);
  });
});

describe('a paced buy re-planned on the fresh wallet reading', () => {
  // Conservative in a downtrend with $100 spendable of a $1,000 cap: 90% used,
  // so the buy is $25 on waits 3.95 times as long (3 minutes and 2 hours normally).
  const STRETCH = 25 / (200 * Math.pow(0.1, 1.5));
  const MIN_WAIT = 180_000 * STRETCH;
  const paced = (/** @type {Parameters<typeof setup>[0]} */ options = {}) => setup({
    level: 'conservative', pacing: true, trend: 'down', wallet: 101, ...options,
  });

  /**
   * After the normal wait the fresh reading stretches it: nothing is placed,
   * and the next ticks stop at the interval guard without another read. The
   * buy goes out at the paced size once the stretched wait is over.
   * @param {Awaited<ReturnType<typeof setup>>} fund
   */
  const waitsForTheStretchedInterval = async (fund) => {
    assert.equal(await fund.enter(180_000 + 1000), null);
    assert.equal(fund.state.reads, 1);
    assert.equal(await fund.enter(180_000 + 1000), null);
    assert.equal(await fund.enter(MIN_WAIT - 5000), null);
    assert.equal(fund.state.reads, 1, 'the noted reading stops later ticks before any read');
    assert.equal(await fund.enter(MIN_WAIT + 5000), 25);
    assert.equal(fund.state.reads, 2);
  };

  it('with no wallet reading (failed refresh), waits the stretched interval and places the paced size', async () => {
    await waitsForTheStretchedInterval(await paced({ refresh: 'failed' }));
  });

  it('just after a start, before the first refresh, waits the stretched interval and places the paced size', async () => {
    await waitsForTheStretchedInterval(await paced({ refresh: 'none' }));
  });

  it('with a stale high reading, waits the stretched interval and places the paced size', async () => {
    const fund = await paced({ wallet: 100_000 });
    fund.state.wallet = 101;
    await waitsForTheStretchedInterval(fund);
  });

  it('with a stale low reading, places the full size the fresh reading allows', async () => {
    const fund = await paced();
    fund.state.wallet = 100_000;
    assert.equal(await fund.enter(MIN_WAIT + 5000), 200);
    assert.equal(fund.state.reads, 1);
  });

  it('applies the limits to the re-planned size', async () => {
    // The cached reading sizes $25, under the 1 BTC asset cap; the fresh one
    // sizes $200, which would hold 2 BTC: 1 BTC at the $99.74 bid goes out.
    const fund = await paced({ config: { maxAssetExposure: 1 } });
    fund.state.wallet = 100_000;
    assert.equal(await fund.enter(MIN_WAIT + 5000), 99.74);
    assert.equal(fund.bids.length, 1);
  });

  it('with pacing off, places the whole spendable after the normal wait with one read, as before', async () => {
    for (const refresh of /** @type {const} */ (['failed', 'none'])) {
      const fund = await setup({ level: 'conservative', trend: 'down', wallet: 101, refresh });
      assert.equal(await fund.enter(180_000 + 1000), 100, refresh);
      assert.equal(fund.state.reads, 1, refresh);
    }
    const stale = await setup({ level: 'conservative', trend: 'down', wallet: 100_000 });
    stale.state.wallet = 101;
    assert.equal(await stale.enter(180_000 + 1000), 100);
    assert.equal(stale.state.reads, 1);
  });
});

describe('ladders while pacing', () => {
  const ladderFund = (/** @type {Parameters<typeof setup>[0]} */ options = {}) => setup({
    level: 'conservative', pacing: true, trend: 'down', wallet: 100_000,
    ...options,
    config: { entryMode: 'ladder', baseSizeUsdc: 50, maxUsdcDeployed: 10_000, depositedCapital: 10_000, ...options.config },
  });

  it('builds automatic, preview and rebuilt ladders from the same share', async () => {
    // Conservative may use 25% of the $10,000 left.
    const fund = await ladderFund();
    const preview = await fund.eng.previewLadder();
    assert.equal(preview.success, true);
    assert.ok(preview.preview.totalBudget <= 2500 && preview.preview.totalBudget > 2400, String(preview.preview.totalBudget));
    await fund.eng._test.evaluateLadderEntry();
    assert.deepEqual(view(fund.ladders[0]), view(preview.preview.levels));
    fund.clearLadder();
    assert.equal((await fund.eng.rebuildLadder()).success, true);
    assert.deepEqual(view(fund.ladders[1]), view(fund.ladders[0]));
    assert.equal(fund.bids.length, 0);
  });

  it('places a single paced order when the share is below base size', async () => {
    // Moderate: 40% of the $300 left is $120, under the $200 base size. The
    // reactive path places 200 × r = 200 × 0.3 = $60 instead.
    const fund = await setup({ level: 'moderate', pacing: true, trend: 'down', wallet: 303, config: { entryMode: 'ladder' } });
    await fund.eng._test.evaluateEntryTrigger();
    assert.deepEqual(fund.bids, [60]);
    assert.equal(fund.ladders.length, 0);
    assert.equal(fund.state.reads, 1, 'the cached reading decided it before the ladder locks');
    assert.equal(fund.eng._getConfig().entryMode, 'ladder');
    assert.equal(fund.pos.entryModeOverride ?? null, null);
    // The next tick waits on the reactive interval, with no wallet read.
    await fund.eng._test.evaluateEntryTrigger();
    assert.deepEqual([fund.bids.length, fund.state.reads], [1, 1]);

    // The wallet drops after the last reading: the ladder path reads it under
    // its locks, releases them, then takes the reactive path.
    const late = await setup({ level: 'moderate', pacing: true, trend: 'down', wallet: 100_000, config: { entryMode: 'ladder' } });
    late.state.wallet = 303;
    await late.eng._test.evaluateEntryTrigger();
    assert.deepEqual(late.bids, [60]);
    assert.equal(late.ladders.length, 0);
    const reads = late.state.reads;
    await late.eng._test.evaluateEntryTrigger();
    assert.equal(late.state.reads, reads, 'later ticks use the noted reading');

    // Below the minimum order nothing is placed.
    const empty = await setup({ level: 'moderate', pacing: true, trend: 'down', wallet: 20, config: { entryMode: 'ladder' } });
    await empty.eng._test.evaluateEntryTrigger();
    assert.deepEqual([empty.bids.length, empty.ladders.length], [0, 0]);
  });

  it('tells the dashboard while the fund buys single orders', async () => {
    const singleOrders = (/** @type {{eng: any}} */ fund) => fund.eng.getStatus().entryGate.singleOrders;
    const fallback = await setup({ level: 'moderate', pacing: true, trend: 'down', wallet: 303, config: { entryMode: 'ladder' } });
    assert.equal(singleOrders(fallback), true);
    // No single order goes out while rungs rest.
    restingLadder(fallback);
    assert.equal(singleOrders(fallback), false);
    await fallback.eng._test.evaluateEntryTrigger();
    assert.equal(fallback.bids.length, 0);

    assert.equal(singleOrders(await ladderFund()), false);
  });

  it('places another share after every rung fills', async () => {
    const fund = await ladderFund();
    await fund.eng._test.evaluateLadderEntry();
    const first = sum(fund.ladders[0]);
    assert.ok(first <= 2500 && first > 2400, String(first));
    // Every rung filled: the cost is held and the wallet paid it.
    Object.assign(fund.pos, { pendingLadderOrders: [], totalCostBasis: first, totalAsset: first / 60 });
    fund.state.wallet -= first;
    await fund.eng._test.evaluateLadderEntry();
    const second = sum(fund.ladders[1]);
    const share = 0.25 * (10_000 - first);
    assert.ok(second <= share && second > share - 100, `${second} vs ${share}`);
  });

  it('refuses a too-small rebuild before cancelling the resting ladder when the balance is known', async () => {
    const message = tooSmall;
    const fund = await setup({ level: 'moderate', pacing: true, trend: 'down', wallet: 0, config: { entryMode: 'ladder' } });
    // Resting rungs hold the whole $300 balance.
    fund.state.walletExtra = { hold: 300, total: 300 };
    Object.assign(fund.pos, {
      ladderActive: true, ladderPlacedAt: Date.now(), ladderLowerBound: 90,
      pendingLadderOrders: [{ orderId: 'resting', price: 90, sizeUsdc: 300, assetQty: 300 / 90, ladderIndex: 0 }],
    });
    const result = await fund.eng.rebuildLadder();
    assert.deepEqual(result, { success: false, message: message('118.80', '297.02') });
    assert.equal(fund.cancels(), 0);
    assert.equal(fund.pos.pendingLadderOrders.length, 1);

    const flat = await setup({ level: 'moderate', pacing: true, trend: 'down', wallet: 303, config: { entryMode: 'ladder' } });
    assert.deepEqual(await flat.eng.previewLadder(), { success: false, message: message('120.00', '300.00') });
    assert.deepEqual(await flat.eng.rebuildLadder(), { success: false, message: message('120.00', '300.00') });
  });
});

describe('a paced ladder fund near the end of its cash', () => {
  const ladderOf = (/** @type {Parameters<typeof setup>[0]} */ options = {}) => setup({
    level: 'moderate', trend: 'down', ...options, config: { entryMode: 'ladder', ...options.config },
  });
  const ticks = async (/** @type {Awaited<ReturnType<typeof setup>>} */ fund, n = 3) => {
    for (let i = 0; i < n; i++) await fund.eng._test.evaluateEntryTrigger();
  };

  it('does not read the wallet on every ticker while less than a minimum order is left', async (t) => {
    const now = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now });
    // The refresh reading ($19.80) already shows less than the $25 minimum.
    const fund = await ladderOf({ pacing: true, wallet: 20 });
    await ticks(fund);
    assert.deepEqual([fund.state.reads, fund.bids.length, fund.ladders.length], [0, 0, 0]);
    // With no reading yet, one read; its noted reading and insufficient-funds cooldown answer the next ticks.
    const unread = await ladderOf({ pacing: true, wallet: 20, refresh: 'failed' });
    await ticks(unread);
    assert.deepEqual([unread.state.reads, unread.bids.length, unread.ladders.length], [1, 0, 0]);
    // Once the cooldown elapses and the next refresh reading shows the cash is back, the ladder is built.
    t.mock.timers.setTime(now + 60_000);
    unread.state.wallet = 100_000;
    await unread.eng._test.refreshAggressiveness(true);
    await ticks(unread, 1);
    assert.equal(unread.ladders.length, 1);
    // An uptrend is the same.
    const up = await ladderOf({ pacing: true, trend: 'up', wallet: 20 });
    await ticks(up);
    assert.equal(up.state.reads, 0);
  });

  it('reports insufficient funds while it waits for the next reading, without reading the wallet', async () => {
    const fund = await ladderOf({ pacing: true, wallet: 20 });
    await ticks(fund);
    const gate = () => fund.eng.getStatus().entryGate;
    assert.deepEqual([gate().insufficientFunds, gate().capitalCapReached, fund.state.reads], [true, false, 0]);
    // Rungs already resting can still buy.
    fund.pos.pendingLadderOrders = [{ orderId: 'rung-1' }];
    assert.equal(gate().insufficientFunds, false);
    fund.pos.pendingLadderOrders = [];
    fund.state.wallet = 100_000;
    await fund.eng._test.refreshAggressiveness(true);
    assert.equal(gate().insufficientFunds, false);
    // Pacing off waits on the insufficient-funds cooldown instead.
    const off = await ladderOf({ wallet: 20 });
    assert.equal(off.eng.getStatus().entryGate.insufficientFunds, false);
  });

  it('with pacing off, pauses after one wallet read on an underfunded wallet', async () => {
    const fund = await ladderOf({ wallet: 20 });
    await ticks(fund);
    assert.deepEqual([fund.state.reads, fund.bids.length, fund.ladders.length], [1, 0, 0]);
  });

  it('spends what is left below the base size in single orders in an uptrend, at the normal size and wait', async () => {
    // $149.50 spendable: below the $200 base size, above the $25 minimum.
    const fund = await ladderOf({ pacing: true, trend: 'up', wallet: 151 });
    assert.equal(await fund.enter(), 149.5);
    assert.equal(fund.ladders.length, 0);
    assert.equal(fund.pos.ladderFallbackOpened, true);
    // Moderate's 2-minute wait is not stretched.
    assert.equal(await fund.firesAfter(120_000 - 1000), false);
    assert.equal(await fund.firesAfter(120_000 + 1000), true);
    // The same at a hand-set Aggressive level, whose ladder share is 100%.
    const aggressive = await ladderOf({ level: 'aggressive', pacing: true, trend: 'mixed', wallet: 151 });
    assert.equal(await aggressive.enter(), 149.5);
    // Pacing off: nothing, as before.
    for (const trend of /** @type {const} */ (['up', 'mixed'])) {
      const off = await ladderOf({ trend, wallet: 151 });
      assert.equal(await off.enter(), null, trend);
      assert.equal(off.ladders.length, 0, trend);
    }
  });
});

describe('the stretched maximum wait in the status', () => {
  it('reports the maximum wait now in force, and the configured one while pacing is off', async () => {
    const paced = await setup({ level: 'conservative', pacing: true, trend: 'down', wallet: 101 });
    const stretch = 25 / (200 * Math.pow(0.1, 1.5));
    assert.ok(Math.abs(paced.eng.getStatus().entryGate.maxIntervalMs - 2 * HOUR * stretch) < 1);
    const off = await setup({ level: 'conservative', trend: 'down', wallet: 101 });
    assert.equal(off.eng.getStatus().entryGate.maxIntervalMs, 2 * HOUR);
  });
});

describe('operator ladder actions while pacing', () => {
  const ladderFund = (/** @type {Parameters<typeof setup>[0]} */ options = {}) => setup({
    level: 'conservative', pacing: true, trend: 'down', wallet: 100_000,
    ...options,
    config: { entryMode: 'ladder', baseSizeUsdc: 50, maxUsdcDeployed: 10_000, depositedCapital: 10_000, ...options.config },
  });

  it('refuses after the cancel when only the fresh balance shows the share is too small', async () => {
    // No total is reported, so the balance before the cancel is unknown.
    const fund = await setup({ level: 'moderate', pacing: true, trend: 'down', wallet: 0, config: { entryMode: 'ladder' } });
    restingLadder(fund);
    fund.state.onCancel = () => { fund.state.wallet = 303; };
    assert.deepEqual(await fund.eng.rebuildLadder(), {
      success: false, message: `The old ladder was cancelled. ${tooSmall('120.00', '300.00')}`,
    });
    assert.deepEqual([fund.cancels(), fund.ladders.length], [1, 0]);
    // The post-cancel reading is noted: $300 of $1,000 left.
    assert.equal(usedOf(fund), 0.7);
  });

  it('refuses on the cap headroom before reading the wallet or cancelling', async () => {
    const fund = await setup({ level: 'moderate', pacing: true, trend: 'down', config: { entryMode: 'ladder', maxUsdcDeployed: 300 } });
    restingLadder(fund);
    assert.deepEqual(await fund.eng.rebuildLadder(), { success: false, message: tooSmall('120.00', '300.00') });
    assert.deepEqual([fund.cancels(), fund.state.reads], [0, 0]);
  });

  it('notes the wallet readings of a preview and of a rebuild before its cancel', async () => {
    const preview = await setup({ level: 'moderate', pacing: true, trend: 'down', config: { entryMode: 'ladder' } });
    assert.equal(usedOf(preview), 0);
    preview.state.wallet = 303;
    await preview.eng.previewLadder();
    assert.equal(usedOf(preview), 0.7);

    const rebuild = await setup({ level: 'moderate', pacing: true, trend: 'down', config: { entryMode: 'ladder' } });
    restingLadder(rebuild);
    rebuild.state.wallet = 0;
    rebuild.state.walletExtra = { hold: 300, total: 300 };
    assert.equal((await rebuild.eng.rebuildLadder()).success, false);
    assert.equal(rebuild.cancels(), 0);
    assert.equal(usedOf(rebuild), 1);
  });

  it('checks asset and order-slot limits on the paced ladder before cancelling', async () => {
    const pacedLevels = (await (await ladderFund()).eng.previewLadder()).preview.levelCount;
    const fullLevels = (await (await ladderFund({ pacing: false })).eng.previewLadder()).preview.levelCount;
    assert.ok(fullLevels > pacedLevels, `${fullLevels} vs ${pacedLevels}`);
    const resting = async (/** @type {Record<string, any>} */ config) => {
      const fund = await ladderFund({ config });
      fund.state.walletExtra = { total: 100_000 };
      restingLadder(fund);
      return fund;
    };

    // Room for the paced ladder and one more order: rebuilt.
    const fits = await resting({ maxOpenOrders: pacedLevels + 1 });
    assert.equal((await fits.eng.rebuildLadder()).success, true);
    assert.equal(fits.ladders[0].length, pacedLevels);

    // One slot short of the paced ladder: refused before the cancel.
    const short = await resting({ maxOpenOrders: pacedLevels });
    assert.deepEqual(await short.eng.rebuildLadder(), {
      success: false, message: `Insufficient order slots for ladder: need ${pacedLevels + 1}, max=${pacedLevels}, current=0`,
    });
    assert.equal(short.cancels(), 0);

    // Not even the paced ladder's first rung fits the asset cap.
    const capped = await resting({ maxAssetExposure: 0.1 });
    const refused = await capped.eng.rebuildLadder();
    assert.equal(refused.success, false);
    assert.match(refused.message, /^Asset exposure cap reached/);
    assert.equal(capped.cancels(), 0);
  });

  it('counts a placed ladder once: the noted reading drops by the rungs it holds', async () => {
    // Conservative may use 25% of the $5,000 spendable; 50% of the cap is used throughout.
    const fund = await ladderFund({ wallet: 5050 });
    fund.state.trackHolds = true;
    assert.equal(usedOf(fund), 0.5);
    await fund.eng._test.evaluateLadderEntry();
    assert.ok(sum(fund.ladders[0]) > 1200, String(sum(fund.ladders[0])));
    assert.ok(Math.abs(usedOf(fund) - 0.5) < 1e-9, String(usedOf(fund)));
  });
});

describe('a fund that would ladder keeps ladder mode after a Cash Pacing single order', () => {
  const { resolveEffectiveEntryMode } = require('../src/regime/regime-pure-helpers');
  /** Moderate, downtrend, $300 left of $1,000: 40% is $120, under the $200 base size. */
  const fallbackFund = (/** @type {Parameters<typeof setup>[0]} */ options = {}) => setup({
    level: 'moderate', pacing: true, trend: 'down', wallet: 303, ...options,
    config: { entryMode: 'ladder', ...options.config },
  });
  /** The single order filled: its cost is held and the wallet paid it. */
  const fill = (/** @type {Awaited<ReturnType<typeof setup>>} */ fund, /** @type {number} */ usdc) => {
    Object.assign(fund.pos, {
      totalAsset: fund.pos.totalAsset + usdc / 99.9, totalCostBasis: fund.pos.totalCostBasis + usdc, pendingEntryOrders: [],
    });
    fund.state.wallet -= usdc;
  };
  const modeOf = (/** @type {Awaited<ReturnType<typeof setup>>} */ fund) => resolveEffectiveEntryMode(fund.eng._getConfig(), fund.eng._getMarketState(), fund.pos);

  it('keeps using single orders until the share reaches the base size, then builds the ladder', async () => {
    const fund = await fallbackFund();
    assert.equal(await fund.enter(), 60);
    assert.equal(fund.pos.ladderFallbackOpened, true);
    fill(fund, 60);
    assert.equal(modeOf(fund), 'ladder');
    // Still too small a share: another single order.
    const second = await fund.enter();
    assert.ok(second !== null && second < 60, String(second));
    fill(fund, /** @type {number} */ (second));
    assert.equal(fund.ladders.length, 0);

    // A deposit. The noted reading is stale, so this tick reaches the single
    // order path, whose fresh reading shows the share is enough: no order.
    fund.state.wallet = 100_000;
    assert.equal(await fund.enter(), null);
    assert.equal(fund.ladders.length, 0);
    // The next tick builds the ladder from 40% of what is left under the cap.
    await fund.enter();
    assert.equal(fund.ladders.length, 1);
    const share = 0.4 * (1000 - fund.pos.totalCostBasis);
    assert.ok(sum(fund.ladders[0]) <= share && sum(fund.ladders[0]) > share - 100, `${sum(fund.ladders[0])} vs ${share}`);
    assert.equal(fund.bids.length, 2);
  });

  it('places no single order on a stale low reading after the cycle closes', async () => {
    const fund = await fallbackFund();
    assert.equal(await fund.enter(), 60);
    fill(fund, 60);
    // The take-profit sold it all and the cash came back.
    Object.assign(fund.pos, { totalAsset: 0, totalCostBasis: 0 });
    await fund.eng._test.resetCycle();
    assert.equal(fund.pos.ladderFallbackOpened, false);
    fund.state.wallet = 100_000;
    assert.equal(await fund.enter(), null);
    assert.equal(fund.ladders.length, 0);
    await fund.enter();
    assert.equal(fund.ladders.length, 1);
  });

  it('keeps ladder mode across a restart, for a single order that filled while stopped', async () => {
    const pair = `__pacing_${seq++}__`;
    const before = await fallbackFund({ pair });
    assert.equal(await before.enter(), 60);

    const after = await fallbackFund({ pair, wallet: 100_000 });
    after.eng._test.loadLiveState();
    assert.equal(after.pos.ladderFallbackOpened, true);
    assert.deepEqual(after.pos.pendingEntryOrders.map((/** @type {{orderId: string}} */ o) => o.orderId), ['bid-1']);
    // Startup recovery books the fill the stopped engine missed.
    fill(after, 60);
    after.state.wallet = 100_000;
    assert.equal(modeOf(after), 'ladder');
    await after.enter();
    assert.deepEqual([after.ladders.length, after.bids.length], [1, 0]);
  });

  it('keeps ladder mode after the real offline booking of a single order that filled while stopped', async () => {
    const pair = `__pacing_${seq++}__`;
    const before = await fallbackFund({ pair });
    assert.equal(await before.enter(), 60);

    const after = await fallbackFund({ pair, wallet: 100_000 });
    after.eng._test.loadLiveState();
    after.eng._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001' });
    const qty = 0.6;
    after.eng._test.setAdapter({
      getAccountBalance: async () => ({ available: after.state.wallet }),
      getOpenOrders: async () => [],
      getOrder: async () => ({ status: 'FILLED', filledSize: qty, filledValue: 59.94, averageFilledPrice: 99.9 }),
      getOrderFills: async (/** @type {string} */ orderId) => [{
        tradeId: `${orderId}-t1`, orderId, side: 'buy', price: '99.9', size: String(qty),
        totalCommission: '0', rebate: '0', tradeTime: new Date().toISOString(),
      }],
      cancelOrder: async () => ({ success: false }),
    });
    const base = after.eng._test.getOrderExecutor();
    after.eng._test.setOrderExecutor({
      ...base,
      getPendingEntries: () => new Map([['bid-1', { type: 'entry', sizeUsdc: 60, placedAt: Date.now() - 5000 }]]),
      getOrderPlacedAt: () => null,
      markSettled: () => {},
      removeBodyTracking: () => {},
      handleOrderFill: () => {},
      cancelBodyTpOrder: async () => ({ cancelled: true }),
      placeBodyTpOrder: async () => ({ success: true, orderId: 'tp-1' }),
      getPendingOrdersList: () => [],
      isLadderOrder: () => false,
    });

    assert.equal((await after.eng._test.checkOfflineOrderFills()).entriesFilled, 1);
    assert.ok(after.pos.totalAsset > 0, String(after.pos.totalAsset));
    assert.equal(after.pos.ladderFallbackOpened, true);
    assert.equal(modeOf(after), 'ladder');
    after.eng._test.setOrderExecutor(base);
    await after.enter();
    assert.deepEqual([after.ladders.length, after.bids.length], [1, 0]);
  });

  it('sets the marker on a flat fund even when a fill is booked while the order is being placed', async () => {
    const fund = await fallbackFund();
    const executor = fund.eng._test.getOrderExecutor();
    const place = executor.placeEntryBid;
    executor.placeEntryBid = async (...args) => {
      const result = await place(...args);
      fill(fund, args[0]);
      return result;
    };
    assert.equal(await fund.enter(), 60);
    assert.equal(fund.pos.ladderFallbackOpened, true);
    assert.equal(modeOf(fund), 'ladder');
  });

  it('clears the marker when the opening single order is cancelled with no fill, and keeps it on a partial', async () => {
    const pair = `__pacing_${seq++}__`;
    const fund = await fallbackFund({ pair });
    assert.equal(await fund.enter(), 60);
    assert.equal(fund.pos.ladderFallbackOpened, true);

    // Another single order still rests: kept.
    fund.pos.pendingEntryOrders.push({ orderId: 'bid-other', price: 99.9 });
    fund.eng._test.handleEntryCancelled('bid-other', { filledSize: 0 });
    assert.equal(fund.pos.ladderFallbackOpened, true);
    fund.pos.pendingEntryOrders.push({ orderId: 'bid-other', price: 99.9 });
    fund.eng._test.handleEntryCancelled('bid-1', { filledSize: 0 });
    assert.equal(fund.pos.ladderFallbackOpened, true);
    fund.eng._test.handleEntryCancelled('bid-other', { filledSize: 0 });
    assert.equal(fund.pos.ladderFallbackOpened, false);
    // Saved with the cancel.
    const reloaded = await fallbackFund({ pair });
    reloaded.eng._test.loadLiveState();
    assert.equal(reloaded.pos.ladderFallbackOpened, false);

    // A cancel that carries a fill keeps it: the fill is booked next.
    const partial = await fallbackFund();
    assert.equal(await partial.enter(), 60);
    partial.eng._test.handleEntryCancelled('bid-1', { filledSize: 0.1 });
    assert.equal(partial.pos.ladderFallbackOpened, true);
  });

  it('treats an auto-switched ladder the same after volatility calms', async () => {
    const fund = await fallbackFund({ config: { entryMode: 'reactive', ladderAutoSwitch: true, ladderAutoSwitchVolMult: 2 } });
    fund.eng._getMarketState().realizedVol = 0.03;
    assert.equal(await fund.enter(), 60);
    assert.equal(fund.pos.ladderFallbackOpened, true);
    fill(fund, 60);
    fund.eng._getMarketState().realizedVol = 0.01;
    fund.state.wallet = 100_000;
    assert.equal(await fund.enter(), null);
    await fund.enter();
    assert.deepEqual([fund.ladders.length, fund.bids.length], [1, 1]);
  });

  it('keeps single orders for a position an ordinary single order opened', async () => {
    // A marker left by an earlier single order that never filled.
    const fund = await fallbackFund({ config: { entryMode: 'reactive' }, position: { ladderFallbackOpened: true } });
    assert.equal(await fund.enter(), 60);
    assert.equal(fund.pos.ladderFallbackOpened, false);
    fill(fund, 60);
    fund.eng._getConfig().entryMode = 'ladder';
    fund.state.wallet = 100_000;
    assert.equal(modeOf(fund), 'reactive');
    assert.notEqual(await fund.enter(), null);
    assert.equal(fund.ladders.length, 0);
  });

  it('lets the operator switch the cycle to single orders', async () => {
    const fund = await fallbackFund();
    assert.equal(await fund.enter(), 60);
    fill(fund, 60);
    assert.equal((await fund.eng.cancelLadder()).success, true);
    assert.equal(fund.pos.entryModeOverride, 'reactive');
    assert.equal(fund.pos.ladderFallbackOpened, false);
    fund.state.wallet = 100_000;
    assert.equal(modeOf(fund), 'reactive');
    assert.notEqual(await fund.enter(), null);
    assert.equal(fund.ladders.length, 0);
  });
});

describe('retired Auto Aggressiveness settings', () => {
  const RETIRED = {
    autoAggressivenessEnabled: true,
    autoAggressivenessMinMult: 3, autoAggressivenessMaxMult: 0.2,
    autoAggressivenessGovernorStart: 0.9, autoAggressivenessGovernorEnd: 0.1,
  };

  it('leaves Cash Pacing off for a fund that had the old Auto Aggressiveness switch on', async () => {
    const { resolveRegimeConfig } = require('../src/config/config-schema');
    const loaded = resolveRegimeConfig({ regime: { autoAggressivenessEnabled: true } });
    assert.equal(loaded.cashPacingEnabled, false);
    assert.equal('autoAggressivenessEnabled' in loaded, false);
    // Conservative in a downtrend at 90% used would buy $25 while pacing: $100 unpaced.
    const fund = await setup({ level: 'conservative', trend: 'down', wallet: 101, config: { autoAggressivenessEnabled: true } });
    assert.equal(fund.eng.getStatus().aggressiveness.pacing.enabled, false);
    assert.equal(await fund.enter(), 100);
  });

  it('ignores retired multiplier and governor values stored in config', async () => {
    const { resolveRegimeConfig } = require('../src/config/config-schema');
    const { validateAndSanitizeRegimeConfig } = require('../src/config/config-validator');
    const loaded = resolveRegimeConfig({ regime: { ...RETIRED, baseSizeUsdc: 120 } });
    assert.equal(loaded.baseSizeUsdc, 120);
    for (const key of Object.keys(RETIRED)) assert.equal(key in loaded, false, key);
    const saved = validateAndSanitizeRegimeConfig({ ...RETIRED, baseSizeUsdc: 120 });
    assert.equal(saved.valid, true);
    assert.deepEqual(saved.value, { baseSizeUsdc: 120 });
    assert.deepEqual([...saved.droppedKeys].sort(), Object.keys(RETIRED).sort());
    for (const pacing of [false, true]) {
      const fund = await setup({ level: 'aggressive', pacing, config: RETIRED });
      assert.equal(await fund.enter(), 200);
    }
  });
});
