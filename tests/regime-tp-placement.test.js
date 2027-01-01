// @ts-check
// Issue #1980: take-profit placement lives in regime-tp-placement.js. Pins the
// factory's contract in isolation — the exposed surface, the sell size a body
// TP is placed for (body quantity less the planned holdback), the order of the
// executor call, the ownership handoff and the buy-link annotation, the
// engine-owned in-flight guard, the zero-body no-op (the legacy single TP is
// retired, #2576), and the call-time accessors for the bindings the engine reassigns. Engine-level
// behavior stays covered by the body-TP, merge, reconcile and startup suites
// that drive a real engine.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createTpPlacement } = require('../src/regime/regime-tp-placement');
const { createPositionSizer } = require('../src/regime/position-sizer');
const { createInitialRegimePositionState } = require('../src/regime/regime-state-store');
const celestialHierarchy = require('../src/regime/celestial-hierarchy');
const { roundPrice } = require('../src/regime/volatility-utils');
const { PLACEMENT_RETRY_DELAY_MS } = require('../src/timing-constants');
const { REGIME_DEFAULTS } = require('../shared/regime-fields.mjs');

/** @typedef {import('../src/regime/regime-tp-placement').TpPlacementExecutor} TpPlacementExecutor */

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

const body = (orderId, qty, price) => celestialHierarchy.createNewBody(
  { assetQty: qty, costBasis: qty * price, avgPrice: price }, orderId
);

const make = (overrides = {}) => {
  const calls = [];
  const config = { ...REGIME_DEFAULTS, holdbackRatio: 0.5, feeRate: 0.001, tpMult: 1, tpMinPercent: 1, tpMaxPercent: 5 };
  const positionState = createInitialRegimePositionState();
  const positionSizer = createPositionSizer('coinbase', config);
  /** @type {{orderExecutor: TpPlacementExecutor, marketState: {recentSwing: number, lastPrice: number, bid?: number, ask?: number, lastUpdate?: number},
   *   priceIncrement: number, productDetails: Pick<import('../src/types').ProductIncrements, 'baseIncrement'|'baseMinSize'>|null,
   *   macroRegime: {getMultipliers: () => {tpMult: number}, getRecoveryLevels: () => import('../src/regime/recovery-targets').RecoveryLevels}|null}} */
  const live = {
    orderExecutor: {
      placeBodyTpOrder: async (sellQty, tpPrice, bodyId, avgPrice, opts) => {
        calls.push(['placeBodyTpOrder', sellQty, tpPrice, bodyId, avgPrice]);
        if (opts.onAccepted) opts.onAccepted({ orderId: 'tp-1' });
        return { success: true, orderId: 'tp-1' };
      },
      cancelBodyTpOrder: async () => { throw new Error('Unexpected TP cancellation'); },
    },
    marketState: { recentSwing: 0, lastPrice: 100 },
    priceIncrement: 0.01,
    productDetails: null,
    macroRegime: null,
  };
  const deps = {
    exchange: 'coinbase', baseCurrency: 'BTC', isDryRun: false, config, logger: noopLogger,
    positionState,
    fillLedger: {
      annotateFillsByOrderIds: (ids, annotation) => { calls.push(['annotateFillsByOrderIds', [...ids], annotation]); },
      getCurrentCycleFills: () => [],
    },
    regimeDetector: { getMode: () => /** @type {const} */ ('HARVEST') },
    positionSizer,
    tpPlacementInFlight: new Set(),
    getOrderExecutor: () => live.orderExecutor,
    getPriceIncrement: () => live.priceIncrement,
    saveLiveStateGuarded: (reason) => { calls.push(['saveLiveStateGuarded', reason]); return true; },
    macroRegime: undefined,
    ...overrides,
  };
  const {
    regimeDetector, saveLiveStateGuarded, macroRegime: macroOver,
    ...ctxRest
  } = deps;
  if (macroOver !== undefined) live.macroRegime = macroOver;
  const ctx = {
    ...ctxRest,
    get marketState() { return live.marketState; },
    get macroRegime() { return live.macroRegime; },
    get productDetails() { return live.productDetails; },
  };
  const api = createTpPlacement({
    ctx, regimeDetector, saveLiveStateGuarded,
  });
  return { api, calls, config, positionState, positionSizer, live, deps };
};

