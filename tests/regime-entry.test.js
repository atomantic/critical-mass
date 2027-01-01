// @ts-check
// Issue #1980: entry evaluation lives in regime-entry.js. Pins the factory's
// contract in isolation — the exposed surface, the guards and locks an
// evaluation runs under, the order of sizing / risk check / balance preflight /
// executor call, the engine-owned latches it reads and replaces through
// accessors, and the call-time accessors for the bindings the engine
// reassigns. Engine-level behavior stays covered by the entry, ladder,
// flash-cancel, admission and cap-alert suites that drive a real engine.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { make } = require('./helpers/entry-evaluator-harness');
const { CAP_ALERT_LABELS, AUTO_LADDER_CALM_MS, ENTRY_REJECTION_COOLDOWN_MS, LADDER_PLAN_COOLDOWN_MS } = require('../src/regime/regime-entry');
const { NO_CASH_PACING } = require('../src/regime/aggressiveness-controller');
const { createEngineLocks } = require('../src/engine/engine-locks');
const { tradeEvents } = require('../src/trade-events');
const { REGIME_DEFAULTS } = require('../shared/regime-fields.mjs');
const { createRiskManager } = require('../src/regime/risk-manager');
const { createPositionSizer } = require('../src/regime/position-sizer');
const { createRegimeDetector } = require('../src/regime/regime-detector');
const { heldBody } = require('./helpers/held-body');
const { resolveEffectiveEntryMode, sizeEntry } = require('../src/regime/regime-pure-helpers');
const { createDryRunExecutor } = require('../src/engine/dry-run-executor');

describe('getEntryGate', () => {
  it('reports the caps, the macro pause and a flash-move lockout after the first buy', () => {
    const config = { ...REGIME_DEFAULTS, entryMode: /** @type {const} */ ('reactive'), maxIntervalMs: 1, maxUsdcDeployed: 500, maxAssetExposure: 10 };
    const { api, positionState, live } = make({
      config,
      tailEvents: { canPlaceEntry: () => ({ allowed: true }), isScalingDisabled: () => ({ disabled: true }) },
      riskManager: createRiskManager('coinbase', config, 'BTC-USD'),
    });
    const open = { assetCapReached: false, capitalCapReached: false, insufficientFundsUntil: null, rejectedUntil: null, macroPaused: false, scalingDisabled: false, spacingHold: null, ladderHistoryPending: false, maxIntervalMs: 1, dailyBuy: null, minimumBuy: null, sizeIsZero: false, ladderHold: null, singleOrders: true, insufficientFunds: false };
    assert.deepEqual(api.getEntryGate(), open);

    Object.assign(positionState, { cycleBuys: 1, totalAsset: 10, totalCostBasis: 500 });
    live.macroRegime = { getMultipliers: () => ({ sizeMult: 0, offsetMult: 1 }) };
    assert.deepEqual(api.getEntryGate(), { ...open, assetCapReached: true, capitalCapReached: true, macroPaused: true, scalingDisabled: true });
  });
});

describe('getEntryGate while ladder rungs rest (#3789)', () => {
  const resting = () => [{ orderId: 'rung-0', price: 99, sizeUsdc: 5, assetQty: 5 / 99, distancePct: 1, ladderIndex: 0 }];
  /**
   * A fund in `mode` with the real regime detector, sizer and risk manager.
   * @param {string} mode
   * @param {Record<string, any>} [settings]
   * @param {Record<string, any>} [extra] - evaluator dependencies to replace
   */
  const fundIn = (mode, settings = {}, extra = {}) => {
    const config = {
      ...REGIME_DEFAULTS, entryMode: /** @type {const} */ ('reactive'), minIntervalMs: 0, maxIntervalMs: 1, kFactor: 1,
      baseSizeUsdc: 10, minOrderSizeUsdc: 1, maxUsdcDeployed: 500, maxOpenOrders: 50, ...settings,
    };
    const regimeDetector = createRegimeDetector('coinbase', config);
    if (mode !== 'HARVEST') regimeDetector.forceTransition(/** @type {any} */ (mode), 'test');
    return make({
      config, regimeDetector, ...extra,
      riskManager: createRiskManager('coinbase', config, 'BTC-USD'),
      positionSizer: createPositionSizer('coinbase', config),
    });
  };
  /** Cash Pacing with `spendable` left: a share of 25% of the budget, under the base size. */
  const pacing = (/** @type {number} */ spendable) => /** @type {any} */ ({
    isPacing: () => true,
    pacedLadderBudget: (/** @type {number} */ budget) => budget * 0.25,
    getSpendable: () => spendable,
    getPaceMultiplier: () => 1,
    noteSpendable() {},
    noteCommitted() {},
    getLevel: () => 'moderate',
    isDowntrend: () => false,
    isUptrend: () => false,
  });

  it('a ladder fund in CAUTION with Caution Scale 0 and Cash Pacing short of a share still reports its resting rungs as not blocked', async () => {
    const { api, positionState } = fundIn('CAUTION', { cautionScale: 0 }, { cashPacing: pacing(20) });
    positionState.pendingLadderOrders = resting();
    const gate = api.getEntryGate();
    assert.equal(gate.singleOrders, false);
    assert.equal(gate.sizeIsZero, false);
    const { deriveEntryBlock } = await import('../admin/src/utils/deriveEntryBlock.mjs');
    assert.equal(deriveEntryBlock({ isRunning: true, entryMode: 'ladder', entryGate: gate, regime: { mode: 'CAUTION' }, config: {} }), null);
  });

  it('a reactive fund whose auto-switched rungs rest is not sized to zero by Caution Scale 0', () => {
    // Calm again, so the fund resolves to reactive while its rungs still rest (the dwell).
    const { api, positionState } = fundIn('CAUTION', { cautionScale: 0 });
    positionState.pendingLadderOrders = resting();
    assert.equal(api.getEntryGate().sizeIsZero, false);
  });

  it('a refused ladder stops reporting its hold as soon as its rungs rest, before the next tick', async () => {
    const { api, positionState } = fundIn('HARVEST', { entryMode: 'ladder', maxOpenOrders: 2 });
    await api.evaluateEntryTrigger();
    assert.equal(api.getEntryGate().ladderHold?.reason, 'open_orders_limit');
    positionState.pendingLadderOrders = resting();
    assert.equal(api.getEntryGate().ladderHold, null);
  });
});

// No later check repeats these holds, so each must stop the order on its own.
describe('holds on new buys (#3747)', () => {
  const trendDetector = () => {
    const detector = createRegimeDetector('coinbase', REGIME_DEFAULTS, {}, 'BTC-USD');
    detector.forceTransition('TREND', 'test');
    return detector;
  };
  const refused = (reason) => () => ({ canPlaceEntry: () => ({ allowed: false, reason }) });
  /** @param {'reactive'|'ladder'} entryMode @param {Record<string, any>} [overrides] */
  const placed = async (entryMode, overrides = {}) => {
    const { api, calls, live } = make({
      config: { ...REGIME_DEFAULTS, entryMode, minIntervalMs: 0, maxIntervalMs: 1, kFactor: 1, entryOffsetBps: 5,
        maxUsdcDeployed: 500, baseSizeUsdc: 10, minOrderSizeUsdc: 1, maxOpenOrders: 50 },
      ...overrides,
    });
    live.marketState.atr1m = 1;
    await api.evaluateEntryTrigger();
    return calls.map((call) => call[0]).filter((name) => name === 'placeEntryBid' || name === 'placeLadderOrders');
  };

  for (const [entryMode, order] of /** @type {const} */ ([['reactive', 'placeEntryBid'], ['ladder', 'placeLadderOrders']])) {
    it(`control: a ${entryMode} fund with nothing holding it places an order`, async () => {
      assert.deepEqual(await placed(entryMode), [order]);
    });
  }

  for (const [name, entryMode, hold] of /** @type {[string, 'reactive'|'ladder', () => Record<string, any>][]} */ ([
    ['SAFE mode or a denied key stops a single order', 'reactive', () => ({ healthMonitor: refused('safe_mode')() })],
    ['a spread pause or a flash move stops a single order', 'reactive', () => ({ tailEvents: refused('spread_pause')() })],
    ['SAFE mode or a denied key stops a new ladder', 'ladder', () => ({ healthMonitor: refused('safe_mode')() })],
    ['a drawdown pause stops a new ladder', 'ladder', () => ({ riskManager: { getState: () => ({ isDrawdownPaused: true }) } })],
    ['TREND with the default Trend Scale stops a new ladder', 'ladder', () => ({ regimeDetector: trendDetector() })],
  ])) {
    it(name, async () => {
      assert.deepEqual(await placed(entryMode, hold()), []);
    });
  }
});

