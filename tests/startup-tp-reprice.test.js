// @ts-check
//
// Startup-level regression coverage for issue #726's delta review (round 5):
// the startup reprice pass (regime-engine.js, ~line 1824) cancels and
// re-places a body's TP that either exceeds the configured max TP% or was
// flagged `needsTpReprice` by extendPersistedBody (a manual buy grew the
// body's assetQty while the engine was stopped, with no adapter/executor
// available there to safely cancel the live TP itself).
//
// Two bugs fixed here:
//  1. The pass unconditionally skipped every body carrying a manual TP%
//     override (`body.manualTpPct != null`) BEFORE ever checking
//     needsTpReprice — so a manual-TP body extended while stopped kept its
//     undersized TP forever, and the flag never cleared. placeBodyTp
//     already reapplies body.manualTpPct whenever it re-places, so the
//     manual-TP skip must apply only to the overpriced-vs-max trigger, not
//     to needsTpReprice.
//  2. When the restore loop instead finds the old TP already gone from the
//     exchange (tpOrderId nulled, a fresh TP gets placed later already
//     sized from the current, already-grown assetQty), needsTpReprice must
//     be cleared too — otherwise the next restart does a needless
//     cancel-and-replace of a TP that's already correctly sized.
//
// Disk safety: throwaway pairs live under a disposable temp root, removed
// in after().
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');

const { createIsolatedDataDir } = require('./test-data-dir');
const isolatedData = createIsolatedDataDir('cm-startup-tp-reprice-test');

// The size optimizer persists per-pair into the SHARED data/config.json, so a
// throwaway pair would register itself as a real fund. Neutralize BEFORE
// regime-engine is required — it destructures updateRegimeConfig at load.
const configUtils = require('../src/config/config-utils');
const originalUpdateRegimeConfig = configUtils.updateRegimeConfig;
configUtils.updateRegimeConfig = () => configUtils.loadConfig();

// A fund's saved regime settings, overlaid per pair for the same reason:
// no throwaway pair is written to the shared config.json. regime-engine
// destructures getRegimeConfig at load too.
const originalGetRegimeConfig = configUtils.getRegimeConfig;
/** @type {Map<string, Record<string, unknown>>} */
const savedRegimeConfig = new Map();
configUtils.getRegimeConfig = (exchange, pair) => ({ ...originalGetRegimeConfig(exchange, pair), ...savedRegimeConfig.get(pair) });

// regime-engine's connectWebSocket() calls a REAL createWebSocketFeed(...) —
// stub it BEFORE requiring regime-engine (which destructures it at load) so
// start() never attempts a real network connection.
const websocketFeedModule = require('../src/websocket-feed');
const originalCreateWebSocketFeed = websocketFeedModule.createWebSocketFeed;
websocketFeedModule.createWebSocketFeed = () => ({ connect: () => {}, disconnect: () => {} });

const { createRegimeEngine } = require('../src/regime/regime-engine');
const { saveFundRegimeState } = require('../src/regime/regime-state-store');
const { createPositionSizer } = require('../src/regime/position-sizer');
const { getTierConfig } = require('../src/regime/celestial-hierarchy');

const engines = [];
after(async () => {
  // start() schedules production setInterval timers (state save, metrics,
  // reconcile) that _test.clearTimers() does not touch — only stop() clears
  // those, in its finally block.
  for (const eng of engines) {
    await eng.stop().catch(() => {});
    eng._test.clearTimers();
  }
  configUtils.updateRegimeConfig = originalUpdateRegimeConfig;
  configUtils.getRegimeConfig = originalGetRegimeConfig;
  websocketFeedModule.createWebSocketFeed = originalCreateWebSocketFeed;
  isolatedData.cleanup();
});

const TP_ORDER_ID = 'tp-manual-old';

/**
 * Minimal adapter covering everything a clean engine start() touches, plus
 * the per-test override for the restored body's TP order lookup.
 */