describe('createTpPlacement (issue #1980)', () => {
  it('exposes the engine-facing TP placement functions', () => {
    const { api } = make();
    assert.deepEqual(Object.keys(api).sort(), [
      'calculateDynamicTpPercent', 'clearDustWaitLog', 'getDustWaitLoggedQty', 'linkBodyBuysToTp',
      'placeBodyTp', 'placeBodyTpWithRetry', 'placeTakeProfitOrder', 'planBodyTp',
      'sellFeeRateFor', 'setDustWaitLoggedQty', 'sizeBodyTpAt',
    ]);
  });

  it('cautionTpMult widens only the CAUTION take-profit and falls back to 1.5 when absent or invalid', () => {
    let mode = 'CAUTION';
    const { api, live, config } = make({ regimeDetector: { getMode: () => mode } });
    live.marketState = { recentSwing: 2, lastPrice: 100 };
    config.tpMaxPercent = 20;
    assert.equal(config.cautionTpMult, 1.5); // shared default reaches the config
    assert.equal(api.calculateDynamicTpPercent(), 3);
    delete config.cautionTpMult;
    assert.equal(api.calculateDynamicTpPercent(), 3);
    config.cautionTpMult = NaN;
    assert.equal(api.calculateDynamicTpPercent(), 3);
    config.cautionTpMult = 2;
    assert.equal(api.calculateDynamicTpPercent(), 4);
    mode = 'HARVEST';
    assert.equal(api.calculateDynamicTpPercent(), 2);
    mode = 'TREND';
    assert.equal(api.calculateDynamicTpPercent(), 1.6);
  });

  it('regime and macro multipliers apply to the clamped swing term and never go below the minimum (#3058)', () => {
    let mode = 'CAUTION';
    const { api, live, config } = make({ regimeDetector: { getMode: () => mode } });
    // Swing term 0.4% sits under the 1% minimum, as it usually does live.
    live.marketState = { recentSwing: 0.4, lastPrice: 100 };
    assert.equal(api.calculateDynamicTpPercent(), 1.5); // minimum × cautionTpMult
    config.cautionTpMult = 10;
    assert.equal(api.calculateDynamicTpPercent(), 5); // capped at the maximum
    config.cautionTpMult = 1.5;
    mode = 'TREND';
    assert.equal(api.calculateDynamicTpPercent(), 1); // narrowing stops at the minimum
    mode = 'HARVEST';
    assert.equal(api.calculateDynamicTpPercent(), 1); // unchanged from before
    live.macroRegime = { getMultipliers: () => ({ tpMult: 1.3 }), getRecoveryLevels: () => null };
    assert.equal(api.calculateDynamicTpPercent(), 1.3); // markup widens
    live.macroRegime = { getMultipliers: () => ({ tpMult: 0.7 }), getRecoveryLevels: () => null };
    assert.equal(api.calculateDynamicTpPercent(), 1); // decline stops at the minimum
    live.marketState = { recentSwing: 2, lastPrice: 100 };
    assert.equal(Number(api.calculateDynamicTpPercent().toFixed(10)), 1.4); // above the minimum it still narrows
    live.marketState = { recentSwing: 50, lastPrice: 100 };
    live.macroRegime = { getMultipliers: () => ({ tpMult: 1.3 }), getRecoveryLevels: () => null };
    assert.equal(api.calculateDynamicTpPercent(), 5); // a swing above the maximum is clamped first, then capped
  });

  it('the dynamic TP percent reads market state at call time, scales by regime and macro, and clamps', () => {
    let mode = 'HARVEST';
    const { api, live } = make({ regimeDetector: { getMode: () => mode } });
    assert.equal(api.calculateDynamicTpPercent(), 1); // no swing: the minimum
    live.marketState = { recentSwing: 2, lastPrice: 100 };
    assert.equal(api.calculateDynamicTpPercent(), 2);
    mode = 'CAUTION';
    assert.equal(api.calculateDynamicTpPercent(), 3);
    mode = 'TREND';
    assert.equal(api.calculateDynamicTpPercent(), 1.6);
    live.marketState = { recentSwing: 50, lastPrice: 100 };
    assert.equal(api.calculateDynamicTpPercent(), 4); // the maximum, then TREND's 0.8
    const macro = make();
    macro.live.marketState = { recentSwing: 2, lastPrice: 100 };
    assert.equal(macro.api.calculateDynamicTpPercent(), 2);
    macro.live.macroRegime = { getMultipliers: () => ({ tpMult: 1.5 }), getRecoveryLevels: () => null };
    assert.equal(macro.api.calculateDynamicTpPercent(), 3);
    macro.live.macroRegime = null;
    assert.equal(macro.api.calculateDynamicTpPercent(), 2);
  });

  it('a body TP is placed for the body quantity less the planned holdback, then adopted, saved and linked to its buys', async () => {
    const { api, calls, positionState, positionSizer, deps } = make();
    const b = body('buy-1', 0.4, 100);
    positionState.celestialBodies = [b];
    const tierCfg = celestialHierarchy.getTierConfig(b.tier);
    const { tpPercent } = celestialHierarchy.calculateBodyTpPercent(1, b.tier, 5);
    const tpPrice = roundPrice(100 * (1 + tpPercent / 100), 0.01);
    const expected = positionSizer.calculateTakeProfitSize(0.4, 100, tpPrice, tierCfg.holdbackScale);
    assert.ok(expected.holdbackQty > 0);
    assert.ok(expected.sellQty < b.assetQty);

    assert.equal(await api.placeBodyTp(b), true);
    assert.deepEqual(calls, [
      ['placeBodyTpOrder', expected.sellQty, tpPrice, b.id, 100],
      // Live mode persists ownership inside the placement handoff.
      ['saveLiveStateGuarded', 'body-tp-placed'],
      ['annotateFillsByOrderIds', ['buy-1'], { sellOrderId: 'tp-1', bodyId: b.id, bodyTier: b.tier }],
    ]);
    assert.equal(b.tpOrderId, 'tp-1');
    assert.equal(b.tpPrice, tpPrice);
    assert.equal(b.assetOnOrder, expected.sellQty);
    assert.equal(positionState.assetOnOrder, expected.sellQty);
    assert.equal(deps.tpPlacementInFlight.size, 0);

    // A body that already owns a TP is never placed twice.
    calls.length = 0;
    assert.equal(await api.placeBodyTp(b), false);
    assert.deepEqual(calls, []);
  });

  it('dry-run passes no ownership handoff and still adopts the accepted order', async () => {
    const seen = [];
    const { api, calls, positionState, live } = make({ isDryRun: true });
    live.orderExecutor = {
      ...live.orderExecutor,
      placeBodyTpOrder: async (sellQty, tpPrice, bodyId, avgPrice, opts) => { seen.push(opts.onAccepted); return { success: true, orderId: 'tp-dry' }; },
    };
    const b = body('buy-1', 0.4, 100);
    positionState.celestialBodies = [b];
    assert.equal(await api.placeBodyTp(b), true);
    assert.deepEqual(seen, [null]);
    assert.equal(b.tpOrderId, 'tp-dry');
    assert.ok(!calls.some((call) => call[0] === 'saveLiveStateGuarded'));
  });

  it('skips a body the engine-owned in-flight guard already holds and releases its own claim on failure', async () => {
    const { api, calls, positionState, live, deps } = make();
    const b = body('buy-1', 0.4, 100);
    positionState.celestialBodies = [b];
    deps.tpPlacementInFlight.add(b.id);
    assert.equal(await api.placeBodyTp(b), false);
    assert.deepEqual(calls, []);
    deps.tpPlacementInFlight.delete(b.id);
    live.orderExecutor.placeBodyTpOrder = async () => { throw new Error('exchange down'); };
    assert.equal(await api.placeBodyTp(b), false);
    assert.equal(b.tpOrderId, null);
    assert.equal(deps.tpPlacementInFlight.size, 0);
  });

  it('consumes the one-shot TP hints and applies an override above the floor', async () => {
    const { api, calls, positionState } = make();
    const b = body('buy-1', 0.4, 100);
    positionState.celestialBodies = [b];
    b._overrideTpPct = 3;
    b._maxTpPct = 2;
    assert.equal(await api.placeBodyTp(b), true);
    assert.equal(calls[0][2], 103);
    assert.equal('_overrideTpPct' in b, false);
    assert.equal('_maxTpPct' in b, false);
  });

  it('reads product details and the price increment at call time: a sub-minimum sell places the full body with no holdback', async () => {
    const { api, calls, positionState, live } = make();
    const b = body('buy-1', 0.29, 100);
    positionState.celestialBodies = [b];
    live.productDetails = { baseMinSize: '0.29', baseIncrement: '0.01' };
    live.priceIncrement = 0.5;
    assert.equal(await api.placeBodyTp(b), true);
    assert.deepEqual(calls[0].slice(0, 3), ['placeBodyTpOrder', 0.29, 101]);
    assert.equal(b.assetOnOrder, 0.29);
  });

  it('placeBodyTpWithRetry retries a failed placement once after the placement delay', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { api, positionState, live } = make();
    let attempts = 0;
    live.orderExecutor = {
      ...live.orderExecutor,
      placeBodyTpOrder: async () => {
        attempts += 1;
        return attempts === 1 ? { success: false, errorMessage: 'rejected' } : { success: true, orderId: 'tp-2' };
      },
    };
    const b = body('buy-1', 0.4, 100);
    positionState.celestialBodies = [b];
    const placed = api.placeBodyTpWithRetry(b, 'Test');
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(attempts, 1);
    t.mock.timers.tick(PLACEMENT_RETRY_DELAY_MS);
    assert.equal(await placed, true);
    assert.equal(attempts, 2);
    assert.equal(b.tpOrderId, 'tp-2');
  });

  it('the merge TP cap survives a failed first placement: the retry never plans above avg x (1 + cap)', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { api, calls, positionState, live } = make();
    let attempts = 0;
    live.orderExecutor = {
      ...live.orderExecutor,
      placeBodyTpOrder: async (sellQty, tpPrice, bodyId, avgPrice, opts) => {
        attempts += 1;
        calls.push(['placeBodyTpOrder', sellQty, tpPrice]);
        if (attempts === 1) return { success: false, errorMessage: 'transient' };
        if (opts.onAccepted) opts.onAccepted({ orderId: 'tp-capped' });
        return { success: true, orderId: 'tp-capped' };
      },
    };
    // Merged body average $95; a 3% automatic target would place at ~$97.85.
    live.marketState = { recentSwing: 0, lastPrice: 90 }; // below the target, so it rests as planned
    const b = body('merged-1', 1, 95);
    b._maxTpPct = 2;
    positionState.celestialBodies = [b];
    const placed = api.placeBodyTpWithRetry(b, 'Merge');
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(PLACEMENT_RETRY_DELAY_MS);
    assert.equal(await placed, true);
    assert.equal(attempts, 2);
    const placements = calls.filter((call) => call[0] === 'placeBodyTpOrder');
    assert.ok(placements[1][2] <= 95 * 1.02 + 1e-9, `retry TP ${placements[1][2]} exceeds the 2% merge cap`);
    assert.equal('_maxTpPct' in b, false);
  });

  it('the merge TP cap survives an early return (in-flight guard) and applies on the next placement', async () => {
    const { api, calls, positionState, deps, live } = make();
    live.marketState = { recentSwing: 0, lastPrice: 90 }; // below the target, so it rests as planned
    const b = body('merged-2', 1, 95);
    b._maxTpPct = 2;
    positionState.celestialBodies = [b];
    deps.tpPlacementInFlight.add(b.id);
    assert.equal(await api.placeBodyTp(b), false);
    assert.equal(b._maxTpPct, 2, 'hint must survive the early return');
    deps.tpPlacementInFlight.delete(b.id);
    assert.equal(await api.placeBodyTp(b), true);
    const placement = calls.find((call) => call[0] === 'placeBodyTpOrder');
    assert.ok(placement[2] <= 95 * 1.02 + 1e-9, `TP ${placement[2]} exceeds the 2% merge cap`);
    assert.equal('_maxTpPct' in b, false);
  });

  it('placeTakeProfitOrder places only the missing body TPs', async () => {
    const { api, calls, positionState } = make();
    const covered = body('buy-1', 0.4, 100);
    covered.tpOrderId = 'tp-existing';
    const missing = body('buy-2', 0.4, 100);
    positionState.celestialBodies = [covered, missing];
    await api.placeTakeProfitOrder();
    assert.deepEqual(calls.filter((call) => call[0] === 'placeBodyTpOrder').map((call) => call[3]), [missing.id]);
    assert.equal(covered.tpOrderId, 'tp-existing');
    assert.equal(missing.tpOrderId, 'tp-1');
  });

  it('with no bodies it places no sell, even with asset no body owns in the position (#2576)', async () => {
    const { api, calls, positionState, live } = make();
    let placements = 0;
    live.orderExecutor = {
      placeBodyTpOrder: async () => { placements += 1; throw new Error('Unexpected TP placement'); },
      cancelBodyTpOrder: async () => { placements += 1; throw new Error('Unexpected TP cancellation'); },
    };
    positionState.celestialBodies = [];
    positionState.totalAsset = 0.4;
    positionState.totalCostBasis = 40;
    positionState.avgCostBasis = 100;
    await api.placeTakeProfitOrder();
    assert.equal(placements, 0, 'the executor is never asked to place or cancel anything');
    assert.deepEqual(calls, []);
    assert.equal('activeTpOrderId' in positionState, false);
  });

  it('stops before the next body once yieldWhile turns true', async () => {
    const { api, calls, positionState, live } = make();
    const first = body('buy-1', 0.4, 100);
    const second = body('buy-2', 0.4, 100);
    positionState.celestialBodies = [first, second];
    let yieldNow = false;
    const basePlace = live.orderExecutor.placeBodyTpOrder;
    live.orderExecutor = {
      ...live.orderExecutor,
      placeBodyTpOrder: async (sellQty, tpPrice, bodyId, avgPrice, opts) => {
        yieldNow = true;
        return basePlace(sellQty, tpPrice, bodyId, avgPrice, opts);
      },
    };
    await api.placeTakeProfitOrder({ yieldWhile: () => yieldNow });
    assert.deepEqual(calls.filter((call) => call[0] === 'placeBodyTpOrder').map((call) => call[3]), [first.id]);
    assert.equal(second.tpOrderId, null);
  });

  it('placeTakeProfitOrder runs missing body placements in parallel capped at concurrency 5', async () => {
    const { api, positionState, live } = make();
    const bodies = Array.from({ length: 8 }, (_, i) => body(`buy-par-${i}`, 0.4, 100));
    positionState.celestialBodies = bodies;
    let inFlight = 0;
    let maxInFlight = 0;
    live.orderExecutor = {
      ...live.orderExecutor,
      placeBodyTpOrder: async (_sellQty, _tpPrice, bodyId, _avgPrice, opts) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        const orderId = `tp-${bodyId}`;
        if (opts.onAccepted) opts.onAccepted({ orderId });
        return { success: true, orderId };
      },
    };

    await api.placeTakeProfitOrder();

    assert.equal(maxInFlight, 5, `expected max concurrency 5, got ${maxInFlight}`);
    for (const b of bodies) {
      assert.equal(b.tpOrderId, `tp-${b.id}`);
    }
  });

  it('placeTakeProfitOrder skips unstarted bodies when yieldWhile turns true mid-wave', async () => {
    const { api, positionState, live } = make();
    const bodies = Array.from({ length: 8 }, (_, i) => body(`buy-yield-${i}`, 0.4, 100));
    positionState.celestialBodies = bodies;
    let yieldNow = false;
    const started = [];
    /** @type {PromiseWithResolvers<void>} */
    const gate = Promise.withResolvers();
    live.orderExecutor = {
      ...live.orderExecutor,
      placeBodyTpOrder: async (_sellQty, _tpPrice, bodyId, _avgPrice, opts) => {
        started.push(bodyId);
        await gate.promise;
        const orderId = `tp-${bodyId}`;
        if (opts.onAccepted) opts.onAccepted({ orderId });
        return { success: true, orderId };
      },
    };

    const placing = api.placeTakeProfitOrder({ yieldWhile: () => yieldNow });
    await Promise.resolve();
    assert.equal(started.length, 5, 'first wave of 5 workers is in flight');
    yieldNow = true;
    gate.resolve();
    await placing;

    assert.equal(started.length, 5, 'unstarted bodies 5..7 are skipped once yieldWhile is true');
    for (let i = 0; i < 5; i++) assert.equal(bodies[i].tpOrderId, `tp-${bodies[i].id}`);
    for (let i = 5; i < 8; i++) assert.equal(bodies[i].tpOrderId, null);
  });

  it('placeTakeProfitOrder drains in-flight workers and rethrows firstError on unexpected rejection', async () => {
    const bodies = Array.from({ length: 8 }, (_, i) => body(`buy-err-${i}`, 0.4, 100));
    const { api, positionState, live } = make({
      fillLedger: {
        annotateFillsByOrderIds: (_ids, annotation) => {
          if (annotation.bodyId === bodies[1].id) {
            throw new Error('boom-tp-placement');
          }
        },
        getCurrentCycleFills: () => [],
      },
    });
    positionState.celestialBodies = bodies;
    const started = [];
    const settled = [];
    /** @type {PromiseWithResolvers<void>} */
    const gate = Promise.withResolvers();
    live.orderExecutor = {
      ...live.orderExecutor,
      placeBodyTpOrder: async (_sellQty, _tpPrice, bodyId, _avgPrice, opts) => {
        started.push(bodyId);
        if (bodyId === bodies[1].id) {
          await new Promise((r) => setTimeout(r, 5));
          const orderId = `tp-${bodyId}`;
          if (opts.onAccepted) opts.onAccepted({ orderId });
          return { success: true, orderId };
        }
        await gate.promise;
        settled.push(bodyId);
        const orderId = `tp-${bodyId}`;
        if (opts.onAccepted) opts.onAccepted({ orderId });
        return { success: true, orderId };
      },
    };

    const placing = api.placeTakeProfitOrder();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(started.length, 5, 'only first wave of 5 workers started');
    gate.resolve();

    await assert.rejects(placing, /boom-tp-placement/);
    assert.equal(settled.length, 4, 'all 4 non-failing in-flight workers drained cleanly');
    assert.equal(started.length, 5, 'unstarted bodies 5..7 were not dispatched');
  });
});