describe('a buy the caps or scales refuse always has a reason on the page', () => {
  /**
   * The real sizer, regime detector and risk manager on the evaluator.
   * `held` is the asset already held, `spent` the capital already committed.
   */
  const fund = ({ mode = 'HARVEST', held = 0, spent = 0, ...settings }) => {
    const config = {
      ...REGIME_DEFAULTS, entryMode: /** @type {const} */ ('reactive'), minIntervalMs: 0, maxIntervalMs: 1, kFactor: 1,
      baseSizeUsdc: 50, minOrderSizeUsdc: 5, maxUsdcDeployed: 500, maxOpenOrders: 50, ...settings,
    };
    const regimeDetector = createRegimeDetector('coinbase', config);
    if (mode !== 'HARVEST') regimeDetector.forceTransition(mode, 'test');
    const harness = make({
      config, regimeDetector,
      riskManager: createRiskManager('coinbase', config, 'BTC-USD'),
      positionSizer: createPositionSizer('coinbase', config),
      getAllocatedCapital: () => spent,
    });
    Object.assign(harness.positionState, { totalAsset: held, totalCostBasis: spent });
    return harness;
  };
  const placed = (calls) => calls.find((call) => Array.isArray(call) && /^place/.test(call[0]));

  // One unit is about $100. `buys`: an order goes out; else `gate` names why not.
  const cases = [
    { name: 'room for the whole order', maxAssetExposure: 10, buys: true },
    { name: '$40 of asset room', maxAssetExposure: 10, held: 9.6, buys: true },
    { name: '$10 of asset room', maxAssetExposure: 10, held: 9.9, buys: true },
    { name: 'less than a minimum order of asset room', maxAssetExposure: 10, held: 9.96, gate: 'assetCapReached' },
    { name: 'the asset cap used up', maxAssetExposure: 10, held: 10, gate: 'assetCapReached' },
    { name: '$30 under Max Deployed', spent: 470, buys: true },
    { name: 'less than a minimum order under Max Deployed', spent: 496, gate: 'capitalCapReached' },
    { name: 'a ladder with $30 under Max Deployed', entryMode: 'ladder', spent: 470, gate: 'capitalCapReached' },
    { name: 'a ladder with a base size left', entryMode: 'ladder', spent: 450, buys: true },
    { name: 'HARVEST with Harvest Scale 0', harvestScale: 0, gate: 'sizeIsZero' },
    { name: 'CAUTION with Caution Scale 0', mode: 'CAUTION', cautionScale: 0, gate: 'sizeIsZero' },
    { name: 'TREND with Trend Scale 0', mode: 'TREND', trendScale: 0, gate: 'sizeIsZero' },
    { name: 'TREND with Trend Scale 0.5', mode: 'TREND', trendScale: 0.5, buys: true },
    { name: 'a ladder with Caution Scale 0', entryMode: 'ladder', mode: 'CAUTION', cautionScale: 0, buys: true },
    { name: 'a ladder in TREND with Trend Scale 0', entryMode: 'ladder', mode: 'TREND', trendScale: 0, gate: 'sizeIsZero' },
    { name: 'a ladder whose first rung passes the asset cap', entryMode: 'ladder', maxAssetExposure: 0.3, plan: 'asset_cap' },
    { name: 'a ladder short of order slots', entryMode: 'ladder', maxOpenOrders: 2, plan: 'open_orders_limit' },
  ];

  for (const { name, buys = false, gate, plan, ...setup } of cases) {
    it(name, async () => {
      const { api, calls, live, positionState } = fund(setup);
      live.marketState.atr1m = 1;
      await api.evaluateEntryTrigger();
      const order = placed(calls);
      const reasons = api.getEntryGate();
      assert.equal(Boolean(order), buys);
      assert.equal(reasons.ladderHold?.reason, plan);
      for (const key of ['assetCapReached', 'capitalCapReached', 'sizeIsZero']) {
        assert.equal(reasons[key], key === gate, key);
      }
      if (order?.[0] === 'placeEntryBid' && setup.maxAssetExposure) {
        const [, sizeUsdc] = order;
        const limitPrice = 99.9; // 99.95 best bid less the 10 bps offset, on the tick
        assert.ok(positionState.totalAsset + sizeUsdc / limitPrice <= setup.maxAssetExposure);
        assert.ok(sizeUsdc <= (setup.maxAssetExposure - positionState.totalAsset) * limitPrice);
      }
    });
  }

  it('drops a ladder refusal after its time and on a cycle reset', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const { api } = fund({ entryMode: 'ladder', maxOpenOrders: 2 });
    await api.evaluateEntryTrigger();
    const { ladderHold } = api.getEntryGate();
    assert.equal(ladderHold?.reason, 'open_orders_limit');
    t.mock.timers.setTime(ladderHold.until);
    assert.equal(api.getEntryGate().ladderHold, null);
    await api.evaluateEntryTrigger();
    assert.ok(api.getEntryGate().ladderHold);
    api.resetCycleLatches();
    assert.equal(api.getEntryGate().ladderHold, null);
  });

  it('logs a zero regime scale by name, not as an exhausted budget', async () => {
    const { api, logs } = fund({ mode: 'CAUTION', cautionScale: 0 });
    await api.evaluateEntryTrigger();
    await api.evaluateEntryTrigger();
    assert.deepEqual(logs.map(([, message]) => message), ['ℹ️ [coinbase] CAUTION regime scale is 0']);
  });
});

describe('entry spacing settings', () => {
  const HOUR = 3_600_000;
  /** @param {number} avgPrice @param {string} orderId @param {number} [costBasis] */
  const openBody = (avgPrice, orderId, costBasis = 10) => /** @type {any} */ ({ id: `body-${orderId}`, avgPrice, costBasis, sourceOrderIds: [orderId] });
  /** @param {{entryMinGapPct?: number, entryUnsoldWaitMs?: number}} settings */
  const spaced = (settings, overrides = {}) => {
    const harness = make({ ...overrides, config: { ...REGIME_DEFAULTS, entryMode: 'reactive', minIntervalMs: 0, maxIntervalMs: 1, kFactor: 1, entryOffsetBps: 5,
      maxUsdcDeployed: 500, baseSizeUsdc: 10, minOrderSizeUsdc: 1, maxOpenOrders: 50, ...settings } });
    const placed = async () => {
      harness.calls.length = 0;
      await harness.api.evaluateEntryTrigger();
      return harness.calls.some((/** @type {any} */ c) => c[0] === 'placeEntryBid');
    };
    return { ...harness, placed };
  };

  it('are off by default', async () => {
    const { positionState, placed } = spaced({});
    positionState.celestialBodies = [openBody(100, 'b1')];
    positionState.lastFilledBuy = { orderId: 'b1', at: Date.now() };
    assert.equal(await placed(), true);
  });

  it('the gap skips a buy near an open position, above or below it, until that position sells', async () => {
    const { api, positionState, placed } = spaced({ entryMinGapPct: 1 });
    // The bid rests near 99.9: 5 bps below the best bid of 99.95.
    for (const avgPrice of [99.2, 100.6]) {
      positionState.celestialBodies = [openBody(120, 'far'), openBody(avgPrice, 'near')];
      assert.equal(await placed(), false, `held by a position at ${avgPrice}`);
      assert.deepEqual(api.getEntryGate().spacingHold, { reason: 'gap', nearPrice: avgPrice });
    }
    positionState.celestialBodies = [openBody(120, 'far'), openBody(101.5, 'ok')];
    assert.equal(api.getEntryGate().spacingHold, null);
    assert.equal(await placed(), true);
  });

  it('small leftovers near the bid hold a buy only once they add up to a quarter of the base size', async () => {
    const { api, positionState, placed } = spaced({ entryMinGapPct: 1 });
    positionState.celestialBodies = [openBody(100.2, 'left-1', 1), openBody(99.8, 'left-2', 1.5)];
    assert.equal(await placed(), false, 'together they are a quarter of the base size');
    assert.deepEqual(api.getEntryGate().spacingHold, { reason: 'gap', nearPrice: 99.8 });
    positionState.celestialBodies = [openBody(100.2, 'left-1', 1), openBody(120, 'far', 50)];
    assert.equal(api.getEntryGate().spacingHold, null, 'a large position outside the gap does not count');
    assert.equal(await placed(), true, 'one $1 leftover does not stop a $10 buy');
  });

  it('the wait holds the next buy while the last filled buy is unsold', async () => {
    const { api, positionState, placed } = spaced({ entryUnsoldWaitMs: 4 * HOUR });
    const at = Date.now() - HOUR;
    positionState.celestialBodies = [openBody(100, 'old'), openBody(100, 'last')];
    positionState.lastFilledBuy = { orderId: 'last', at };
    assert.equal(await placed(), false);
    assert.deepEqual(api.getEntryGate().spacingHold, { reason: 'unsold_wait', until: at + 4 * HOUR });
    positionState.lastFilledBuy = { orderId: 'last', at: Date.now() - 5 * HOUR };
    assert.equal(await placed(), true, 'the wait is over');
  });

  it('the wait ends when the last filled buy sells, even with older buys still held', async () => {
    const { positionState, placed } = spaced({ entryUnsoldWaitMs: 4 * HOUR });
    positionState.celestialBodies = [openBody(100, 'old')];
    positionState.lastFilledBuy = { orderId: 'last', at: Date.now() - 60_000 };
    assert.equal(await placed(), true);
  });

  it('no buy is placed while a fill is still being recorded, since its position is not there to measure from', async () => {
    const engineLocks = createEngineLocks({ logWarn() {} });
    const { positionState, placed } = spaced({ entryMinGapPct: 1 }, { engineLocks });
    let record = () => {};
    const booking = engineLocks.withFillGate(async () => {
      const { promise, resolve } = Promise.withResolvers();
      record = () => resolve(undefined);
      await promise;
      positionState.celestialBodies = [openBody(100, 'just-filled')];
    });
    assert.equal(await placed(), false, 'the filled order is no longer pending and has no position yet');
    record();
    await booking;
    assert.equal(await placed(), false, 'held by the new position');
    positionState.celestialBodies = [];
    assert.equal(await placed(), true);
  });
});

describe('resolveEffectiveEntryMode', () => {
  const expanded = { realizedVol: 2, volBaseline: 1 };
  const automatic = { entryMode: 'reactive', ladderAutoSwitch: true };
  const flat = { totalAsset: 0 };
  const held = { totalAsset: 1, ladderActive: false };

  it('uses the configured mode without a held position and defaults to reactive', () => {
    assert.equal(resolveEffectiveEntryMode({}, expanded, flat), 'reactive');
    assert.equal(resolveEffectiveEntryMode({ entryMode: 'ladder' }, expanded, flat), 'ladder');
  });

  it('auto-switches on a positive baseline at or above the threshold', () => {
    assert.equal(resolveEffectiveEntryMode(automatic, expanded, flat), 'ladder');
    assert.equal(resolveEffectiveEntryMode(automatic, { ...expanded, volBaseline: 0 }, flat), 'reactive');
    assert.equal(resolveEffectiveEntryMode(
      { ...automatic, ladderAutoSwitchVolMult: 3 }, expanded, flat,
    ), 'reactive');
  });

  it('uses the active cycle mode once a position is held', () => {
    assert.equal(resolveEffectiveEntryMode({ entryMode: 'ladder' }, expanded, held), 'reactive');
    assert.equal(resolveEffectiveEntryMode(automatic, expanded, held), 'reactive');
    assert.equal(resolveEffectiveEntryMode(
      { entryMode: 'reactive' }, expanded, { ...held, ladderActive: true },
    ), 'ladder');
  });

  it('keeps ladder mode for a position a Cash Pacing fallback order opened', () => {
    const opened = { ...held, ladderFallbackOpened: true };
    assert.equal(resolveEffectiveEntryMode({ entryMode: 'ladder' }, expanded, opened), 'ladder');
    assert.equal(resolveEffectiveEntryMode(automatic, { ...expanded, volBaseline: 0 }, opened), 'ladder');
    // An ordinary single order, and a state file without the marker, keep today's rule.
    assert.equal(resolveEffectiveEntryMode({ entryMode: 'ladder' }, expanded, { ...held, ladderFallbackOpened: false }), 'reactive');
    assert.equal(resolveEffectiveEntryMode({ entryMode: 'ladder' }, expanded, held), 'reactive');
    // Flat, the configured mode decides; an override still wins.
    assert.equal(resolveEffectiveEntryMode({ entryMode: 'reactive' }, expanded, { ...flat, ladderFallbackOpened: true }), 'reactive');
    assert.equal(resolveEffectiveEntryMode({ entryMode: 'ladder' }, expanded, { ...opened, entryModeOverride: 'reactive' }), 'reactive');
  });

  it('follows a one-off override over the saved mode and the held cycle', () => {
    assert.equal(resolveEffectiveEntryMode({ entryMode: 'ladder' }, expanded, { ...flat, entryModeOverride: 'reactive' }), 'reactive');
    assert.equal(resolveEffectiveEntryMode(automatic, expanded, { ...held, ladderActive: true, entryModeOverride: 'reactive' }), 'reactive');
    assert.equal(resolveEffectiveEntryMode({ entryMode: 'reactive' }, expanded, { ...flat, entryModeOverride: 'ladder' }), 'ladder');
  });
});

