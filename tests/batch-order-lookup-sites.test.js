// @ts-check
/**
 * Regression suite verifying all twelve migrated multi-order lookup sites:
 *  1. order-executor.js: checkPendingOrderFills
 *  2. order-executor.js: placeLadderOrders verification fallback
 *  3. regime-startup-recovery.js: checkOfflineOrderFillsInternal (offline body TPs)
 *  4. regime-startup-recovery.js: checkOfflineOrderFillsInternal (absent pending entries)
 *  5. regime-startup-recovery.js: catchUpStartupSavedEntries
 *  6. regime-startup-recovery.js: restoreStartupLadderOrders
 *  7. regime-startup-recovery.js: restoreStartupBodyTakeProfits
 *  8. regime-startup-recovery.js: recoverRetiredTps
 *  9. regime-reconcile.js: sweepOrphanedSavedOrders (including omitted-ID not-found retirement)
 * 10. regime-operator-actions.js: batchRollupBodies Phase 1
 * 11. regime-recovery-pass.js: collapseOneGroup
 * 12. fill-drift-classifier.js + regime-drift-monitor.js: classify with optional getOrders
 * 13. regime-entry-tranche-recovery.js: recoverUnbookedOwnedEntryTranches
 */
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createOrderExecutor } = require('../src/engine/order-executor');
const { createStartupRecovery } = require('../src/regime/regime-startup-recovery');
const { createEntryTrancheRecovery } = require('../src/regime/regime-entry-tranche-recovery');
const { createReconcileLoop } = require('../src/regime/regime-reconcile');
const { createOperatorActions } = require('../src/regime/regime-operator-actions');
const { createRecoveryPass } = require('../src/regime/regime-recovery-pass');
const { createFillDriftClassifier } = require('../src/ledger/fill-drift-classifier');
const { createEngineClientOrderId } = require('../src/engine/engine-client-order-id');
const { createEngineLocks } = require('../src/engine/engine-locks');
const { createFillLedger } = require('../src/ledger/fill-ledger');
const { createInitialRegimePositionState } = require('../src/regime/regime-state-store');
const celestialHierarchy = require('../src/regime/celestial-hierarchy');
const { REGIME_DEFAULTS } = require('../shared/regime-fields.mjs');

const TEST_PAIR = '__testbatchlookup12__';
const JUNK_DIR = path.join(require('../src/config/paths').DATA_DIR, 'coinbase', TEST_PAIR);
after(() => fs.rmSync(JUNK_DIR, { recursive: true, force: true }));

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

const makeOrder = (orderId, overrides = {}) => ({
  orderId,
  productId: TEST_PAIR,
  side: 'BUY',
  status: 'OPEN',
  filledSize: 0,
  filledValue: 0,
  averageFilledPrice: 0,
  completionPercentage: 0,
  totalFees: 0,
  createdTime: '2026-01-01T00:00:00Z',
  ...overrides,
});

const makeConcurrencyTracker = () => {
  let inFlight = 0;
  let peak = 0;
  let calls = 0;
  return {
    get peak() { return peak; },
    get calls() { return calls; },
    async run(fn) {
      calls++;
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 4));
      try {
        return await fn();
      } finally {
        inFlight--;
      }
    },
  };
};

