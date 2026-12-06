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
const { createTpPlacement } = require('../src/regime-tp-placement');
const { createPositionSizer } = require('../src/position-sizer');
const { createInitialRegimePositionState } = require('../src/regime-state-store');
const celestialHierarchy = require('../src/celestial-hierarchy');
const { roundPrice } = require('../src/volatility-utils');
const { PLACEMENT_RETRY_DELAY_MS } = require('../src/timing-constants');
const { REGIME_DEFAULTS } = require('../shared/regime-fields.mjs');

/** @typedef {import('../src/regime-tp-placement').TpPlacementExecutor} TpPlacementExecutor */

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

const body = (orderId, qty, price) => celestialHierarchy.createNewBody(
  { assetQty: qty, costBasis: qty * price, avgPrice: price }, orderId
);

const make = (overrides = {}) => {
  const calls = [];
  const config = { ...REGIME_DEFAULTS, holdbackRatio: 0.5, feeRate: 0.001, tpMult: 1, tpMinPercent: 1, tpMaxPercent: 5 };
  const positionState = createInitialRegimePositionState();
  const positionSizer = createPositionSizer('coinbase', config);
  /** @type {{orderExecutor: TpPlacementExecutor, marketState: {recentSwing: number, lastPrice: number},
   *   priceIncrement: number, productDetails: Pick<import('../src/types').ProductIncrements, 'baseIncrement'|'baseMinSize'>|null}} */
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
  };
  const deps = {
    exchange: 'coinbase', baseCurrency: 'BTC', isDryRun: false, config, logger: noopLogger,
    positionState,
    fillLedger: {
      annotateFillsByOrderIds: (ids, annotation) => { calls.push(['annotateFillsByOrderIds', [...ids], annotation]); },
      getCurrentCycleFills: () => [],
    },
    regimeDetector: { getMode: () => /** @type {const} */ ('HARVEST') },
    getMacroRegime: () => null,
    positionSizer,
    tpPlacementInFlight: new Set(), dustWaitLoggedQty: new Map(),
    getOrderExecutor: () => live.orderExecutor,
    getMarketState: () => live.marketState,
    getPriceIncrement: () => live.priceIncrement,
    getProductDetails: () => live.productDetails,
    saveLiveStateGuarded: (reason) => { calls.push(['saveLiveStateGuarded', reason]); return true; },
    ...overrides,
  };
  const {
    regimeDetector, getMacroRegime, tpPlacementInFlight, dustWaitLoggedQty, getMarketState,
    getProductDetails, saveLiveStateGuarded,
    ...core
  } = deps;
  const api = createTpPlacement({
    core, regimeDetector, getMacroRegime, tpPlacementInFlight, dustWaitLoggedQty, getMarketState,
    getProductDetails, saveLiveStateGuarded,
  });
  return { api, calls, config, positionState, positionSizer, live, deps };
};

describe('createTpPlacement (issue #1980)', () => {
  it('exposes the engine-facing TP placement functions', () => {
    const { api } = make();
    assert.deepEqual(Object.keys(api).sort(), [
      'calculateDynamicTpPercent', 'linkBodyBuysToTp', 'placeBodyTp', 'placeBodyTpWithRetry',
      'placeTakeProfitOrder', 'planBodyTp', 'sizeBodyTpAt',
    ]);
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
    assert.equal(api.calculateDynamicTpPercent(), 5); // clamped to the maximum
    let macroRegime = null;
    const macro = make({ getMacroRegime: () => macroRegime });
    macro.live.marketState = { recentSwing: 2, lastPrice: 100 };
    assert.equal(macro.api.calculateDynamicTpPercent(), 2);
    macroRegime = { getMultipliers: () => ({ tpMult: 1.5 }) };
    assert.equal(macro.api.calculateDynamicTpPercent(), 3);
    macroRegime = null;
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
    const { api, calls, positionState } = make();
    const first = body('buy-1', 0.4, 100);
    const second = body('buy-2', 0.4, 100);
    positionState.celestialBodies = [first, second];
    let yieldNow = false;
    const placing = api.placeTakeProfitOrder({ yieldWhile: () => yieldNow });
    yieldNow = true;
    await placing;
    assert.deepEqual(calls.filter((call) => call[0] === 'placeBodyTpOrder').map((call) => call[3]), [first.id]);
    assert.equal(second.tpOrderId, null);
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

  it('uses the fee floor when dynamic markup is lower for a mid-size satellite', () => {
    const { api, config } = make();
    config.tpMinPercent = 0.1;
    config.tpMaxPercent = 15;
    const b = body('buy-1', 0.02, 50_000);

    const plan = api.planBodyTp(b);

    // 0.2% round-trip fees plus $0.01 on a $1,000 cost basis, grossed up for 50% holdback.
    assert.ok('sellQty' in plan);
    assert.equal(plan.tpPrice, 50_201);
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
    const { createOrphanGate } = require('../src/orphan-gate');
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
    const { createOrphanGate } = require('../src/orphan-gate');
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
  /** @param {Omit<import('../src/recovery-targets').RecoveryLevels, 'asOf'> & {asOf?: number}} [levels] */
  const withLevels = (levels = LEVELS) => ({ getMacroRegime: () => ({ getMultipliers: () => ({ tpMult: 1 }), getRecoveryLevels: () => ({ asOf: 1, ...levels }) }) });
  /** @param {Partial<import('../src/celestial-hierarchy').CelestialBody>} [over] */
  const body = (over = {}) => ({
    ...celestialHierarchy.createNewBody({ assetQty: 1, costBasis: 100, avgPrice: 100 }, 'buy-r'),
    id: 'body-r', buyOrders: [], sourceOrderIds: [], ...over,
  });
  /** @param {Partial<import('../src/recovery-targets').RecoveryState>} [over]
   * @returns {import('../src/recovery-targets').RecoveryState}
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