describe('dry-run entries are sized against a paper balance (#3098)', () => {
  // A real dry-run executor over an empty exchange wallet; only the paper
  // balance limits these entries (the risk manager fake allows everything).
  const paper = (configOverrides = {}) => {
    let balanceReads = 0;
    let allocated = 0;
    const config = {
      ...REGIME_DEFAULTS,
      entryMode: /** @type {const} */ ('reactive'), minIntervalMs: 0, maxIntervalMs: 1, kFactor: 1, entryOffsetBps: 5,
      maxUsdcDeployed: 100, baseSizeUsdc: 10, minOrderSizeUsdc: 10, maxOpenOrders: 50, feeRate: 0,
      ...configOverrides,
    };
    const executor = createDryRunExecutor('coinbase', config, {}, {
      onBuyFill: (orderId, assetQty, price, costBasis) => { allocated += costBasis; },
    }, 'BTC-USD');
    const harness = make({
      isDryRun: true,
      config,
      getAllocatedCapital: () => allocated,
      getAdapter: () => ({ getAccountBalance: async () => { balanceReads++; return { available: 0 }; } }),
      getOrderExecutor: () => executor,
      positionSizer: { calculateEntrySize: () => ({ sizeUsdc: 40 }), calculateBTCQuantity: (usdc, price) => usdc / price, getRegimeScale: () => 1 },
    });
    const enter = async () => {
      harness.positionState.lastEntryTime = 0;
      await harness.api.evaluateEntryTrigger();
    };
    return { ...harness, executor, enter, balanceReads: () => balanceReads, allocated: () => allocated };
  };
  const sizes = (executor) => executor.getFilledOrders().map((o) => o.sizeUsdc);

  it('places a full-size entry without reading the exchange balance', async () => {
    const { enter, executor, balanceReads } = paper({ maxUsdcDeployed: 1000 });
    await enter();
    assert.deepEqual([...executor.getPendingEntries().values()].map((o) => o.sizeUsdc), [40]);
    assert.equal(balanceReads(), 0);
  });

  it('stops entering once filled buys use up the paper balance', async () => {
    const { enter, executor, balanceReads, allocated } = paper();
    for (let i = 0; i < 6; i++) {
      await enter();
      executor.checkEntryFills(1);
    }
    // Two $40 buys, then a third trimmed to the remainder less the 1% fee
    // headroom. What is left is under the $10 minimum, so there is no fourth.
    assert.equal(sizes(executor).length, 3);
    assert.ok(allocated() <= 100, `allocated ${allocated()}`);
    assert.equal(balanceReads(), 0);
  });

  it('counts resting simulated buys against the paper balance', async () => {
    const { enter, executor, positionState } = paper();
    await executor.placeLadderOrders([{ index: 0, price: 90, sizeUsdc: 95, assetQty: 1 }]);
    executor.getPendingCounts = () => ({ entries: 0, ladderEntries: 0, bodies: 0, total: 1 });
    await enter();
    assert.equal(executor.getPendingEntries().size, 0);
    assert.equal(positionState.lastEntryTime, 0);
  });
});