const makeAdapter = (over = {}) => ({
  getProductIncrements: async () => ({ baseMinSize: '0.0001', baseIncrement: '0.00000001', quoteIncrement: '0.01' }),
  getCurrentPrice: async () => 92000,
  getOpenOrders: async () => [],
  getAccountBalance: async () => ({ available: 0, hold: 0 }),
  getOrder: async (orderId) => (orderId === TP_ORDER_ID ? { status: 'OPEN', filledSize: 0 } : { status: 'OPEN', filledSize: 0 }),
  getOrderFills: async () => [],
  loadCredentials: () => ({ apiKey: 'test', apiSecret: 'test' }),
  ...over,
});

const makeBody = () => ({
  id: 'body-manual-1',
  tier: 'satellite',
  assetQty: 0.006, // already grown by extendPersistedBody while the engine was stopped
  avgPrice: 90333.33,
  costBasis: 542,
  tpOrderId: TP_ORDER_ID,
  tpPrice: 92700, // sized against the OLD (pre-extend) assetQty — now stale
  assetOnOrder: 0.004, // stale: the resting order was never resized to 0.006
  manualTpPct: 2.5, // operator-set override — must survive the reprice
  needsTpReprice: true, // set by extendPersistedBody (manual-trade-import.js)
  sourceOrderIds: ['buy-1', 'buy-1'],
  buyOrders: [
    { orderId: 'buy-1', price: 90000, assetQty: 0.005, sizeUsdc: 450 },
    { orderId: 'buy-1', price: 92000, assetQty: 0.001, sizeUsdc: 92 },
  ],
  mergeCount: 1,
});

const makeEngine = (pair, adapterOverrides, executorOverrides = {}) => {
  const cancels = [];
  const placed = [];
  const restores = [];
  const eng = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair }, {});
  eng._test.setAdapter(makeAdapter(adapterOverrides));
  eng._test.setOrderExecutor({
    setPriceIncrement: () => {},
    getPendingCounts: () => ({ total: 0 }),
    getOrderPlacedAt: () => null,
    isLadderOrder: () => false,
    restorePendingOrder: () => {},
    markSettled: () => {},
    checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
    handleOrderFill: () => {},
    restoreBodyTpOrder: (bodyId, tpOrderId, assetOnOrder, tpPrice, placedAt) => {
      restores.push({ bodyId, tpOrderId, assetOnOrder, tpPrice, placedAt });
    },
    cancelBodyTpOrder: async (bodyId, orderId) => { cancels.push(orderId); return { cancelled: true, filled: false, filledSize: 0 }; },
    placeBodyTpOrder: async (size, price) => { placed.push([size, price]); return { success: true, orderId: 'tp-manual-new' }; },
    removeBodyTracking: () => {},
    exportState: () => ({}),
    cancelAllEntries: async () => {},
    cancelAllLadderOrders: async () => {},
    handleOrderCancel: () => {},
    ...executorOverrides,
  });
  engines.push(eng);
  return { eng, cancels, placed, restores };
};

