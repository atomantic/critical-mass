// @ts-check
// Issue #1979: the reconcile loop lives in regime-reconcile.js. Pins the
// factory's contract in isolation — the exposed surface, the lock a pass runs
// under and the order of its steps, the engine-owned dedup stores the orphan
// sweep consults, and the call-time accessors for the bindings the engine
// reassigns. Engine-level behavior stays covered by the reconcile-tick,
// orphan-sweep, body-TP and startup suites that drive a real engine.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createReconcileLoop } = require('../src/regime/regime-reconcile');
const { createEngineLocks } = require('../src/engine/engine-locks');
const { createInitialRegimePositionState } = require('../src/regime/regime-state-store');

const { exchangeAdapterFixture } = require('./helpers/exchange-adapter-fixture');
const { createNewBody } = require('../src/regime/celestial-hierarchy');

/** @typedef {import('../src/regime/regime-reconcile').ReconcileContext} ReconcileContext */
/** @typedef {import('../src/regime/regime-reconcile').ReconcileLoopDeps} ReconcileLoopDeps */
/** @typedef {import('./helpers/exchange-adapter-fixture').AdapterFixture} AdapterFixture */
/** @typedef {Partial<Omit<ReconcileContext, 'recentlyProcessedFills'> & Omit<ReconcileLoopDeps, 'ctx'> & {recentlyProcessedFills: Set<string>}>} FixtureOverrides */

/** @param {{id: string, tpOrderId: string} & Partial<import('../src/regime/celestial-hierarchy').CelestialBody>} overrides */
const bodyFixture = (overrides) => {
  const assetQty = overrides.assetOnOrder ?? 1;
  const avgPrice = overrides.tpPrice ?? 100;
  return { ...createNewBody({ assetQty, avgPrice, costBasis: assetQty * avgPrice }, 'fixture-buy'), ...overrides };
};

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

/** @param {FixtureOverrides} [overrides] */
const make = (overrides = {}) => {
  const calls = [];
  const locks = createEngineLocks({ logWarn() {} });
  // Real locks, recorded at the entry point a pass is expected to use.
  const engineLocks = {
    ...locks,
    withReconcileLock: (fn) => { calls.push('withReconcileLock'); return locks.withReconcileLock(fn); },
  };
  const positionState = createInitialRegimePositionState();
  /** @type {{isRunning: boolean, adapter: AdapterFixture, orderExecutor: import('../src/regime/regime-reconcile').ReconcileExecutor}} */
  const live = {
    isRunning: true,
    adapter: { getOrder: async () => ({ status: 'OPEN', filledSize: 0 }), getOrderFills: async () => [] },
    orderExecutor: {
      removeBodyTracking: () => assert.fail('unexpected TP removal'),
      capabilities: { liveReconciliation: true },
      checkPendingOrderFills: async () => { calls.push('checkPendingOrderFills'); return { polled: 0, filled: 0, cancelled: 0, statuses: new Map() }; },
      getPendingOrdersList: () => [],
      markSettled: (orderId) => { calls.push(['markSettled', orderId]); },
      restorePendingOrder: (orderId, spec) => { calls.push(['restorePendingOrder', orderId, spec]); },
    },
  };
  const deps = {
    exchange: 'coinbase', productId: 'BTC-USD', isDryRun: false, logger: noopLogger,
    positionState,
    fillLedger: {
      resumeBuyCorrections: () => { calls.push('resumeBuyCorrections'); },
      resumeSellCorrections: () => { calls.push('resumeSellCorrections'); },
      getFillsForOrder: () => [],
    },
    healthMonitor: { recordOrderUpdate: () => { calls.push('recordOrderUpdate'); } },
    engineLocks,
    sizeBodyTpAt: /** @type {ReconcileLoopDeps['sizeBodyTpAt']} */ (() => ({ sellQty: 1, holdbackQty: 0, fullQtyFallback: false, incrementApplied: true })),
    recentlyProcessedFills: new Set(), incompleteFillRetries: new Map(),
    getAdapter: () => exchangeAdapterFixture(live.adapter),
    getOrderExecutor: () => live.orderExecutor,
    lookupOrNull: (label, subject, lookup) => lookup.catch(() => null),
    restoredEntryStaleMs: () => 30000,
    stampKnownFilledSize: (orderId, size) => { calls.push(['stampKnownFilledSize', orderId, size]); },
    handleOrderFill: async (fillData) => { calls.push(['handleOrderFill', fillData.orderId]); },
    knownTpCancelExecution: () => null, bookTpCancelExecution: async () => /** @type {const} */ ('booked'),
    cancelBodyTpForReplace: async () => /** @type {const} */ ('cancelled'), placeBodyTp: async () => true,
    reconcilePendingPlacements: async () => { calls.push('reconcilePendingPlacements'); },
    completeOwedCycleReset: async () => { calls.push('completeOwedCycleReset'); },
    saveLiveState: () => { calls.push('saveLiveState'); },
    ...overrides,
  };
  const {
    healthMonitor,
    restoredEntryStaleMs, stampKnownFilledSize, handleOrderFill, knownTpCancelExecution,
    bookTpCancelExecution, reconcilePendingPlacements, completeOwedCycleReset, recheckOrphanGate,
    retryOrphanRectification, sizeBodyTpAt,
    ...ctxRest
  } = deps;
  const ctx = {
    ...ctxRest,
    get isRunning() { return 'isRunning' in overrides ? overrides.isRunning : live.isRunning; },
  };
  const api = createReconcileLoop({
    ctx, healthMonitor,
    restoredEntryStaleMs, stampKnownFilledSize, handleOrderFill,
    knownTpCancelExecution, bookTpCancelExecution, sizeBodyTpAt, reconcilePendingPlacements,
    completeOwedCycleReset, recheckOrphanGate, retryOrphanRectification,
  });
  return { api, calls, positionState, live, locks, deps };
};