// Startup recovery matches an orphaned engine TP to the body it was sized for
// (planBodyTp for the planned price, sizeBodyTpAt for the size at the order's
// own price), so both must agree exactly with what placeBodyTp places.
describe('planBodyTp / sizeBodyTpAt agree with placeBodyTp', () => {
  const cases = /** @type {const} */ ([
    ['holdback split', 0.4, null],
    ['sub-minimum full-body fallback', 0.29, { baseMinSize: '0.29', baseIncrement: '0.01' }],
  ]);
  for (const [label, qty, productDetails] of cases) {
    it(`${label}: the plan is the placement, and planning has no side effects`, async () => {
      const { api, calls, positionState, live } = make();
      live.productDetails = productDetails;
      const b = body('buy-1', qty, 100);
      positionState.celestialBodies = [b];

      const plan = api.planBodyTp(b);
      assert.ok('sellQty' in plan);
      assert.deepEqual(calls, [], 'planning places, saves and links nothing');
      assert.equal(b.tpOrderId, null);
      const size = api.sizeBodyTpAt(b, plan.tpPrice);
      assert.ok('sellQty' in size);
      assert.deepEqual(size.sellQty, plan.sellQty);

      assert.equal(await api.placeBodyTp(b), true);
      assert.deepEqual(calls[0].slice(0, 3), ['placeBodyTpOrder', plan.sellQty, plan.tpPrice]);
    });
  }

  it('prices a target the market has already passed at the best ask, and one tick over the last trade when no ask is known', () => {
    const { api, live } = make();
    const b = body('buy-1', 1, 100); // 1% target = $101
    live.marketState = { recentSwing: 0, lastPrice: 100.5 };
    assert.equal(api.planBodyTp(b).tpPrice, 101, 'a target above the market is untouched');
    live.marketState = { recentSwing: 0, lastPrice: 103.2, bid: 103.19, ask: 103.25 };
    const atAsk = api.planBodyTp(b);
    assert.ok('sellQty' in atAsk);
    assert.equal(atAsk.tpPrice, 103.25);
    assert.ok(Math.abs(atAsk.finalTpPct - 3.25) < 1e-9);
    live.marketState = { recentSwing: 0, lastPrice: 103.2 };
    assert.equal(api.planBodyTp(b).tpPrice, 103.21);
    // A stale quote (from before a drop) never lifts the target.
    live.marketState = { recentSwing: 0, lastPrice: 103.2, ask: 103.25, lastUpdate: Date.now() - 10 * 60_000 };
    assert.equal(api.planBodyTp(b).tpPrice, 101);
    live.marketState = { recentSwing: 0, lastPrice: 103.2 };
    // The pure target (recovery floor, operator "sell now") ignores the market.
    assert.equal(api.planBodyTp(b, { mayCross: true }).tpPrice, 101);
  });

  it('places post-only, and re-prices above a fresh quote when the exchange rejects the sell as crossing', async () => {
    const quotes = [{ bid: 104, ask: 104.05 }, { bid: 105, ask: 105.1 }];
    const { api, calls, positionState, live } = make({
      productId: 'BTC-USD', getAdapter: () => ({ getBidAsk: async () => quotes.shift() }),
    });
    const seen = [];
    live.orderExecutor = {
      ...live.orderExecutor,
      placeBodyTpOrder: async (sellQty, tpPrice, bodyId, avgPrice, opts) => {
        seen.push([tpPrice, opts.postOnly]);
        if (seen.length < 3) return { success: false, errorMessage: 'INVALID_LIMIT_PRICE_POST_ONLY', postOnlyRejected: true };
        if (opts.onAccepted) opts.onAccepted({ orderId: 'tp-rest' });
        return { success: true, orderId: 'tp-rest' };
      },
    };
    live.marketState = { recentSwing: 0, lastPrice: 103, bid: 103, ask: 103.05 };
    const b = body('buy-1', 1, 100);
    positionState.celestialBodies = [b];
    assert.equal(await api.placeBodyTp(b), true);
    // First at the known ask, then 1 bp and 2 bp over each fresh ask, rounded up to the tick.
    assert.deepEqual(seen, [[103.05, true], [104.07, true], [105.13, true]]);
    assert.equal(b.tpPrice, 105.13);
    assert.equal(calls.filter((c) => c[0] === 'saveLiveStateGuarded').length, 1);
  });

  it('re-prices from the market state when the fresh quote is unavailable', async () => {
    const { api, positionState, live } = make({
      productId: 'BTC-USD',
      getAdapter: () => ({ getBidAsk: async () => { throw Object.assign(new Error('no quote'), { code: 'PRICE_UNAVAILABLE' }); } }),
    });
    const prices = [];
    live.orderExecutor = {
      ...live.orderExecutor,
      placeBodyTpOrder: async (sellQty, tpPrice) => {
        prices.push(tpPrice);
        return prices.length < 2 ? { success: false, errorMessage: 'post only', postOnlyRejected: true } : { success: true, orderId: 'tp-rest' };
      },
    };
    live.marketState = { recentSwing: 0, lastPrice: 103, bid: 103, ask: 103.05 };
    const b = body('buy-1', 1, 100);
    positionState.celestialBodies = [b];
    assert.equal(await api.placeBodyTp(b), true);
    assert.deepEqual(prices, [103.05, 103.07]);
  });

  it('gives up after three post-only rejections and leaves the body without a TP for the reconcile tick', async () => {
    const { api, positionState, live } = make();
    let attempts = 0;
    live.orderExecutor = {
      ...live.orderExecutor,
      placeBodyTpOrder: async () => { attempts += 1; return { success: false, errorMessage: 'post only', postOnlyRejected: true }; },
    };
    const b = body('buy-1', 1, 100);
    positionState.celestialBodies = [b];
    assert.equal(await api.placeBodyTp(b), false);
    assert.equal(attempts, 4);
    assert.equal(b.tpOrderId ?? null, null);
  });

  it('an operator sell-now placement keeps its price below the market and is not post-only', async () => {
    const { api, positionState, live } = make();
    const seen = [];
    live.orderExecutor = {
      ...live.orderExecutor,
      placeBodyTpOrder: async (sellQty, tpPrice, bodyId, avgPrice, opts) => {
        seen.push([tpPrice, opts.postOnly]);
        if (opts.onAccepted) opts.onAccepted({ orderId: 'tp-now' });
        return { success: true, orderId: 'tp-now' };
      },
    };
    live.marketState = { recentSwing: 0, lastPrice: 103, bid: 103, ask: 103.05 };
    const b = body('buy-1', 1, 100);
    b._overrideTpPct = 2;
    b._tpMayCross = true;
    positionState.celestialBodies = [b];
    assert.equal(await api.placeBodyTp(b), true);
    assert.deepEqual(seen, [[102, false]]);
    assert.equal('_tpMayCross' in b, false, 'the one-shot hint is consumed');
  });

  it('prices a sell-now edit with the taker rate, since it may cross the book', () => {
    const { api, config } = make({ getFeeRate: () => 0, getTakerFeeRate: () => 0.0032 });
    delete config.feeRate;
    const b = body('buy-1', 0.02, 50_000);
    // A 0.1% target clears a 0% maker fee but not a 0.32% taker fee.
    const resting = api.planBodyTp(b, { overrideTpPct: 0.1, mayCross: true });
    const now = api.planBodyTp(b, { overrideTpPct: 0.1, sellNow: true });
    assert.ok('sellQty' in resting && 'sellQty' in now);
    assert.ok(Math.abs(resting.tpPrice - 50_050) < 0.5, `resting target ${resting.tpPrice}`);
    assert.ok(now.tpPrice > 50_300, `sell-now floor ${now.tpPrice} must clear the taker fee`);
    assert.ok(now.sellQty * now.tpPrice * (1 - 0.0032) - b.costBasis >= 0.01);
    assert.equal(api.sellFeeRateFor(b), 0);
    assert.equal(api.sellFeeRateFor(b, true), 0.0032);
  });

  it('prices the fee floor with the account fee tier when no feeRate is configured', () => {
    // Merged-style body (fees baked into avgPrice), so only the sell fee moves the floor.
    const planAt = (accountRate) => {
      const { api, config } = make({ getFeeRate: () => accountRate });
      delete config.feeRate;
      config.tpMinPercent = 0.1;
      config.tpMaxPercent = 15;
      const b = body('buy-1', 0.02, 50_000);
      const plan = api.planBodyTp(b);
      assert.ok('sellQty' in plan);
      assert.ok(plan.sellQty * plan.tpPrice * (1 - accountRate) - b.costBasis >= 0.01, `no profit at ${accountRate}`);
      return plan.tpPrice;
    };
    const intro = planAt(0.005);
    const advanced = planAt(0.001);
    const vip = planAt(0.0006);
    // 0.5% sell fee grossed up for 50% holdback is about 1.0% over the average.
    assert.ok(intro > 50_500 && intro < 50_520, `expected a floor near 50503, got ${intro}`);
    assert.ok(advanced > 50_100 && advanced < 50_115, `expected a floor near 50101, got ${advanced}`);
    assert.ok(vip < advanced, 'a lower tier lowers the floor');
  });

  it('uses the fee floor when dynamic markup is lower for a mid-size satellite', () => {
    const { api, config } = make();
    config.tpMinPercent = 0.1;
    config.tpMaxPercent = 15;
    // Unmerged satellite with 0.1% buy fee baked into costBasis ($1,001) but not avgPrice ($50,000).
    const b = celestialHierarchy.createNewBody(
      { totalSize: 0.02, totalValue: 1000, totalFees: 1, avgPrice: 50_000 }, 'buy-1'
    );

    const plan = api.planBodyTp(b);

    // 0.1% actual buy fee + 0.1% sell fee + $0.01 on $1,000 notional, grossed up for 50% holdback.
    assert.ok('sellQty' in plan);
    assert.ok(plan.tpPrice > 50_200 && plan.tpPrice <= 50_210, `expected round-trip fee floor near 50206, got ${plan.tpPrice}`);
    assert.ok(plan.sellQty * plan.tpPrice * (1 - config.feeRate) - b.costBasis >= 0.01);
    assert.ok(plan.holdbackQty >= 0.00000001);
  });

  it('honors a 1% manual TP for a mid-size satellite', () => {
    const { api, config } = make();
    config.tpMaxPercent = 15;
    const b = { ...body('buy-1', 0.02, 50_000), manualTpPct: 1 };

    const plan = api.planBodyTp(b);

    assert.ok('sellQty' in plan);
    assert.equal(plan.tpPrice, 50_500);
  });

  for (const baseIncrement of ['1', '0.00000001']) {
    it(`holdbackRatio 0 sells the whole body at the configured target (baseIncrement ${baseIncrement}, #2991)`, () => {
      const { api, live, config } = make();
      config.holdbackRatio = 0;
      live.productDetails = { baseIncrement, baseMinSize: baseIncrement };
      const b = body('buy-1', 100, 100);

      const plan = api.planBodyTp(b);

      assert.ok('sellQty' in plan);
      assert.equal(plan.sellQty, 100);
      assert.equal(plan.holdbackQty, 0);
      assert.equal(plan.tpPrice, 101); // the 1% target, not bumped
      const size = api.sizeBodyTpAt(b, plan.tpPrice);
      assert.ok('sellQty' in size);
      assert.equal(size.sellQty, 100);
      assert.equal(size.holdbackQty, 0);
    });
  }

  it('sizeBodyTpAt reports dust when even the full body is below the exchange minimum', () => {
    const { api, live } = make();
    live.productDetails = { baseMinSize: '0.3', baseIncrement: '0.01' };
    assert.equal('dust' in api.sizeBodyTpAt(body('buy-1', 0.29, 100), 101), true);
  });

  it('planBodyTp reports why no TP would be placed', () => {
    const { api, live } = make();
    live.productDetails = { baseMinSize: '0.3', baseIncrement: '0.01' };
    assert.equal(api.planBodyTp(body('buy-1', 0.29, 100)).skip, 'dust');
  });

  it('linkBodyBuysToTp links every source buy of the body to the TP in one write', () => {
    const { api, calls } = make();
    const b = body('buy-1', 0.4, 100);
    b.buyOrders.push({ orderId: 'buy-2' }, { orderId: 'core-migration' });
    api.linkBodyBuysToTp(b, 'tp-9');
    assert.deepEqual(calls, [['annotateFillsByOrderIds', ['buy-1', 'buy-2'], { sellOrderId: 'tp-9', bodyId: b.id, bodyTier: b.tier }]]);
  });
});

