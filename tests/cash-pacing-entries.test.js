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
 *   mode?: string, sizeMult?: number, wallet?: number, config?: Record<string, any>, position?: Record<string, any>}} [options]
 */
const setup = async ({
  level = 'moderate', pacing = false, trend = 'mixed', mode = 'RANGING', sizeMult = 1,
  wallet = 100_000, config = {}, position = {},
} = {}) => {
  const eng = createRegimeEngine('coinbase', `__pacing_${seq++}__`, { dryRun: false, productId: 'BTC-USDC' }, {});
  engines.push(eng);
  Object.assign(eng._getConfig(), {
    ...DEFAULT_AGGRESSIVENESS_PRESETS[level], aggressiveness: level,
    entryMode: 'reactive', ladderAutoSwitch: false,
    macroEnabled: true, longTermBiasEnabled: true, autoAggressivenessEnabled: pacing,
    maxUsdcDeployed: 1000, depositedCapital: 1000, baseSizeUsdc: 200, minOrderSizeUsdc: 25,
    maxAssetExposure: 0, maxCycleBuys: 100, maxOpenOrders: 50, cycleResetHours: 0,
    ladderSizeMode: 'fibonacci', ladderMaxAthDropPct: 80,
    ...config,
  });
  const pos = eng._getPositionState();
  Object.assign(pos, { totalCostBasis: 0, celestialBodies: [], ...position });
  Object.assign(eng._getMarketState(), {
    lastPrice: 100, bid: 99.99, ask: 100.01, atr1m: 0.5, volBaseline: 0.01, realizedVol: 0.01,
    ath: 120, athLastUpdate: Date.now(),
  });
  Object.assign(eng._test.getHealth(), { mode: 'ACTIVE', reason: null });
  const state = {
    wallet, reads: 0, mode, sizeMult, candles: TRENDS[trend],
    /** @type {{total?: number, hold?: number}} */ walletExtra: {},
  };
  eng._test.setMacroRegime({
    getState: () => ({}),
    getMode: () => state.mode,
    getMultipliers: () => ({ sizeMult: state.sizeMult, tpMult: 1, offsetMult: 1 }),
    getDailyCandles: () => state.candles,
  });
  eng._test.setAdapter({
    getAccountBalance: async () => {
      state.reads++;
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
    getPendingEntries: () => new Map(),
    getPendingLadderOrders: () => [],
    placeEntryBid: async (/** @type {number} */ sizeUsdc) => {
      bids.push(sizeUsdc);
      return { success: true, orderId: `bid-${bids.length}`, price: 99.9, assetQty: sizeUsdc / 99.9 };
    },
    placeLadderOrders: async (/** @type {any[]} */ levels) => {
      ladders.push(levels);
      return { orders: levels.map((l, i) => ({ ...l, orderId: `rung-${ladders.length}-${i}` })), failedCount: 0 };
    },
    cancelAllLadderOrders: async () => {
      cancels++;
      return { cancelled: pos.pendingLadderOrders.length, remainingTracked: 0 };
    },
  });
  eng._test.setRunning(true);
  eng.getFillLedger().startNewCycle();
  await eng._test.refreshAggressiveness(true);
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

describe('with Cash Pacing off nothing changes', () => {
  // Values recorded from the code before Cash Pacing. The controller sees a
  // Conservative fund in a downtrend with 90% of its cash used, which would
  // pace every one of these if the switch were on.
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
    const waits = await off({ wallet: 100_000 });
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
    const message = (/** @type {string} */ share, /** @type {string} */ left) => `Cash Pacing allows $${share} of the $${left} left at Moderate, below the $200 base size. Raise the level or turn off Cash Pacing to build a ladder.`;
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

describe('retired Auto Aggressiveness settings', () => {
  const RETIRED = {
    autoAggressivenessMinMult: 3, autoAggressivenessMaxMult: 0.2,
    autoAggressivenessGovernorStart: 0.9, autoAggressivenessGovernorEnd: 0.1,
  };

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