describe('createReconcileLoop (issue #1979)', () => {
  it('exposes the engine-facing reconcile steps', () => {
    const { api } = make();
    assert.deepEqual(Object.keys(api).sort(), [
      'catchUpTerminalEntry', 'reconcileBodyTps', 'reconcileEntryFills',
      'reconcileTick', 'sweepOrphanedSavedOrders',
    ]);
  });

  it('reads the running flag at call time and skips the pass on a stopped engine', async () => {
    const { api, calls, live } = make();
    live.isRunning = false;
    assert.equal(api.reconcileTick(), undefined);
    assert.deepEqual(calls, []);
    live.isRunning = true;
    await api.reconcileTick();
    assert.equal(calls[0], 'withReconcileLock');
  });

  it('a pass runs its steps in order under the reconcile lock and holds it until every chain settles', async () => {
    const { promise: pollGate, resolve: releasePoll } = Promise.withResolvers();
    const { api, calls, live, locks } = make();
    live.orderExecutor.checkPendingOrderFills = () => { calls.push('checkPendingOrderFills'); return pollGate; };
    const pass = api.reconcileTick();
    assert.equal(locks.getFlags().reconcileInProgress, true);
    // A second pass under the held lock is skipped rather than queued.
    assert.equal(api.reconcileTick(), undefined);
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(locks.getFlags().reconcileInProgress, true);
    releasePoll({ polled: 0, filled: 0, cancelled: 0 });
    const settled = await pass;
    assert.ok(Array.isArray(settled));
    // Entry-fill poll and orphan sweep; no body TP is resting.
    assert.deepEqual(settled.map((r) => r.status), ['fulfilled', 'fulfilled']);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(locks.getFlags().reconcileInProgress, false);
    // The skipped second pass asked for the lock while the first was parked on its first await.
    assert.deepEqual(calls, [
      'withReconcileLock',
      'resumeBuyCorrections', 'resumeSellCorrections', 'reconcilePendingPlacements',
      'withReconcileLock',
      'completeOwedCycleReset', 'checkPendingOrderFills',
    ]);
  });

  it('a failed owed cycle reset does not stop the pass', async () => {
    const { api, calls } = make({ completeOwedCycleReset: async () => { throw new Error('reset boom'); } });
    const settled = await api.reconcileTick();
    assert.ok(Array.isArray(settled));
    assert.equal(settled.length, 2);
    assert.ok(calls.includes('checkPendingOrderFills'));
  });

  it('the steps read the swapped adapter and executor at call time', async () => {
    const { api, positionState, live } = make();
    const seen = [];
    live.orderExecutor = { ...live.orderExecutor, capabilities: { liveReconciliation: false } };
    assert.equal(api.reconcileEntryFills(), null);
    assert.equal(api.sweepOrphanedSavedOrders(), null);
    live.orderExecutor = {
      ...live.orderExecutor,
      capabilities: { liveReconciliation: true },
      checkPendingOrderFills: async () => { seen.push('swapped-executor'); return { polled: 1, filled: 0, cancelled: 0, statuses: new Map() }; },
    };
    await api.reconcileEntryFills();
    live.adapter = { getOrder: async (orderId) => { seen.push(['swapped-adapter', orderId]); return { status: 'OPEN', filledSize: 0 }; } };
    positionState.celestialBodies = [bodyFixture({ id: 'body-1', tpOrderId: 'tp-body', tier: 'ASTEROID', tpPrice: 101, assetOnOrder: 0.01 })];
    await Promise.all(api.reconcileBodyTps());
    assert.deepEqual(seen, ['swapped-executor', ['swapped-adapter', 'tp-body']]);
  });

  it('the orphan sweep skips an order the engine dedup stores already own, then re-arms it once they clear', async () => {
    const { api, calls, positionState, live, deps } = make();
    const looked = [];
    live.adapter = { getOrder: async (orderId) => { looked.push(orderId); return { status: 'OPEN', filledSize: 0 }; } };
    positionState.pendingEntryOrders = [{ orderId: 'entry-1', price: 100, assetQty: 0.01, sizeUsdc: 1, placedAt: 5 }];
    positionState.pendingLadderOrders = [{ orderId: 'ladder-1', price: 90, assetQty: 0.02, sizeUsdc: 1.8, placedAt: 6, ladderIndex: 2 }];
    deps.recentlyProcessedFills.add('entry-1');
    deps.incompleteFillRetries.set('ladder-1', 1);
    await api.sweepOrphanedSavedOrders();
    assert.deepEqual(looked, []);
    deps.recentlyProcessedFills.delete('entry-1');
    deps.incompleteFillRetries.delete('ladder-1');
    await api.sweepOrphanedSavedOrders();
    assert.deepEqual(looked, ['entry-1', 'ladder-1']);
    // Still resting on the exchange: tracking is re-armed, nothing is booked or purged.
    assert.deepEqual(calls, [
      ['restorePendingOrder', 'entry-1', { type: 'entry', price: 100, size: 0.01, sizeUsdc: 1, placedAt: 5, staleMs: 30000 }],
      ['restorePendingOrder', 'ladder-1', { type: 'ladder_entry', price: 90, size: 0.02, sizeUsdc: 1.8, placedAt: 6, ladderIndex: 2 }],
    ]);
    assert.equal(positionState.pendingEntryOrders.length, 1);
    assert.equal(positionState.pendingLadderOrders.length, 1);
  });

  it('catchUpTerminalEntry books the larger known size through the fill pipeline and re-arms on a failed booking', async () => {
    const booked = [];
    const { api, calls } = make({ handleOrderFill: async (fillData) => { booked.push(fillData); } });
    const saved = { orderId: 'entry-1', price: 100, assetQty: 0.01, sizeUsdc: 1, placedAt: 5, knownFilledSize: 0.004 };
    assert.deepEqual(await api.catchUpTerminalEntry({ orderId: 'entry-0' }, { status: 'CANCELLED', filledSize: 0 }), { outcome: 'empty' });
    assert.deepEqual(calls, []);
    assert.deepEqual(await api.catchUpTerminalEntry(saved, { status: 'CANCELLED', filledSize: 0.001 }), { outcome: 'filled' });
    assert.equal(booked.length, 1);
    assert.equal(booked[0].orderId, 'entry-1');
    assert.equal(booked[0].side, 'buy');
    assert.equal(booked[0].filledSize, 0.004);
    assert.equal(booked[0].isPartialFill, true);
    assert.deepEqual(calls, [['markSettled', 'entry-1']]);

    const boom = new Error('fills incomplete');
    const failing = make({ handleOrderFill: async () => { throw boom; } });
    const row = { orderId: 'entry-2', price: 100, assetQty: 0.01, sizeUsdc: 1, placedAt: 7 };
    assert.deepEqual(await failing.api.catchUpTerminalEntry(row, { status: 'CANCELLED', filledSize: 0.002 }), { outcome: 'failed', error: boom });
    assert.equal(row.knownFilledSize, 0.002);
    assert.deepEqual(failing.calls, [
      ['markSettled', 'entry-2'],
      ['stampKnownFilledSize', 'entry-2', 0.002],
      ['restorePendingOrder', 'entry-2', { type: 'entry', price: 100, size: 0.01, sizeUsdc: 1, placedAt: 7, staleMs: 30000 }],
    ]);
  });
});