describe('startup TP reprice for a manual-TP body flagged needsTpReprice (issue #726 delta review, round 5)', () => {
  it('retains body TP tracking when status lookups are temporarily unavailable', async () => {
    const pendingRestores = [];
    const { eng, restores, cancels, placed } = makeEngine('__startup_tp_unknown__', {
      getOrder: async () => { throw new Error('exchange temporarily unavailable'); },
    }, {
      restorePendingOrder: (id, options) => pendingRestores.push({ id, ...options }),
    });
    const pos = eng._getPositionState();
    pos.lastEntryTime = 123456;
    pos.celestialBodies = [{ ...makeBody(), needsTpReprice: false }];

    assert.equal((await eng.start()).success, true);
    assert.deepEqual(pendingRestores.filter(r => r.type === 'take_profit'), [], 'no legacy single TP is restored');
    assert.equal(restores.length, 1);
    assert.equal(restores[0].tpOrderId, TP_ORDER_ID);
    assert.equal(restores[0].assetOnOrder, 0.004, 'retain the resting size, not the grown body size');
    assert.equal(eng._getPositionState().celestialBodies[0].tpOrderId, TP_ORDER_ID);
    assert.deepEqual(cancels, []);
    assert.deepEqual(placed, [], 'uncertainty must not produce a duplicate sell');
  });

  for (const status of ['FUTURE_STATUS', 'REJECTED']) {
    it(`retains TP ownership and defers reprice while ${status} execution is unresolved`, async () => {
      const { eng, cancels, placed } = makeEngine(`__startup_tp_${status.toLowerCase()}__`, {
        getOrder: async () => ({ status, filledSize: 0.001, averageFilledPrice: 92000 }),
        getOrderFills: async () => { throw new Error('fills unavailable'); },
      });
      const pos = eng._getPositionState();
      pos.celestialBodies = [makeBody()];

      assert.equal((await eng.start()).success, true);
      const restored = eng._getPositionState();
      assert.equal(restored.celestialBodies[0].tpOrderId, TP_ORDER_ID);
      assert.equal(restored.celestialBodies[0].needsTpReprice, true);
      assert.deepEqual(cancels, []);
      assert.deepEqual(placed, []);
    });
  }

  it('drops a saved legacy TP pointer a body owns, and restores all bodies before repricing (#2576)', async () => {
    const calls = [];
    const pair = '__startup_tp_owned__';
    const { eng } = makeEngine(pair, {}, {
      restorePendingOrder: () => assert.fail('a body-owned legacy TP must use body tracking'),
      restoreBodyTpOrder: (bodyId, orderId) => calls.push(`restore:${orderId}`),
      cancelBodyTpOrder: async (bodyId, orderId) => {
        calls.push(`cancel:${orderId}`);
        return { cancelled: true, filled: false, filledSize: 0 };
      },
      placeBodyTpOrder: async () => {
        calls.push('place');
        return { success: true, orderId: 'replacement-tp' };
      },
    });
    // A state saved by the release before #2576, with the body's TP also
    // recorded as the legacy single take-profit.
    saveFundRegimeState('coinbase', pair, {
      position: { ...eng._getPositionState(), activeTpOrderId: TP_ORDER_ID, lastTpPrice: 92700, assetOnOrder: 0.004,
        celestialBodies: [makeBody(), { ...makeBody(), id: 'body-sibling',
          tpOrderId: 'sibling-tp', needsTpReprice: false, sourceOrderIds: ['sibling-buy'],
          buyOrders: [{ orderId: 'sibling-buy', price: 90333.33, assetQty: 0.006, sizeUsdc: 542 }] }] },
      regime: null,
    });

    assert.equal((await eng.start()).success, true);
    assert.deepEqual(calls, [`restore:${TP_ORDER_ID}`, 'restore:sibling-tp', `cancel:${TP_ORDER_ID}`, 'place']);
    const live = eng._getPositionState();
    assert.equal('activeTpOrderId' in live, false);
    assert.equal('lastTpPrice' in live, false);
    assert.equal(live.celestialBodies[0].tpOrderId, 'replacement-tp');
    assert.equal(live.celestialBodies[0].needsTpReprice, false);
    assert.equal(live.celestialBodies[1].tpOrderId, 'sibling-tp');
  });

  it('cancels and re-places the TP at the grown assetQty, reapplies manualTpPct, and clears the flag', async () => {
    const { eng, cancels, placed, restores } = makeEngine('__test726reprice_a__');
    const pos = eng._getPositionState();
    pos.celestialBodies = [makeBody()];

    const result = await eng.start();
    assert.equal(result.success, true, `start() must succeed: ${result.error}`);

    // The restore loop found the old TP still live on the exchange first.
    assert.equal(restores.length, 1);
    assert.equal(restores[0].tpOrderId, TP_ORDER_ID);

    // The reprice pass then cancelled it and placed a new one — a manual-TP
    // override must NOT skip needsTpReprice.
    assert.deepEqual(cancels, [TP_ORDER_ID], 'the stale manual-TP body\'s TP must still be cancelled');
    assert.equal(placed.length, 1, 'a replacement TP must be placed');

    const body = eng._getPositionState().celestialBodies.find(b => b.id === 'body-manual-1');
    assert.equal(body.tpOrderId, 'tp-manual-new');
    assert.notEqual(body.tpOrderId, TP_ORDER_ID, 'the stale TP must not survive the reprice');
    assert.equal(body.needsTpReprice, false, 'the flag must clear once the reprice lands');
    assert.equal(body.manualTpPct, 2.5, 'the operator\'s manual override must survive the reprice');
    // placeBodyTp reapplies manualTpPct — the new TP price must reflect
    // 2.5% above avgPrice (90333.33), not whatever the dynamic/tier TP% is.
    const [, placedPrice] = placed[0];
    assert.ok(
      Math.abs(placedPrice - body.avgPrice * 1.025) < 1,
      `replacement TP must be priced at the manual 2.5% override, got ${placedPrice}`
    );
  });

  it('clears needsTpReprice without any cancel/replace when the old TP is already gone at boot', async () => {
    // The exchange reports the TP order as CANCELLED — the restore loop's
    // own "TP no longer on exchange" branch fires, nulls tpOrderId, and a
    // fresh TP gets placed later already sized from the grown assetQty.
    const { eng, cancels } = makeEngine('__test726reprice_b__', {
      getOrder: async (orderId) => (orderId === TP_ORDER_ID ? { status: 'CANCELLED', filledSize: 0 } : { status: 'OPEN', filledSize: 0 }),
    });
    const pos = eng._getPositionState();
    pos.celestialBodies = [makeBody()];

    const result = await eng.start();
    assert.equal(result.success, true, `start() must succeed: ${result.error}`);

    // Nothing left for the reprice pass to cancel — the old TP was already gone.
    assert.deepEqual(cancels, [], 'no cancel needed when the stale TP is already off the book');

    const body = eng._getPositionState().celestialBodies.find(b => b.id === 'body-manual-1');
    assert.equal(
      body.needsTpReprice,
      false,
      'the flag must clear here too, or the NEXT restart would needlessly cancel+replace the freshly-placed, already-correctly-sized TP'
    );
  });
});