describe('createEntryEvaluator (issue #1980)', () => {
  it('logs a volatility switch only when it determines the mode', async () => {
    for (const override of [true, false]) {
      const { api, logs, positionState, live } = make({
        config: { ...REGIME_DEFAULTS, entryMode: 'reactive', ladderAutoSwitch: true, ladderAutoSwitchVolMult: 2 },
      });
      positionState.entryModeOverride = override ? 'reactive' : null;
      Object.assign(live.marketState, { realizedVol: 3, volBaseline: 1 });
      await api.evaluateEntryTrigger();
      assert.equal(logs.some(([, message]) => message.includes('Auto-switch:')), !override);
    }
  });

  it('exposes the engine-facing entry points and the cap alert labels', () => {
    const { api } = make();
    assert.deepEqual(Object.keys(api).sort(), [
      '_test', 'clearAnnouncedCaps', 'evaluateEntryTrigger', 'evaluateLadderEntry',
      'getAnnouncedCaps', 'getEntryGate', 'resetCycleLatches', 'restoreAnnouncedCaps',
    ]);
    assert.deepEqual(CAP_ALERT_LABELS, {
      asset_cap_exceeded: 'Asset', usdc_cap_exceeded: 'USDC', cycle_buys_limit_reached: 'Cycle buys',
      daily_buy_limit_reached: 'Daily buys',
    });
  });

  it('a reactive entry sizes, checks risk, verifies the balance and places under the entry lock, then persists the bid', async () => {
    const { api, calls, positionState, locks } = make();
    await api.evaluateEntryTrigger();
    assert.deepEqual(calls, [
      'captureReactiveEntryAdmission',
      'withEntryLock',
      'calculateEntrySize',
      'riskManager.canPlaceEntry',
      ['getAccountBalance', 'USD'],
      // sizeUsdc, bid, ask, stepIndex, offsetBps, staleMs (the orderStaleMs floor: no ATR)
      ['placeEntryBid', 10, 99.95, 100.05, 0, 5, 30000],
      'saveLiveState',
      'saveLiveState',
    ]);
    assert.equal(locks.isEntryInProgress(), false);
    assert.equal(positionState.anchorPrice, 100);
    assert.equal(positionState.pendingEntryOrders.length, 1);
    const { placedAt, ...saved } = positionState.pendingEntryOrders[0];
    assert.deepEqual(saved, { orderId: 'entry-1', price: 99.9, assetQty: 0.1, sizeUsdc: 10, staleMs: 30000 });
    assert.equal(typeof placedAt, 'number');
  });

  it('removes a bid that verifies as an empty cancellation and persists its removal', async () => {
    const { api, calls, live, positionState } = make();
    live.orderExecutor.placeEntryBid = async (...args) => {
      const ownership = args[6];
      ownership.onAccepted({ orderId: 'empty', price: 99.9, assetQty: 0.1 });
      assert.equal(positionState.pendingEntryOrders[0].orderId, 'empty');
      assert.equal(calls.at(-1), 'saveLiveState');
      ownership.onEmptyCancel('empty');
      assert.equal(calls.at(-1), 'saveLiveState');
      return { success: false, errorMessage: 'Order immediately cancelled' };
    };
    await api.evaluateEntryTrigger();
    assert.deepEqual(positionState.pendingEntryOrders, []);
    assert.equal(positionState.ladderFallbackOpened, false);
    assert.equal(calls.filter(call => call === 'saveLiveState').length, 2);
  });

  it('rolls back the accepted bid when saving ownership fails', async () => {
    const { api, live, positionState } = make({
      saveLiveState: () => { throw new Error('ENOSPC'); },
    });
    const originalOrders = positionState.pendingEntryOrders;
    const originalFallback = positionState.ladderFallbackOpened;
    const originalEntryTime = positionState.lastEntryTime;
    live.orderExecutor.placeEntryBid = async (...args) => {
      assert.throws(
        () => args[6].onAccepted({ orderId: 'accepted', price: 99.9, assetQty: 0.1 }),
        /ENOSPC/,
      );
      return { success: false, pending: true };
    };

    await api.evaluateEntryTrigger();
    assert.equal(positionState.pendingEntryOrders, originalOrders);
    assert.deepEqual(positionState.pendingEntryOrders, []);
    assert.equal(positionState.ladderFallbackOpened, originalFallback);
    assert.equal(positionState.lastEntryTime, originalEntryTime);
  });

  it('holds every new entry while the entry lock is taken or a placement intent is unresolved', async () => {
    const { api, calls, live, locks } = make();
    /** @type {PromiseWithResolvers<void>} */
    const { promise: entryGate, resolve: release } = Promise.withResolvers();
    const held = locks.withEntryLock(() => entryGate);
    await api.evaluateEntryTrigger();
    assert.deepEqual(calls, []);
    release();
    await held;
    live.blockingIntents = [{ intentId: 'intent-1' }];
    await api.evaluateEntryTrigger();
    assert.deepEqual(calls, []);
    live.blockingIntents = [];
    await api.evaluateEntryTrigger();
    assert.ok(calls.some((call) => Array.isArray(call) && call[0] === 'placeEntryBid'));
  });

  it('a reactive evaluation refuses to start while a flash-cancel sweep is in flight, read at call time', async () => {
    const { api, calls, live } = make();
    live.flashCancelSweep = Promise.resolve();
    await api.evaluateEntryTrigger();
    assert.deepEqual(calls, []);
    live.flashCancelSweep = null;
    await api.evaluateEntryTrigger();
    assert.equal(calls[0], 'captureReactiveEntryAdmission');
  });

  it('reads the swapped executor, adapter and market state at call time', async () => {
    const { api, live } = make();
    const seen = [];
    live.adapter = { getAccountBalance: async () => { seen.push('swapped-adapter'); return { available: 1000 }; } };
    live.orderExecutor = {
      ...live.orderExecutor,
      getPendingCounts: () => ({ entries: 0, ladderEntries: 0, bodies: 0, total: 0 }),
      placeEntryBid: async (sizeUsdc, bid) => { seen.push(['swapped-executor', bid]); return { success: false, notAdmitted: true }; },
    };
    live.marketState = { ...live.marketState, bid: 50, ask: 51, lastPrice: 50.5 };
    await api.evaluateEntryTrigger();
    assert.deepEqual(seen, ['swapped-adapter', ['swapped-executor', 50]]);
  });

  it('a blocked entry logs once per block episode and announces each cap once, through the engine-owned latches', async () => {
    const { api, calls, logs, live, riskCheck } = make();
    const capEvents = [];
    const onTrade = (event) => { if (event.type === 'cap_reached') capEvents.push(event); };
    tradeEvents.on('trade', onTrade);
    try {
      riskCheck.allowed = false;
      riskCheck.reason = 'usdc_cap_exceeded:500>=500';
      await api.evaluateEntryTrigger();
      await api.evaluateEntryTrigger();
      assert.equal(logs.filter(([, message]) => message.includes('Entry blocked')).length, 1);
      assert.deepEqual(api.getAnnouncedCaps(), ['usdc_cap_exceeded']);
      assert.deepEqual([...api._test.getLoggedEntryBlockKinds()], ['usdc_cap_exceeded']);
      assert.equal(capEvents.length, 1);
      // Clearing the latches on a cycle reset lets the same cap alert and log again.
      api.resetCycleLatches();
      await api.evaluateEntryTrigger();
      assert.equal(logs.filter(([, message]) => message.includes('Entry blocked')).length, 2);
      assert.equal(capEvents.length, 2);
      assert.ok(!calls.some((call) => Array.isArray(call) && call[0] === 'placeEntryBid'));
      // A check that passes forgets both.
      riskCheck.allowed = true;
      riskCheck.reason = '';
      await api.evaluateEntryTrigger();
      assert.equal(api.getAnnouncedCaps().length, 0);
      assert.equal(api._test.getLoggedEntryBlockKinds().size, 0);
    } finally {
      tradeEvents.off('trade', onTrade);
    }
  });

  it('an exhausted budget logs once until the engine clears the latch', async () => {
    const { api, logs } = make({
      positionSizer: { calculateEntrySize: () => ({ sizeUsdc: 0 }), calculateBTCQuantity: () => 0, getRegimeScale: () => 1 },
    });
    await api.evaluateEntryTrigger();
    await api.evaluateEntryTrigger();
    assert.equal(logs.filter(([, message]) => message.includes('Budget exhausted')).length, 1);
    assert.equal(api._test.getBudgetExhaustedWarningLogged(), true);
    api.resetCycleLatches();
    await api.evaluateEntryTrigger();
    assert.equal(logs.filter(([, message]) => message.includes('Budget exhausted')).length, 2);
  });

  it('an insufficient-funds rejection arms a cooldown that holds the next evaluation', async () => {
    const { api, calls, live } = make();
    live.orderExecutor = {
      ...live.orderExecutor,
      getPendingCounts: () => ({ entries: 0, ladderEntries: 0, bodies: 0, total: 0 }),
      placeEntryBid: async () => { calls.push('placeEntryBid'); return { success: false, errorMessage: 'INSUFFICIENT_FUND' }; },
    };
    await api.evaluateEntryTrigger();
    await api.evaluateEntryTrigger();
    await api.evaluateLadderEntry();
    assert.equal(calls.filter((call) => call === 'placeEntryBid').length, 1);
    // The second reactive pass captured admission, then stopped at the cooldown; the ladder likewise.
    assert.deepEqual(calls.slice(-2), ['captureReactiveEntryAdmission', 'captureEntryAdmission']);
  });

  /** Counts placement attempts over repeated evaluations, with a controllable clock. */
  const countAttempts = async (entryMode, outcome, run) => {
    const events = [];
    const onTrade = (event) => { if (event.type === 'ladder_placed') events.push(event); };
    const realNow = Date.now;
    let now = 1_000_000;
    const harness = make({ config: { ...REGIME_DEFAULTS, entryMode, minIntervalMs: 0, maxIntervalMs: 1, kFactor: 1, entryOffsetBps: 5,
      maxUsdcDeployed: 500, baseSizeUsdc: 10, minOrderSizeUsdc: 1, maxOpenOrders: 50 } });
    const attempts = { count: 0 };
    const place = async () => { attempts.count++; return outcome; };
    Object.assign(harness.live.orderExecutor, { placeEntryBid: place, placeLadderOrders: place });
    const evaluate = async (times) => { for (let i = 0; i < times; i++) await harness.api.evaluateEntryTrigger(); };
    Date.now = () => now;
    tradeEvents.on('trade', onTrade);
    try {
      await run({ ...harness, evaluate, attempts, events, advance: (ms) => { now += ms; } });
    } finally {
      Date.now = realNow;
      tradeEvents.off('trade', onTrade);
    }
  };

  for (const [mode, outcome] of /** @type {const} */ ([
    ['reactive', { success: false, errorMessage: 'ORDER_ENTRY_DISABLED' }],
    ['ladder', { orders: [], failedCount: 2 }],
  ])) {
    it(`a clean ${mode} rejection pauses entries instead of re-sending on every tick (#3163)`, () => countAttempts(mode, outcome, async ({ api, evaluate, attempts, events, advance, positionState, calls }) => {
      await evaluate(10);
      assert.equal(attempts.count, 1);
      assert.equal(api.getEntryGate().rejectedUntil, 1_000_000 + ENTRY_REJECTION_COOLDOWN_MS);
      assert.equal(api.getEntryGate().insufficientFundsUntil, null);
      assert.equal(positionState.ladderActive, false);
      assert.equal(events.length, 0);
      assert.ok(!calls.includes('saveLiveState'));
      advance(ENTRY_REJECTION_COOLDOWN_MS);
      await evaluate(10);
      assert.equal(attempts.count, 2);
    }));
  }

  it('an unadmitted or unresolved placement does not start the rejection pause (#3163)', async () => {
    for (const [mode, outcome] of /** @type {const} */ ([
      ['reactive', { success: false, notAdmitted: true }],
      ['reactive', { success: false, pending: true, errorMessage: 'timeout' }],
      ['ladder', { orders: [], failedCount: 0, notAdmitted: true }],
      ['ladder', { orders: [], failedCount: 2, pending: true }],
    ])) {
      await countAttempts(mode, outcome, async ({ api, evaluate, attempts, events, positionState }) => {
        await evaluate(2);
        assert.equal(attempts.count, 2);
        assert.equal(api.getEntryGate().rejectedUntil, null);
        assert.equal(positionState.ladderActive, false);
        assert.equal(events.length, 0);
      });
    }
  });

  it('a wallet below the minimum order pauses entries and logs once per low-balance episode', async () => {
    const { api, calls, logs, live } = make();
    live.adapter = { getAccountBalance: async () => ({ available: 0.5 }) };
    await api.evaluateEntryTrigger();
    assert.equal(api._test.getLowBalancePauseLogged(), true);
    assert.equal(logs.filter(([, message]) => message.includes('below min order')).length, 1);
    assert.ok(!calls.some((call) => Array.isArray(call) && call[0] === 'placeEntryBid'));
  });

  it('a ladder takes the entry lock, then the ladder lock without waiting, and records the placed rungs', async () => {
    const { api, calls, positionState, live, locks } = make();
    live.cycleResetGeneration = 7;
    live.priceIncrement = 0.5;
    await api.evaluateLadderEntry();
    assert.deepEqual(calls, [
      'captureEntryAdmission',
      'withEntryLock',
      ['withLadderLock', { wait: false }],
      ['getAccountBalance', 'USD'],
      ['buildLadderFromMarket', 100, 500, 0.5],
      ['placeLadderOrders', 2],
      'saveLiveState',
      ['abandonLadderPlacedAcrossReset', 7, 'Ladder placement'],
    ]);
    assert.equal(locks.isEntryInProgress(), false);
    assert.equal(locks.isLadderBusy(), false);
    assert.equal(positionState.ladderActive, true);
    assert.equal(positionState.ladderLowerBound, 98);
    assert.deepEqual(positionState.pendingLadderOrders.map((order) => order.orderId), ['rung-0', 'rung-1']);
    // A resting ladder is left alone by the next evaluation.
    calls.length = 0;
    await api.evaluateLadderEntry();
    assert.deepEqual(calls, ['captureEntryAdmission']);
  });

  it('a new ladder waits until the full price history has loaded, and the entry gate says so (#3161)', async () => {
    const { api, calls, positionState, live } = make();
    const placed = () => calls.some((call) => Array.isArray(call) && call[0] === 'placeLadderOrders');
    const loaded = { ...live.marketState };
    for (const missing of [{ ath: 0, athLastUpdate: 0 }, { athLastUpdate: 0 }, { atr1m: 0, vwap: 0 }]) {
      live.marketState = { ...loaded, ...missing };
      await api.evaluateLadderEntry();
      assert.equal(placed(), false, JSON.stringify(missing));
      assert.equal(api.getEntryGate().ladderHistoryPending, true);
    }
    assert.equal(positionState.ladderActive, false);

    // Rungs restored on a restart rest as they are while the history reloads.
    const restored = [{ orderId: 'r1', price: 99, sizeUsdc: 50, ladderIndex: 0 }];
    positionState.pendingLadderOrders = restored;
    await api.evaluateLadderEntry();
    assert.equal(positionState.pendingLadderOrders, restored);
    assert.equal(placed(), false);
    assert.equal(api.getEntryGate().ladderHistoryPending, false);
    positionState.pendingLadderOrders = [];

    // A flat market has a real ATR of 0; VWAP shows its candles did load.
    live.marketState = { ...loaded, atr1m: 0, vwap: 100 };
    assert.equal(api.getEntryGate().ladderHistoryPending, false);
    await api.evaluateLadderEntry();
    assert.equal(placed(), true);
  });

  it('halts automatic entries at zero macro size, including a halt during preflight', async () => {
    let sizeMult = 0;
    const macroRegime = { getMultipliers: () => ({ sizeMult, tpMult: 1, offsetMult: 1 }) };
    const { api, calls, live } = make({ macroRegime });
    await api.evaluateEntryTrigger();
    await api.evaluateLadderEntry();
    assert.ok(!calls.some((call) => Array.isArray(call) && call[0] === 'getAccountBalance'));

    live.adapter.getAccountBalance = async () => {
      sizeMult = 0;
      return { available: 1000 };
    };
    sizeMult = 1;
    await api.evaluateEntryTrigger();
    sizeMult = 1;
    await api.evaluateLadderEntry();
    assert.ok(!calls.some((call) => Array.isArray(call) && ['placeEntryBid', 'placeLadderOrders'].includes(call[0])));
  });

  it('the trigger routes to the ladder path in ladder mode and stays reactive once a reactive position is open', async () => {
    const { api, calls, positionState } = make({ config: {
      entryMode: 'ladder', minIntervalMs: 0, maxIntervalMs: 1, kFactor: 1, entryOffsetBps: 5,
      maxUsdcDeployed: 500, baseSizeUsdc: 10, minOrderSizeUsdc: 1, maxOpenOrders: 50,
    } });
    positionState.totalAsset = 0.5;
    positionState.ladderActive = false;
    await api.evaluateEntryTrigger();
    assert.equal(calls[0], 'captureReactiveEntryAdmission');
    calls.length = 0;
    positionState.totalAsset = 0;
    await api.evaluateEntryTrigger();
    assert.equal(calls[0], 'captureEntryAdmission');
    assert.deepEqual(calls[2], ['withLadderLock', { wait: false }]);
  });
});

