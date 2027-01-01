// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

const { createOperatorActions } = require('../src/regime/regime-operator-actions');
const { createRecoveryPass } = require('../src/regime/regime-recovery-pass');
const { createEngineLocks } = require('../src/engine/engine-locks');
const { createInitialRegimePositionState } = require('../src/regime/regime-state-store');
const celestialHierarchy = require('../src/regime/celestial-hierarchy');
const { createFillLedger } = require('../src/ledger/fill-ledger');

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

const makeBody = (orderId, qty, price, tpPrice) => ({
  ...celestialHierarchy.createNewBody({ assetQty: qty, costBasis: qty * price, avgPrice: price }, orderId),
  tpOrderId: tpPrice > 0 ? `tp-${orderId}` : null,
  tpPrice,
  assetOnOrder: tpPrice > 0 ? qty : 0,
});

const makeHarness = (overrides = {}) => {
  const counts = {
    saveLiveState: 0,
    persist: 0,
    onStatusUpdate: 0,
    getOrder: 0,
    cancelBodyTpOrder: 0,
    placeBodyTp: 0,
    placeBodyTpWithRetry: 0,
  };
  const order = [];
  const completedSnapshots = [];
  const bookedExecutions = [];
  const restoredBodyIds = [];
  const pendingMergeTpOrders = new Map();
  const locks = createEngineLocks({ logWarn() {} });
  let lockHoldMs = 0;

  const engineLocks = {
    ...locks,
    withMergeLock: async (fn, opts) => {
      const t0 = performance.now();
      try {
        return await locks.withMergeLock(fn, opts);
      } finally {
        lockHoldMs = performance.now() - t0;
      }
    },
  };

  const positionState = createInitialRegimePositionState();
  const live = {
    isRunning: true,
    adapter: {
      getOrder: async (_id) => {
        counts.getOrder++;
        return { filledSize: 0 };
      },
      getAccountBalance: async () => ({ available: '1000' }),
    },
    orderExecutor: {
      cancelBodyTpOrder: async (_bodyId, _orderId) => {
        counts.cancelBodyTpOrder++;
        return { cancelled: true, filled: false, filledSize: 0 };
      },
      getPendingCounts: () => ({ entries: 0, ladderEntries: 0, bodies: 0, total: 0 }),
      getPendingEntries: () => new Map(),
      getPendingLadderOrders: () => [],
      cancelAllEntries: async () => 0,
      cancelAllLadderOrders: async () => ({ cancelled: 0, remainingTracked: 0 }),
      placeLadderOrders: async () => ({ orders: [], failedCount: 0 }),
    },
    marketState: {
      lastPrice: 50000, ath: 60000, athLastUpdate: Date.now(), bid: 49990, ask: 50010, spread: 20,
      atr1m: 0, atr5m: 0, realizedVol: 0, volBaseline: 0, vwap: 0, vwapDistance: 0, recentSwing: 0,
      tradeImbalance: 0, volume24h: 0, momentum: { magnitude: 0, direction: /** @type {const} */ ('neutral') }, trades: [], lastUpdate: 0,
    },
    priceIncrement: 0.01,
    cycleResetGeneration: 0,
  };

  const fillLedger = overrides.fillLedger || {
    annotateFillsByOrderId() {},
    persist() {
      counts.persist++;
      order.push('fillLedger.persist');
    },
  };

  const ctx = {
    exchange: 'coinbase',
    pair: 'BTC-USD',
    productId: 'BTC-USD',
    baseCurrency: 'BTC',
    fundLabel: 'coinbase/BTC-USD',
    config: {
      ...require('../shared/regime-fields.mjs').REGIME_DEFAULTS,
      maxUsdcDeployed: 10000,
      baseSizeUsdc: 100,
      ...(overrides.config || {}),
    },
    logger: noopLogger,
    positionState,
    fillLedger,
    engineLocks,
    pendingMergeTpOrders,
    tpPlacementInFlight: overrides.tpPlacementInFlight || new Set(),
    orphanGate: overrides.orphanGate,
    getAdapter: () => live.adapter,
    getOrderExecutor: () => live.orderExecutor,
    getPriceIncrement: () => live.priceIncrement,
    lookupOrNull: (_label, _subject, lookup) => lookup.catch(() => null),
    cancelBodyTpForReplace: async () => /** @type {const} */ ('cancelled'),
    placeBodyTp: overrides.placeBodyTp || (async (b) => {
      counts.placeBodyTp++;
      restoredBodyIds.push(b.id);
      b.tpOrderId = `tp-restored-${b.id}`;
      return true;
    }),
    saveLiveState: overrides.saveLiveState || (() => {
      counts.saveLiveState++;
      order.push('saveLiveState');
    }),
    get isRunning() { return live.isRunning; },
    get marketState() { return live.marketState; },
    get cycleResetGeneration() { return live.cycleResetGeneration; },
  };

  const api = createOperatorActions({
    ctx,
    callbacks: {
      onStatusUpdate: () => {
        counts.onStatusUpdate++;
        order.push('onStatusUpdate');
      },
    },
    riskManager: /** @type {any} */ ({ checkAssetCap: () => ({ allowed: true }) }),
    ladderCalculator: /** @type {any} */ ({}),
    captureEntryAdmission: () => () => true,
    getState: () => ({ bodies: positionState.celestialBodies.length }),
    getStatus: () => ({}),
    bookTpCancelExecution: async () => /** @type {const} */ ('booked'),
    bookMergeTpCancelExecution: overrides.bookMergeTpCancelExecution || (async (body, snapshot, cancelResult, context) => {
      bookedExecutions.push({ bodyId: body.id, orderId: snapshot.tpOrderId, filledSize: cancelResult.filledSize, context });
      if (snapshot.tpOrderId) pendingMergeTpOrders.delete(snapshot.tpOrderId);
      completedSnapshots.push(snapshot);
      body.pendingTpCancelExecution = { orderId: snapshot.tpOrderId, filledSize: cancelResult.filledSize };
      return /** @type {const} */ ('booked');
    }),
    completeMergeSnapshot: (snapshot) => {
      if (snapshot.tpOrderId) pendingMergeTpOrders.delete(snapshot.tpOrderId);
      completedSnapshots.push(snapshot);
    },
    placeBodyTpWithRetry: overrides.placeBodyTpWithRetry || (async (b, _context) => {
      counts.placeBodyTpWithRetry++;
      order.push('placeBodyTpWithRetry');
      b.tpOrderId = 'tp-combined';
      b.tpPrice = b.avgPrice * 1.02;
      return true;
    }),
    planBodyTp: (/** @type {any} */ b) => /** @type {any} */ ({
      tpPrice: b.avgPrice * 1.02, sellQty: b.assetQty, holdbackQty: 0, finalTpPct: 2, tierCfg: {}, fullQtyFallback: null,
    }),
    resetCycle: async () => ({}),
    getAllocatedCapital: () => 0,
    buildLadderFromMarket: () => /** @type {any} */ ({ levels: [], lowerBound: 0, lowerBoundPct: 0, totalBudget: 0, athDistance: 0 }),
    abandonLadderPlacedAcrossReset: async () => false,
    refreshRealizedFromCyclePairs: () => {},
    syncActiveCycleIdAfterRecalc: () => false,
    resyncLiveCycleCountersAfterRecalc: () => false,
  });

  return {
    api,
    ctx,
    live,
    positionState,
    counts,
    order,
    pendingMergeTpOrders,
    completedSnapshots,
    bookedExecutions,
    restoredBodyIds,
    getLockHoldMs: () => lockHoldMs,
  };
};