describe('a body detached while its TP placement was in flight (review round 1)', () => {
  for (const [label, outcome, level] of /** @type {const} */ ([
    ['cancelled cleanly', { cancelled: true, filled: false, filledSize: 0 }, 'info'],
    ['unresolved', { cancelled: false, filled: false, filledSize: 0 }, 'warn'],
  ])) {
    it(`never takes the accepted order; the order is cancelled as an orphan (${label})`, async () => {
      const logs = [];
      const logger = { info: (m) => logs.push(['info', m]), warn: (m) => logs.push(['warn', m]), error: (m) => logs.push(['error', m]), debug() {} };
      const { api, calls, positionState, live } = make({ logger });
      const b = body('buy-1', 0.4, 100);
      positionState.celestialBodies = [b];
      const cancels = [];
      live.orderExecutor = {
        ...live.orderExecutor,
        placeBodyTpOrder: async (sellQty, tpPrice, bodyId, avgPrice, opts) => {
          positionState.celestialBodies = []; // merged away / closed while the POST was in flight
          if (opts.onAccepted) await opts.onAccepted({ orderId: 'tp-late' });
          return { success: true, orderId: 'tp-late' };
        },
        cancelBodyTpOrder: async (bodyId, orderId) => { cancels.push([bodyId, orderId]); return outcome; },
      };

      assert.equal(await api.placeBodyTp(b), false);
      assert.equal(b.tpOrderId, null, 'a detached body never owns the order');
      assert.ok(!calls.some(c => c[0] === 'annotateFillsByOrderIds'));
      assert.deepEqual(calls.filter(c => c[0] === 'saveLiveStateGuarded'),
        outcome.cancelled ? [] : [['saveLiveStateGuarded', 'detached-body-tp-gated']]);
      assert.deepEqual(cancels, [[b.id, 'tp-late']]);
      assert.ok(logs.some(([l, m]) => l === level && m.includes('tp-late'.slice(0, 8))), JSON.stringify(logs));
    });
  }

  it('round 5: an unresolved cancel adds a zero-candidate gate entry, so the cancel is retried and the order released automatically', async () => {
    const { createOrphanGate } = require('../src/storage/orphan-gate');
    const gate = {};
    const saves = [];
    const { api, positionState, live } = make({
      orphanGate: gate,
      saveLiveStateGuarded: (reason) => {
        saves.push([reason, gate.get('tp-late')]);
        return true;
      },
    });
    Object.assign(gate, createOrphanGate({ positionState, logger: noopLogger, exchange: 'coinbase', productId: 'BTC-USDC', baseCurrency: 'BTC' }));
    const b = body('buy-1', 0.4, 100);
    const other = body('buy-2', 0.4, 100);
    positionState.celestialBodies = [b, other];
    live.orderExecutor = {
      ...live.orderExecutor,
      placeBodyTpOrder: async (sellQty, tpPrice, bodyId, avgPrice, opts) => {
        positionState.celestialBodies = [other];
        if (opts.onAccepted) await opts.onAccepted({ orderId: 'tp-late' });
        return { success: true, orderId: 'tp-late' };
      },
      cancelBodyTpOrder: async () => ({ cancelled: false, filled: false, filledSize: 0.1 }),
    };
    assert.equal(await api.placeBodyTp(b), false);
    assert.deepEqual(positionState.orphanGate.orders['tp-late'].matchedBodyIds, [], 'sized for no live body');
    assert.deepEqual(saves, [['detached-body-tp-gated', gate.get('tp-late')]]);
    assert.equal(saves[0][1].maxExecuted, 0.1);
    assert.equal(gate.blocks(other.id), false, 'it blocks nothing');
  });

  it('round 5: a clean cancel adds no gate entry', async () => {
    const { createOrphanGate } = require('../src/storage/orphan-gate');
    const gate = {};
    const { api, positionState, live } = make({ orphanGate: gate });
    Object.assign(gate, createOrphanGate({ positionState, logger: noopLogger, exchange: 'coinbase', productId: 'BTC-USDC', baseCurrency: 'BTC' }));
    const b = body('buy-1', 0.4, 100);
    positionState.celestialBodies = [b];
    live.orderExecutor = {
      ...live.orderExecutor,
      placeBodyTpOrder: async () => { positionState.celestialBodies = []; return { success: true, orderId: 'tp-late' }; },
      cancelBodyTpOrder: async () => ({ cancelled: true, filled: false, filledSize: 0 }),
    };
    assert.equal(await api.placeBodyTp(b), false);
    assert.equal(positionState.orphanGate, undefined);
  });
});