// Issue #2520: size clamping and ladder-mode risk caps
describe('sizeEntry (issue #2520)', () => {
  const size = (sizeUsdc, sizeMult, minSize, remainingBudget) =>
    sizeEntry({ sizing: { sizeUsdc }, macroMult: { sizeMult }, minSize, remainingBudget });

  it('keeps an order that is already under one third of the remaining budget', () => {
    assert.equal(size(50, 1.3, 5, 200), 65);
  });

  it('limits a boosted order to one third of the cash still available', () => {
    assert.equal(size(50, 1.3, 5, 60), 20);
    assert.equal(size(50, 1.3, 5, 55), 18.33);
    assert.equal(size(100, 2, 5, 120), 40);
  });

  it('does not pace below the minimum order while two minimum orders still fit', () => {
    assert.equal(size(100, 1, 5, 12), 5);
  });

  it('exhausts the budget instead of flooring up to the minimum when it cannot fit one order', () => {
    assert.equal(size(3, 1.3, 5, 3), 0);
    assert.equal(size(10, 1, 5, 0), 0);
  });

  it('spends a remainder between one and two minimum orders in a single last order', () => {
    assert.equal(size(50, 1.3, 5, 7), 7);
  });

  it('keeps zero-size regimes and the minimum floor', () => {
    assert.equal(size(50, 0, 5, 100), 0);
    assert.equal(size(2, 1, 5, 100), 5);
  });
});

describe('reactive entry budget clamp (issue #2520)', () => {
  const realRisk = (config) => createRiskManager('coinbase', config, 'BTC-USD');
  const makeReal = (positionPatch, sizerSize, macroMult = 1.3) => {
    const config = {
      entryMode: /** @type {const} */ ('reactive'), minIntervalMs: 0, maxIntervalMs: 1, kFactor: 1, entryOffsetBps: 5,
      maxUsdcDeployed: 500, baseSizeUsdc: 10, minOrderSizeUsdc: 5, maxOpenOrders: 50,
      maxCycleBuys: 20, maxAssetExposure: 0,
    };
    const ctx = make({
      config,
      riskManager: realRisk(config),
      macroRegime: { getMode: () => 'ACCUMULATION', getMultipliers: () => ({ sizeMult: macroMult, tpMult: 1, offsetMult: 1 }) },
      positionSizer: { calculateEntrySize: () => ({ sizeUsdc: sizerSize }), calculateBTCQuantity: (usdc, price) => usdc / price, getRegimeScale: () => 1 },
    });
    Object.assign(ctx.positionState, positionPatch);
    return ctx;
  };

  it('a boosted entry below the remaining budget places at the remaining budget instead of hitting usdc_cap_exceeded', async () => {
    // 6 USDC left, the sizer already capped the raw size to it, and 1.3x pushes it to 7.8
    const { api, calls, logs } = makeReal({ totalCostBasis: 494 }, 6);
    await api.evaluateEntryTrigger();
    const bid = calls.find((call) => Array.isArray(call) && call[0] === 'placeEntryBid');
    assert.ok(bid, 'entry placed');
    assert.equal(bid[1], 6);
    assert.ok(!logs.some(([, message]) => message.includes('usdc_cap_exceeded')));
  });

  it('the last order fits under the cap whatever fraction of a cent the cost basis carries (#3178)', async () => {
    for (const [totalCostBasis, size] of [[491.9949, 8], [491.9951, 8], [492, 8], [491.99, 8.01]]) {
      const { api, calls, logs } = makeReal({ totalCostBasis }, 20, 1);
      await api.evaluateEntryTrigger();
      const bid = calls.find((call) => Array.isArray(call) && call[0] === 'placeEntryBid');
      assert.equal(bid?.[1], size, `cost basis ${totalCostBasis}`);
      assert.ok(!logs.some(([, message]) => message.includes('usdc_cap_exceeded')));
    }
  });

  it('a budget below the minimum order is exhausted cleanly, without a cap_reached alert', async () => {
    const capEvents = [];
    const onTrade = (event) => { if (event.type === 'cap_reached') capEvents.push(event); };
    tradeEvents.on('trade', onTrade);
    try {
      const { api, calls, logs } = makeReal({ totalCostBasis: 497 }, 3);
      await api.evaluateEntryTrigger();
      assert.ok(!calls.some((call) => Array.isArray(call) && call[0] === 'placeEntryBid'));
      assert.ok(logs.some(([, message]) => message.includes('Budget exhausted')));
      assert.ok(!logs.some(([, message]) => message.includes('Entry blocked')));
      assert.equal(capEvents.length, 0);
    } finally {
      tradeEvents.off('trade', onTrade);
    }
  });
});