describe('one status poll per body TP', () => {
  const { createOrderExecutor } = require('../src/engine/order-executor');
  /** @param {AdapterFixture} adapter
   * @param {FixtureOverrides} [overrides]
   */
  const trackedLoop = (adapter, overrides = {}) => {
    const fixture = make(overrides);
    const { live, positionState, calls } = fixture;
    // Tests later swap methods on `adapter` itself, so default it in place.
    adapter.getOrderFills ??= async () => [];
    live.adapter = adapter;
    const executor = createOrderExecutor('gemini', { entryOffsetBps: 10, orderStaleMs: 30_000 }, exchangeAdapterFixture(adapter), 'BTC-USD', {
      isAttachedBodyTp: id => positionState.celestialBodies.some(body => body.tpOrderId === id),
      onFillDetected: (id) => calls.push(['executorFill', id]),
    });
    live.orderExecutor = executor;
    const addBody = (id, tracked = true) => {
      const body = bodyFixture({ id, tpOrderId: `tp-${id}`, tier: 'ASTEROID', assetOnOrder: 1, tpPrice: 101 });
      positionState.celestialBodies.push(body);
      if (tracked) executor.restoreBodyTpOrder(id, body.tpOrderId, 1, 101);
      return body;
    };
    return { ...fixture, addBody, executor };
  };

  it('reads each of three open TPs once, including one absent from executor tracking', async () => {
    const reads = [];
    const { api, addBody } = trackedLoop({
      getOrder: async id => { reads.push(id); return { status: 'OPEN', filledSize: 0 }; },
    });
    addBody('a');
    addBody('b');
    addBody('c', false);
    await api.reconcileTick();
    assert.deepEqual(reads, ['tp-a', 'tp-b', 'tp-c']);
  });

  for (const status of ['CANCELLED', 'not found']) {
    it(`retains a tracked TP reported ${status} until the open-order listing confirms absence`, async () => {
      const reads = [];
      const listing = Promise.withResolvers();
      const listingStarted = Promise.withResolvers();
      const adapter = {
        getOrder: async id => {
          reads.push(id);
          if (status === 'not found') throw Object.assign(new Error('missing'), { orderNotFound: true });
          return { status, filledSize: 0 };
        },
        getOpenOrders: () => { listingStarted.resolve(undefined); return listing.promise; },
      };
      const { api, executor, addBody } = trackedLoop(adapter);
      const body = addBody('a');
      const tick = api.reconcileTick();
      await listingStarted.promise;
      assert.equal(body.tpOrderId, 'tp-a');
      assert.equal(executor.getPendingCounts().bodies, 1);
      listing.resolve([{ orderId: 'tp-a' }]);
      await tick;
      assert.equal(executor.getPendingCounts().bodies, 1);
      adapter.getOpenOrders = async () => [];
      await api.reconcileTick();
      assert.equal(body.tpOrderId, null);
      assert.equal(executor.getPendingCounts().bodies, 0);
      assert.deepEqual(reads, ['tp-a', 'tp-a']);
    });
  }

  it('retries a cancelled partial when the next status omits its previously reported size', async () => {
    /** @type {import('./helpers/exchange-adapter-fixture').OrderEvidence} */
    let status = { status: 'CANCELLED', filledSize: 0.2 };
    const sizes = [];
    const { api, addBody } = trackedLoop({ getOrder: async () => status }, {
      handleOrderFill: async fill => {
        sizes.push(fill.filledSize);
        if (sizes.length === 1) throw new Error('fill history unavailable');
      },
    });
    addBody('a');
    await api.reconcileTick();
    status = { status: 'CANCELLED' };
    await api.reconcileTick();
    assert.deepEqual(sizes, [0.2, 0.2]);
  });

  it('settles a detached TP through the executor even when it detaches during the lookup', async () => {
    const read = Promise.withResolvers();
    const started = Promise.withResolvers();
    const { api, calls, executor, addBody } = trackedLoop({
      getOrder: () => { started.resolve(undefined); return read.promise; },
    });
    const body = addBody('a');
    const tick = api.reconcileTick();
    await started.promise;
    body.tpOrderId = null;
    read.resolve({ status: 'FILLED', filledSize: 1, side: 'sell' });
    await tick;
    assert.deepEqual(calls.filter(Array.isArray), [['executorFill', 'tp-a']]);
    assert.equal(executor.getPendingCounts().bodies, 0);
  });
});