describe('recovery targets in planBodyTp', () => {
  const LEVELS = { ema200h: 103, ema20d: 104, ema50d: 120, asOf: 1 };
  // A neutral macro TP multiplier, as with no macro: calculateDynamicTpPercent reads it.
  /** @param {Omit<import('../src/regime/recovery-targets').RecoveryLevels, 'asOf'> & {asOf?: number}} [levels] */
  const withLevels = (levels = LEVELS) => ({ macroRegime: { getMultipliers: () => ({ tpMult: 1 }), getRecoveryLevels: () => ({ asOf: 1, ...levels }) } });
  /** @param {Partial<import('../src/regime/celestial-hierarchy').CelestialBody>} [over] */
  const body = (over = {}) => ({
    ...celestialHierarchy.createNewBody({ assetQty: 1, costBasis: 100, avgPrice: 100 }, 'buy-r'),
    id: 'body-r', buyOrders: [], sourceOrderIds: [], ...over,
  });
  /** @param {Partial<import('../src/regime/recovery-targets').RecoveryState>} [over]
   * @returns {import('../src/regime/recovery-targets').RecoveryState}
   */
  const rec = (over = {}) => ({ source: 'ema20d', targetPrice: 112, strandedAt: 1, updatedAt: 1, ...over });
  const on = (h) => { h.config.recoveryTargetsEnabled = true; h.config.recoveryStrandedPct = 10; h.live.marketState.lastPrice = 85; return h; };

  it('leaves plans byte-identical with the setting off', () => {
    const h = make(withLevels());
    h.live.marketState.lastPrice = 85;
    const baseline = h.api.planBodyTp(body());
    const plan = h.api.planBodyTp(body({ recovery: rec() }));
    assert.deepEqual(plan, baseline);
    assert.equal('recovery' in plan, false);
  });

  it('strands a body at the lowest level above its floor', () => {
    const plan = on(make(withLevels())).api.planBodyTp(body());
    assert.equal(plan.tpPrice, 103);
    assert.deepEqual({ ...plan.recovery, strandedAt: 0, updatedAt: 0 }, { source: 'ema200h', targetPrice: 103, strandedAt: 0, updatedAt: 0 });
  });

  it('ignores the tier max TP', () => {
    const plan = on(make(withLevels({ ema200h: 99, ema20d: 112, ema50d: 130 }))).api.planBodyTp(body());
    assert.equal(plan.tpPrice, 112);
  });

  it('carries the recovery state on a full-body fallback plan too', () => {
    const h = on(make(withLevels()));
    h.live.productDetails = { baseMinSize: '1', baseIncrement: '0.01' };
    const plan = h.api.planBodyTp(body());
    assert.equal(plan.tpPrice, 103);
    assert.equal(plan.holdbackQty, 0);
    assert.equal(plan.recovery.source, 'ema200h');
  });

  it('lets a manual target win', () => {
    const plan = on(make(withLevels())).api.planBodyTp(body({ manualTpPct: 2, recovery: rec() }));
    assert.equal(plan.tpPrice, 102);
    assert.equal('recovery' in plan, false);
  });

  it('beats the merge cap', () => {
    assert.equal(on(make(withLevels())).api.planBodyTp(body({ recovery: rec() }), { mergeMaxTpPct: 1 }).tpPrice, 112);
  });

  it('never prices below the floor', () => {
    const h = on(make(withLevels()));
    const floor = h.api.planBodyTp(body(), { overrideTpPct: 0 }).tpPrice;
    const plan = h.api.planBodyTp(body({ recovery: rec({ source: 'ema200h', targetPrice: 100.05 }) }));
    assert.equal(plan.tpPrice, floor);
    assert.equal(plan.recovery.source, 'floor');
  });

  it('keeps a stranded target on a re-place with no fresh levels', () => {
    const plan = on(make(withLevels({ ema200h: null, ema20d: null, ema50d: null }))).api.planBodyTp(body({ recovery: rec() }));
    assert.equal(plan.tpPrice, 112);
  });

  it('does not strand with an expected level missing, without a price, or in dry-run', () => {
    const missing = on(make(withLevels({ ...LEVELS, ema20d: null })));
    assert.equal('recovery' in missing.api.planBodyTp(body()), false);
    missing.config.longTermBiasEnabled = false;
    assert.equal(missing.api.planBodyTp(body()).recovery.source, 'ema200h');
    const noPrice = on(make(withLevels()));
    noPrice.live.marketState.lastPrice = 0;
    assert.equal('recovery' in noPrice.api.planBodyTp(body()), false);
    assert.equal('recovery' in on(make({ ...withLevels(), isDryRun: true })).api.planBodyTp(body()), false);
  });

  it('recomputes a reshape without rising above its cap', () => {
    const pending = rec({ source: 'ema50d', targetPrice: 110, reshapePending: true });
    const lower = on(make(withLevels({ ema200h: 99, ema20d: 104, ema50d: 115 }))).api.planBodyTp(body({ recovery: pending }));
    assert.equal(lower.tpPrice, 104);
    assert.equal(lower.recovery.source, 'ema20d');
    assert.equal('reshapePending' in lower.recovery, false);
    const capped = on(make(withLevels({ ema200h: 99, ema20d: 99.5, ema50d: 115 }))).api.planBodyTp(body({ recovery: pending }));
    assert.equal(capped.tpPrice, 110);
    const waiting = on(make(withLevels({ ema200h: 103, ema20d: null, ema50d: null }))).api.planBodyTp(body({ recovery: pending }));
    assert.equal(waiting.tpPrice, 110);
    assert.equal(waiting.recovery.reshapePending, true);
  });

  it('persists the recovery state only when the exchange accepts the TP', async () => {
    const h = on(make(withLevels()));
    const accepted = body();
    h.positionState.celestialBodies = [accepted];
    assert.equal(await h.api.placeBodyTp(accepted), true);
    assert.equal(accepted.recovery.source, 'ema200h');
    assert.equal(accepted.tpPrice, 103);
    const rejected = body({ id: 'body-x' });
    h.positionState.celestialBodies.push(rejected);
    h.live.orderExecutor.placeBodyTpOrder = async () => ({ success: false, error: 'rejected' });
    assert.equal(await h.api.placeBodyTp(rejected), false);
    assert.equal('recovery' in rejected, false);
  });

  it('drops the recovery state when a manual target lands while the placement is in flight', async () => {
    const h = on(make(withLevels()));
    const target = body();
    h.positionState.celestialBodies = [target];
    h.live.orderExecutor.placeBodyTpOrder = async (_qty, _price, _id, _avg, opts) => {
      target.manualTpPct = 5;
      if (opts.onAccepted) opts.onAccepted({ orderId: 'tp-1' });
      return { success: true, orderId: 'tp-1' };
    };
    assert.equal(await h.api.placeBodyTp(target), true);
    assert.equal(target.tpOrderId, 'tp-1');
    assert.equal('recovery' in target, false, 'a manual target always wins over a recovery target');
  });

  it('hands the body back as a manual target at the placed price when the setting turns off while the placement is in flight', async () => {
    const h = on(make(withLevels()));
    const target = body();
    h.positionState.celestialBodies = [target];
    h.live.orderExecutor.placeBodyTpOrder = async (_qty, _price, _id, _avg, opts) => {
      h.config.recoveryTargetsEnabled = false; // the operator saves settings mid-POST
      if (opts.onAccepted) opts.onAccepted({ orderId: 'tp-1' });
      return { success: true, orderId: 'tp-1' };
    };
    assert.equal(await h.api.placeBodyTp(target), true);
    assert.equal(target.tpOrderId, 'tp-1');
    assert.equal(target.tpPrice, 103);
    assert.equal('recovery' in target, false, 'no recovery target with the setting off');
    assert.ok(Math.abs(target.manualTpPct - 3) < 1e-9, `manualTpPct ${target.manualTpPct}: the sell stays where it was placed`);
    assert.equal(h.api.planBodyTp(target).tpPrice, 103, 'a later re-place keeps that price');
  });
});