describe('shared batch order lookup across all twelve sites', () => {
  it('Site 1 (order-executor.checkPendingOrderFills): uses getOrders when available and caps concurrency when absent', async () => {
    const batchCalls = [];
    const pointCalls = [];
    const batchAdapter = {
      getOpenOrders: async () => { throw new Error('open orders unavailable'); },
      getOrders: async (ids) => {
        batchCalls.push([...ids]);
        return ids.map((id) => makeOrder(id, { status: 'OPEN', filledSize: 0 }));
      },
      getOrder: async (id) => {
        pointCalls.push(id);
        return makeOrder(id);
      },
    };
    const exec1 = createOrderExecutor('coinbase', { ...REGIME_DEFAULTS }, /** @type {any} */ (batchAdapter), TEST_PAIR, {});
    for (let i = 0; i < 12; i++) exec1.restorePendingOrder(`pend-${i}`, { type: 'entry', placedAt: Date.now() });
    try {
      const res = await exec1.checkPendingOrderFills();
      assert.equal(res.polled, 12);
      assert.equal(batchCalls.length, 1);
      assert.equal(batchCalls[0].length, 12);
      assert.equal(pointCalls.length, 0);
    } finally {
      exec1.clearTimers();
    }

    const tracker = makeConcurrencyTracker();
    const pointAdapter = {
      getOpenOrders: async () => { throw new Error('open orders unavailable'); },
      getOrder: async (id) => tracker.run(() => makeOrder(id)),
    };
    const exec2 = createOrderExecutor('gemini', { ...REGIME_DEFAULTS }, /** @type {any} */ (pointAdapter), TEST_PAIR, {});
    for (let i = 0; i < 16; i++) exec2.restorePendingOrder(`g-pend-${i}`, { type: 'entry', placedAt: Date.now() });
    try {
      await exec2.checkPendingOrderFills();
      assert.equal(tracker.calls, 16);
      assert.ok(tracker.peak <= 8, `expected peak <= 8, got ${tracker.peak}`);
    } finally {
      exec2.clearTimers();
    }
  });

  it('Site 2 (order-executor.placeLadderOrders verify fallback): uses getOrders when available and caps concurrency when absent', async () => {
    const levels = Array.from({ length: 10 }, (_, i) => ({
      index: i,
      price: 50000 - i * 100,
      sizeUsdc: 100,
      assetQty: 0.002,
    }));
    const batchCalls = [];
    const pointCalls = [];
    const batchAdapter = {
      placeLimitBuy: async (_p, _qty, price) => ({
        success: true,
        orderId: `lad-${price}`,
        clientOrderId: `cid-${price}`,
        baseSize: 0.002,
        limitPrice: price,
      }),
      getOpenOrders: async () => { throw new Error('snapshot failed'); },
      getOrders: async (ids) => {
        batchCalls.push([...ids]);
        return ids.map((id) => makeOrder(id, { status: 'OPEN', filledSize: 0 }));
      },
      getOrder: async (id) => {
        pointCalls.push(id);
        return makeOrder(id);
      },
    };
    const exec1 = createOrderExecutor('coinbase', { ...REGIME_DEFAULTS }, /** @type {any} */ (batchAdapter), TEST_PAIR, {});
    try {
      const res = await exec1.placeLadderOrders(levels, { concurrency: 4 });
      assert.equal(res.orders.length, 10);
      assert.equal(batchCalls.length, 1);
      assert.equal(batchCalls[0].length, 10);
      assert.equal(pointCalls.length, 0);
    } finally {
      exec1.clearTimers();
    }

    const tracker = makeConcurrencyTracker();
    const pointAdapter = {
      placeLimitBuy: batchAdapter.placeLimitBuy,
      getOpenOrders: async () => { throw new Error('snapshot failed'); },
      getOrder: async (id) => tracker.run(() => makeOrder(id)),
    };
    const exec2 = createOrderExecutor('gemini', { ...REGIME_DEFAULTS }, /** @type {any} */ (pointAdapter), TEST_PAIR, {});
    try {
      await exec2.placeLadderOrders(levels, { concurrency: 3 });
      assert.equal(tracker.calls, 10);
      assert.ok(tracker.peak <= 3, `expected peak <= 3, got ${tracker.peak}`);
    } finally {
      exec2.clearTimers();
    }
  });

  it('Sites 3-8 (regime-startup-recovery): use getOrders when available and bound concurrency <= 8 when absent', async () => {
    const buildStartup = ({ adapter, pendingEntriesMap = new Map(), savedBodies = [], savedEntries = [], savedLadder = [], retiredTpIds = [] }) => {
      const positionState = createInitialRegimePositionState();
      positionState.celestialBodies = savedBodies;
      positionState.pendingEntryOrders = savedEntries;
      positionState.pendingLadderOrders = savedLadder;
      const completedMergeTpOrders = new Map(retiredTpIds.map((id) => [id, { bodyIds: ['b-1'] }]));
      const fillLedger = createFillLedger('coinbase', TEST_PAIR, TEST_PAIR);
      const replacePositionState = (next) => {
        for (const k of Object.keys(positionState)) delete positionState[k];
        return Object.assign(positionState, next);
      };
      const executor = {
        getPendingEntries: () => pendingEntriesMap,
        getOrderPlacedAt: () => null,
        markSettled: () => {},
        removeBodyTracking: () => {},
        restorePendingOrder: () => {},
        restoreBodyTpOrder: () => {},
        safeCancelOrder: async () => ({ cancelled: true, filled: false, filledSize: 0 }),
      };
      const ctx = {
        exchange: 'coinbase',
        pair: TEST_PAIR,
        productId: TEST_PAIR,
        baseCurrency: 'BTC',
        fundLabel: `coinbase/${TEST_PAIR}`,
        config: { tpMaxPercent: 5, tpMinPercent: 0.5 },
        logger: noopLogger,
        positionState,
        fillLedger,
        pendingMergeTpOrders: new Map(),
        completedMergeTpOrders,
        getAdapter: () => adapter,
        getOrderExecutor: () => executor,
        getPriceIncrement: () => 0.01,
        lookupOrNull: (_label, _subject, lookup) => lookup.catch(() => null),
        cancelBodyTpForReplace: async () => 'cancelled',
        placeBodyTp: async () => {},
        saveLiveState: () => {},
      };
      return createStartupRecovery({
        ctx: /** @type {any} */ (ctx),
        replacePositionState,
        createInitialPositionState: createInitialRegimePositionState,
        restoredEntryStaleMs: () => 60_000,
        calculateDynamicTpPercent: () => 1,
        handleOrderFill: async () => {},
        knownTpCancelExecution: () => null,
        bookTpCancelExecution: async () => 'booked',
        catchUpTerminalEntry: async () => ({ outcome: 'empty' }),
        planBodyTp: () => ({ tpPrice: 0, skip: 'dust', dust: true, fullQty: 0, roundedFullQty: 0, baseMinSize: 0.0001 }),
        sizeBodyTpAt: (body) => ({ sellQty: body.assetQty, holdbackQty: 0, incrementApplied: false, fullQtyFallback: false }),
        sellFeeRateFor: () => 0.001,
        linkBodyBuysToTp: () => {},
        recoverUnbookedOwnedEntryTranches: async () => 0,
        sealLegacyClosure: () => 0,
        loadLiveState: () => true,
        refreshRealizedFromCyclePairs: () => {},
        syncActiveCycleIdAfterRecalc: () => false,
        resyncLiveCycleCountersAfterRecalc: () => false,
      });
    };

    const makeSavedBodies = (n) => Array.from({ length: n }, (_, i) => ({
      id: `body-${i}`,
      tier: 'planet',
      assetQty: 0.01,
      assetOnOrder: 0.01,
      costBasis: 500,
      avgPrice: 50000,
      tpOrderId: `tp-${i}`,
      tpPrice: 55000,
      buyOrders: [],
    }));
    const makeSavedOrders = (prefix, n) => Array.from({ length: n }, (_, i) => ({
      orderId: `${prefix}-${i}`,
      price: 50000 - i * 10,
      assetQty: 0.01,
      sizeUsdc: 500,
      placedAt: Date.now() - 60_000,
    }));

    // Batch mode: exercises Sites 3 (offline body TPs), 4 (absent pending entries), 5 (saved entries),
    // 6 (saved ladder), 7 (restoreStartupBodyTakeProfits), and 8 (recoverRetiredTps).
    const batchCalls = [];
    const pointCalls = [];
    const batchAdapter = {
      getOpenOrders: async () => [],
      getCurrentPrice: async () => 50000,
      getOrders: async (ids) => {
        batchCalls.push([...ids]);
        return ids.map((id) => makeOrder(id, {
          status: id.startsWith('tp-') ? 'OPEN' : 'CANCELLED',
          filledSize: 0,
        }));
      },
      getOrder: async (id) => {
        pointCalls.push(id);
        return makeOrder(id, { status: 'CANCELLED', filledSize: 0 });
      },
    };
    const pendingEntriesMap = new Map(
      Array.from({ length: 10 }, (_, i) => [`pend-ent-${i}`, { type: 'entry', placedAt: Date.now() }])
    );
    const startupBatch = buildStartup({
      adapter: batchAdapter,
      pendingEntriesMap,
      savedBodies: makeSavedBodies(12),
      savedEntries: makeSavedOrders('saved-ent', 12),
      savedLadder: makeSavedOrders('saved-lad', 12),
      retiredTpIds: Array.from({ length: 10 }, (_, i) => `ret-tp-${i}`),
    });

    await startupBatch.restoreAll();

    // All 6 phases should have invoked getOrders (with 0 per-order getOrder calls).
    assert.equal(pointCalls.length, 0, 'batch adapter should make zero per-order getOrder calls');
    assert.equal(batchCalls.length, 6, 'all 6 startup lookup phases should batch via getOrders');
    assert.ok(batchCalls.some((ids) => ids.length === 12 && ids[0] === 'tp-0'), 'offline body TPs / restore body TPs batched');
    assert.ok(batchCalls.some((ids) => ids.length === 10 && ids[0] === 'ret-tp-0'), 'retired TPs batched');
    assert.ok(batchCalls.some((ids) => ids.length === 10 && ids[0] === 'pend-ent-0'), 'absent pending entries batched');
    assert.ok(batchCalls.some((ids) => ids.length === 12 && ids[0] === 'saved-ent-0'), 'saved entries batched');
    assert.ok(batchCalls.some((ids) => ids.length === 12 && ids[0] === 'saved-lad-0'), 'saved ladder rungs batched');

    // Non-batch mode: verify peak concurrency <= 8 across all 6 phases (formerly 3 unbounded Promise.all bursts!).
    const tracker = makeConcurrencyTracker();
    const pointAdapter = {
      getOpenOrders: async () => [],
      getCurrentPrice: async () => 50000,
      getOrder: async (id) => tracker.run(() => makeOrder(id, {
        status: id.startsWith('tp-') ? 'OPEN' : 'CANCELLED',
        filledSize: 0,
      })),
    };
    const startupPoint = buildStartup({
      adapter: pointAdapter,
      pendingEntriesMap,
      savedBodies: makeSavedBodies(16),
      savedEntries: makeSavedOrders('saved-ent', 16),
      savedLadder: makeSavedOrders('saved-lad', 16),
      retiredTpIds: Array.from({ length: 12 }, (_, i) => `ret-tp-${i}`),
    });

    await startupPoint.restoreAll();
    assert.ok(tracker.calls >= 60, `expected all lookup phases to run, got ${tracker.calls} calls`);
    assert.ok(tracker.peak <= 8, `expected bounded peak <= 8 without getOrders, got ${tracker.peak}`);
  });

  it('Site 9 (regime-reconcile.sweepOrphanedSavedOrders): batches via getOrders and still retires absent orders omitted from batch when fallback getOrder throws not-found', async () => {
    const positionState = createInitialRegimePositionState();
    positionState.pendingEntryOrders = [
      { orderId: 'orph-open', price: 50000, assetQty: 0.01, sizeUsdc: 500, placedAt: Date.now() - 120_000 },
      { orderId: 'orph-absent', price: 49000, assetQty: 0.01, sizeUsdc: 490, placedAt: Date.now() - 120_000 },
    ];
    const fillLedger = createFillLedger('coinbase', TEST_PAIR, TEST_PAIR);
    const batchCalls = [];
    const pointCalls = [];
    const restored = [];
    const adapter = {
      getOpenOrders: async () => [],
      getOrderFills: async () => [],
      getReconciliationFills: async () => [],
      getOrders: async (ids) => {
        batchCalls.push([...ids]);
        // Omit 'orph-absent' from the batch response, as Coinbase does for nonexistent/purged orders.
        return [makeOrder('orph-open', { status: 'OPEN', filledSize: 0 })];
      },
      getOrder: async (id) => {
        pointCalls.push(id);
        if (id === 'orph-absent') {
          throw Object.assign(new Error(`Coinbase order ${id} not found`), { orderNotFound: true });
        }
        return makeOrder(id);
      },
    };
    const executor = {
      capabilities: { liveReconciliation: true },
      checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
      getPendingOrdersList: () => [],
      restorePendingOrder: (id) => restored.push(id),
      removeBodyTracking: () => {},
      markSettled: () => {},
      isLadderOrder: () => false,
    };
    const locks = createEngineLocks({ logWarn() {} });
    const ctx = {
      exchange: 'coinbase',
      pair: TEST_PAIR,
      productId: TEST_PAIR,
      baseCurrency: 'BTC',
      fundLabel: `coinbase/${TEST_PAIR}`,
      isDryRun: false,
      config: { ...REGIME_DEFAULTS },
      logger: noopLogger,
      positionState,
      fillLedger,
      engineLocks: locks,
      recentlyProcessedFills: new Map(),
      incompleteFillRetries: new Map(),
      get isRunning() { return true; },
      getAdapter: () => adapter,
      getOrderExecutor: () => executor,
      lookupOrNull: (_label, _subject, lookup) => lookup.catch(() => null),
      cancelBodyTpForReplace: async () => 'cancelled',
      placeBodyTp: async () => {},
      saveLiveState: () => {},
    };

    const reconcile = createReconcileLoop({
      ctx: /** @type {any} */ (ctx),
      healthMonitor: /** @type {any} */ ({ isSafeMode: () => false, recordRestCall() {}, getStatus: () => ({}) }),
      restoredEntryStaleMs: () => 60_000,
      stampKnownFilledSize: () => {},
      handleOrderFill: async () => {},
      bookTpCancelExecution: async () => 'booked',
      knownTpCancelExecution: () => null,
      sizeBodyTpAt: (body) => ({ sellQty: body.assetQty, holdbackQty: 0, incrementApplied: false, fullQtyFallback: false }),
      reconcilePendingPlacements: async () => {},
      completeOwedCycleReset: async () => {},
    });

    await reconcile.reconcileTick();

    assert.deepEqual(batchCalls, [['orph-open', 'orph-absent']]);
    assert.deepEqual(pointCalls, ['orph-absent'], 'only omitted ID falls back to getOrder');
    assert.deepEqual(restored, ['orph-open']);
    // Absent order was retired from positionState.pendingEntryOrders after not-found + open-order absence check
    assert.deepEqual(positionState.pendingEntryOrders.map((e) => e.orderId), ['orph-open']);
  });

  it('Site 10 (regime-operator-actions.batchRollupBodies Phase 1): uses getOrders when available and caps concurrency when absent', async () => {
    const makeRollupHarness = (adapter) => {
      const positionState = createInitialRegimePositionState();
      const bodies = Array.from({ length: 10 }, (_, i) => ({
        ...celestialHierarchy.createNewBody({ assetQty: 0.01, costBasis: 500, avgPrice: 50000 }, `buy-${i}`),
        tpOrderId: `tp-buy-${i}`,
        tpPrice: 55000,
        assetOnOrder: 0.01,
      }));
      positionState.celestialBodies = bodies;
      const locks = createEngineLocks({ logWarn() {} });
      const ctx = {
        exchange: 'coinbase',
        pair: TEST_PAIR,
        productId: TEST_PAIR,
        baseCurrency: 'BTC',
        fundLabel: `coinbase/${TEST_PAIR}`,
        isDryRun: false,
        config: { ...REGIME_DEFAULTS },
        logger: noopLogger,
        positionState,
        fillLedger: { annotateFillsByOrderId() {}, persist() {} },
        engineLocks: locks,
        pendingMergeTpOrders: new Map(),
        tpPlacementInFlight: new Set(),
        marketState: { lastPrice: 50000, ath: 60000, bid: 49990, ask: 50010 },
        get isRunning() { return true; },
        getAdapter: () => adapter,
        getOrderExecutor: () => ({
          cancelBodyTpOrder: async () => ({ cancelled: true, filled: false, filledSize: 0 }),
          getPendingCounts: () => ({ entries: 0, ladderEntries: 0, bodies: 0, total: 0 }),
          getPendingEntries: () => new Map(),
          getPendingLadderOrders: () => [],
        }),
        getPriceIncrement: () => 0.01,
        lookupOrNull: (_label, _subject, lookup) => lookup.catch(() => null),
        cancelBodyTpForReplace: async () => 'cancelled',
        placeBodyTp: async () => ({ success: true, orderId: 'tp-new', price: 55000 }),
        saveLiveState: () => {},
        saveLiveStateGuarded: () => {},
      };
      const actions = createOperatorActions(/** @type {any} */ ({
        ctx,
        callbacks: {},
        riskManager: {},
        ladderCalculator: {},
        captureEntryAdmission: () => () => true,
        getState: () => ({}),
        getStatus: () => ({}),
        bookTpCancelExecution: async () => 'booked',
        bookMergeTpCancelExecution: async () => 'booked',
        completeMergeSnapshot: () => {},
        placeBodyTpWithRetry: async () => true,
        planBodyTp: () => ({ tpPrice: 55000, sellQty: 0.1, holdbackQty: 0, incrementApplied: false, fullQtyFallback: false }),
        resetCycle: async () => ({}),
        getAllocatedCapital: () => 10000,
        buildLadderFromMarket: () => ({ levels: [] }),
        abandonLadderPlacedAcrossReset: async () => false,
        refreshRealizedFromCyclePairs: () => {},
        syncActiveCycleIdAfterRecalc: () => false,
        resyncLiveCycleCountersAfterRecalc: () => false,
      }));
      return { actions, bodies };
    };

    const batchCalls = [];
    const pointCalls = [];
    const { actions: actionsBatch, bodies: bodies1 } = makeRollupHarness({
      getOrders: async (ids) => {
        batchCalls.push([...ids]);
        return ids.map((id) => makeOrder(id, { filledSize: 0 }));
      },
      getOrder: async (id) => {
        pointCalls.push(id);
        return makeOrder(id, { filledSize: 0 });
      },
    });
    const res1 = await actionsBatch.batchRollupBodies({
      target: bodies1[0],
      sources: bodies1.slice(1),
      label: 'Collapse All',
      concurrency: 4,
    });
    assert.equal(res1.mergedIds.length, 9);
    assert.equal(batchCalls.length, 1);
    assert.equal(batchCalls[0].length, 10);
    assert.equal(pointCalls.length, 0);

    const tracker = makeConcurrencyTracker();
    const { actions: actionsPoint, bodies: bodies2 } = makeRollupHarness({
      getOrder: async (id) => tracker.run(() => makeOrder(id, { filledSize: 0 })),
    });
    await actionsPoint.batchRollupBodies({
      target: bodies2[0],
      sources: bodies2.slice(1),
      label: 'Collapse All',
      concurrency: 3,
    });
    assert.equal(tracker.calls, 10);
    assert.ok(tracker.peak <= 3, `expected peak <= 3, got ${tracker.peak}`);
  });

  it('Site 11 (regime-recovery-pass.collapseOneGroup): uses getOrders when available and bounds concurrency <= 8 when absent', async () => {
    const makePass = (adapter, count) => {
      const bodies = Array.from({ length: count }, (_, i) => ({
        id: `b-${i}`,
        tier: 'planet',
        assetQty: 0.01,
        assetOnOrder: 0.01,
        costBasis: 100 + i * 10,
        avgPrice: 52000,
        tpOrderId: `tp-b-${i}`,
        tpPrice: 56500,
        recovery: { source: 'ema200h', targetPrice: 56500, updatedAt: Date.now() },
      }));
      const locks = createEngineLocks({ logWarn() {} });
      const ctx = {
        exchange: 'coinbase',
        pair: TEST_PAIR,
        isDryRun: false,
        tpPlacementInFlight: new Set(),
        isRunning: true,
        lastMetricsFetchFailed: false,
        config: { recoveryTargetsEnabled: true, recoveryStrandedPct: 5, recoveryRetargetPct: 1 },
        logger: noopLogger,
        positionState: { celestialBodies: bodies },
        marketState: { lastPrice: 40000, ema200h: 56500 },
        macroRegime: { getRecoveryLevels: () => ({ ema200h: 56500 }) },
        engineLocks: locks,
        orphanGate: { blocks: () => false },
        getAdapter: () => adapter,
        lookupOrNull: (_label, _subject, lookup) => lookup.catch(() => null),
        saveLiveState: () => {},
        placeBodyTp: async () => {},
        cancelBodyTpForReplace: async () => 'cancelled',
      };
      return createRecoveryPass({
        ctx: /** @type {any} */ (ctx),
        planBodyTp: () => ({ tpPrice: 0, skip: 'dust', dust: true, fullQty: 0, roundedFullQty: 0, baseMinSize: 0.0001 }),
        isSafeMode: () => false,
        batchRollupBodies: async ({ target, sources }) => ({
          success: true,
          mergedCount: sources.length,
          mergedIds: sources.map((s) => s.id),
          finalBody: target,
          refusal: null,
          targetFailed: false,
          unsold: false,
        }),
        now: () => Date.now(),
      });
    };

    const batchCalls = [];
    const pointCalls = [];
    const passBatch = makePass({
      getOrders: async (ids) => {
        batchCalls.push([...ids]);
        return ids.map((id) => makeOrder(id, { filledSize: 0 }));
      },
      getOrder: async (id) => {
        pointCalls.push(id);
        return makeOrder(id, { filledSize: 0 });
      },
    }, 12);
    const res1 = await passBatch.runRecoveryPass();
    assert.ok(res1.collapsed);
    assert.equal(batchCalls.length, 1);
    assert.equal(batchCalls[0].length, 12);
    assert.equal(pointCalls.length, 0);

    // Formerly unbounded Promise.all! Verify concurrency stays <= 8 for 16 members.
    const tracker = makeConcurrencyTracker();
    const passPoint = makePass({
      getOrder: async (id) => tracker.run(() => makeOrder(id, { filledSize: 0 })),
    }, 16);
    const res2 = await passPoint.runRecoveryPass();
    assert.ok(res2.collapsed);
    assert.equal(tracker.calls, 16);
    assert.ok(tracker.peak <= 8, `expected peak <= 8 without getOrders, got ${tracker.peak}`);
  });

  it('Site 12 (fill-drift-classifier + regime-drift-monitor): batches via getOrders when wired and skips cleanly when absent', async () => {
    const ownTag = createEngineClientOrderId('coinbase', TEST_PAIR);
    const otherFundTag = createEngineClientOrderId('coinbase', 'ETH-USDC');
    const batchCalls = [];
    const pointCalls = [];
    const classifier = createFillDriftClassifier({
      exchange: 'coinbase',
      pair: TEST_PAIR,
      logger: noopLogger,
      isKnownToFund: () => false,
      getOrders: async (ids) => {
        batchCalls.push([...ids]);
        // Return all except ord-3 to exercise partial-batch fallback too; use explicit foreign tag for non-own batch hits.
        return ids
          .filter((id) => id !== 'ord-3')
          .map((id) => ({ orderId: id, clientOrderId: id === 'ord-0' ? ownTag : otherFundTag }));
      },
      getOrder: async (id) => {
        pointCalls.push(id);
        return { clientOrderId: ownTag };
      },
    });

    const orders = Array.from({ length: 5 }, (_, i) => ({ orderId: `ord-${i}` }));
    const classified = await classifier.classify(orders);
    assert.deepEqual(batchCalls, [['ord-0', 'ord-1', 'ord-2', 'ord-3', 'ord-4']]);
    assert.deepEqual(pointCalls, ['ord-3']);
    assert.deepEqual(classified.own.map((o) => o.orderId), ['ord-0', 'ord-3']);
    assert.deepEqual(classified.foreign.map((o) => o.orderId), ['ord-1', 'ord-2', 'ord-4']);
    assert.deepEqual(classified.unknown, []);

    // Verify regime-drift-monitor wires ctx.getAdapter().getOrders dynamically without spurious warnings on non-batch adapters
    const adaptersPath = require.resolve('../src/adapters');
    const syncFillsPath = require.resolve('../src/ledger/sync-fills');
    const driftMonitorPath = require.resolve('../src/regime/regime-drift-monitor');
    const origAdaptersCache = require.cache[adaptersPath];
    const origSyncFillsCache = require.cache[syncFillsPath];
    const origDriftMonitorCache = require.cache[driftMonitorPath];
    const monitorWarnings = [];
    const monitorBatchCalls = [];
    const monitorPointCalls = [];
    const fillLedger = createFillLedger('coinbase', TEST_PAIR, TEST_PAIR);
    const nowMs = Date.now();
    let currentAdapter = /** @type {any} */ ({
      getReconciliationFills: async () => [
        { tradeId: 't1', orderId: 'drift-1', side: 'buy', size: 0.01, price: 50000, quoteAmount: 500, fee: 0.5, timestamp: nowMs - 60_000 },
        { tradeId: 't2', orderId: 'drift-2', side: 'buy', size: 0.01, price: 50000, quoteAmount: 500, fee: 0.5, timestamp: nowMs - 50_000 },
      ],
      getOrders: async (ids) => {
        monitorBatchCalls.push([...ids]);
        return ids.map((id) => ({ orderId: id, clientOrderId: ownTag }));
      },
      getOrder: async (id) => {
        monitorPointCalls.push(id);
        return { clientOrderId: ownTag };
      },
    });
    require.cache[adaptersPath] = /** @type {any} */ ({
      id: adaptersPath,
      filename: adaptersPath,
      path: adaptersPath,
      loaded: true,
      exports: { getAdapter: () => currentAdapter },
      children: [],
    });
    delete require.cache[syncFillsPath];
    delete require.cache[driftMonitorPath];
    try {
      const { createDriftMonitor: createFreshDriftMonitor } = require('../src/regime/regime-drift-monitor');
      const positionState = createInitialRegimePositionState();
      positionState.engineStartTime = nowMs - 300_000;
      const monitor = createFreshDriftMonitor({
        ctx: /** @type {any} */ ({
          exchange: 'coinbase',
          pair: TEST_PAIR,
          productId: TEST_PAIR,
          baseCurrency: 'BTC',
          isDryRun: false,
          config: { ...REGIME_DEFAULTS },
          logger: {
            info() {},
            debug() {},
            error() {},
            warn(msg, meta) { monitorWarnings.push({ msg, meta }); },
          },
          positionState,
          fillLedger,
          get isRunning() { return true; },
          getAdapter: () => currentAdapter,
          saveLiveState: () => {},
        }),
        getManualTradeStore: () => null,
      });

      await monitor.sweepLedgerDrift();
      assert.equal(monitorBatchCalls.length, 1);
      assert.deepEqual([...monitorBatchCalls[0]].sort(), ['drift-1', 'drift-2']);
      assert.equal(monitorPointCalls.length, 0);

      // Swap to a non-batch adapter (no getOrders): must fall back to getOrder with zero spurious getOrders warnings
      currentAdapter = {
        getReconciliationFills: async () => [
          { tradeId: 't3', orderId: 'drift-3', side: 'buy', size: 0.01, price: 50000, quoteAmount: 500, fee: 0.5, timestamp: nowMs - 40_000 },
          { tradeId: 't4', orderId: 'drift-4', side: 'buy', size: 0.01, price: 50000, quoteAmount: 500, fee: 0.5, timestamp: nowMs - 30_000 },
        ],
        getOrder: async (id) => {
          monitorPointCalls.push(id);
          return { clientOrderId: ownTag };
        },
      };
      await monitor.sweepLedgerDrift();
      assert.deepEqual([...monitorPointCalls].sort(), ['drift-3', 'drift-4']);
      assert.equal(
        monitorWarnings.filter((w) => /getOrders/.test(w.msg)).length,
        0,
        'non-batch adapter should not emit spurious getOrders warnings',
      );
    } finally {
      if (origAdaptersCache) require.cache[adaptersPath] = origAdaptersCache;
      else delete require.cache[adaptersPath];
      if (origSyncFillsCache) require.cache[syncFillsPath] = origSyncFillsCache;
      else delete require.cache[syncFillsPath];
      if (origDriftMonitorCache) require.cache[driftMonitorPath] = origDriftMonitorCache;
      else delete require.cache[driftMonitorPath];
    }
  });

  it('Real Coinbase adapter + startup terminal catch-up: falls back to point getOrder on lagged zero-size FILLED/CANCELLED batch rows while preserving clean zero-size cancellations', async () => {
    const os = require('node:os');
    const crypto = require('node:crypto');
    const { fetchFixture } = require('./helpers/fetch-fixture');
    const { createCoinbaseAdapter } = require('../src/adapters/coinbase/api');

    const { privateKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const keysPath = path.join(os.tmpdir(), `coinbase-startup-catchup-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(keysPath, JSON.stringify({ name: 'organizations/test/apiKeys/test-key', privateKey }));
    const originalFetch = global.fetch;

    let batchCalls = 0;
    /** @type {string[]} */
    const pointIds = [];
    /** @type {Array<{orderId: string, status: string, filledSize: number}>} */
    const caughtUpCalls = [];

    try {
      global.fetch = fetchFixture(async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === '/api/v3/brokerage/orders/historical/batch' && parsed.searchParams.getAll('order_ids').length > 0) {
          batchCalls++;
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
              has_next: false,
              orders: [
                {
                  order_id: 'entry-filled-lag',
                  product_id: TEST_PAIR,
                  side: 'BUY',
                  status: 'FILLED',
                  filled_size: '0',
                  filled_value: '0',
                  average_filled_price: '0',
                  completion_percentage: '100',
                  total_fees: '0',
                  created_time: '2026-01-01T00:00:00.000Z',
                },
                {
                  order_id: 'entry-cancel-partial-lag',
                  product_id: TEST_PAIR,
                  side: 'BUY',
                  status: 'CANCELLED',
                  filled_size: '0',
                  filled_value: '0',
                  average_filled_price: '0',
                  completion_percentage: '40',
                  total_fees: '0',
                  created_time: '2026-01-01T00:00:00.000Z',
                },
                {
                  order_id: 'entry-cancel-clean',
                  product_id: TEST_PAIR,
                  side: 'BUY',
                  status: 'CANCELLED',
                  filled_size: '0',
                  filled_value: '0',
                  average_filled_price: '0',
                  completion_percentage: '0',
                  total_fees: '0',
                  created_time: '2026-01-01T00:00:00.000Z',
                },
              ],
            }),
          };
        }
        if (parsed.pathname === '/api/v3/brokerage/orders/historical/batch') {
          // getOpenOrders call
          return { ok: true, status: 200, statusText: 'OK', json: async () => ({ has_next: false, orders: [] }) };
        }
        if (parsed.pathname.startsWith('/api/v3/brokerage/products/')) {
          return { ok: true, status: 200, statusText: 'OK', json: async () => ({ price: '50000' }) };
        }
        const match = parsed.pathname.match(/^\/api\/v3\/brokerage\/orders\/historical\/([^/]+)$/);
        assert.ok(match, `unexpected URL: ${url}`);
        const id = match[1];
        pointIds.push(id);
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            order: {
              order_id: id,
              product_id: TEST_PAIR,
              side: 'BUY',
              status: id === 'entry-filled-lag' ? 'FILLED' : 'CANCELLED',
              filled_size: '0.001',
              filled_value: '50',
              average_filled_price: '50000',
              completion_percentage: id === 'entry-filled-lag' ? '100' : '40',
              total_fees: '0.05',
              created_time: '2026-01-01T00:00:00.000Z',
            },
          }),
        };
      });

      const adapter = createCoinbaseAdapter(keysPath);
      const positionState = createInitialRegimePositionState();
      positionState.pendingEntryOrders = [
        { orderId: 'entry-filled-lag', price: 50000, assetQty: 0.001, sizeUsdc: 50, placedAt: Date.now() - 60_000 },
        { orderId: 'entry-cancel-partial-lag', price: 49500, assetQty: 0.0025, sizeUsdc: 125, placedAt: Date.now() - 60_000 },
        { orderId: 'entry-cancel-clean', price: 49000, assetQty: 0.001, sizeUsdc: 49, placedAt: Date.now() - 60_000 },
      ];
      const fillLedger = createFillLedger('coinbase', TEST_PAIR, TEST_PAIR);
      const startup = createStartupRecovery({
        ctx: /** @type {any} */ ({
          exchange: 'coinbase',
          pair: TEST_PAIR,
          productId: TEST_PAIR,
          baseCurrency: 'BTC',
          fundLabel: `coinbase/${TEST_PAIR}`,
          config: { tpMaxPercent: 5, tpMinPercent: 0.5 },
          logger: noopLogger,
          positionState,
          fillLedger,
          pendingMergeTpOrders: new Map(),
          completedMergeTpOrders: new Map(),
          getAdapter: () => adapter,
          getOrderExecutor: () => ({
            getPendingEntries: () => new Map(),
            getOrderPlacedAt: () => null,
            markSettled: () => {},
            removeBodyTracking: () => {},
            restorePendingOrder: () => {},
            restoreBodyTpOrder: () => {},
            safeCancelOrder: async () => ({ cancelled: true, filled: false, filledSize: 0 }),
          }),
          getPriceIncrement: () => 0.01,
          lookupOrNull: (_label, _subject, lookup) => lookup.catch(() => null),
          cancelBodyTpForReplace: async () => 'cancelled',
          placeBodyTp: async () => {},
          saveLiveState: () => {},
        }),
        replacePositionState: (next) => {
          for (const k of Object.keys(positionState)) delete positionState[k];
          return Object.assign(positionState, next);
        },
        createInitialPositionState: createInitialRegimePositionState,
        restoredEntryStaleMs: () => 60_000,
        calculateDynamicTpPercent: () => 1,
        handleOrderFill: async () => {},
        knownTpCancelExecution: () => null,
        bookTpCancelExecution: async () => 'booked',
        catchUpTerminalEntry: async (savedEntry, orderStatus) => {
          const filledSize = Number(orderStatus.filledSize);
          caughtUpCalls.push({
            orderId: savedEntry.orderId,
            status: orderStatus.status,
            filledSize,
          });
          return { outcome: filledSize > 0 ? 'filled' : 'empty' };
        },
        planBodyTp: () => ({ tpPrice: 0, skip: 'dust', dust: true, fullQty: 0, roundedFullQty: 0, baseMinSize: 0.0001 }),
        sizeBodyTpAt: (body) => ({ sellQty: body.assetQty, holdbackQty: 0, incrementApplied: false, fullQtyFallback: false }),
        sellFeeRateFor: () => 0.001,
        linkBodyBuysToTp: () => {},
        recoverUnbookedOwnedEntryTranches: async () => 0,
        sealLegacyClosure: () => 0,
        loadLiveState: () => true,
        refreshRealizedFromCyclePairs: () => {},
        syncActiveCycleIdAfterRecalc: () => false,
        resyncLiveCycleCountersAfterRecalc: () => false,
      });

      await startup.restoreAll();

      assert.equal(batchCalls, 1);
      assert.deepEqual(pointIds, ['entry-filled-lag', 'entry-cancel-partial-lag']);
      assert.deepEqual(caughtUpCalls, [
        { orderId: 'entry-filled-lag', status: 'FILLED', filledSize: 0.001 },
        { orderId: 'entry-cancel-partial-lag', status: 'CANCELLED', filledSize: 0.001 },
        { orderId: 'entry-cancel-clean', status: 'CANCELLED', filledSize: 0 },
      ]);
      assert.deepEqual(positionState.pendingEntryOrders, []);
    } finally {
      global.fetch = originalFetch;
      if (fs.existsSync(keysPath)) fs.unlinkSync(keysPath);
    }
  });

  it('Site 13 (regime-entry-tranche-recovery.recoverUnbookedOwnedEntryTranches): uses getOrders when available and caps concurrency <= 8 when absent', async () => {
    const buildRecovery = (adapter, count) => {
      const positionState = createInitialRegimePositionState();
      const baseTs = Date.now() - 120_000;
      const fillsByOrder = new Map();
      const allFills = [];
      for (let i = 0; i < count; i++) {
        const orderId = `tranche-ent-${i}`;
        positionState.celestialBodies.push({
          id: `tranche-body-${i}`,
          tier: 'satellite',
          assetQty: 0.004,
          costBasis: 200,
          avgPrice: 50000,
          tpOrderId: `tranche-tp-${i}`,
          tpPrice: 51000,
          assetOnOrder: 0.004,
          createdAt: baseTs,
          lastMergedAt: baseTs,
          sourceOrderIds: [orderId],
          buyOrders: [{ orderId, price: 50000, assetQty: 0.004, sizeUsdc: 200, filledAt: baseTs }],
          mergeCount: 0,
        });
        positionState.pendingEntryOrders.push({
          orderId,
          price: 50000,
          assetQty: 0.016,
          sizeUsdc: 800,
          placedAt: baseTs,
        });
        const f1 = { tradeId: `${orderId}-1`, orderId, side: 'buy', size: 0.004, price: 50000, quoteAmount: 200, fee: 0, timestamp: baseTs + 1000 };
        const f2 = { tradeId: `${orderId}-2`, orderId, side: 'buy', size: 0.006, price: 50000, quoteAmount: 300, fee: 0, timestamp: baseTs + 2000 };
        fillsByOrder.set(orderId, [f1, f2]);
        allFills.push(f1, f2);
      }
      const fillLedger = {
        getBuyOrderConsumption: (orderId) => (fillsByOrder.has(orderId) ? { size: 0.01, cost: 500, consumedQty: 0, consumedBy: null } : null),
        getFillsForOrder: (orderId) => fillsByOrder.get(orderId) || [],
        getAllFills: () => allFills,
      };
      return createEntryTrancheRecovery({
        ctx: /** @type {any} */ ({
          exchange: 'coinbase',
          productId: TEST_PAIR,
          baseCurrency: 'BTC',
          config: { maxUsdcDeployed: 100000 },
          logger: noopLogger,
          positionState,
          fillLedger,
          getAdapter: () => adapter,
          lookupOrNull: (_label, _subject, lookup) => lookup.catch(() => null),
          saveLiveState: () => {},
        }),
      });
    };

    const batchCalls = [];
    const pointCalls = [];
    const recBatch = buildRecovery({
      getOpenOrders: async () => [],
      getOrders: async (ids) => {
        batchCalls.push([...ids]);
        return ids.map((id) => makeOrder(id, { status: 'FILLED', filledSize: 0.02, filledValue: 1000, averageFilledPrice: 50000 }));
      },
      getOrder: async (id) => {
        pointCalls.push(id);
        return makeOrder(id, { status: 'FILLED', filledSize: 0.02, filledValue: 1000, averageFilledPrice: 50000 });
      },
    }, 12);
    const recoveredBatch = await recBatch.recoverUnbookedOwnedEntryTranches();
    assert.equal(recoveredBatch, 12);
    assert.equal(batchCalls.length, 1);
    assert.equal(batchCalls[0].length, 12);
    assert.equal(pointCalls.length, 0);

    const tracker = makeConcurrencyTracker();
    const recPoint = buildRecovery({
      getOpenOrders: async () => [],
      getOrder: async (id) => tracker.run(() => makeOrder(id, { status: 'FILLED', filledSize: 0.02, filledValue: 1000, averageFilledPrice: 50000 })),
    }, 16);
    const recoveredPoint = await recPoint.recoverUnbookedOwnedEntryTranches();
    assert.equal(recoveredPoint, 16);
    assert.equal(tracker.calls, 16);
    assert.ok(tracker.peak <= 8, `expected peak <= 8 without getOrders, got ${tracker.peak}`);
  });
});