describe('take-profit absence checks', () => {
  const bodyId = 'body-tp';
  const notFound = (orderId) => Object.assign(new Error(`order ${orderId} not found`), { orderNotFound: true });
  const listings = {
    'truncated listing': async () => Object.defineProperty([], 'incomplete', { value: true }),
    'failed listing': async () => { throw new Error('network unavailable'); },
    'malformed listing': async () => ({ orders: [] }),
    'orders still open': async () => [{ orderId: bodyId }],
    'orders absent': async () => [],
  };

  for (const [label, getOpenOrders] of Object.entries(listings)) {
    for (const status of ['CANCELLED', 'not found']) {
      it(`checks ${label} before clearing a body TP reported ${status}`, async () => {
        const placed = [];
        const { api, calls, live, positionState } = make({
          placeBodyTp: async (body) => { placed.push(body.id); return true; },
        });
        const body = bodyFixture({ id: 'body-1', tpOrderId: bodyId, tier: 'ASTEROID', tpPrice: 101, assetOnOrder: 0.01 });
        const before = { ...body };
        positionState.celestialBodies = [body];
        live.orderExecutor.removeBodyTracking = (id) => { calls.push(['removeBodyTracking', id]); };
        live.adapter = {
          getOrder: async (orderId) => {
            if (status === 'not found') throw notFound(orderId);
            return { status, filledSize: 0 };
          },
          getOpenOrders: async (productId) => {
            calls.push(['getOpenOrders', productId]);
            return getOpenOrders();
          },
          getOrderFills: async () => [],
        };

        await Promise.all(api.reconcileBodyTps());
        if (label === 'orders absent') {
          assert.deepEqual(body, { ...before, tpOrderId: null, tpPrice: 0, assetOnOrder: 0 });
          assert.deepEqual(calls, [
            ['getOpenOrders', 'BTC-USD'],
            ...(status === 'not found' ? [['getOpenOrders', 'BTC-USD']] : []),
            ['removeBodyTracking', bodyId],
            'saveLiveState',
          ]);
          assert.deepEqual(placed, [body.id]);
        } else {
          assert.deepEqual(body, before);
          assert.deepEqual(calls, [['getOpenOrders', 'BTC-USD']]);
          assert.deepEqual(placed, []);
        }
      });
    }
  }

  it('preserves newer TP IDs when an older listing finishes', async () => {
    const { api, calls, live, positionState } = make();
    const body = bodyFixture({ id: 'body-1', tpOrderId: bodyId, tier: 'ASTEROID', tpPrice: 101, assetOnOrder: 0.01 });
    positionState.celestialBodies = [body];
    const { promise, resolve } = Promise.withResolvers();
    const { promise: listingStarted, resolve: startListing } = Promise.withResolvers();
    live.adapter = {
      getOrder: async (orderId) => { throw notFound(orderId); },
      getOpenOrders: () => {
        startListing(undefined);
        return promise;
      },
    };
    live.orderExecutor.removeBodyTracking = (id) => { calls.push(['removeBodyTracking', id]); };

    const checks = api.reconcileBodyTps();
    await listingStarted;
    body.tpOrderId = 'new-body-tp';
    resolve([]);
    await Promise.all(checks);
    assert.equal(body.tpOrderId, 'new-body-tp');
    assert.deepEqual(calls, []);
  });
});