describe('planBodyTp feeFloorPct and fullQtyFallback rescue (#2813)', () => {
  it('merged bodies use buyFeeGap=0 instead of double-counting buy fees, while clearing $0.01 net P&L', () => {
    const { api, config } = make();
    config.feeRate = 0.006;
    config.holdbackRatio = 0.7;
    config.tpMinPercent = 0.1;
    config.tpMaxPercent = 15;

    // Two unmerged buys at $50,000 with 0.6% buy fee ($30 each) merged into a Planet (holdbackScale=1.10 -> h=0.77).
    const a = celestialHierarchy.createNewBody({ totalSize: 0.1, totalValue: 5000, totalFees: 30, avgPrice: 50_000 }, 'buy-a');
    const b = celestialHierarchy.createNewBody({ totalSize: 0.1, totalValue: 5000, totalFees: 30, avgPrice: 50_000 }, 'buy-b');
    const merged = celestialHierarchy.mergeBodies(a, b, 100_000); // 10.06% of capital -> planet
    assert.equal(merged.tier, 'planet');
    assert.equal(merged.avgPrice, merged.costBasis / merged.assetQty);

    const plan = api.planBodyTp(merged);
    assert.ok('sellQty' in plan);

    // Single-side sell-fee floor at h=0.77 is ~2.625% (~$51,620), whereas the old double-counted
    // 2*feeRatePerSide floor was 5.218% (~$52,924).
    const effHoldback = Math.min(config.holdbackRatio * celestialHierarchy.getTierConfig(merged.tier).holdbackScale, 0.95);
    const oldDoubleFeeFloorPrice = merged.avgPrice * (1 + ((2 * config.feeRate) + (0.01 / merged.costBasis)) / (1 - effHoldback));
    assert.ok(plan.tpPrice < oldDoubleFeeFloorPrice - 1000, `expected merged TP ${plan.tpPrice} well below double-fee floor ${oldDoubleFeeFloorPrice}`);
    assert.ok(plan.sellQty * plan.tpPrice * (1 - config.feeRate) - merged.costBasis >= 0.01);
  });

  it('merged body with high holdback (0.95) and 1% fee clears $0.01 without exhausting bumps', () => {
    const { api, config } = make();
    config.feeRate = 0.01;
    config.holdbackRatio = 0.95;
    config.tpMinPercent = 0.1;
    config.tpMaxPercent = 30;

    const a = celestialHierarchy.createNewBody({ totalSize: 1, totalValue: 50_000, totalFees: 500, avgPrice: 50_000 }, 'buy-a');
    const b = celestialHierarchy.createNewBody({ totalSize: 1, totalValue: 50_000, totalFees: 500, avgPrice: 50_000 }, 'buy-b');
    const merged = celestialHierarchy.mergeBodies(a, b, 500_000);

    const plan = api.planBodyTp(merged);
    assert.ok('sellQty' in plan);
    assert.ok(plan.sellQty * plan.tpPrice * (1 - config.feeRate) - merged.costBasis >= 0.01);
  });

  it('unmerged bodies cover actual buy fees (even when higher than config.feeRate) + sell fee + $0.01', () => {
    const { api, config } = make();
    config.feeRate = 0.004;
    config.holdbackRatio = 0.5;
    config.tpMinPercent = 0.1;
    config.tpMaxPercent = 15;

    // Unmerged satellite that paid 0.6% taker buy fee while config sell fee is 0.4%.
    const takerBuy = celestialHierarchy.createNewBody(
      { totalSize: 0.02, totalValue: 1000, totalFees: 6, avgPrice: 50_000 }, 'buy-taker'
    );
    const takerPlan = api.planBodyTp(takerBuy);
    assert.ok('sellQty' in takerPlan);
    // Required floor covers 0.6% actual buy fee + 0.4% sell fee + $0.01 over (1-0.004)*(1-0.5) => ~2.01% (~$51,005).
    assert.ok(takerPlan.tpPrice >= 51_000, `expected taker buy fee covered (>=51000), got ${takerPlan.tpPrice}`);
    assert.ok(takerPlan.sellQty * takerPlan.tpPrice * (1 - config.feeRate) - takerBuy.costBasis >= 0.01);

    // Unmerged satellite with 0 buy fees only needs to cover 0.4% sell fee + $0.01 => ~0.805% (~$50,403).
    const zeroBuyFee = celestialHierarchy.createNewBody(
      { totalSize: 0.02, totalValue: 1000, totalFees: 0, avgPrice: 50_000 }, 'buy-zero-fee'
    );
    const zeroPlan = api.planBodyTp(zeroBuyFee);
    assert.ok('sellQty' in zeroPlan);
    assert.ok(zeroPlan.tpPrice < 50_500, `expected zero-buy-fee TP < 50500, got ${zeroPlan.tpPrice}`);
    assert.ok(zeroPlan.sellQty * zeroPlan.tpPrice * (1 - config.feeRate) - zeroBuyFee.costBasis >= 0.01);
  });

  it('Recovery Targets floorPlan on a stranded merged planet uses buyFeeGap=0 instead of double-counting buy fees', () => {
    const levels = { ema200h: 52_000, ema20d: 53_000, ema50d: 55_000, asOf: 1 };
    const { api, config, live } = make({
      macroRegime: { getMultipliers: () => ({ tpMult: 1 }), getRecoveryLevels: () => levels },
    });
    config.feeRate = 0.006;
    config.holdbackRatio = 0.7;
    config.tpMinPercent = 0.1;
    config.tpMaxPercent = 15;
    config.recoveryTargetsEnabled = true;
    config.recoveryStrandedPct = 10;
    live.marketState.lastPrice = 42_000;

    const a = celestialHierarchy.createNewBody({ totalSize: 0.1, totalValue: 5000, totalFees: 30, avgPrice: 50_000 }, 'buy-a');
    const b = celestialHierarchy.createNewBody({ totalSize: 0.1, totalValue: 5000, totalFees: 30, avgPrice: 50_000 }, 'buy-b');
    const planet = celestialHierarchy.mergeBodies(a, b, 100_000);
    assert.equal(planet.tier, 'planet');

    // Old double-counted floor was ~$52,924 (above ema200h=$52,000, forcing source='floor');
    // new single-side floor is ~$51,620 (below ema200h=$52,000), so recovery picks ema200h.
    const plan = api.planBodyTp(planet);
    assert.ok('sellQty' in plan);
    assert.equal(plan.tpPrice, 52_000);
    assert.equal(plan.recovery?.source, 'ema200h');
    assert.ok(plan.sellQty * plan.tpPrice * (1 - config.feeRate) - planet.costBasis >= 0.01);
  });

  it('rescues a small body qualifying for fullQtyFallback from negative_pnl and places full qty', async () => {
    const { api, calls, config, positionState, positionSizer, live } = make();
    config.feeRate = 0.004;
    config.holdbackRatio = 0.9;
    config.tpMinPercent = 1;
    config.tpMaxPercent = 2;
    live.productDetails = { baseMinSize: '0.001', baseIncrement: '0.00000001' };

    const small = celestialHierarchy.createNewBody(
      { totalSize: 0.001, totalValue: 50, totalFees: 0.05, avgPrice: 50_000 }, 'buy-small'
    );
    positionState.celestialBodies = [small];

    // Pre-fallback holdback sell qty at capped 2% ($51,000) would lose money (< $0.01).
    const rawAtCap = positionSizer.calculateTakeProfitSize(small.assetQty, small.avgPrice, 51_000, 1);
    assert.ok(rawAtCap.sellQty < 0.001, 'holdback pushes raw sellQty below baseMinSize');
    assert.ok(rawAtCap.sellQty * 51_000 * (1 - config.feeRate) - small.costBasis < 0.01, 'pre-fallback sellQty is negative_pnl');

    // planBodyTp must evaluate sizeBodyTpAt() before rejecting so fullQtyFallback rescues it.
    const plan = api.planBodyTp(small);
    assert.ok('sellQty' in plan);
    assert.equal(plan.sellQty, 0.001);
    assert.equal(plan.holdbackQty, 0);
    assert.ok(plan.fullQtyFallback, 'expected fullQtyFallback metadata');
    assert.ok(plan.sellQty * plan.tpPrice * (1 - config.feeRate) - small.costBasis >= 0.01);

    assert.equal(await api.placeBodyTp(small), true);
    assert.deepEqual(calls[0].slice(0, 3), ['placeBodyTpOrder', 0.001, plan.tpPrice]);
  });

  it('skips with full_qty_negative_pnl when even fullQtyFallback cannot clear $0.01', () => {
    const { api, config, live } = make();
    config.feeRate = 0.004;
    config.holdbackRatio = 0.9;
    config.tpMinPercent = 0.1;
    config.tpMaxPercent = 0.1;
    live.productDetails = { baseMinSize: '0.001', baseIncrement: '0.00000001' };

    const small = celestialHierarchy.createNewBody(
      { totalSize: 0.001, totalValue: 50, totalFees: 0.2, avgPrice: 50_000 }, 'buy-unprofitable'
    );
    const plan = api.planBodyTp(small);
    assert.equal(plan.skip, 'full_qty_negative_pnl');
    assert.equal(plan.fullQty, 0.001);
    assert.ok(plan.fullPnl < 0.01);
  });
});