describe('Daily Buy Limit', () => {
  const NOW = 1_700_000_100_000;
  const DAY = 86_400_000;

  /**
   * A fund that bids $50 at a time, with a real risk manager and a set clock.
   * @param {import('node:test').TestContext} t
   * @param {Record<string, any>} options - `held` bodies, `config` settings, and `make` overrides
   */
  const limited = (t, { held, config: settings, ...overrides }) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const config = {
      ...REGIME_DEFAULTS, entryMode: 'reactive', minIntervalMs: 0, maxIntervalMs: 1, kFactor: 1, entryOffsetBps: 5,
      maxUsdcDeployed: 5000, baseSizeUsdc: 50, minOrderSizeUsdc: 5, maxOpenOrders: 50, maxAssetExposure: 0,
      dailyBuyLimitUsdc: 100, ...settings,
    };
    const capAlerts = [];
    const onTrade = (event) => { if (event.type === 'cap_reached') capAlerts.push([event.data.capType, event.data.current, event.data.limit]); };
    tradeEvents.on('trade', onTrade);
    t.after(() => tradeEvents.off('trade', onTrade));
    const harness = make({
      config,
      riskManager: createRiskManager('coinbase', config, 'BTC-USD'),
      positionSizer: { calculateEntrySize: () => ({ sizeUsdc: 50 }), calculateBTCQuantity: (usdc, price) => usdc / price, getRegimeScale: () => 1 },
      ...overrides,
    });
    harness.positionState.celestialBodies = held;
    /** Evaluate once; the size of the bid placed, or null. No bid is left resting. */
    const evaluate = async () => {
      harness.calls.length = 0;
      Object.assign(harness.positionState, { pendingEntryOrders: [], lastEntryTime: 0 });
      await harness.api.evaluateEntryTrigger();
      return harness.calls.find((call) => call[0] === 'placeEntryBid')?.[1] ?? null;
    };
    const blockedLogs = () => harness.logs.filter(([, message]) => message.includes('Entry blocked')).length;
    return { ...harness, config, evaluate, capAlerts, blockedLogs };
  };
  const bought = (usdc, at = NOW) => [heldBody(usdc, at)];

  it('trims a bid to what the limit still allows', async (t) => {
    // The last one is a day old: held, but no part of today.
    const { api, evaluate, capAlerts, positionState } = limited(t, { held: [...bought(70), ...bought(500, NOW - DAY)] });
    assert.equal(await evaluate(), 30);
    assert.equal(capAlerts.length, 0);
    // The bid now resting uses the last room, but nothing more has been bought.
    assert.equal(positionState.pendingEntryOrders[0].sizeUsdc, 30);
    assert.deepEqual(api.getEntryGate().dailyBuy, { heldUsdc: 70, limitUsdc: 100, reached: false });
  });

  it('places nothing and alerts once when no minimum order fits', async (t) => {
    const { api, evaluate, capAlerts, blockedLogs } = limited(t, { held: bought(97) });
    for (let i = 0; i < 3; i++) assert.equal(await evaluate(), null);
    assert.deepEqual(capAlerts, [['Daily buys', 97, 100]]);
    assert.equal(blockedLogs(), 1);
    assert.deepEqual(api.getEntryGate().dailyBuy, { heldUsdc: 97, limitUsdc: 100, reached: true });
  });

  it('still buys when exactly one minimum order fits', async (t) => {
    const { api, evaluate } = limited(t, { held: bought(95) });
    assert.equal(api.getEntryGate().dailyBuy.reached, false);
    assert.equal(await evaluate(), 5);
  });

  it('buys older than 24 hours free the room, and reaching the limit again alerts again', async (t) => {
    const { evaluate, capAlerts, positionState } = limited(t, { held: bought(97) });
    assert.equal(await evaluate(), null);
    t.mock.timers.setTime(NOW + DAY - 1);
    assert.equal(await evaluate(), null, 'the buy still counts');
    t.mock.timers.setTime(NOW + DAY);
    assert.equal(await evaluate(), 50);
    assert.equal(capAlerts.length, 1);

    positionState.celestialBodies = bought(98, NOW + DAY);
    assert.equal(await evaluate(), null);
    assert.deepEqual(capAlerts, [['Daily buys', 97, 100], ['Daily buys', 98, 100]]);
  });

  it('a cycle that ends or a ladder that is placed while the limit is reached does not alert again', async (t) => {
    const { api, evaluate, capAlerts, calls } = limited(t, { held: bought(97) });
    await evaluate();
    api.resetCycleLatches();
    await evaluate();
    await api.evaluateLadderEntry();
    assert.ok(calls.some((call) => call[0] === 'placeLadderOrders'));
    await evaluate();
    assert.equal(capAlerts.length, 1);
  });

  it('alerts a handful of times in six days of uneven buying at the limit', async (t) => {
    const { evaluate, capAlerts, positionState } = limited(t, { held: [], config: { dailyBuyLimitUsdc: 5000 } });
    const waits = [4, 17, 2, 31, 9, 1, 22, 6, 13]; // minutes from one bid to the next, filled at once
    let bids = 0;
    let nextBid = 0;
    let refused = 0;
    for (let minute = 0; minute < 6 * 24 * 60; minute++) {
      t.mock.timers.setTime(NOW + minute * 60_000);
      if (minute < nextBid) continue;
      const usdc = await evaluate();
      if (usdc === null) { refused++; continue; }
      positionState.celestialBodies.push(heldBody(usdc, Date.now()));
      nextBid = minute + waits[bids++ % waits.length];
    }
    assert.ok(bids > 500 && refused > 1000, `control: ${bids} bids filled and ${refused} were refused at the limit`);
    assert.ok(capAlerts.length >= 1 && capAlerts.length <= 5, `${capAlerts.length} alerts`);
  });

  it('alerts once a day at most while each sale frees room that is bought again', async (t) => {
    const { evaluate, capAlerts, positionState } = limited(t, { held: [], config: { dailyBuyLimitUsdc: 500 } });
    let sales = 0;
    for (let minute = 0; minute < 3 * 24 * 60; minute += 5) {
      t.mock.timers.setTime(NOW + minute * 60_000);
      const usdc = await evaluate();
      if (usdc !== null) positionState.celestialBodies.push(heldBody(usdc, Date.now()));
      else if (minute % 30 === 0) { positionState.celestialBodies.splice(0, 2); sales++; } // $100 of $500
    }
    assert.ok(sales > 100, `control: ${sales} sales at the limit`);
    assert.equal(capAlerts.length, 3);
  });

  it('a restart does not alert again the same day', async (t) => {
    const { api, evaluate, capAlerts, positionState } = limited(t, { held: [] });
    api.restoreAnnouncedCaps(['daily_buy_limit_reached']);
    assert.equal(await evaluate(), 50);
    positionState.celestialBodies = bought(97);
    assert.equal(await evaluate(), null);
    assert.equal(capAlerts.length, 0);
  });

  it('after a day, alerts again only after a tenth of the limit was free', async (t) => {
    const { api, evaluate, capAlerts, positionState } = limited(t, { held: bought(97) });
    let day = 0;
    /** @param {number} usdc - Bought in the last day, a day later; then the limit is hit again */
    const freeThenHit = async (usdc) => {
      t.mock.timers.setTime(NOW + ++day * DAY);
      positionState.celestialBodies = bought(usdc, Date.now());
      assert.ok(await evaluate(), 'control: a bid goes out');
      positionState.celestialBodies = bought(98, Date.now());
      assert.equal(await evaluate(), null);
      return capAlerts.length;
    };
    await evaluate();
    assert.equal(await freeThenHit(94), 1);
    assert.equal(await freeThenHit(90.01), 1);
    positionState.celestialBodies = bought(94, Date.now());
    api.resetCycleLatches(); // a new cycle does not end the episode either
    assert.equal(await freeThenHit(94), 1);
    assert.equal(await freeThenHit(90), 2);
    assert.equal(await freeThenHit(94), 2);
  });

  it('never alerts again for less than a minimum order of room', async (t) => {
    const { api, evaluate, capAlerts, positionState } = limited(t, { held: bought(39), config: { dailyBuyLimitUsdc: 40 } });
    for (const usdc of [39, 35.5, 39]) { // $4.50 free is over a tenth, but buys nothing
      positionState.celestialBodies = bought(usdc);
      assert.equal(await evaluate(), null);
      api.resetCycleLatches();
    }
    assert.equal(capAlerts.length, 1);
    t.mock.timers.setTime(NOW + DAY);
    positionState.celestialBodies = bought(35.5, Date.now());
    assert.equal(await evaluate(), null);
    positionState.celestialBodies = bought(39, Date.now());
    await evaluate();
    assert.equal(capAlerts.length, 1, 'not after a day either');
    positionState.celestialBodies = bought(35, Date.now());
    assert.equal(await evaluate(), 5);
    positionState.celestialBodies = bought(39, Date.now());
    await evaluate();
    assert.equal(capAlerts.length, 2);
  });

  for (const [name, change, nextDay] of /** @type {[string, number[], number][]} */ ([
    ['raised a little', [106, 98], 1],
    ['raised by more than a tenth', [200, 98], 2],
    ['switched off and on', [0, 98], 2],
  ])) {
    it(`a limit ${name} follows the same rule`, async (t) => {
      const fund = limited(t, { held: bought(97), config: { dailyBuyLimitUsdc: 98 } });
      await fund.evaluate();
      for (const alerts of [1, nextDay]) {
        for (const limit of change) {
          fund.config.dailyBuyLimitUsdc = limit;
          await fund.evaluate();
        }
        assert.equal(fund.capAlerts.length, alerts);
        t.mock.timers.setTime(NOW + DAY);
        fund.positionState.celestialBodies = bought(97, Date.now());
      }
    });
  }

  it('at 0 it changes nothing', async (t) => {
    const { api, evaluate, capAlerts } = limited(t, { held: bought(1_000_000), config: { dailyBuyLimitUsdc: 0 } });
    assert.equal(await evaluate(), 50);
    assert.equal(capAlerts.length, 0);
    assert.equal(api.getEntryGate().dailyBuy, null);
  });

  it('does not stop a ladder', async (t) => {
    const { evaluate, calls, capAlerts } = limited(t, { held: bought(97), config: { entryMode: 'ladder' } });
    await evaluate();
    assert.ok(calls.some((call) => call[0] === 'placeLadderOrders'));
    assert.equal(capAlerts.length, 0);
  });

  it('gives the room back when a body sells, and only its share for a partial sale', async (t) => {
    const { api, evaluate, positionState } = limited(t, { held: [...bought(60), ...bought(37)] });
    assert.equal(await evaluate(), null);
    const [first, second] = positionState.celestialBodies;
    positionState.celestialBodies = [heldBody(60, NOW, 0.5), second];
    assert.equal(await evaluate(), 33, '$30 of the $60 buy was sold');
    positionState.celestialBodies = [first];
    assert.equal(await evaluate(), 40, 'the $37 body is gone');
    assert.deepEqual(api.getEntryGate().dailyBuy, { heldUsdc: 60, limitUsdc: 100, reached: false });
  });
});

describe('ladder entry risk caps (issue #2520)', () => {
  const rung = (i) => ({ index: i, price: 100 - i, sizeUsdc: 100, assetQty: 1 });
  const fourRungs = () => ({ levels: [0, 1, 2, 3].map(rung), lowerBound: 96, lowerBoundPct: 4, totalBudget: 400 });
  const makeLadder = (configPatch = {}, overrides = {}) => {
    const config = {
      ...REGIME_DEFAULTS,
      entryMode: 'ladder', minIntervalMs: 0, maxIntervalMs: 1, kFactor: 1, entryOffsetBps: 5,
      maxUsdcDeployed: 500, baseSizeUsdc: 10, minOrderSizeUsdc: 1, maxOpenOrders: 50,
      maxCycleBuys: 20, maxAssetExposure: 0, cycleResetHours: 0, ...configPatch,
    };
    return make({
      config,
      riskManager: createRiskManager('coinbase', config, 'BTC-USD'),
      buildLadderFromMarket: fourRungs,
      ...overrides,
    });
  };
  const placedRungs = (calls) => calls.find((call) => Array.isArray(call) && call[0] === 'placeLadderOrders')?.[1];

  it('places the full ladder when no cap binds', async () => {
    const { api, calls } = makeLadder();
    await api.evaluateLadderEntry();
    assert.equal(placedRungs(calls), 4);
  });

  it('skips while a reactive entry order is pending', async () => {
    const { api, calls, live } = makeLadder();
    live.orderExecutor.getPendingCounts = () => ({ entries: 1, ladderEntries: 0, bodies: 0, total: 1 });
    await api.evaluateLadderEntry();
    assert.equal(placedRungs(calls), undefined);
    assert.ok(!calls.some((call) => Array.isArray(call) && call[0] === 'getAccountBalance'));
  });

  it('caps the planned rungs at the cycle buys the limit still allows', async () => {
    const { api, calls, positionState, live } = makeLadder({ maxCycleBuys: 5 });
    positionState.cycleBuys = 3;
    await api.evaluateLadderEntry();
    assert.equal(placedRungs(calls), 2);
    assert.equal(api.getAnnouncedCaps().length, 0);
  });

  it('places nothing and alerts once when the cycle buys limit is reached', async () => {
    const capEvents = [];
    const onTrade = (event) => { if (event.type === 'cap_reached') capEvents.push(event); };
    tradeEvents.on('trade', onTrade);
    try {
      const { api, calls, positionState, logs } = makeLadder({ maxCycleBuys: 3 });
      positionState.cycleBuys = 3;
      await api.evaluateLadderEntry();
      await api.evaluateLadderEntry();
      assert.equal(placedRungs(calls), undefined);
      assert.ok(!calls.some((call) => Array.isArray(call) && call[0] === 'getAccountBalance'));
      assert.equal(capEvents.length, 1);
      assert.equal(logs.filter(([, message]) => message.includes('cycle_buys_limit_reached')).length, 1);
    } finally {
      tradeEvents.off('trade', onTrade);
    }
  });

  it('applies the cycle buys auto-reset like reactive mode and then plans from a zero count', async () => {
    const { api, calls, positionState } = makeLadder({ maxCycleBuys: 3, cycleResetHours: 1 }, {
      fillLedger: { getCurrentCycleId: () => 'c1', getCurrentCycleAllBuysCount: () => 3 },
    });
    positionState.cycleBuys = 3;
    const realNow = Date.now;
    const start = realNow();
    try {
      Date.now = () => start;
      // First evaluation blocks and starts the at-limit clock; an hour later the limit auto-resets.
      await api.evaluateLadderEntry();
      assert.equal(placedRungs(calls), undefined);
      Date.now = () => start + 61 * 60 * 1000;
      await api.evaluateLadderEntry();
    } finally {
      Date.now = realNow;
    }
    assert.equal(positionState.cycleBuys, 0);
    assert.deepEqual(positionState.cycleBuysBaseline, { cycleId: 'c1', count: 3 });
    assert.equal(placedRungs(calls), 3);
  });

  it('trims rungs so held plus planned asset stays within maxAssetExposure', async () => {
    const { api, calls, positionState } = makeLadder({ maxAssetExposure: 3 });
    positionState.totalAsset = 1;
    await api.evaluateLadderEntry();
    assert.equal(placedRungs(calls), 2);
  });

  it('places nothing and alerts once when even the first rung would breach maxAssetExposure', async () => {
    const capEvents = [];
    const onTrade = (event) => { if (event.type === 'cap_reached') capEvents.push(event); };
    tradeEvents.on('trade', onTrade);
    try {
      const { api, calls, positionState } = makeLadder({ maxAssetExposure: 3 });
      positionState.totalAsset = 2.5;
      await api.evaluateLadderEntry();
      await api.evaluateLadderEntry();
      assert.equal(placedRungs(calls), undefined);
      assert.equal(positionState.ladderActive, false);
      assert.equal(capEvents.length, 1);
    } finally {
      tradeEvents.off('trade', onTrade);
    }
  });
});