describe('startup TP reprice with Recovery Targets', () => {
  it('startup reprice leaves a stranded body\'s TP alone', async () => {
    const pair = '__startup_tp_stranded__';
    savedRegimeConfig.set(pair, { recoveryTargetsEnabled: true });
    const { eng, cancels, placed } = makeEngine(pair);
    // 40% above avgPrice (90333.33): over tpMaxPercent 15 × satellite tpMaxScale 1 × 1.01.
    const tpPrice = 126466.66;
    const recovery = { source: 'ema50d', targetPrice: tpPrice, strandedAt: 1, updatedAt: 1 };
    const stranded = { ...makeBody(), id: 'body-stranded-1', needsTpReprice: false, tpPrice, recovery };
    delete stranded.manualTpPct;
    eng._getPositionState().celestialBodies = [stranded];

    const result = await eng.start();
    assert.equal(result.success, true, `start() must succeed: ${result.error}`);
    assert.deepEqual(cancels, [], 'a recovery target above the tier max is not overpriced');
    assert.deepEqual(placed, []);
    const body = eng._getPositionState().celestialBodies.find(b => b.id === 'body-stranded-1');
    assert.equal(body.tpOrderId, TP_ORDER_ID);
    assert.deepEqual(body.recovery, recovery);
  });

  it('a stranded body saved while the setting is off starts as a manual target and keeps its TP', async () => {
    const pair = '__startup_tp_stranded_off__';
    savedRegimeConfig.set(pair, { recoveryTargetsEnabled: false });
    const { eng, cancels, placed } = makeEngine(pair);
    // 40% above avgPrice (90333.33), resting on the exchange.
    const tpPrice = 126466.66;
    const recovery = { source: 'ema50d', targetPrice: tpPrice, strandedAt: 1, updatedAt: 1 };
    const stranded = { ...makeBody(), id: 'body-stranded-off', needsTpReprice: false, tpPrice, recovery };
    delete stranded.manualTpPct;
    // hasSavedState reads disk only: the state must be saved before start().
    saveFundRegimeState('coinbase', pair, { position: { ...eng._getPositionState(), celestialBodies: [stranded] }, regime: null });

    const result = await eng.start();
    assert.equal(result.success, true, `start() must succeed: ${result.error}`);
    assert.deepEqual(cancels, [], 'a handed-back body is manual, so the overpriced cancel skips it');
    assert.deepEqual(placed, []);
    const body = eng._getPositionState().celestialBodies.find(b => b.id === 'body-stranded-off');
    assert.equal(body.tpOrderId, TP_ORDER_ID);
    assert.ok(Math.abs(body.manualTpPct - 40) < 0.01, `manualTpPct ${body.manualTpPct} should be about 40`);
    assert.equal('recovery' in body, false);
  });

  it('a stranded body saved while the setting is off and flagged for a reprice is re-placed at its handed-back manual target', async () => {
    const pair = '__startup_tp_stranded_off_reprice__';
    savedRegimeConfig.set(pair, { recoveryTargetsEnabled: false });
    const { eng, cancels, placed } = makeEngine(pair);
    // 40% above avgPrice (90333.33), resting on the exchange, but sized before
    // extendPersistedBody grew the body to 0.006 (needsTpReprice).
    const tpPrice = 126466.66;
    const recovery = { source: 'ema50d', targetPrice: tpPrice, strandedAt: 1, updatedAt: 1 };
    const stranded = { ...makeBody(), id: 'body-stranded-reprice', needsTpReprice: true, tpPrice, recovery };
    delete stranded.manualTpPct;
    // hasSavedState reads disk only: the state must be saved before start().
    saveFundRegimeState('coinbase', pair, { position: { ...eng._getPositionState(), celestialBodies: [stranded] }, regime: null });

    const result = await eng.start();
    assert.equal(result.success, true, `start() must succeed: ${result.error}`);
    assert.deepEqual(cancels, [TP_ORDER_ID]);
    assert.equal(placed.length, 1);
    // The hand-back runs before the reprice, so the re-place is priced at that
    // manual target, the saved resting price, not at markup.
    const [size, price] = placed[0];
    assert.ok(Math.abs(price - tpPrice) < 1, `re-placed at ${price}, expected the handed-back ${tpPrice}`);
    const body = eng._getPositionState().celestialBodies.find(b => b.id === 'body-stranded-reprice');
    assert.equal(body.tpOrderId, 'tp-manual-new');
    assert.equal(body.needsTpReprice, false);
    assert.ok(Math.abs(body.manualTpPct - 40) < 0.01, `manualTpPct ${body.manualTpPct} should be about 40`);
    assert.equal('recovery' in body, false);
    // Re-sized for the grown body: the resting sell carried 0.004.
    const resized = createPositionSizer('coinbase', eng._getConfig())
      .calculateTakeProfitSize(body.assetQty, body.avgPrice, price, getTierConfig(body.tier).holdbackScale).sellQty;
    assert.equal(size, resized);
    assert.notEqual(size, 0.004);
  });
});