// #2915: the TP fee floor priced the sell fee at the configured rate (10 bps
// when unset), so a body bought on a higher fee tier could be planned below
// break-even. The sell fee now uses the body's own observed buy fee rate when
// that is higher, read from its raw ledger fills.
describe('planBodyTp prices the sell fee at the observed rate when above the configured one (#2915)', () => {
  /** A fill ledger stub holding `fills` for getFillsForOrder. */
  const ledgerWith = (fills) => ({
    annotateFillsByOrderIds: () => {},
    getCurrentCycleFills: () => [],
    getFillsForOrder: (orderId) => fills.filter((f) => f.orderId === orderId),
  });
  const buyFill = (orderId, quoteAmount, netFee, extra = {}) => ({
    orderId, side: 'buy', quoteAmount, netFee, feeAsset: 'USDC', ...extra,
  });
  /** An unmerged body that paid `fee` USDC to buy 0.02 BTC at $50,000. */
  const feeBody = (orderId, fee) => celestialHierarchy.createNewBody(
    { totalSize: 0.02, totalValue: 1000, totalFees: fee, avgPrice: 50_000 }, orderId
  );
  const withConfig = (fills, configPatch) => {
    const h = make({ fillLedger: ledgerWith(fills) });
    Object.assign(h.config, { tpMinPercent: 0.1, tpMaxPercent: 15 }, configPatch);
    if (!('feeRate' in configPatch)) delete h.config.feeRate;
    return h;
  };
  const netOf = (plan, feeRate) => plan.sellQty * plan.tpPrice * (1 - feeRate);

  it('a body with 0.6% buy fees and no config.feeRate clears its cost net of a 0.6% sell fee', () => {
    const b = feeBody('buy-1', 6);
    const before = withConfig([], {}).api.planBodyTp(b);
    assert.ok('sellQty' in before);
    assert.ok(netOf(before, 0.006) < b.costBasis, 'the 10 bps assumption planned below break-even');

    const plan = withConfig([buyFill('buy-1', 1000, 6)], {}).api.planBodyTp(b);
    assert.ok('sellQty' in plan);
    assert.ok(netOf(plan, 0.006) >= b.costBasis + 0.01, `net ${netOf(plan, 0.006)} vs cost ${b.costBasis}`);
    const proratedCost = b.costBasis * plan.sellQty / b.assetQty;
    assert.ok(netOf(plan, 0.006) - proratedCost >= 0.01);
    assert.ok(plan.holdbackQty > 0, 'the holdback split is kept');
  });

  it('a merged body reads the rate from every source buy, since its avgPrice already holds the fees', () => {
    const a = feeBody('buy-a', 6);
    const c = feeBody('buy-c', 6);
    const merged = celestialHierarchy.mergeBodies(a, c, 100_000);
    const fills = [buyFill('buy-a', 1000, 6), buyFill('buy-c', 600, 3.6), buyFill('buy-c', 400, 2.4)];
    const plan = withConfig(fills, {}).api.planBodyTp(merged);
    assert.ok('sellQty' in plan);
    assert.ok(netOf(plan, 0.006) >= merged.costBasis + 0.01);
    assert.ok(netOf(withConfig([], {}).api.planBodyTp(merged), 0.006) < merged.costBasis + 0.01);
  });

  it('a zero-fee body with feeRate: 0 plans the same TP as today', () => {
    const b = feeBody('buy-1', 0);
    const today = withConfig([], { feeRate: 0 }).api.planBodyTp(b);
    assert.deepEqual(withConfig([buyFill('buy-1', 1000, 0)], { feeRate: 0 }).api.planBodyTp(b), today);
  });

  it('a body on a 10 bps tier, or one paid a rebate, plans the same TP as today', () => {
    const b = feeBody('buy-1', 1);
    const today = withConfig([], {}).api.planBodyTp(b);
    assert.ok('sellQty' in today);
    assert.deepEqual(withConfig([buyFill('buy-1', 1000, 1)], {}).api.planBodyTp(b), today);
    assert.deepEqual(withConfig([buyFill('buy-1', 1000, 0.4)], {}).api.planBodyTp(b), today);
    const rebated = feeBody('buy-r', 0);
    assert.deepEqual(withConfig([buyFill('buy-r', 1000, -0.5)], {}).api.planBodyTp(rebated),
      withConfig([], {}).api.planBodyTp(rebated));
  });

  it('ignores sell fills and fees charged in the base asset', () => {
    const b = feeBody('buy-1', 1);
    const today = withConfig([], {}).api.planBodyTp(b);
    const fills = [
      buyFill('buy-1', 1000, 1),
      buyFill('buy-1', 1000, 50, { side: 'sell' }),
      buyFill('buy-1', 1000, 50, { feeAsset: 'BTC' }),
    ];
    assert.deepEqual(withConfig(fills, {}).api.planBodyTp(b), today);
  });

  it('an accepted TP the adapter repriced under break-even at the observed rate is cancelled', async () => {
    const h = withConfig([buyFill('buy-1', 1000, 6)], {});
    const b = feeBody('buy-1', 6);
    h.positionState.celestialBodies = [b];
    const plan = h.api.planBodyTp(b);
    assert.ok('sellQty' in plan);
    // At this price the sell nets exactly its cost after 0.6%, but ~$5 profit at 10 bps.
    const limitPrice = b.costBasis / (plan.sellQty * 0.994);
    assert.ok(limitPrice < plan.tpPrice);
    const cancels = [];
    h.live.orderExecutor = {
      placeBodyTpOrder: async (sellQty, tpPrice, bodyId, avgPrice, opts) => {
        if (opts.onAccepted) opts.onAccepted({ orderId: 'tp-1', limitPrice });
        return { success: true, orderId: 'tp-1', limitPrice };
      },
      cancelBodyTpOrder: async (bodyId, orderId) => {
        cancels.push(orderId);
        return { cancelled: true, filled: false, filledSize: 0 };
      },
    };
    assert.equal(await h.api.placeBodyTp(b), false);
    assert.deepEqual(cancels, ['tp-1']);
    assert.equal(b.tpOrderId, null);
  });
});