describe('reconcileBodyTps repricing', () => {
  for (const outcome of /** @type {const} */ (['cancelled', 'booked', 'booking_failed', 'unresolved', 'filled'])) {
    it(`persists the appropriate repricing state after a ${outcome} cancel`, async () => {
      const body = bodyFixture({ id: 'body-1', tpOrderId: 'old-tp', assetOnOrder: 1, needsTpReprice: true });
      const { api, calls, positionState } = make({
        cancelBodyTpForReplace: async () => { calls.push('cancel'); return outcome; },
        saveLiveState: () => { calls.push(['save', body.needsTpReprice]); },
        placeBodyTp: async () => { calls.push(['place', body.needsTpReprice]); return true; },
      });
      positionState.celestialBodies.push(body);

      await Promise.all(api.reconcileBodyTps());

      /** @type {Array<string|[string, boolean]>} */
      const expectedCalls = ['cancel'];
      if (outcome === 'cancelled' || outcome === 'booked') expectedCalls.push(['save', false]);
      if (outcome === 'cancelled') expectedCalls.push(['place', false]);
      assert.deepEqual(calls, expectedCalls);
      assert.equal(body.needsTpReprice, outcome !== 'cancelled' && outcome !== 'booked');
    });
  }

  for (const status of ['CANCELLED', 'not found']) {
    it(`clears and persists the flag before replacing a TP that is ${status}`, async () => {
      const body = bodyFixture({ id: 'body-1', tpOrderId: 'old-tp', tpPrice: 100, assetOnOrder: 1, needsTpReprice: true });
      const { api, calls, live, positionState } = make({
        saveLiveState: () => { calls.push(['save', body.needsTpReprice]); },
        placeBodyTp: async () => { calls.push(['place', body.needsTpReprice]); return true; },
      });
      live.adapter.getOrder = async () => {
        if (status === 'not found') throw new Error('order old-tp not found');
        return { status, filledSize: 0 };
      };
      Object.assign(live.adapter, { getOpenOrders: async () => [] });
      Object.assign(live.orderExecutor, { removeBodyTracking: (id) => { calls.push(['remove', id]); } });
      positionState.celestialBodies.push(body);

      await Promise.all(api.reconcileBodyTps());

      assert.deepEqual(calls, [['remove', 'old-tp'], ['save', false], ['place', false]]);
      assert.equal(body.tpOrderId, null);
    });
  }
});