describe('startup TP bounded concurrency', () => {
  it('reprices multiple bodies in parallel capped at concurrency 5', async () => {
    const count = 8;
    let inFlight = 0;
    let maxInFlight = 0;
    const cancelledIds = [];
    const placedBodyIds = [];
    const pair = '__startup_tp_reprice_parallel__';
    const bodies = Array.from({ length: count }, (_, i) => ({
      ...makeBody(),
      id: `body-par-${i}`,
      tpOrderId: `tp-old-${i}`,
      needsTpReprice: true,
      sourceOrderIds: [`buy-par-${i}`],
      buyOrders: [{ orderId: `buy-par-${i}`, price: 90333.33, assetQty: 0.006, sizeUsdc: 542 }],
    }));

    const { eng } = makeEngine(pair, {
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
    }, {
      cancelBodyTpOrder: async (bodyId, orderId) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        cancelledIds.push(orderId);
        return { cancelled: true, filled: false, filledSize: 0 };
      },
      placeBodyTpOrder: async (_size, _price, bodyId) => {
        placedBodyIds.push(bodyId);
        return { success: true, orderId: `tp-new-${bodyId}` };
      },
    });
    eng._getPositionState().celestialBodies = bodies;

    const result = await eng.start();
    assert.equal(result.success, true, `start() must succeed: ${result.error}`);
    assert.equal(maxInFlight, 5, `expected max concurrency 5, got ${maxInFlight}`);
    assert.equal(cancelledIds.length, count);
    assert.equal(placedBodyIds.length, count);
    for (const b of eng._getPositionState().celestialBodies) {
      assert.equal(b.needsTpReprice, false);
      assert.equal(b.tpOrderId, `tp-new-${b.id}`);
    }
  });

  it('places missing body TPs in parallel capped at concurrency 5', async () => {
    const count = 8;
    let inFlight = 0;
    let maxInFlight = 0;
    const pair = '__startup_tp_missing_parallel__';
    const bodies = Array.from({ length: count }, (_, i) => ({
      ...makeBody(),
      id: `body-miss-${i}`,
      tpOrderId: null,
      assetOnOrder: 0,
      needsTpReprice: false,
      sourceOrderIds: [`buy-miss-${i}`],
      buyOrders: [{ orderId: `buy-miss-${i}`, price: 90333.33, assetQty: 0.006, sizeUsdc: 542 }],
    }));

    const { eng } = makeEngine(pair, {}, {
      placeBodyTpOrder: async (_size, _price, bodyId) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return { success: true, orderId: `tp-placed-${bodyId}` };
      },
    });
    eng._getPositionState().celestialBodies = bodies;

    const result = await eng.start();
    assert.equal(result.success, true, `start() must succeed: ${result.error}`);
    assert.equal(maxInFlight, 5, `expected max concurrency 5, got ${maxInFlight}`);
    for (const b of eng._getPositionState().celestialBodies) {
      assert.equal(b.tpOrderId, `tp-placed-${b.id}`);
    }
  });

  it('drains in-flight startup reprice workers and stops dispatching new bodies on error', async () => {
    const count = 8;
    const started = [];
    const settled = [];
    /** @type {PromiseWithResolvers<void>} */
    const gate = Promise.withResolvers();
    const pair = '__startup_tp_reprice_error_drain__';
    const bodies = Array.from({ length: count }, (_, i) => ({
      ...makeBody(),
      id: `body-err-${i}`,
      tpOrderId: `tp-err-${i}`,
      needsTpReprice: true,
      sourceOrderIds: [`buy-err-${i}`],
      buyOrders: [{ orderId: `buy-err-${i}`, price: 90333.33, assetQty: 0.006, sizeUsdc: 542 }],
    }));

    const { eng } = makeEngine(pair, {
      getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
    }, {
      cancelBodyTpOrder: async (bodyId) => {
        started.push(bodyId);
        if (bodyId === 'body-err-1') {
          await new Promise((r) => setTimeout(r, 5));
          throw new Error('boom-startup-reprice');
        }
        await gate.promise;
        settled.push(bodyId);
        return { cancelled: true, filled: false, filledSize: 0 };
      },
      placeBodyTpOrder: async (_size, _price, bodyId) => ({ success: true, orderId: `tp-new-${bodyId}` }),
    });
    eng._getPositionState().celestialBodies = bodies;

    const startPromise = eng.start();
    // Wait until the first 5 workers have started and body-err-1 has rejected.
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(started, ['body-err-0', 'body-err-1', 'body-err-2', 'body-err-3', 'body-err-4']);
    // Release the remaining 4 in-flight workers so they drain cleanly.
    gate.resolve();

    await assert.rejects(startPromise, /boom-startup-reprice/);
    assert.deepEqual(settled.sort(), ['body-err-0', 'body-err-2', 'body-err-3', 'body-err-4']);
    assert.equal(started.length, 5, 'unstarted bodies 5..7 must not be dispatched after error');
  });
});