describe('batch parallel body roll-up', () => {
  it('12-body rollupAllBodies holds withMergeLock under 1.5s at 100ms and 150ms RTT with 2 saves, 1 persist, and 1 broadcast', async () => {
    for (const rttMs of [100, 150]) {
      const h = makeHarness({
        placeBodyTpWithRetry: async (b) => {
          await delay(rttMs);
          h.counts.placeBodyTpWithRetry++;
          h.order.push('placeBodyTpWithRetry');
          b.tpOrderId = 'tp-combined';
          b.tpPrice = b.avgPrice * 1.02;
          return true;
        },
      });
      h.live.adapter.getOrder = async () => {
        h.counts.getOrder++;
        await delay(rttMs);
        return { filledSize: 0 };
      };
      h.live.orderExecutor.cancelBodyTpOrder = async () => {
        h.counts.cancelBodyTpOrder++;
        // Mimics safeCancelOrder: cancelOrder RTT + 500ms verifyDelayMs + verify getOrder RTT
        await delay(rttMs + 500 + rttMs);
        return { cancelled: true, filled: false, filledSize: 0 };
      };
      h.positionState.celestialBodies = Array.from({ length: 12 }, (_, i) =>
        makeBody(`buy-${i + 1}`, 0.01, 50000 + i * 100, 51000 + i * 100)
      );

      const res = await h.api.rollupAllBodies();
      const holdMs = h.getLockHoldMs();

      assert.equal(res.success, true, res.message);
      assert.equal(res.mergedCount, 11);
      assert.equal(h.positionState.celestialBodies.length, 1);
      assert.equal(h.counts.saveLiveState, 2, `RTT ${rttMs}ms: expected 2 saveLiveState calls`);
      assert.equal(h.counts.persist, 1, `RTT ${rttMs}ms: expected 1 fillLedger.persist call`);
      assert.equal(h.counts.onStatusUpdate, 1, `RTT ${rttMs}ms: expected 1 onStatusUpdate broadcast`);
      assert.equal(h.counts.placeBodyTpWithRetry, 1);
      assert.equal(h.pendingMergeTpOrders.size, 0);
      assert.deepEqual(h.order, [
        'saveLiveState',
        'fillLedger.persist',
        'placeBodyTpWithRetry',
        'saveLiveState',
        'onStatusUpdate',
      ], 'must persist state and ledger BEFORE placing the combined TP');
      assert.ok(holdMs < 1500, `RTT ${rttMs}ms: lock held ${holdMs.toFixed(0)}ms (expected < 1500ms)`);
    }
  });

  it('bounds concurrent getOrder and cancelBodyTpOrder calls to the configured concurrency cap', async () => {
    const h = makeHarness();
    let activeGet = 0;
    let maxGet = 0;
    let activeCancel = 0;
    let maxCancel = 0;

    h.live.adapter.getOrder = async () => {
      activeGet++;
      maxGet = Math.max(maxGet, activeGet);
      await delay(25);
      activeGet--;
      return { filledSize: 0 };
    };
    h.live.orderExecutor.cancelBodyTpOrder = async () => {
      activeCancel++;
      maxCancel = Math.max(maxCancel, activeCancel);
      await delay(25);
      activeCancel--;
      return { cancelled: true, filled: false, filledSize: 0 };
    };

    const bodies = Array.from({ length: 12 }, (_, i) =>
      makeBody(`buy-${i + 1}`, 0.01, 50000 + i * 100, 51000 + i * 100)
    );
    h.positionState.celestialBodies = bodies;
    const target = bodies[11];
    const sources = bodies.slice(0, 11);

    const res = await h.api.batchRollupBodies({ target, sources, concurrency: 4 });
    assert.equal(res.success, true);
    assert.equal(res.mergedCount, 11);
    assert.equal(maxGet, 4, `max concurrent getOrder should be capped at 4, got ${maxGet}`);
    assert.equal(maxCancel, 4, `max concurrent cancelBodyTpOrder should be capped at 4, got ${maxCancel}`);
  });

  it('regression: rollupAllBodies runs cancellations in parallel rather than sequentially', async () => {
    const h = makeHarness();
    let activeCancels = 0;
    let maxActiveCancels = 0;
    h.live.orderExecutor.cancelBodyTpOrder = async () => {
      activeCancels++;
      maxActiveCancels = Math.max(maxActiveCancels, activeCancels);
      await delay(30);
      activeCancels--;
      return { cancelled: true, filled: false, filledSize: 0 };
    };
    h.positionState.celestialBodies = [
      makeBody('b1', 0.01, 50000, 51000),
      makeBody('b2', 0.01, 50100, 51100),
      makeBody('b3', 0.01, 50200, 51200),
      makeBody('b4', 0.01, 50300, 51300),
    ];

    const res = await h.api.rollupAllBodies();
    assert.equal(res.success, true);
    assert.ok(maxActiveCancels >= 4, `expected parallel cancellations (>=4 in flight), got ${maxActiveCancels}`);
  });

  it('a single roll-up saves before and after placing its sell, and persists the ledger once', async () => {
    const h = makeHarness();
    const low = makeBody('b1', 0.01, 50000, 51000);
    const high = makeBody('b2', 0.01, 50100, 51100);
    h.positionState.celestialBodies = [low, high];

    const res = await h.api.manualMergeBody(low.id, { targetId: high.id });
    assert.equal(res.success, true, res.message);
    assert.equal(h.counts.saveLiveState, 2);
    assert.equal(h.counts.persist, 1);
    assert.equal(h.counts.placeBodyTpWithRetry, 1);
    assert.equal(h.counts.onStatusUpdate, 1);
  });

  it('detects cancelled_with_execution on a source leg, books it via bookMergeTpCancelExecution, and merges clean sources', async () => {
    const h = makeHarness();
    const b1 = makeBody('b1', 0.01, 50000, 51000);
    const b2 = makeBody('b2', 0.01, 50100, 51100);
    const target = makeBody('b3', 0.01, 50200, 51200);
    h.positionState.celestialBodies = [b1, b2, target];

    h.live.orderExecutor.cancelBodyTpOrder = async (_bodyId, orderId) => {
      if (orderId === 'tp-b2') {
        return { cancelled: true, filled: false, filledSize: 0.004, filledValue: 204.4, averageFilledPrice: 51100 };
      }
      return { cancelled: true, filled: false, filledSize: 0 };
    };

    const res = await h.api.rollupAllBodies();
    assert.equal(res.success, false);
    assert.equal(res.mergedCount, 1, 'clean source b1 still merges into target');
    assert.equal(h.bookedExecutions.length, 1);
    assert.equal(h.bookedExecutions[0].bodyId, b2.id);
    assert.equal(h.bookedExecutions[0].orderId, 'tp-b2');
    assert.equal(h.bookedExecutions[0].filledSize, 0.004);
    assert.equal(b2.pendingTpCancelExecution?.orderId, 'tp-b2');
    assert.equal(h.positionState.celestialBodies.length, 2, 'b2 stays separate while b1 merged into target');
    assert.equal(h.pendingMergeTpOrders.size, 0);
  });

  for (const placement of ['succeeds', 'throws']) {
    it(`keeps a source out of the merge when a fill already booked its cancelled sale and its new sell ${placement} (#3809)`, async () => {
      const h = makeHarness({
        fillLedger: {
          annotateFillsByOrderId() {},
          persist() {},
          getSellBooking: (orderId) => (orderId === 'tp-b1' ? { hasMarker: true, bookedSize: 0.004 } : null),
        },
        placeBodyTp: async (b) => {
          if (placement === 'throws') throw new Error('exchange down');
          b.tpOrderId = `tp-restored-${b.id}`;
          return true;
        },
      });
      const sold = makeBody('b1', 0.01, 50000, 51000);
      const clean = makeBody('b2', 0.01, 50100, 51100);
      const target = makeBody('b3', 0.01, 50200, 51200);
      h.positionState.celestialBodies = [sold, clean, target];
      h.live.orderExecutor.cancelBodyTpOrder = async (_bodyId, orderId) => {
        if (orderId !== 'tp-b1') return { cancelled: true, filled: false, filledSize: 0 };
        // The fill consumed the snapshot and reduced the body during the cancel.
        h.pendingMergeTpOrders.delete(orderId);
        Object.assign(sold, { assetQty: 0.006, costBasis: 300 });
        return { cancelled: true, filled: false, filledSize: 0.004 };
      };

      const res = await h.api.rollupAllBodies();

      assert.match(res.message, /Source TP filled during cancel \(0\.004 BTC\) — booked/);
      assert.deepEqual(h.bookedExecutions, [], 'the sale is not booked a second time');
      assert.deepEqual(h.positionState.celestialBodies.map((b) => b.id), [sold.id, target.id]);
      assert.equal(sold.assetQty, 0.006);
      assert.equal(sold.tpOrderId, placement === 'succeeds' ? `tp-restored-${sold.id}` : null, 'never the cancelled order');
      assert.equal(target.assetQty, 0.02);
      assert.equal(target.tpOrderId, 'tp-combined');
      assert.equal(h.pendingMergeTpOrders.size, 0);
    });
  }

  it('rolls back cleanly when target leg fails or has cancelled_with_execution, restoring cleanly cancelled source TPs', async () => {
    for (const targetOutcome of [
      { cancelled: false, filled: false, filledSize: 0 },
      { cancelled: false, filled: true, filledSize: 0.01 },
      { cancelled: true, filled: false, filledSize: 0.003, filledValue: 153.6, averageFilledPrice: 51200 },
    ]) {
      const h = makeHarness();
      const b1 = makeBody('b1', 0.01, 50000, 51000);
      const b2 = makeBody('b2', 0.01, 50100, 51100);
      const target = makeBody('b3', 0.01, 50200, 51200);
      h.positionState.celestialBodies = [b1, b2, target];

      h.live.orderExecutor.cancelBodyTpOrder = async (_bodyId, orderId) => {
        if (orderId === 'tp-b3') return targetOutcome;
        return { cancelled: true, filled: false, filledSize: 0 };
      };

      const res = await h.api.rollupAllBodies();
      assert.equal(res.success, false);
      assert.equal(res.mergedCount, 0);
      assert.equal(h.positionState.celestialBodies.length, 3, 'no bodies merged when target fails');
      assert.deepEqual([...h.restoredBodyIds].sort(), [b1.id, b2.id].sort(), 'cleanly cancelled sources get TPs restored');
      assert.equal(h.pendingMergeTpOrders.size, 0, 'all unconsumed snapshots dropped');
      assert.ok(
        h.completedSnapshots.some((s) => s.tpOrderId === 'tp-b1') &&
        h.completedSnapshots.some((s) => s.tpOrderId === 'tp-b2'),
        'confirmed-cancelled sources must preserve late-fill snapshots on target-failure rollback'
      );
      if (targetOutcome.cancelled && targetOutcome.filledSize > 0) {
        assert.equal(h.bookedExecutions.length, 1);
        assert.equal(h.bookedExecutions[0].bodyId, target.id);
      }
    }
  });

  it('clears and restores confirmed-cancelled siblings, preserves late-fill snapshots, persists, and reports explicit refusal when a parallel cancel throws', async () => {
    const h = makeHarness();
    const b1 = makeBody('b1', 0.01, 50000, 51000);
    const b2 = makeBody('b2', 0.01, 50100, 51100);
    const target = makeBody('b3', 0.01, 50200, 51200);
    h.positionState.celestialBodies = [b1, b2, target];

    h.live.orderExecutor.cancelBodyTpOrder = async (_bodyId, orderId) => {
      if (orderId === 'tp-b2') throw new Error('exchange 500');
      await delay(15);
      return { cancelled: true, filled: false, filledSize: 0 };
    };

    const res = await h.api.rollupAllBodies();
    assert.equal(res.success, false);
    assert.equal(res.mergedCount, 0);
    assert.match(res.message, /exchange 500/, 'must report explicit refusal with thrown error');
    assert.equal(h.pendingMergeTpOrders.size, 0, 'every unconsumed Race-3 snapshot must be cleaned up on throw');
    assert.notEqual(b1.tpOrderId, 'tp-b1', 'confirmed-cancelled source must not retain old exchange TP identity');
    assert.notEqual(target.tpOrderId, 'tp-b3', 'confirmed-cancelled target must not retain old exchange TP identity');
    assert.equal(b1.tpOrderId, `tp-restored-${b1.id}`, 'confirmed-cancelled source gets replacement TP protection');
    assert.equal(target.tpOrderId, `tp-restored-${target.id}`, 'confirmed-cancelled target gets replacement TP protection');
    assert.equal(b2.tpOrderId, 'tp-b2', 'thrown sibling keeps its unconfirmed TP identity');
    assert.deepEqual(
      h.completedSnapshots.map((s) => s.tpOrderId).sort(),
      ['tp-b1', 'tp-b3'],
      'confirmed-cancelled legs preserve late-fill snapshots while thrown leg is dropped'
    );
    assert.ok(h.counts.saveLiveState >= 1, 'must persist cleared/restored state');
    assert.equal(h.positionState.celestialBodies.length, 3, 'no bodies merged on abort');
  });

  it('books cancelled_with_execution on a sibling even when another parallel cancel throws', async () => {
    const h = makeHarness();
    const b1 = makeBody('b1', 0.01, 50000, 51000);
    const b2 = makeBody('b2', 0.01, 50100, 51100);
    const target = makeBody('b3', 0.01, 50200, 51200);
    h.positionState.celestialBodies = [b1, b2, target];

    h.live.orderExecutor.cancelBodyTpOrder = async (_bodyId, orderId) => {
      if (orderId === 'tp-b2') throw new Error('exchange 500');
      await delay(15);
      if (orderId === 'tp-b1') {
        return { cancelled: true, filled: false, filledSize: 0.004, filledValue: 204.4, averageFilledPrice: 51100 };
      }
      return { cancelled: true, filled: false, filledSize: 0 };
    };

    const res = await h.api.rollupAllBodies();
    assert.equal(res.success, false);
    assert.equal(res.mergedCount, 0);
    assert.match(res.message, /exchange 500/);
    assert.equal(h.bookedExecutions.length, 1, 'partial execution on sibling must be booked despite thrown sibling');
    assert.equal(h.bookedExecutions[0].bodyId, b1.id);
    assert.equal(h.bookedExecutions[0].orderId, 'tp-b1');
    assert.equal(h.bookedExecutions[0].filledSize, 0.004);
    assert.equal(b1.pendingTpCancelExecution?.orderId, 'tp-b1');
    assert.equal(target.tpOrderId, `tp-restored-${target.id}`, 'cleanly cancelled target still restored');
    assert.equal(b2.tpOrderId, 'tp-b2');
    assert.equal(h.pendingMergeTpOrders.size, 0);
    assert.deepEqual(
      h.completedSnapshots.map((s) => s.tpOrderId).sort(),
      ['tp-b1', 'tp-b3'],
      'late-fill snapshots preserved for both executed and cleanly cancelled legs'
    );
    assert.ok(h.counts.saveLiveState >= 1);
  });

  it('durably clears TP and reports unsold refusal when protection restore fails after a sibling throw', async () => {
    const h = makeHarness({
      placeBodyTp: async () => false,
    });
    const b1 = makeBody('b1', 0.01, 50000, 51000);
    const b2 = makeBody('b2', 0.01, 50100, 51100);
    const target = makeBody('b3', 0.01, 50200, 51200);
    h.positionState.celestialBodies = [b1, b2, target];

    h.live.orderExecutor.cancelBodyTpOrder = async (_bodyId, orderId) => {
      if (orderId === 'tp-b2') throw new Error('exchange 500');
      await delay(15);
      return { cancelled: true, filled: false, filledSize: 0 };
    };

    const res = await h.api.batchRollupBodies({ target, sources: [b1, b2] });
    assert.equal(res.success, false);
    assert.equal(res.unsold, true, 'must flag unsold when restored TP cannot be placed');
    assert.match(res.refusal || '', /exchange 500/);
    assert.equal(b1.tpOrderId, null, 'confirmed-cancelled source must be durably cleared to null');
    assert.equal(b1.tpPrice, 0);
    assert.equal(b1.assetOnOrder, 0);
    assert.equal(target.tpOrderId, null, 'confirmed-cancelled target must be durably cleared to null');
    assert.equal(b2.tpOrderId, 'tp-b2');
    assert.equal(h.pendingMergeTpOrders.size, 0);
    assert.deepEqual(h.completedSnapshots.map((s) => s.tpOrderId).sort(), ['tp-b1', 'tp-b3']);
    assert.equal(h.counts.saveLiveState, 1, 'must persist cleared unsold state');
  });

  it('stops dispatching remaining cancellations on failure or inactivity while processing settled active legs', async () => {
    // Case A: stop dispatching after a throw under bounded concurrency
    {
      const h = makeHarness();
      const b1 = makeBody('b1', 0.01, 50000, 51000);
      const b2 = makeBody('b2', 0.01, 50100, 51100);
      const b3 = makeBody('b3', 0.01, 50200, 51200);
      const target = makeBody('b4', 0.01, 50300, 51300);
      h.positionState.celestialBodies = [b1, b2, b3, target];

      const cancelledOrderIds = [];
      h.live.orderExecutor.cancelBodyTpOrder = async (_bodyId, orderId) => {
        cancelledOrderIds.push(orderId);
        if (orderId === 'tp-b2') throw new Error('exchange 500');
        await delay(15);
        return { cancelled: true, filled: false, filledSize: 0 };
      };

      const res = await h.api.batchRollupBodies({ target, sources: [b1, b2, b3], concurrency: 2 });
      assert.equal(res.success, false);
      assert.deepEqual(cancelledOrderIds.sort(), ['tp-b1', 'tp-b2'], 'must not dispatch b3 or target after b2 throws');
      assert.equal(b1.tpOrderId, `tp-restored-${b1.id}`, 'in-flight confirmed cancel b1 restored');
      assert.equal(b2.tpOrderId, 'tp-b2');
      assert.equal(b3.tpOrderId, 'tp-b3', 'undispatched b3 untouched');
      assert.equal(target.tpOrderId, 'tp-b4', 'undispatched target untouched');
      assert.equal(h.pendingMergeTpOrders.size, 0);
      assert.deepEqual(h.completedSnapshots.map((s) => s.tpOrderId), ['tp-b1']);
    }

    // Case B: stop dispatching when caller becomes inactive mid-cancel
    {
      const h = makeHarness();
      const b1 = makeBody('b1', 0.01, 50000, 51000);
      const b2 = makeBody('b2', 0.01, 50100, 51100);
      const b3 = makeBody('b3', 0.01, 50200, 51200);
      const target = makeBody('b4', 0.01, 50300, 51300);
      h.positionState.celestialBodies = [b1, b2, b3, target];

      let active = true;
      const cancelledOrderIds = [];
      h.live.orderExecutor.cancelBodyTpOrder = async (_bodyId, orderId) => {
        cancelledOrderIds.push(orderId);
        await delay(15);
        active = false;
        return { cancelled: true, filled: false, filledSize: 0 };
      };

      const res = await h.api.batchRollupBodies({
        target,
        sources: [b1, b2, b3],
        concurrency: 2,
        canContinue: () => active,
      });
      assert.equal(res.success, false);
      assert.match(res.refusal || '', /inactive/);
      assert.deepEqual(cancelledOrderIds.sort(), ['tp-b1', 'tp-b2'], 'must stop dispatching after becoming inactive');
      assert.equal(b1.tpOrderId, `tp-restored-${b1.id}`);
      assert.equal(b2.tpOrderId, `tp-restored-${b2.id}`);
      assert.equal(b3.tpOrderId, 'tp-b3');
      assert.equal(target.tpOrderId, 'tp-b4');
      assert.equal(h.pendingMergeTpOrders.size, 0);
      assert.deepEqual(h.completedSnapshots.map((s) => s.tpOrderId).sort(), ['tp-b1', 'tp-b2']);
      assert.equal(h.counts.saveLiveState, 1);
    }
  });

  for (const leg of ['source', 'target']) {
    for (const stage of ['placed', 'in flight']) {
      it(`does not merge a ${leg} whose new take-profit was ${stage} by a fill during the cancels`, async () => {
        const tpPlacementInFlight = new Set();
        const h = makeHarness({ tpPlacementInFlight });
        const bodies = [
          makeBody('b1', 0.01, 50000, 51000),
          makeBody('b2', 0.01, 50100, 51100),
          makeBody('b3', 0.01, 50200, 51200),
        ];
        h.positionState.celestialBodies = [...bodies];
        const hit = leg === 'source' ? bodies[0] : bodies[2];
        const other = leg === 'source' ? bodies[2] : bodies[0];
        h.live.orderExecutor.cancelBodyTpOrder = async (bodyId) => {
          // The fill lands while a sibling cancel is still running.
          if (bodyId === other.id) {
            await delay(10);
            if (stage === 'placed') {
              Object.assign(hit, { tpOrderId: 'tp-from-fill', tpPrice: 52000, assetOnOrder: 0.01 });
            } else {
              Object.assign(hit, { tpOrderId: null, tpPrice: 0, assetOnOrder: 0 });
              tpPlacementInFlight.add(hit.id);
            }
          }
          return { cancelled: true, filled: false, filledSize: 0 };
        };

        const res = await h.api.rollupAllBodies();

        assert.equal(res.success, false);
        assert.match(res.message, /new take-profit during the roll-up/);
        assert.ok(h.positionState.celestialBodies.includes(hit), 'the re-protected body stays in the position');
        if (stage === 'placed') {
          assert.equal(hit.tpOrderId, 'tp-from-fill', 'the live order keeps its owner');
          assert.equal(hit.assetOnOrder, 0.01);
        }
        assert.equal(h.positionState.celestialBodies.length, leg === 'source' ? 2 : 3);
        assert.equal(h.pendingMergeTpOrders.size, 0);
      });
    }
  }

  it('collapseOneGroup reuses pre-fetched getOrder statuses and cancels group TPs in parallel', async () => {
    const h = makeHarness({
      config: { recoveryTargetsEnabled: true, recoveryStrandedPct: 10, recoveryRetargetPct: 1.5 },
    });
    const rec = { source: /** @type {const} */ ('ema200h'), targetPrice: 56500, strandedAt: 900_000, updatedAt: 900_000 };
    const a = { ...makeBody('a', 0.002, 52000, 56500), costBasis: 104, recovery: { ...rec } };
    const b = { ...makeBody('b', 0.018, 52000, 56500), costBasis: 936, recovery: { ...rec } };
    const c = { ...makeBody('c', 0.006, 52000, 56500), costBasis: 312, recovery: { ...rec } };
    h.positionState.celestialBodies = [a, b, c];

    const fetchedOrderIds = [];
    let activeCancels = 0;
    let maxActiveCancels = 0;
    h.live.adapter.getOrder = async (id) => {
      fetchedOrderIds.push(id);
      return { filledSize: 0 };
    };
    h.live.orderExecutor.cancelBodyTpOrder = async () => {
      activeCancels++;
      maxActiveCancels = Math.max(maxActiveCancels, activeCancels);
      await delay(25);
      activeCancels--;
      return { cancelled: true, filled: false, filledSize: 0 };
    };
    h.live.marketState.lastPrice = 44000;

    const pass = createRecoveryPass({
      ctx: /** @type {any} */ ({
        ...h.ctx,
        isDryRun: false,
        lastMetricsFetchFailed: false,
        macroRegime: { getRecoveryLevels: () => ({ ema200h: 56500, ema20d: 58700, ema50d: 66400, asOf: 1 }) },
        orphanGate: { blocks: () => false },
      }),
      planBodyTp: (body) => /** @type {any} */ ({
        tpPrice: body.avgPrice * 1.004, sellQty: body.assetQty, holdbackQty: 0, finalTpPct: 0.4,
        tierCfg: celestialHierarchy.getTierConfig(body.tier), fullQtyFallback: null,
      }),
      batchRollupBodies: (opts) => h.api.batchRollupBodies(opts),
      isSafeMode: () => false,
      now: () => 1_000_000,
    });

    const result = await pass.runRecoveryPass();
    assert.ok(result.collapsed, 'group should collapse');
    assert.equal(result.collapsed.targetId, b.id);
    assert.deepEqual([...result.collapsed.mergeIds].sort(), [a.id, c.id].sort());
    assert.equal(h.positionState.celestialBodies.length, 1);
    assert.deepEqual([...fetchedOrderIds].sort(), ['tp-a', 'tp-b', 'tp-c'], 'zero redundant getOrder calls');
    assert.ok(maxActiveCancels >= 3, `expected parallel group TP cancels (>=3 in flight), got ${maxActiveCancels}`);
  });

  // A buy that outwaits the merge lock can fill into a body and give it a new
  // take-profit while the roll-up's cancels run. The single roll-up once cleared
  // that order (or removed its body), leaving a live sell nobody tracked (#3740).
  for (const which of /** @type {const} */ (['source', 'target'])) {
    for (const placement of /** @type {const} */ (['placed', 'still in flight'])) {
      it(`a single roll-up is refused when the ${which} gets a take-profit that is ${placement} during the cancels`, async () => {
        const tpPlacementInFlight = new Set();
        const h = makeHarness({
          tpPlacementInFlight,
          placeBodyTp: async (b) => {
            if (tpPlacementInFlight.has(b.id)) return false;
            b.tpOrderId = `tp-restored-${b.id}`;
            return true;
          },
        });
        const source = makeBody('src', 0.01, 50000, 51000);
        const target = makeBody('tgt', 0.02, 51000, 52000);
        h.positionState.celestialBodies = [source, target];
        const hit = which === 'source' ? source : target;
        const other = which === 'source' ? target : source;
        h.live.orderExecutor.cancelBodyTpOrder = async (_bodyId, orderId) => {
          // The fill lands while the target's cancel is still running.
          if (orderId === 'tp-tgt') {
            await delay(5);
            if (placement === 'placed') hit.tpOrderId = 'tp-from-fill';
            else tpPlacementInFlight.add(hit.id);
          }
          return { cancelled: true, filled: false, filledSize: 0 };
        };

        const res = await h.api.manualMergeBody(source.id, { targetId: target.id });

        assert.equal(res.success, false, res.message);
        assert.match(res.message, /new take-profit during the roll-up/);
        assert.deepEqual(h.positionState.celestialBodies.map((b) => b.id), [source.id, target.id], 'nothing merged');
        // A placement still in flight owns the body's sell; nothing else places one.
        assert.equal(hit.tpOrderId, placement === 'placed' ? 'tp-from-fill' : null);
        assert.ok(other.tpOrderId, 'the other body has its sell back');
        assert.equal(h.pendingMergeTpOrders.size, 0);
      });
    }
  }

  it('preserves exact cycle-pairing P&L across a multi-body collapse via annotateMergedSourceBuys and fillLedger.persist', async () => {
    const ledger = createFillLedger('coinbase', 'BTC-USD', 'BTC-USD');
    let persistCalls = 0;
    const origPersist = ledger.persist.bind(ledger);
    ledger.persist = () => {
      persistCalls++;
      return origPersist();
    };

    const h = makeHarness({ fillLedger: ledger });
    const specs = [
      { orderId: 'buy-1', qty: 0.01, price: 50000, fee: 2.5, tp: 51000 },
      { orderId: 'buy-2', qty: 0.01, price: 51000, fee: 2.55, tp: 52000 },
      { orderId: 'buy-3', qty: 0.01, price: 52000, fee: 2.6, tp: 53000 },
      { orderId: 'buy-4', qty: 0.01, price: 53000, fee: 2.65, tp: 54000 },
    ];
    const bodies = specs.map((s, idx) => {
      const b = makeBody(s.orderId, s.qty, s.price, s.tp);
      ledger.ingestFill({
        tradeId: `t-buy-${idx + 1}`,
        orderId: s.orderId,
        side: 'BUY',
        price: s.price,
        size: s.qty,
        fee: s.fee,
        feeCurrency: 'USD',
        timestamp: 1_700_000_000_000 + idx * 1000,
      }, null, { cycleId: 'cycle-1' });
      ledger.annotateFillsByOrderId(s.orderId, { bodyId: b.id, bodyTier: b.tier });
      return b;
    });
    h.positionState.celestialBodies = bodies;

    const res = await h.api.rollupAllBodies();
    assert.equal(res.success, true, res.message);
    assert.equal(res.mergedCount, 3);
    assert.equal(persistCalls, 1, 'fillLedger.persist called once');

    const merged = h.positionState.celestialBodies[0];
    const fills = ledger.getAllFills();
    for (const s of specs) {
      const f = fills.find((row) => row.orderId === s.orderId);
      assert.ok(f, `fill for ${s.orderId} must exist`);
      assert.equal(f.bodyId, merged.id, `buy ${s.orderId} re-annotated to merged bodyId`);
      assert.equal(f.bodyTier, merged.tier, `buy ${s.orderId} re-annotated to merged bodyTier`);
    }

    // Record the closing TP sell on the merged body and verify exact cycle-pairing P&L.
    const totalBuyCost = specs.reduce((acc, s) => acc + s.qty * s.price + s.fee, 0);
    const sellPrice = 54000;
    const sellQty = 0.04;
    const sellFee = 10.8;
    const expectedPnl = sellPrice * sellQty - sellFee - totalBuyCost;

    ledger.ingestFill({
      tradeId: 't-sell-merged',
      orderId: 'tp-combined',
      side: 'SELL',
      price: sellPrice,
      size: sellQty,
      fee: sellFee,
      feeCurrency: 'USD',
      timestamp: 1_700_000_010_000,
    }, null, { cycleId: 'cycle-1' });
    ledger.annotateFillsByOrderId('tp-combined', {
      bodyId: merged.id,
      bodyTier: merged.tier,
      bodyPnl: expectedPnl,
      holdbackCostCharged: true,
    });

    const realized = ledger.computeRealizedFromCyclePairs();
    assert.ok(
      Math.abs(realized.realizedPnL - expectedPnl) < 1e-6,
      `expected realizedPnL ${expectedPnl}, got ${realized.realizedPnL}`
    );
  });
});