describe('reconcile pass leaves the position anchor alone (issue #2572)', () => {
  it('a pass never rewrites the entry anchor, totals or cycleBuys from a ledger rebuild', async () => {
    const rebuilds = [];
    const fillLedger = {
      resumeBuyCorrections() {}, resumeSellCorrections() {}, getFillsForOrder: () => [],
      // A rebuild while bodies exist reports no entry anchor at all.
      rebuildPositionFromFills: () => { rebuilds.push('rebuild'); return { totalAsset: 0, cycleBuys: 0, lastEntryTime: 0, lastEntryPrice: 0, anchorPrice: 0 }; },
    };
    const { api, positionState } = make({ fillLedger });
    Object.assign(positionState, {
      totalAsset: 0.02, totalCostBasis: 1000, avgCostBasis: 50000, cycleBuys: 2,
      lastEntryTime: 1234, lastEntryPrice: 50000, anchorPrice: 49500,
    });
    const before = { ...positionState };
    await api.reconcileTick();
    assert.deepEqual(rebuilds, []);
    for (const field of ['totalAsset', 'totalCostBasis', 'avgCostBasis', 'cycleBuys', 'lastEntryTime', 'lastEntryPrice', 'anchorPrice']) {
      assert.equal(positionState[field], before[field], field);
    }
  });
});

describe('a failing pre-step does not abort the pass (issue #2992)', () => {
  const boom = () => { throw new Error('pending correction cannot apply'); };
  for (const step of ['resumeBuyCorrections', 'resumeSellCorrections', 'reconcilePendingPlacements']) {
    it(`a throwing ${step} is logged and the pass still polls fills, sweeps orphans and checks TPs`, async () => {
      const errors = [];
      const reads = [];
      const rebuilt = make({
        logger: { ...noopLogger, error: (msg) => { errors.push(msg); } },
        ...(step === 'reconcilePendingPlacements'
          ? { reconcilePendingPlacements: async () => boom() }
          : { fillLedger: { resumeBuyCorrections() {}, resumeSellCorrections() {}, getFillsForOrder: () => [], [step]: boom } }),
      });
      rebuilt.live.adapter.getOrder = async (id) => { reads.push(id); return { status: 'OPEN', filledSize: 0 }; };
      rebuilt.live.orderExecutor.getPendingOrdersList = () => { rebuilt.calls.push('sweep'); return []; };
      rebuilt.positionState.celestialBodies = [bodyFixture({ id: 'body-1', tpOrderId: 'tp-1', assetOnOrder: 1, tpPrice: 100 })];

      const settled = await rebuilt.api.reconcileTick();

      assert.ok(Array.isArray(settled));
      assert.ok(rebuilt.calls.includes('completeOwedCycleReset'));
      assert.ok(rebuilt.calls.includes('checkPendingOrderFills'));
      assert.ok(rebuilt.calls.includes('sweep'));
      assert.deepEqual(reads, ['tp-1']);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /pending correction cannot apply/);
    });
  }
});