describe('auto-switched ladder that does not fill (issue #2912)', () => {
  const config = { ...REGIME_DEFAULTS, entryMode: 'reactive', ladderAutoSwitch: true, ladderAutoSwitchVolMult: 2,
    minIntervalMs: 0, maxIntervalMs: 1, kFactor: 1, entryOffsetBps: 5, maxUsdcDeployed: 500, baseSizeUsdc: 10, minOrderSizeUsdc: 1, maxOpenOrders: 50 };
  const spike = { realizedVol: 3, volBaseline: 1 };
  const calm = { realizedVol: 1, volBaseline: 1 };

  /** A flat fund with two resting rungs; the injected cancel records itself and clears them. */
  const makeResting = (extra = {}) => {
    const holder = { cancels: 0, rungs: 2 };
    const h = make({
      config: { ...config, ...extra.config },
      cancelAutoSwitchedLadder: async () => {
        holder.cancels += 1;
        holder.rungs = 0;
        h.positionState.pendingLadderOrders = [];
        return { success: true, message: 'Cancelled 2 ladder orders' };
      },
    });
    h.live.orderExecutor.getPendingCounts = () => ({ entries: 0, ladderEntries: holder.rungs, bodies: 0, total: holder.rungs });
    h.positionState.pendingLadderOrders = [{ orderId: 'r1', price: 99, sizeUsdc: 50, ladderIndex: 0 }, { orderId: 'r2', price: 98, sizeUsdc: 50, ladderIndex: 1 }];
    return { ...h, holder };
  };

  /** Runs `fn` with a controllable clock. */
  const withClock = async (fn) => {
    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try { await fn((ms) => { now += ms; }); } finally { Date.now = realNow; }
  };

  const bids = (calls) => calls.filter((c) => Array.isArray(c) && c[0] === 'placeEntryBid');

  it('cancels an unfilled auto-switched ladder after the dwell, then the next tick bids reactively', () => withClock(async (advance) => {
    const { api, live, holder, calls } = makeResting();
    Object.assign(live.marketState, calm);
    await api.evaluateEntryTrigger();
    advance(AUTO_LADDER_CALM_MS - 1000);
    await api.evaluateEntryTrigger();
    assert.equal(holder.cancels, 0);
    assert.equal(bids(calls).length, 0);
    advance(1000);
    await api.evaluateEntryTrigger();
    assert.equal(holder.cancels, 1);
    await api.evaluateEntryTrigger();
    assert.equal(bids(calls).length, 1);
  }));

  it('does not throw when a backup fence skips the cancel', () => withClock(async (advance) => {
    const { api, live, holder, locks } = makeResting();
    locks.holdBackupFence();
    Object.assign(live.marketState, calm);
    await api.evaluateEntryTrigger();
    advance(AUTO_LADDER_CALM_MS);
    await api.evaluateEntryTrigger();
    assert.equal(holder.cancels, 0);
    locks.releaseBackupFence();
  }));

  it('restarts the dwell when volatility spikes again', () => withClock(async (advance) => {
    const { api, live, holder } = makeResting();
    Object.assign(live.marketState, calm);
    await api.evaluateEntryTrigger();
    advance(AUTO_LADDER_CALM_MS - 1000);
    Object.assign(live.marketState, spike);
    await api.evaluateEntryTrigger();
    Object.assign(live.marketState, calm);
    advance(2000);
    await api.evaluateEntryTrigger();
    advance(AUTO_LADDER_CALM_MS - 1000);
    await api.evaluateEntryTrigger();
    assert.equal(holder.cancels, 0);
  }));

  it('never cancels a ladder with a filled rung, a configured ladder or an operator one-off ladder', () => withClock(async (advance) => {
    const cases = {
      'a filled rung': (h) => { h.positionState.totalAsset = 0.1; },
      'a configured ladder': () => {},
      'an unbooked partial fill': (h) => { h.positionState.pendingLadderOrders[0].knownFilledSize = 0.01; },
      'an operator one-off ladder': (h) => { h.positionState.entryModeOverride = 'ladder'; },
    };
    for (const [name, arrange] of Object.entries(cases)) {
      const h = makeResting(name === 'a configured ladder' ? { config: { entryMode: 'ladder' } } : {});
      arrange(h);
      Object.assign(h.live.marketState, calm);
      await h.api.evaluateEntryTrigger();
      advance(AUTO_LADDER_CALM_MS * 2);
      await h.api.evaluateEntryTrigger();
      assert.equal(h.holder.cancels, 0, name);
    }
  }));

  it('logs the auto-switch once while the trigger holds and again after it clears', async () => {
    const { api, logs, live } = makeResting();
    Object.assign(live.marketState, spike);
    for (let i = 0; i < 100; i += 1) await api.evaluateEntryTrigger();
    const switches = () => logs.filter(([, m]) => m.includes('Auto-switch:')).length;
    assert.equal(switches(), 1);
    Object.assign(live.marketState, calm);
    await api.evaluateEntryTrigger();
    Object.assign(live.marketState, spike);
    await api.evaluateEntryTrigger();
    assert.equal(switches(), 2);
  });
});

describe('reactive cycleBuys auto-reset guard while blocked (issue #2837)', () => {
  it('does not reset cycleBuys while drawdown-paused even after cycleResetHours elapses, then resets once resumed', async (t) => {
    const HOUR_MS = 60 * 60 * 1000;
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const config = {
      entryMode: /** @type {const} */ ('reactive'), minIntervalMs: 0, maxIntervalMs: 1, kFactor: 1, entryOffsetBps: 5,
      maxUsdcDeployed: 500, baseSizeUsdc: 10, minOrderSizeUsdc: 1, maxOpenOrders: 50,
      maxCycleBuys: 3, cycleResetHours: 1, maxAssetExposure: 0, maxDrawdownPercent: 10, drawdownResetHours: 0,
    };
    const riskManager = createRiskManager('coinbase', config, 'BTC-USD');
    const fillLedger = { getCurrentCycleId: () => 'c1', getCurrentCycleAllBuysCount: () => 3 };
    const { api, calls, positionState } = make({ config, riskManager, fillLedger });
    positionState.cycleBuys = 3;

    // First hit starts the cycleResetHours clock.
    await api.evaluateEntryTrigger();
    assert.equal(positionState.cycleBuys, 3);

    // Drawdown pause activates.
    riskManager.updateDrawdown(1000, 1000);
    riskManager.updateDrawdown(850, 1000);
    assert.equal(riskManager.getState().isDrawdownPaused, true);

    // Time elapses past cycleResetHours while drawdown-paused: cycleBuys must NOT reset.
    t.mock.timers.setTime(1_000_000 + HOUR_MS * 2);
    await api.evaluateEntryTrigger();
    assert.equal(positionState.cycleBuys, 3);
    assert.equal(positionState.cycleBuysBaseline, null);
    assert.ok(!calls.some((call) => Array.isArray(call) && call[0] === 'placeEntryBid'));

    // Once operator resumes, the next reactive evaluation auto-resets cycleBuys and places the entry.
    riskManager.forceResume(850, 1000);
    await api.evaluateEntryTrigger();
    assert.equal(positionState.cycleBuys, 0);
    assert.deepEqual(positionState.cycleBuysBaseline, { cycleId: 'c1', count: 3 });
    assert.ok(calls.some((call) => Array.isArray(call) && call[0] === 'placeEntryBid'));
  });

  it('does not reset cycleBuys in executeEntry when riskCheck is blocked even if shouldResetCycleBuys is true', async () => {
    const fillLedger = { getCurrentCycleId: () => 'c1', getCurrentCycleAllBuysCount: () => 3 };
    const { api, calls, positionState, riskCheck } = make({ fillLedger });
    positionState.cycleBuys = 3;
    riskCheck.allowed = false;
    riskCheck.reason = 'drawdown_paused:15.0%';
    riskCheck.shouldResetCycleBuys = true;

    await api.evaluateEntryTrigger();
    assert.equal(positionState.cycleBuys, 3);
    assert.equal(positionState.cycleBuysBaseline, null);
    assert.ok(!calls.some((call) => Array.isArray(call) && call[0] === 'placeEntryBid'));
  });
});