// #2989: a buy whose fee the exchange charged in the base asset delivers
// size - fee to the wallet, while body.assetQty stays the gross quantity (the
// ledger charges that fee to reserves). A TP must never try to sell more base
// than the wallet holds for the body, even with no holdback to absorb it.
describe('TP sell size is capped at the base the wallet holds after base-asset buy fees (#2989)', () => {
  const ledgerWith = (fills) => ({
    annotateFillsByOrderIds: () => {},
    getCurrentCycleFills: () => [],
    getFillsForOrder: (orderId) => fills.filter((f) => f.orderId === orderId),
  });
  /** A buy fill of `size` BTC at $50,000 that paid `baseFee` BTC as its fee. */
  const baseFeeBuy = (orderId, size, baseFee) => ({
    orderId, side: 'buy', size, quoteAmount: size * 50_000, feeAsset: 'BTC', netFee: -baseFee,
  });
  const btcBody = (orderId, qty) => celestialHierarchy.createNewBody(
    { totalSize: qty, totalValue: qty * 50_000, totalFees: 0, avgPrice: 50_000 }, orderId
  );
  const withFills = (fills, configPatch = {}) => {
    const h = make({ fillLedger: ledgerWith(fills) });
    Object.assign(h.config, { tpMinPercent: 1, tpMaxPercent: 5 }, configPatch);
    h.live.productDetails = { baseMinSize: '0.00001', baseIncrement: '0.00000001' };
    return h;
  };

  it('with holdbackRatio 0 the TP sells assetQty less the base fee, and the placed order matches', async () => {
    const b = btcBody('buy-1', 0.02);
    const { api, calls, positionState } = withFills([baseFeeBuy('buy-1', 0.02, 0.00002)], { holdbackRatio: 0 });
    const plan = api.planBodyTp(b);
    assert.ok('sellQty' in plan);
    assert.equal(plan.sellQty, 0.01998);
    assert.equal(plan.holdbackQty, 0.00002);
    positionState.celestialBodies = [b];
    assert.equal(await api.placeBodyTp(b), true);
    assert.equal(calls[0][1], 0.01998);
  });

  it('a full-quantity fallback sells the held quantity, not the gross body', () => {
    const b = btcBody('buy-small', 0.002);
    const { api, live } = withFills([baseFeeBuy('buy-small', 0.002, 0.000002)], { holdbackRatio: 0.9, tpMaxPercent: 2 });
    live.productDetails = { baseMinSize: '0.00199', baseIncrement: '0.00000001' };
    const plan = api.planBodyTp(b);
    assert.ok('sellQty' in plan);
    assert.ok(plan.fullQtyFallback, 'expected fullQtyFallback');
    assert.equal(plan.sellQty, 0.001998);
    assert.equal(plan.fullQtyFallback.fullQty, 0.001998);
  });

  it('floors the capped quantity to the base increment', () => {
    const b = btcBody('buy-1', 0.02);
    const { api, live } = withFills([baseFeeBuy('buy-1', 0.02, 0.0000234)], { holdbackRatio: 0 });
    live.productDetails = { baseMinSize: '0.0001', baseIncrement: '0.0001' };
    const sized = api.sizeBodyTpAt(b, 51_000);
    assert.ok(!('dust' in sized));
    assert.equal(sized.sellQty, 0.0199);
  });

  it('leaves the plan unchanged when the holdback already covers the base fee', () => {
    const b = btcBody('buy-1', 0.02);
    const withFee = withFills([baseFeeBuy('buy-1', 0.02, 0.00000002)], { holdbackRatio: 0.5 }).api.planBodyTp(b);
    const without = withFills([], { holdbackRatio: 0.5 }).api.planBodyTp(b);
    assert.deepEqual(withFee, without);
  });

  it('a merged body reserves the base fee of every source buy', () => {
    const merged = celestialHierarchy.mergeBodies(btcBody('buy-a', 0.01), btcBody('buy-b', 0.01), 100_000);
    const fills = [baseFeeBuy('buy-a', 0.01, 0.00001), baseFeeBuy('buy-b', 0.006, 0.000006), baseFeeBuy('buy-b', 0.004, 0.000004)];
    const sized = withFills(fills, { holdbackRatio: 0 }).api.sizeBodyTpAt(merged, 51_000);
    assert.ok(!('dust' in sized));
    assert.equal(sized.sellQty, 0.01998);
  });

  it('split bodies sharing one source order each reserve only their own share of its fee', () => {
    const whole = btcBody('buy-1', 0.02);
    const half = (id) => ({
      ...whole, id, assetQty: 0.01, costBasis: 500,
      buyOrders: [{ ...whole.buyOrders[0], assetQty: 0.01, sizeUsdc: 500 }],
    });
    const { api } = withFills([baseFeeBuy('buy-1', 0.02, 0.00002)], { holdbackRatio: 0 });
    for (const b of [half('body-a'), half('body-b')]) {
      const sized = api.sizeBodyTpAt(b, 51_000);
      assert.ok(!('dust' in sized));
      assert.equal(sized.sellQty, 0.00999, `${b.id} sells its half less half the fee`);
    }
  });

  it('a sub-satoshi prorated fee floors the sell instead of rounding it away', () => {
    const whole = btcBody('buy-1', 0.03);
    const third = (id) => ({
      ...whole, id, assetQty: 0.01, costBasis: 500,
      buyOrders: [{ ...whole.buyOrders[0], assetQty: 0.01, sizeUsdc: 500 }],
    });
    const { api } = withFills([baseFeeBuy('buy-1', 0.03, 0.00000001)], { holdbackRatio: 0 });
    let sold = 0;
    for (const b of [third('body-a'), third('body-b'), third('body-c')]) {
      const sized = api.sizeBodyTpAt(b, 51_000);
      assert.ok(!('dust' in sized));
      assert.equal(sized.sellQty, 0.00999999);
      sold += sized.sellQty;
    }
    assert.ok(sold <= 0.03 - 0.00000001, 'the three sells fit in the fee-net wallet');
  });

  it('ignores quote fees and base-asset rebates', () => {
    const b = btcBody('buy-1', 0.02);
    const fills = [
      { orderId: 'buy-1', side: 'buy', size: 0.01, quoteAmount: 500, feeAsset: 'USDC', netFee: 1 },
      { orderId: 'buy-1', side: 'buy', size: 0.01, quoteAmount: 500, feeAsset: 'BTC', netFee: 0.00001 },
    ];
    const sized = withFills(fills, { holdbackRatio: 0 }).api.sizeBodyTpAt(b, 51_000);
    const plain = withFills([], { holdbackRatio: 0 }).api.sizeBodyTpAt(b, 51_000);
    assert.deepEqual(sized, plain);
  });
});