describe('a not-found body TP with fills is booked, not re-placed (issue #2992)', () => {
  const notFound = (orderId) => Object.assign(new Error(`order ${orderId} not found`), { orderNotFound: true });

  /** @param {{remoteFills?: () => Promise<any[]>, localFills?: any[], assetOnOrder?: number, failBooking?: boolean}} opts */
  const setup = ({ remoteFills = async () => [], localFills = [], assetOnOrder = 1, failBooking = false } = {}) => {
    const placed = [];
    const booked = [];
    const errors = [];
    const fixture = make({
      logger: { ...noopLogger, error: (msg) => { errors.push(msg); } },
      placeBodyTp: async (body) => { placed.push(body.id); return true; },
      handleOrderFill: async (fillData) => {
        booked.push(fillData);
        if (failBooking) throw new Error('fill history unavailable');
      },
      fillLedger: {
        resumeBuyCorrections() {}, resumeSellCorrections() {},
        getFillsForOrder: (orderId) => (orderId === 'tp-1' ? localFills : []),
      },
    });
    const body = bodyFixture({ id: 'body-1', tpOrderId: 'tp-1', tier: 'ASTEROID', tpPrice: 100, assetOnOrder });
    fixture.positionState.celestialBodies = [body];
    fixture.live.orderExecutor.removeBodyTracking = (id) => { fixture.calls.push(['removeBodyTracking', id]); };
    fixture.live.adapter = {
      getOrder: async (orderId) => { throw notFound(orderId); },
      getOpenOrders: async () => [],
      getOrderFills: remoteFills,
    };
    return { ...fixture, body, placed, booked, errors };
  };

  it('books exchange fills for a full TP through handleOrderFill and keeps the TP identity', async () => {
    const fills = [
      { tradeId: 't1', orderId: 'tp-1', side: 'sell', size: 0.6, price: 100 },
      { tradeId: 't2', orderId: 'tp-1', side: 'sell', size: 0.4, price: 101 },
    ];
    const { api, body, placed, booked, calls } = setup({ remoteFills: async () => fills });
    await Promise.all(api.reconcileBodyTps());
    assert.deepEqual(placed, []);
    assert.equal(body.tpOrderId, 'tp-1');
    assert.equal(booked.length, 1);
    assert.equal(booked[0].orderId, 'tp-1');
    assert.equal(booked[0].side, 'sell');
    assert.equal(booked[0].status, 'FILLED');
    assert.equal(booked[0].isPartialFill, false);
    assert.ok(Math.abs(booked[0].filledSize - 1) < 1e-12);
    assert.ok(Math.abs(booked[0].filledValue - 100.4) < 1e-9);
    assert.deepEqual(booked[0].confirmedFills, fills);
    assert.deepEqual(calls.filter(Array.isArray), [['markSettled', 'tp-1']]);
  });

  it('books a partial execution as a cancelled partial', async () => {
    const { api, placed, booked } = setup({ remoteFills: async () => [{ tradeId: 't1', side: 'sell', size: 0.3, price: 100 }] });
    await Promise.all(api.reconcileBodyTps());
    assert.deepEqual(placed, []);
    assert.equal(booked.length, 1);
    assert.equal(booked[0].status, 'CANCELLED');
    assert.equal(booked[0].isPartialFill, true);
  });

  it('uses ledger fills when the exchange no longer reports them', async () => {
    const local = [{ tradeId: 't1', orderId: 'tp-1', side: 'sell', size: 1, price: 100 }];
    const { api, body, placed, booked } = setup({ localFills: local });
    await Promise.all(api.reconcileBodyTps());
    assert.deepEqual(placed, []);
    assert.equal(body.tpOrderId, 'tp-1');
    assert.equal(booked.length, 1);
    assert.deepEqual(booked[0].confirmedFills, local);
  });

  it('merges distinct trades split across the exchange and the ledger, counting a shared trade once', async () => {
    const remote = [
      { tradeId: 't2', orderId: 'tp-1', side: 'sell', size: 0.4, price: 101 },
      { tradeId: 't3', orderId: 'tp-1', side: 'sell', size: 0.1, price: 100 },
    ];
    const local = [
      { tradeId: 't1', orderId: 'tp-1', side: 'sell', size: 0.5, price: 100 },
      { tradeId: 't3', orderId: 'tp-1', side: 'sell', size: 0.1, price: 100 },
    ];
    const { api, placed, booked } = setup({ remoteFills: async () => remote, localFills: local });
    await Promise.all(api.reconcileBodyTps());
    assert.deepEqual(placed, []);
    assert.equal(booked.length, 1);
    assert.ok(Math.abs(booked[0].filledSize - 1) < 1e-12);
    assert.equal(booked[0].status, 'FILLED');
    assert.deepEqual(booked[0].confirmedFills.map((f) => f.tradeId), ['t2', 't3', 't1']);
  });

  it('ignores a synthetic ledger row once the exchange reports real trades', async () => {
    const remote = [{ tradeId: 't1', orderId: 'tp-1', side: 'sell', size: 1, price: 100 }];
    const local = [{ tradeId: 'synthetic-tp-1', orderId: 'tp-1', side: 'sell', size: 1, price: 100, syntheticCoverage: { orderId: 'tp-1' } }];
    const { api, booked } = setup({ remoteFills: async () => remote, localFills: local });
    await Promise.all(api.reconcileBodyTps());
    assert.equal(booked.length, 1);
    assert.ok(Math.abs(booked[0].filledSize - 1) < 1e-12);
    assert.deepEqual(booked[0].confirmedFills, remote);
  });

  it('keeps a synthetic row covering the whole TP when the exchange returns only part of its trades', async () => {
    const remote = [{ tradeId: 't1', orderId: 'tp-1', side: 'sell', size: 0.4, price: 100 }];
    const local = [{ tradeId: 'synthetic-tp-1', orderId: 'tp-1', side: 'sell', size: 1, price: 100, syntheticCoverage: { orderId: 'tp-1' } }];
    const { api, placed, booked } = setup({ remoteFills: async () => remote, localFills: local });
    await Promise.all(api.reconcileBodyTps());
    assert.deepEqual(placed, []);
    assert.equal(booked.length, 1);
    assert.ok(Math.abs(booked[0].filledSize - 1) < 1e-12, 'the overlapping trade is not added to the coverage');
    assert.equal(booked[0].status, 'FILLED');
    assert.deepEqual(booked[0].confirmedFills, local);
  });

  it('keeps tracking and places nothing when the fills cannot be read', async () => {
    const { api, body, placed, booked, calls } = setup({ remoteFills: async () => { throw new Error('503'); } });
    await Promise.all(api.reconcileBodyTps());
    assert.deepEqual(placed, []);
    assert.deepEqual(booked, []);
    assert.equal(body.tpOrderId, 'tp-1');
    assert.deepEqual(calls, []);
  });

  it('keeps tracking when the fills come back marked incomplete', async () => {
    const truncated = Object.defineProperty([], 'incomplete', { value: true });
    const { api, body, placed, booked } = setup({ remoteFills: async () => truncated });
    await Promise.all(api.reconcileBodyTps());
    assert.deepEqual(placed, []);
    assert.deepEqual(booked, []);
    assert.equal(body.tpOrderId, 'tp-1');
  });

  it('a failed booking keeps the TP identity for the next tick', async () => {
    const { api, body, placed, booked, errors } = setup({
      remoteFills: async () => [{ tradeId: 't1', side: 'sell', size: 1, price: 100 }],
      failBooking: true,
    });
    await Promise.all(api.reconcileBodyTps());
    await Promise.all(api.reconcileBodyTps());
    assert.deepEqual(placed, []);
    assert.equal(body.tpOrderId, 'tp-1');
    assert.equal(booked.length, 2);
    assert.equal(errors.length, 2);
    assert.match(errors[0], /fill history unavailable/);
  });

  it('re-places only when neither the exchange nor the ledger has a fill', async () => {
    const { api, body, placed, booked } = setup({ localFills: [{ tradeId: 'b1', side: 'buy', size: 1, price: 99 }] });
    await Promise.all(api.reconcileBodyTps());
    assert.deepEqual(booked, []);
    assert.deepEqual(placed, ['body-1']);
    assert.equal(body.tpOrderId, null);
  });
});

describe('reconcile keeps a resting TP whose sale is not booked yet (#3808)', () => {
  for (const marker of ['knownTpFilled', 'pendingTpCancelExecution']) {
    it(`does not cancel an OPEN, stale-size TP carrying ${marker}`, async () => {
      const replaced = [];
      const { api, positionState } = make({
        orphanGate: /** @type {any} */ ({ blocks: () => false }),
        sizeBodyTpAt: () => ({ sellQty: 2, holdbackQty: 0, fullQtyFallback: false, incrementApplied: true }),
        cancelBodyTpForReplace: async () => { replaced.push('cancel'); return /** @type {const} */ ('cancelled'); },
        placeBodyTp: async () => { replaced.push('place'); return true; },
      });
      const body = bodyFixture({ id: 'body-1', tpOrderId: 'tp-1', assetOnOrder: 1, needsTpReprice: true });
      Object.assign(body, { [marker]: { orderId: 'tp-1', filledSize: 0.4 } });
      positionState.celestialBodies = [body];

      await Promise.all(api.reconcileBodyTps());

      assert.deepEqual(replaced, []);
      assert.equal(body.tpOrderId, 'tp-1');
      assert.equal(body.needsTpReprice, true);
    });
  }
});