describe('ladder entry balance-read gating', () => {
  const TICKS = 50;
  const NOW = 1_700_000_000_000;

  /** @param {boolean} enabled */
  const makeCashPacing = (enabled) => {
    if (!enabled) return NO_CASH_PACING;
    /** @type {number|null} */
    let spendable = null;
    return {
      ...NO_CASH_PACING,
      isPacing: () => true,
      pacedLadderBudget: (budget) => budget * 0.5,
      getSpendable: () => spendable,
      noteSpendable: (amount) => { spendable = amount; },
    };
  };

  /**
   * @param {Record<string, any>} [configPatch]
   * @param {Record<string, any>} [overrides]
   */
  const makeLadderFund = (configPatch = {}, overrides = {}) => {
    const config = {
      ...REGIME_DEFAULTS,
      entryMode: /** @type {const} */ ('ladder'),
      minIntervalMs: 0,
      maxIntervalMs: 1,
      kFactor: 1,
      entryOffsetBps: 5,
      maxUsdcDeployed: 500,
      baseSizeUsdc: 10,
      minOrderSizeUsdc: 1,
      maxOpenOrders: 50,
      insufficientFundsCooldownMs: 60_000,
      ...configPatch,
    };
    return make({ config, ...overrides });
  };

  /** @param {any[]} calls */
  const balanceReads = (calls) => calls.filter((call) => Array.isArray(call) && call[0] === 'getAccountBalance').length;

  for (const pacingOn of [false, true]) {
    const modeLabel = pacingOn ? 'Cash Pacing on' : 'Cash Pacing off';

    it(`cap-exhausted ladder fund makes 0/50 balance reads and resumes immediately when capital frees (${modeLabel})`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: NOW });
      let allocated = 500;
      const { api, calls, logs } = makeLadderFund({}, {
        cashPacing: makeCashPacing(pacingOn),
        getAllocatedCapital: () => allocated,
      });

      for (let i = 0; i < TICKS; i++) await api.evaluateEntryTrigger();

      assert.equal(balanceReads(calls), 0);
      assert.equal(api.getEntryGate().insufficientFundsUntil, null);
      assert.equal(api.getEntryGate().rejectedUntil, null);
      if (!pacingOn) {
        assert.equal(logs.filter(([, message]) => message.includes('Insufficient budget for ladder')).length, 1);
      }

      // Dropping allocated capital below maxUsdcDeployed - baseSizeUsdc resumes on the very next tick without a cooldown.
      allocated = 400;
      await api.evaluateEntryTrigger();
      assert.equal(balanceReads(calls), 1);
      assert.ok(calls.some((call) => Array.isArray(call) && call[0] === 'placeLadderOrders'));
    });

    it(`underfunded ladder fund makes 1/50 balance reads and arms insufficientFundsUntil (${modeLabel})`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: NOW });
      const cooldownMs = 45_000;
      const { api, calls, logs, live } = makeLadderFund({ insufficientFundsCooldownMs: cooldownMs }, {
        cashPacing: makeCashPacing(pacingOn),
      });
      // Available $0.50 leaves $0.49 after fee headroom: below both minOrderSize ($1) and baseSizeUsdc ($10).
      live.adapter.getAccountBalance = async (currency) => {
        calls.push(['getAccountBalance', currency]);
        return { available: 0.5 };
      };

      for (let i = 0; i < TICKS; i++) await api.evaluateEntryTrigger();

      assert.equal(balanceReads(calls), 1);
      assert.equal(api.getEntryGate().insufficientFundsUntil, NOW + cooldownMs);
      assert.equal(api.getEntryGate().rejectedUntil, null);
      assert.equal(logs.filter(([, message]) => message.includes('Insufficient budget for ladder')).length, 1);

      // Once the cooldown expires, an unpaced fund checks once and re-arms without repeating the log.
      if (!pacingOn) {
        t.mock.timers.setTime(NOW + cooldownMs);
        for (let i = 0; i < 5; i++) await api.evaluateEntryTrigger();
        assert.equal(balanceReads(calls), 2);
        assert.equal(api.getEntryGate().insufficientFundsUntil, NOW + cooldownMs * 2);
        assert.equal(logs.filter(([, message]) => message.includes('Insufficient budget for ladder')).length, 1);
      }
    });

    it(`empty_ladder makes 1/50 balance reads without surfacing insufficientFundsUntil or rejectedUntil (${modeLabel})`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: NOW });
      const { api, calls, logs } = makeLadderFund({}, {
        cashPacing: makeCashPacing(pacingOn),
        buildLadderFromMarket: (marketState, budget, priceIncrement) => {
          calls.push(['buildLadderFromMarket', marketState.lastPrice, budget, priceIncrement]);
          return { levels: [], lowerBound: 100, lowerBoundPct: 0, totalBudget: 0, athDistance: 0 };
        },
      });

      for (let i = 0; i < TICKS; i++) await api.evaluateEntryTrigger();

      assert.equal(balanceReads(calls), 1);
      assert.equal(api.getEntryGate().insufficientFundsUntil, null);
      assert.equal(api.getEntryGate().rejectedUntil, null);
      assert.equal(logs.filter(([, message]) => message.includes('produced 0 levels')).length, 1);

      // After the internal backoff expires, it checks once and re-arms without re-logging.
      t.mock.timers.setTime(NOW + LADDER_PLAN_COOLDOWN_MS);
      for (let i = 0; i < 5; i++) await api.evaluateEntryTrigger();
      assert.equal(balanceReads(calls), 2);
      assert.equal(logs.filter(([, message]) => message.includes('produced 0 levels')).length, 1);

      // resetCycleLatches() clears the empty_ladder backoff immediately.
      api.resetCycleLatches();
      await api.evaluateEntryTrigger();
      assert.equal(balanceReads(calls), 3);
    });

    it(`an asset cap with no room makes 1/50 balance reads, alerts once and places once room is back (${modeLabel})`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: NOW });
      const capEvents = [];
      const onTrade = (event) => { if (event.type === 'cap_reached') capEvents.push(event); };
      tradeEvents.on('trade', onTrade);
      t.after(() => tradeEvents.off('trade', onTrade));
      const config = { maxAssetExposure: 3, maxCycleBuys: 20 };
      const { api, calls, logs, positionState } = makeLadderFund(config, {
        cashPacing: makeCashPacing(pacingOn),
        riskManager: createRiskManager('coinbase', { ...REGIME_DEFAULTS, ...config, maxUsdcDeployed: 500 }, 'BTC-USD'),
      });
      // Filled ladders hold the position, and a first rung of about 0.5 no longer fits under 3.
      positionState.totalAsset = 2.9;
      positionState.ladderActive = true;

      for (let i = 0; i < TICKS; i++) await api.evaluateEntryTrigger();

      assert.equal(balanceReads(calls), 1);
      assert.ok(!calls.some((call) => Array.isArray(call) && call[0] === 'placeLadderOrders'));
      assert.equal(logs.length, 1);
      assert.match(logs[0][1], /asset_cap_exceeded/);
      assert.equal(capEvents.length, 1);

      t.mock.timers.setTime(NOW + LADDER_PLAN_COOLDOWN_MS);
      for (let i = 0; i < TICKS; i++) await api.evaluateEntryTrigger();
      assert.equal(balanceReads(calls), 2);
      assert.equal(logs.length, 1);
      assert.equal(capEvents.length, 1);

      positionState.totalAsset = 1; // A take-profit sold part of it
      t.mock.timers.setTime(NOW + LADDER_PLAN_COOLDOWN_MS * 2);
      await api.evaluateEntryTrigger();
      assert.equal(balanceReads(calls), 3);
      assert.ok(calls.some((call) => Array.isArray(call) && call[0] === 'placeLadderOrders'));
    });

    it(`too few order slots make 1/50 balance reads and log once per episode (${modeLabel})`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: NOW });
      const { api, calls, logs, live, positionState } = makeLadderFund({ maxOpenOrders: 10 }, {
        cashPacing: makeCashPacing(pacingOn),
      });
      let open = 8;
      live.orderExecutor.getPendingCounts = () => ({ entries: 0, ladderEntries: 0, bodies: 0, total: open });
      const refusals = () => logs.filter(([, message]) => message.includes('Insufficient order slots')).length;
      const placements = () => calls.filter((call) => Array.isArray(call) && call[0] === 'placeLadderOrders').length;
      const tickAt = async (time) => {
        t.mock.timers.setTime(time);
        for (let i = 0; i < TICKS; i++) await api.evaluateEntryTrigger();
      };

      await tickAt(NOW);
      assert.equal(balanceReads(calls), 1);
      assert.equal(refusals(), 1);
      assert.equal(placements(), 0);

      await tickAt(NOW + LADDER_PLAN_COOLDOWN_MS);
      assert.equal(balanceReads(calls), 2);
      assert.equal(refusals(), 1);

      // A cycle reset clears the pause at once and starts a new episode.
      api.resetCycleLatches();
      await tickAt(NOW + LADDER_PLAN_COOLDOWN_MS);
      assert.equal(balanceReads(calls), 3);
      assert.equal(refusals(), 2);

      // Room is back after the pause: the ladder is placed, which ends the episode.
      open = 0;
      await api.evaluateEntryTrigger();
      assert.equal(placements(), 0);
      t.mock.timers.setTime(NOW + LADDER_PLAN_COOLDOWN_MS * 2);
      await api.evaluateEntryTrigger();
      assert.equal(placements(), 1);

      // The same refusal returning is logged again.
      positionState.pendingLadderOrders = [];
      positionState.ladderActive = false;
      open = 8;
      await tickAt(NOW + LADDER_PLAN_COOLDOWN_MS * 3);
      assert.equal(refusals(), 3);

      // So is one returning after a ladder placed by the operator's rebuild.
      positionState.pendingLadderOrders = [{ orderId: 'rebuilt', price: 99, sizeUsdc: 50, ladderIndex: 0 }];
      await tickAt(NOW + LADDER_PLAN_COOLDOWN_MS * 4);
      positionState.pendingLadderOrders = [];
      await tickAt(NOW + LADDER_PLAN_COOLDOWN_MS * 5);
      assert.equal(refusals(), 4);
    });

    it(`a budget warning does not hide a later ladder refusal, nor one refusal another (${modeLabel})`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: NOW });
      let allocated = 500;
      let levels = [];
      const { api, logs, live } = makeLadderFund({ maxOpenOrders: 10 }, {
        cashPacing: makeCashPacing(pacingOn),
        getAllocatedCapital: () => allocated,
        buildLadderFromMarket: () => ({ levels, lowerBound: 98, lowerBoundPct: 2, totalBudget: 0, athDistance: 0 }),
      });
      live.orderExecutor.getPendingCounts = () => ({ entries: 0, ladderEntries: 0, bodies: 0, total: 9 });
      // Without pacing this logs the exhausted budget.
      await api.evaluateEntryTrigger();
      allocated = 0;
      await api.evaluateEntryTrigger();
      levels = [{ index: 0, price: 99, sizeUsdc: 50, assetQty: 0.5, distancePct: 1 }];
      t.mock.timers.setTime(NOW + LADDER_PLAN_COOLDOWN_MS);
      await api.evaluateEntryTrigger();
      levels = [];
      t.mock.timers.setTime(NOW + LADDER_PLAN_COOLDOWN_MS * 2);
      await api.evaluateEntryTrigger();

      const messages = logs.map(([, message]) => message).filter((message) => !message.includes('Insufficient budget'));
      assert.deepEqual(messages.map((message) => message.match(/0 levels|order slots/)?.[0]), ['0 levels', 'order slots', '0 levels']);
    });
  }

  it('the pause after a refused ladder does not hold back the Cash Pacing single order', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    let allocated = 0;
    const { api, calls } = makeLadderFund({ maxOpenOrders: 1 }, {
      cashPacing: makeCashPacing(true),
      getAllocatedCapital: () => allocated,
    });
    await api.evaluateEntryTrigger();
    allocated = 485;
    t.mock.timers.setTime(NOW + 1000);
    await api.evaluateEntryTrigger();
    assert.ok(calls.some((call) => Array.isArray(call) && call[0] === 'placeEntryBid'));
  });

  it('preserves Cash Pacing reactive fallback when pacedShareTooSmall(remainingBudget) is true', async () => {
    // Remaining budget $15 >= minOrderSize ($1), but paced share (50% = $7.50) < baseSizeUsdc ($10).
    const { api, calls } = makeLadderFund({}, {
      cashPacing: makeCashPacing(true),
      getAllocatedCapital: () => 485,
    });

    await api.evaluateEntryTrigger();
    assert.ok(calls.some((call) => Array.isArray(call) && call[0] === 'placeEntryBid'));
    assert.ok(!calls.some((call) => Array.isArray(call) && call[0] === 'placeLadderOrders'));
  });
});