describe('bodies with an unbooked TP sale are never merged (#3808)', () => {
  const evidence = {
    'a known TP fill': (body) => { body.knownTpFilled = { orderId: body.tpOrderId, filledSize: 0.004 }; },
    'a pending TP execution': (body) => { body.pendingTpCancelExecution = { orderId: body.tpOrderId, filledSize: 0.004 }; },
  };

  for (const [label, stamp] of Object.entries(evidence)) {
    it(`refuses a target with ${label} before touching any order`, async () => {
      const h = makeHarness();
      const source = makeBody('s1', 0.01, 50000, 51000);
      const target = makeBody('t1', 0.01, 50200, 51200);
      stamp(target);
      h.positionState.celestialBodies = [source, target];

      const res = await h.api.rollupAllBodies();

      assert.equal(res.success, false);
      assert.match(res.message, /pending reconciliation/);
      assert.equal(h.counts.cancelBodyTpOrder, 0);
      assert.equal(target.tpOrderId, 'tp-t1');
      assert.equal(source.tpOrderId, 'tp-s1');
    });

    it(`skips a source with ${label} and merges the clean ones`, async () => {
      const h = makeHarness();
      const held = makeBody('s1', 0.01, 50000, 51000);
      const clean = makeBody('s2', 0.01, 50100, 51100);
      const target = makeBody('t1', 0.01, 50200, 51200);
      stamp(held);
      h.positionState.celestialBodies = [held, clean, target];

      const res = await h.api.rollupAllBodies();

      assert.equal(res.success, false);
      assert.match(res.message, /pending reconciliation/);
      assert.equal(res.mergedCount, 1);
      assert.equal(h.counts.cancelBodyTpOrder, 2, 'only the clean source and the target');
      assert.equal(held.tpOrderId, 'tp-s1');
      assert.equal(h.positionState.celestialBodies.length, 2);
    });
  }
});
