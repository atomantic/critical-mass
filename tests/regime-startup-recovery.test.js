// Issue #1601: the live startup-recovery sequence lives in
// regime-startup-recovery.js. Pins the factory's contract in isolation — phase
// order, the corrupt-state early return, call-time accessors, and the TP
// re-placement phases. Engine-level behavior stays covered by the startup,
// offline-fill-recovery and restart suites that drive engine.start().
//
// Disk safety: throwaway pair '__test1601__' -> data/coinbase/__test1601__/,
// deleted in after().
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const os = require('node:os');
const { restoreFundStateBackupAsync } = require('../src/backup/backup-service');
const { createFundStateBackupAsync } = require('./helpers/fund-state-backup');
const { createStartupRecovery } = require('../src/regime/regime-startup-recovery');
const { createFillLedger } = require('../src/ledger/fill-ledger');
const { createInitialRegimePositionState } = require('../src/regime/regime-state-store');

const TEST_PAIR = '__test1601__';
const JUNK_DIR = path.join(require('../src/config/paths').DATA_DIR, 'coinbase', TEST_PAIR);
after(() => fs.rmSync(JUNK_DIR, { recursive: true, force: true }));

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

const make = (overrides = {}, { adapter: adapterOver = {}, executor: executorOver = {} } = {}) => {
  const calls = [];
  const log = (name, value) => (...args) => { calls.push(name); return typeof value === 'function' ? value(...args) : value; };
  const positionState = createInitialRegimePositionState();
  const fillLedger = createFillLedger('coinbase', TEST_PAIR, TEST_PAIR);
  fillLedger.rebuildPositionFromFills = log('rebuildPositionFromFills', fillLedger.rebuildPositionFromFills);
  const replacePositionState = (next) => {
    for (const key of Object.keys(positionState)) delete positionState[key];
    Object.assign(positionState, next);
  };
  let adapter = {
    getOpenOrders: log('getOpenOrders', async () => []),
    getOrder: async () => ({ status: 'OPEN', filledSize: 0 }),
    getCurrentPrice: log('getCurrentPrice', async () => 100),
    cancelOrder: async () => ({ success: false }),
    ...adapterOver,
  };
  const executor = {
    getPendingEntries: () => new Map(),
    getOrderPlacedAt: () => null,
    markSettled: () => {},
    removeBodyTracking: log('removeBodyTracking'),
    restorePendingOrder: () => {},
    restoreBodyTpOrder: () => {},
    safeCancelOrder: async (orderId) => {
      const ack = await adapter.cancelOrder(orderId);
      return { cancelled: !!ack.success, filled: false, filledSize: 0 };
    },
    ...executorOver,
  };
  const deps = {
    exchange: 'coinbase', pair: TEST_PAIR, productId: TEST_PAIR, baseCurrency: 'BTC',
    fundLabel: `coinbase/${TEST_PAIR}`, config: { tpMaxPercent: 5, tpMinPercent: 0.5 },
    logger: noopLogger,
    positionState, replacePositionState, createInitialPositionState: createInitialRegimePositionState,
    fillLedger,
    pendingMergeTpOrders: new Map(), completedMergeTpOrders: new Map(),
    getAdapter: () => adapter,
    getOrderExecutor: () => executor,
    getPriceIncrement: () => 0.01,
    lookupOrNull: (label, subject, lookup) => lookup.catch(() => null),
    restoredEntryStaleMs: () => 60_000,
    calculateDynamicTpPercent: () => 1,
    handleOrderFill: log('handleOrderFill', async () => {}),
    knownTpCancelExecution: () => null,
    bookTpCancelExecution: log('bookTpCancelExecution', async () => {}),
    catchUpTerminalEntry: log('catchUpTerminalEntry', async () => ({ outcome: 'empty' })),
    cancelBodyTpForReplace: log('cancelBodyTpForReplace', async () => 'cancelled'),
    placeBodyTp: log('placeBodyTp', async () => {}),
    planBodyTp: () => ({ skip: 'test' }),
    sizeBodyTpAt: (body) => ({ sellQty: body.assetQty, holdbackQty: 0, fullQtyFallback: false }),
    sellFeeRateFor: () => 0.001,
    linkBodyBuysToTp: log('linkBodyBuysToTp'),
    recoverUnbookedOwnedEntryTranches: log('recoverUnbookedOwnedEntryTranches', async () => 0),
    sealLegacyClosure: log('sealLegacyClosure', () => 0),
    loadLiveState: log('loadLiveState', () => true),
    saveLiveState: log('saveLiveState'),
    refreshRealizedFromCyclePairs: log('refreshRealizedFromCyclePairs'),
    syncActiveCycleIdAfterRecalc: log('syncActiveCycleIdAfterRecalc', () => false),
    resyncLiveCycleCountersAfterRecalc: log('resyncLiveCycleCountersAfterRecalc', () => false),
    ...overrides,
  };
  const {
    exchange, pair, productId, baseCurrency, fundLabel, config, logger, positionState: corePositionState, fillLedger: coreFillLedger,
    pendingMergeTpOrders, completedMergeTpOrders, getAdapter, getOrderExecutor, getPriceIncrement, lookupOrNull,
    cancelBodyTpForReplace, placeBodyTp, orphanGate, saveLiveState,
    ...specific
  } = deps;
  const ctx = {
    exchange, pair, productId, baseCurrency, fundLabel, config, logger, positionState: corePositionState, fillLedger: coreFillLedger,
    pendingMergeTpOrders, completedMergeTpOrders, getAdapter, getOrderExecutor, getPriceIncrement, lookupOrNull,
    cancelBodyTpForReplace, placeBodyTp, orphanGate, saveLiveState,
  };
  return { api: createStartupRecovery({ ctx, ...specific }), calls, positionState, fillLedger: coreFillLedger, executor, setAdapter: (v) => { adapter = v; } };
};

describe('createStartupRecovery (issue #1601)', () => {
  it('exposes restoreAll and checkOfflineOrderFills', () => {
    const { api } = make();
    assert.deepEqual(Object.keys(api).sort(), ['checkOfflineOrderFills', 'restoreAll', 'retryOrphanRectification']);
  });

  it('restoreAll runs the recovery phases in the original startImpl order and resolves null', async () => {
    const { api, calls } = make();
    assert.equal(await api.restoreAll(), null);
    assert.deepEqual(calls, [
      'loadLiveState',
      'rebuildPositionFromFills',
      'recoverUnbookedOwnedEntryTranches',
      'sealLegacyClosure',
      'getOpenOrders', // shared startup snapshot (offline-fill + orphan-sell + entry-restore)
      'getCurrentPrice',
      'syncActiveCycleIdAfterRecalc',
      'resyncLiveCycleCountersAfterRecalc',
      'saveLiveState',
    ]);
  });

  it('a corrupt saved state returns the structured start failure before touching the exchange', async () => {
    const { api, calls } = make({
      loadLiveState: () => { throw new Error('regime-state.json is corrupt'); },
    });
    assert.deepEqual(await api.restoreAll(), {
      success: false, error: 'regime-state.json is corrupt', needsOperator: true, alerted: true,
    });
    assert.deepEqual(calls, []);
  });

  it('resolves the adapter at call time, so a swapped adapter is the one queried', async () => {
    const { api, setAdapter, calls, positionState } = make();
    positionState.celestialBodies = [{ id: 'body-aaaaaaaa', tier: 'ASTEROID', assetQty: 0.01, tpOrderId: 'tp-dead-1', tpPrice: 101, assetOnOrder: 0.01, needsTpReprice: true }];
    setAdapter({
      getOpenOrders: async () => { calls.push('swapped.getOpenOrders'); return []; },
      getOrder: async () => ({ status: 'CANCELLED', filledSize: 0 }),
    });
    assert.deepEqual(await api.checkOfflineOrderFills(), { entriesFilled: 0 });
    assert.ok(calls.includes('swapped.getOpenOrders'));
    // Cancelled without partials: tracking cleared for re-placement.
    assert.ok(calls.includes('removeBodyTracking'));
    const [body] = positionState.celestialBodies;
    assert.equal(body.tpOrderId, null);
    assert.equal(body.tpPrice, 0);
    assert.equal(body.assetOnOrder, 0);
    assert.equal(body.needsTpReprice, false);
  });

  it('offline-filled body TPs route through the live handleOrderFill pipeline', async () => {
    const { api, calls, positionState } = make({}, {
      adapter: { getOrder: async () => ({ status: 'FILLED', filledSize: 0.01, filledValue: 1.02, averageFilledPrice: 102 }) },
    });
    positionState.celestialBodies = [{ id: 'body-bbbbbbbb', tier: 'ASTEROID', assetQty: 0.01, tpOrderId: 'tp-filled-1', tpPrice: 102 }];
    await api.checkOfflineOrderFills();
    assert.deepEqual(calls.filter(c => c === 'handleOrderFill'), ['handleOrderFill']);
  });

  it('retains a zero-fill TP omitted by a truncated listing and still recovers confirmed fills', async () => {
    const { api, calls, positionState } = make({}, {
      adapter: {
        getOpenOrders: async () => Object.defineProperty([], 'incomplete', { value: true }),
        getOrder: async (orderId) => orderId === 'tp-filled'
          ? { status: 'FILLED', filledSize: 0.01, filledValue: 1.02, averageFilledPrice: 102 }
          : { status: 'CANCELLED', filledSize: 0 },
      },
    });
    const uncertain = {
      id: 'body-uncertain', tier: 'ASTEROID', assetQty: 0.01, tpOrderId: 'tp-uncertain',
      tpPrice: 101, assetOnOrder: 0.01, needsTpReprice: true,
    };
    const before = { ...uncertain };
    positionState.celestialBodies = [
      uncertain,
      { id: 'body-filled', tier: 'ASTEROID', assetQty: 0.01, tpOrderId: 'tp-filled' },
    ];
    await api.checkOfflineOrderFills();
    assert.deepEqual(uncertain, before);
    assert.ok(!calls.includes('removeBodyTracking'));
    assert.deepEqual(calls.filter(c => c === 'handleOrderFill'), ['handleOrderFill']);
  });

  for (const [label, openOrders] of [
    ['truncated listing', Object.defineProperty([], 'incomplete', { value: true })],
    ['orders still open', [{ orderId: 'body-tp', side: 'SELL' }]],
  ]) {
    it(`retains saved TPs throughout startup with ${label}`, async () => {
      const restored = [];
      const { api, calls, positionState } = make({
        loadLiveState: () => {
          positionState.celestialBodies = [{
            id: 'body-1', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100,
            tpOrderId: 'body-tp', tpPrice: 101, assetOnOrder: 0.01, needsTpReprice: true, buyOrders: [],
          }];
          return true;
        },
      }, {
        adapter: {
          getOpenOrders: async () => openOrders,
          getOrder: async () => ({ status: 'CANCELLED', filledSize: 0 }),
        },
        executor: {
          restorePendingOrder: (id) => { restored.push(id); },
          restoreBodyTpOrder: (_bodyId, id) => { restored.push(id); },
        },
      });

      assert.equal(await api.restoreAll(), null);
      assert.equal(positionState.celestialBodies[0].tpOrderId, 'body-tp');
      assert.equal(positionState.celestialBodies[0].needsTpReprice, true);
      assert.deepEqual(restored, ['body-tp']);
      assert.ok(!calls.includes('placeBodyTp'));
      assert.ok(!calls.includes('cancelBodyTpForReplace'));
    });
  }

  it('a body left without a TP gets one placed during restoreAll', async () => {
    const { api, calls, positionState } = make({
      loadLiveState: () => {
        positionState.celestialBodies = [{ id: 'body-cccccccc', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100, tpOrderId: null, buyOrders: [] }];
        return true;
      },
    });
    await api.restoreAll();
    assert.ok(calls.indexOf('placeBodyTp') > calls.lastIndexOf('getOpenOrders'));
    assert.ok(calls.indexOf('placeBodyTp') < calls.lastIndexOf('saveLiveState'));
  });

  it('rectifies this fund\'s orphaned sells before placing missing body TPs', async () => {
    const { createEngineClientOrderId } = require('../src/engine/engine-client-order-id');
    const orphan = {
      orderId: 'orphan-sell-1', side: 'SELL', status: 'OPEN', size: 0.5, originalSize: 0.5, price: 200, filledSize: 0,
      clientOrderId: createEngineClientOrderId('coinbase', TEST_PAIR),
    };
    const { api, calls, positionState } = make({
      loadLiveState: () => {
        positionState.celestialBodies = [{ id: 'body-dddddddd', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100, tpOrderId: null, buyOrders: [] }];
        return true;
      },
    }, { adapter: { cancelOrder: (...args) => { calls.push('cancelOrder'); return Promise.resolve({ success: true }); }, getOpenOrders: async () => [orphan] } });
    await api.restoreAll();
    assert.ok(calls.includes('cancelOrder'), 'the orphan (sized for no body) is cancelled');
    assert.ok(calls.indexOf('cancelOrder') < calls.indexOf('placeBodyTp'), 'before missing body TPs are placed');
  });
});

describe('zero-body startup never sells asset no body owns (#2576)', () => {
  const { createEngineClientOrderId } = require('../src/engine/engine-client-order-id');

  it('places no sell, holds totalAsset at 0 and warns about current-cycle buys no body owns', async () => {
    const warnings = [];
    const sells = [];
    const { api, calls, positionState, fillLedger } = make({
      logger: { ...noopLogger, warn: (m) => warnings.push(String(m)) },
      loadLiveState: () => {
        // A saved pre-upgrade core position: buys accrued, no bodies, no TP.
        Object.assign(positionState, { celestialBodies: [], cyclesCompleted: 2, cycleBuys: 2, totalAsset: 0.02, totalCostBasis: 2 });
        return true;
      },
    }, { adapter: { placeLimitSell: async (...args) => { sells.push(args); return { success: true, orderId: 'never' }; } } });
    fillLedger.startNewCycle();
    for (const [orderId, size] of [['unowned-buy-1', 0.01], ['unowned-buy-2', 0.01]]) {
      fillLedger.ingestFill({ tradeId: `${orderId}-t`, orderId, side: 'buy', price: 100, size, tradeTime: new Date().toISOString() });
    }

    assert.equal(await api.restoreAll(), null);

    assert.deepEqual(sells, [], 'no sell reaches the exchange');
    assert.ok(!calls.includes('placeBodyTp'), 'no body TP either: there is no body');
    assert.equal(positionState.totalAsset, 0, 'totals come only from bodies');
    assert.equal('activeTpOrderId' in positionState, false);
    assert.ok(
      warnings.some(w => /0\.02000000 BTC in the current cycle not tracked by any body — no sell placed/.test(w)),
      `untracked-asset warning expected, got: ${warnings.join(' | ')}`,
    );
  });

  it('cancels a tagged resting legacy sell no body owns (the old core TP after upgrade)', async () => {
    const cancelled = [];
    const legacyTp = {
      orderId: 'legacy-core-tp', side: 'SELL', status: 'OPEN', size: 0.02, originalSize: 0.02, price: 105, filledSize: 0,
      clientOrderId: createEngineClientOrderId('coinbase', TEST_PAIR),
    };
    const { api, calls, positionState } = make({
      loadLiveState: () => { positionState.celestialBodies = []; return true; },
    }, { adapter: {
      getOpenOrders: async () => [legacyTp],
      cancelOrder: async (id) => { cancelled.push(id); return { success: true }; },
    } });

    assert.equal(await api.restoreAll(), null);
    assert.deepEqual(cancelled, ['legacy-core-tp']);
    assert.ok(!calls.includes('placeBodyTp'));
  });

  it('leaves an untagged resting legacy sell (placed before client-id tagging) on the exchange', async () => {
    const cancelled = [];
    const { api, positionState } = make({
      loadLiveState: () => { positionState.celestialBodies = []; return true; },
    }, { adapter: {
      getOpenOrders: async () => [{ orderId: 'old-untagged-tp', side: 'SELL', status: 'OPEN', size: 0.02, originalSize: 0.02, price: 105, filledSize: 0 }],
      cancelOrder: async (id) => { cancelled.push(id); return { success: true }; },
    } });
    assert.equal(await api.restoreAll(), null);
    assert.deepEqual(cancelled, [], 'an order this fund cannot prove it placed is the operator\'s to cancel');
  });
});

describe('restore-to-startup recovery-buy ownership (#1893)', () => {
  const OPEN_BUY = 'recovery-buy-open-1893';
  const openBuy = { orderId: OPEN_BUY, side: 'BUY', price: 90, size: 1, originalSize: 1, filledSize: 0, status: 'OPEN' };
  const runStartup = async () => {
    const cancelled = [];
    const { api } = make({}, { adapter: {
      getOpenOrders: async () => [openBuy],
      cancelOrder: async (id) => { cancelled.push(id); return { success: true }; },
    } });
    await api.restoreAll();
    return cancelled;
  };

  it('never cancels the recovery buy: unreadable snapshot metadata is refused, the valid destination record survives', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-1893-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const paths = { dataDir: path.join(root, 'data'), baseConfigFile: path.join(root, 'config.json') };
    const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };
    write(paths.baseConfigFile, { exchanges: { coinbase: { pairs: { [TEST_PAIR]: {} } } } });
    const fund = path.join(paths.dataDir, 'coinbase', TEST_PAIR);
    write(path.join(fund, 'fill-ledger.json'), []);
    write(path.join(fund, 'regime-state.json'), {});
    write(path.join(fund, 'manual-trades.json'), 'null');
    // Hourly publication of the invalid sidecar is refused.
    assert.equal((await createFundStateBackupAsync({ paths, now: new Date('2026-10-03') })).success, false);
    // A transferred point whose sidecar became unreadable after publication.
    write(path.join(fund, 'manual-trades.json'), { trades: [] });
    const created = await createFundStateBackupAsync({ paths, now: new Date('2026-10-04') });
    assert.equal(created.success, true, created.error);
    write(path.join(paths.dataDir, 'backups', 'fund-state', created.snapshotId, 'coinbase', TEST_PAIR, 'manual-trades.json'), 'null');
    const validRecord = { trades: [{ id: 'mt-1', buyOrderId: OPEN_BUY, status: 'buy_pending' }] };
    write(path.join(fund, 'manual-trades.json'), validRecord);
    const restored = await restoreFundStateBackupAsync(created.snapshotId, 'coinbase', TEST_PAIR, { paths });
    assert.equal(restored.success, false);
    const survived = JSON.parse(fs.readFileSync(path.join(fund, 'manual-trades.json'), 'utf8'));
    assert.deepEqual(survived, validRecord);

    // Startup against the surviving destination record (valid-sidecar control).
    fs.mkdirSync(JUNK_DIR, { recursive: true });
    fs.writeFileSync(path.join(JUNK_DIR, 'manual-trades.json'), JSON.stringify(survived));
    assert.deepEqual(await runStartup(), []);
    fs.rmSync(path.join(JUNK_DIR, 'manual-trades.json'));
  });

  it('cancels a tagged unfilled orphan buy (control for the tag gate)', async () => {
    const { createEngineClientOrderId } = require('../src/engine/engine-client-order-id');
    const cancelled = [];
    const { api } = make({}, { adapter: {
      getOpenOrders: async () => [{ ...openBuy, orderId: 'tagged-orphan', clientOrderId: createEngineClientOrderId('coinbase', TEST_PAIR) }],
      cancelOrder: async (id) => { cancelled.push(id); return { success: true }; },
    } });
    await api.restoreAll();
    assert.deepEqual(cancelled, ['tagged-orphan']);
  });
});

describe('orphan rectification never fails the fund\'s start, and heals itself (review rounds 1 and 5)', () => {
  const { createEngineClientOrderId } = require('../src/engine/engine-client-order-id');
  const { RECTIFY_RETRY_BASE_TICKS } = require('../src/regime/regime-startup-recovery');
  const ownOrphan = (over = {}) => ({
    orderId: 'orphan-throw-1', side: 'SELL', status: 'OPEN', size: 0.5, originalSize: 0.5, price: 200, filledSize: 0,
    clientOrderId: createEngineClientOrderId('coinbase', TEST_PAIR), ...over,
  });
  const bodyE = () => ({ id: 'body-eeeeeeee', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100, tpOrderId: null, buyOrders: [] });
  const bodyF = () => ({ id: 'body-ffffffff', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100, tpOrderId: 'tp-f', tpPrice: 101, assetOnOrder: 0.01, buyOrders: [] });
  const truncated = (orders) => Object.defineProperty([...orders], 'incomplete', { value: true });
  /** Run `n` reconcile ticks' worth of re-run attempts. */
  const ticks = async (api, n) => { for (let i = 0; i < n; i++) await api.retryOrphanRectification(); };

  it('a throwing pass with an untracked tagged sell leaves a sentinel holding only the bodies that were without a TP; a later reconcile re-run that succeeds removes it', async () => {
    const warnings = [];
    let sizingBroken = true;
    let cancelled = false;
    const { api, calls, positionState } = make({
      logger: { ...noopLogger, warn: (m) => warnings.push(m) },
      sizeBodyTpAt: (body) => { if (sizingBroken) throw new Error('sizing exploded'); return { sellQty: body.assetQty, holdbackQty: 0, fullQtyFallback: false }; },
      loadLiveState: () => {
        positionState.celestialBodies = [bodyE(), bodyF()];
        return true;
      },
    }, { adapter: {
      getOpenOrders: async () => (cancelled ? [] : [ownOrphan(), { orderId: 'tp-f', side: 'SELL', status: 'OPEN', size: 0.01, price: 101 }]),
      cancelOrder: async () => { cancelled = true; return { success: true }; },
      getOrder: async () => ({ status: cancelled ? 'CANCELLED' : 'OPEN', filledSize: 0 }),
    } });

    assert.equal(await api.restoreAll(), null, 'startup completes');
    assert.ok(warnings.some(w => w.includes('Orphaned-order rectification failed: sizing exploded')), warnings.join('\n'));
    assert.ok(!calls.includes('placeBodyTp'), 'no possibly-second TP beside an orphan nobody could classify');
    const gated = Object.entries(positionState.orphanGate?.orders || {});
    assert.equal(gated.length, 1);
    assert.match(gated[0][0], /^unknown:/);
    assert.deepEqual(gated[0][1].matchedBodyIds, ['body-eeeeeeee'], 'the body that already had a TP is not held');

    sizingBroken = false;
    await ticks(api, RECTIFY_RETRY_BASE_TICKS - 1);
    assert.ok(positionState.orphanGate, 'backed off');
    assert.equal(cancelled, false);
    await ticks(api, 1);
    assert.equal(cancelled, true, 'the re-run classified and cancelled the orphan');
    assert.equal(positionState.orphanGate, undefined, 'the sentinel left once the re-run succeeded');
  });

  it('a throwing pass with no untracked tagged sell adds nothing and still places the TP', async () => {
    const { createOrphanGate } = require('../src/storage/orphan-gate');
    const warnings = [];
    let positionStateRef = null;
    const gateProxy = {};
    const { api, calls, positionState } = make({
      logger: { ...noopLogger, warn: (m) => warnings.push(m) },
      loadLiveState: () => { positionStateRef.celestialBodies = [bodyE()]; return true; },
      orphanGate: gateProxy,
    }, { adapter: { getOpenOrders: async () => [ownOrphan({ clientOrderId: 'manual-1' })] } });
    positionStateRef = positionState;
    // The real gate, whose recheck (inside the pass) throws.
    Object.assign(gateProxy, createOrphanGate({ positionState, logger: noopLogger, exchange: 'coinbase', productId: TEST_PAIR, baseCurrency: 'BTC' }),
      { recheck: async () => { throw new Error('recheck exploded'); } });
    await api.restoreAll();
    assert.ok(warnings.some(w => w.includes('recheck exploded')), warnings.join('\n'));
    assert.equal(positionState.orphanGate, undefined);
    assert.ok(calls.includes('placeBodyTp'));
  });

  it('re-runs back off: each failed re-run doubles the wait', async () => {
    let attempts = 0;
    const { api, positionState } = make({
      sizeBodyTpAt: () => { attempts++; throw new Error('sizing exploded'); },
      loadLiveState: () => { positionState.celestialBodies = [bodyE()]; return true; },
    }, { adapter: { getOpenOrders: async () => [ownOrphan()] } });
    await api.restoreAll();
    const seen = [];
    for (let tick = 1; tick <= RECTIFY_RETRY_BASE_TICKS * 7; tick++) {
      const before = attempts;
      await api.retryOrphanRectification();
      if (attempts > before) seen.push(tick);
    }
    const b = RECTIFY_RETRY_BASE_TICKS;
    assert.deepEqual(seen, [b, b + 2 * b, b + 2 * b + 4 * b], 're-runs after N, then 2N, then 4N ticks');
  });

  it('an incomplete open-order listing skips the startup pass (no adopt, no cancel); the reconcile re-run rectifies once the listing is complete', async () => {
    const warnings = [];
    let complete = false;
    let cancelled = false;
    const { api, positionState } = make({
      logger: { ...noopLogger, warn: (m) => warnings.push(m) },
      loadLiveState: () => { positionState.celestialBodies = []; return true; },
    }, { adapter: {
      getOpenOrders: async () => (cancelled ? [] : complete ? [ownOrphan()] : truncated([ownOrphan()])),
      cancelOrder: async () => { cancelled = true; return { success: true }; },
      getOrder: async () => ({ status: cancelled ? 'CANCELLED' : 'OPEN', filledSize: 0 }),
    } });
    await api.restoreAll();
    assert.equal(cancelled, false, 'nothing is cancelled from a truncated listing');
    assert.ok(warnings.some(w => /incomplete/i.test(w) && /rectification/i.test(w)), warnings.join('\n'));

    complete = true;
    await ticks(api, RECTIFY_RETRY_BASE_TICKS);
    assert.equal(cancelled, true);
    assert.equal(positionState.orphanGate, undefined);
  });

  it('an incomplete listing with no visible tagged sell adds no gate entry and places TPs normally', async () => {
    const { api, calls, positionState } = make({
      loadLiveState: () => { positionState.celestialBodies = [bodyE()]; return true; },
    }, { adapter: { getOpenOrders: async () => truncated([]) } });
    await api.restoreAll();
    assert.equal(positionState.orphanGate, undefined);
    assert.ok(calls.includes('placeBodyTp'));
  });

  it('an incomplete listing that shows an untracked tagged sell holds the bodies without a TP (sentinel) until the re-run classifies it', async () => {
    let complete = false;
    let cancelled = false;
    const { api, calls, positionState } = make({
      loadLiveState: () => { positionState.celestialBodies = [bodyE()]; return true; },
    }, { adapter: {
      getOpenOrders: async () => (cancelled ? [] : complete ? [ownOrphan()] : truncated([ownOrphan()])),
      cancelOrder: async () => { cancelled = true; return { success: true }; },
      getOrder: async () => ({ status: cancelled ? 'CANCELLED' : 'OPEN', filledSize: 0 }),
    } });
    await api.restoreAll();
    assert.ok(!calls.includes('placeBodyTp'), 'no TP beside an orphan nobody could classify');
    assert.deepEqual(Object.values(positionState.orphanGate.orders)[0].matchedBodyIds, ['body-eeeeeeee']);
    complete = true;
    await ticks(api, RECTIFY_RETRY_BASE_TICKS);
    assert.equal(cancelled, true);
    assert.equal(positionState.orphanGate, undefined);
  });

  it('a persisted sentinel survives a restart whose pass fails again, and leaves only when a pass succeeds', async () => {
    let sizingBroken = true;
    const persisted = { orders: { 'unknown:1': { matchedBodyIds: ['body-eeeeeeee'], maxExecuted: 0, reason: 'rectification failed: earlier', since: 1 } } };
    const { api, positionState } = make({
      sizeBodyTpAt: (body) => { if (sizingBroken) throw new Error('still broken'); return { sellQty: body.assetQty, holdbackQty: 0, fullQtyFallback: false }; },
      loadLiveState: () => { positionState.celestialBodies = [bodyE()]; positionState.orphanGate = structuredClone(persisted); return true; },
    }, { adapter: { getOpenOrders: async () => [ownOrphan()], cancelOrder: async () => ({ success: true }) } });
    await api.restoreAll();
    assert.deepEqual(Object.keys(positionState.orphanGate.orders), ['unknown:1'], 'the same sentinel, not dropped at load');
    sizingBroken = false;
    await ticks(api, RECTIFY_RETRY_BASE_TICKS);
    assert.equal(positionState.orphanGate, undefined);
  });

  it('round 6 (M1): a TP the fund tracked when the re-run listed open orders is never treated as an orphan, even if it fills before planning', async () => {
    const warnings = [];
    let sizingBroken = true;
    let armed = false;
    const cancels = [];
    const tag = createEngineClientOrderId('coinbase', TEST_PAIR);
    const ownTp = { orderId: 'tp-f', side: 'SELL', status: 'OPEN', size: 0.01, originalSize: 0.01, price: 101, filledSize: 0, clientOrderId: tag };
    const { api, positionState } = make({
      logger: { ...noopLogger, warn: (m) => warnings.push(m) },
      sizeBodyTpAt: (body) => { if (sizingBroken) throw new Error('sizing exploded'); return { sellQty: body.assetQty, holdbackQty: 0, fullQtyFallback: false }; },
      loadLiveState: () => { positionState.celestialBodies = [bodyE(), bodyF()]; return true; },
    }, { adapter: {
      getOpenOrders: async () => {
        const listing = [ownOrphan(), ownTp];
        // Body F's TP fills and is booked between the listing and planning.
        if (armed) positionState.celestialBodies = positionState.celestialBodies.filter(b => b.id !== 'body-ffffffff');
        return listing;
      },
      cancelOrder: async (orderId) => { cancels.push(orderId); return { success: true }; },
      getOrder: async (orderId) => (orderId === 'tp-f' ? { status: 'FILLED', filledSize: 0.01 } : { status: cancels.includes(orderId) ? 'CANCELLED' : 'OPEN', filledSize: 0 }),
    } });
    await api.restoreAll();
    assert.ok(positionState.orphanGate, 'the startup pass failed and left the sentinel');
    sizingBroken = false;
    armed = true;
    warnings.length = 0;
    await ticks(api, RECTIFY_RETRY_BASE_TICKS);
    assert.ok(!cancels.includes('tp-f'), 'the booked TP was not cancelled as an orphan');
    assert.ok(!warnings.some(w => w.includes('tp-f')), warnings.join('\n'));
    assert.ok(!(positionState.orphanGate?.orders || {})['tp-f'], 'and not gated');
    assert.ok(cancels.includes('orphan-throw-1'), 'the real orphan is still handled');
  });

  it('persists the placed size for a fully filled cancel before a later startup error', async () => {
    const body = bodyE();
    const orphan = ownOrphan({ size: body.assetQty, originalSize: body.assetQty, filledSize: undefined });
    const saves = [];
    const { api, positionState } = make({
      loadLiveState: () => {
        positionState.celestialBodies = [body];
        positionState.orphanGate = { orders: {
          [orphan.orderId]: { matchedBodyIds: [body.id], maxExecuted: 0, filledWithoutSize: true, reason: 'prior fill', since: 1 },
        } };
        return true;
      },
      saveLiveState: () => saves.push(structuredClone(positionState.orphanGate)),
      completedMergeTpOrders: { keys: () => [], [Symbol.iterator]: () => { throw new Error('later startup error'); } },
    }, {
      adapter: { getOpenOrders: async () => [orphan] },
      executor: { safeCancelOrder: async () => ({ cancelled: false, filled: true, filledSize: 0 }) },
    });
    await assert.rejects(api.restoreAll(), /later startup error/);
    assert.equal(body.tpOrderId, null);
    assert.equal(saves.at(-1).orders[orphan.orderId].maxExecuted, body.assetQty);
  });

  it('persists the first adoption when the second becomes invalid and the sentinel is unchanged', async () => {
    const first = bodyE();
    const second = { ...bodyE(), id: 'body-ffffffff', assetQty: 0.02, costBasis: 2 };
    const sentinel = { orders: {
      'unknown:1': { matchedBodyIds: [first.id, second.id], maxExecuted: 0, reason: 'earlier failure', since: 1 },
    } };
    const saves = [];
    const orders = [first, second].map((body, index) => ownOrphan({
      orderId: `adopt-${index}`, size: body.assetQty, originalSize: body.assetQty,
    }));
    const { api, positionState } = make({
      loadLiveState: () => {
        positionState.celestialBodies = [first, second];
        positionState.orphanGate = structuredClone(sentinel);
        return true;
      },
      linkBodyBuysToTp: () => { second.assetQty = 0.03; },
      saveLiveState: () => saves.push(first.tpOrderId),
      completedMergeTpOrders: { keys: () => [], [Symbol.iterator]: () => { throw new Error('later startup error'); } },
    }, { adapter: { getOpenOrders: async () => orders } });
    await assert.rejects(api.restoreAll(), /later startup error/);
    assert.equal(second.tpOrderId, null);
    assert.deepEqual(positionState.orphanGate, sentinel);
    assert.equal(saves.at(-1), orders[0].orderId);
  });

  // #2915: adoption prices the sell fee like placement does, so an orphan that
  // nets above cost only at the 10 bps default is not adopted on a higher tier.
  for (const [label, feeRate, adopted] of /** @type {const} */ ([
    ['adopts an orphan that clears cost at the body\'s fee rate', 0.001, true],
    ['does not adopt an orphan that sells below cost at the body\'s observed fee rate', 0.05, false],
  ])) {
    it(label, async () => {
      const body = bodyE();
      const orphan = ownOrphan({ orderId: 'adopt-fee', size: body.assetQty, originalSize: body.assetQty, price: 105 });
      const { api, positionState } = make({
        sellFeeRateFor: () => feeRate,
        loadLiveState: () => { positionState.celestialBodies = [body]; return true; },
      }, { adapter: {
        getOpenOrders: async () => [orphan],
        cancelOrder: async () => ({ success: true }),
        getOrder: async () => ({ status: 'CANCELLED', filledSize: 0 }),
      } });
      await api.restoreAll();
      assert.equal(body.tpOrderId === orphan.orderId, adopted);
    });
  }

  it('round 6 (M4): a re-run that changes only the gate saves live state', async () => {
    // Startup sees an incomplete listing showing an own orphan: the sentinel
    // is added and a re-run is owed. The re-run's listing no longer shows a
    // tagged sell, so its pass adopts nothing and only removes the sentinel.
    let complete = false;
    const { api, calls, positionState } = make({
      loadLiveState: () => { positionState.celestialBodies = [bodyE()]; return true; },
    }, { adapter: {
      getOpenOrders: async () => (complete ? [ownOrphan({ clientOrderId: 'manual-1' })] : truncated([ownOrphan()])),
    } });
    await api.restoreAll();
    assert.ok(positionState.orphanGate, 'the sentinel holds the body');
    complete = true;
    const saves = () => calls.filter(c => c === 'saveLiveState').length;
    const before = saves();
    await ticks(api, RECTIFY_RETRY_BASE_TICKS);
    assert.equal(positionState.orphanGate, undefined, 'the re-run removed the sentinel');
    assert.equal(saves(), before + 1, 'and persisted it');
  });

  describe('cycle-buys auto-reset baseline (#2487)', () => {
    const seedLedger = (fillLedger, count) => {
      fillLedger.startNewCycle();
      for (let i = 0; i < count; i++) {
        fillLedger.ingestFill({ tradeId: `t2487-${i}`, orderId: `o2487-${i}`, side: 'buy', price: '50000', size: '0.001' }, null, { skipPersist: true });
      }
      return fillLedger.getCurrentCycleId();
    };

    it('restoreAll keeps the post-reset count instead of re-deriving every ledger buy', async () => {
      const { api, positionState, fillLedger } = make();
      const cycleId = seedLedger(fillLedger, 982);
      positionState.activeCycleId = cycleId;
      positionState.cycleBuysBaseline = { cycleId, count: 980 };
      await api.restoreAll();
      assert.equal(positionState.cycleBuys, 2);
      assert.deepEqual(positionState.cycleBuysBaseline, { cycleId, count: 980 });
    });

    it('restoreAll ignores a baseline recorded for a different cycle', async () => {
      const { api, positionState, fillLedger } = make();
      const cycleId = seedLedger(fillLedger, 4);
      positionState.activeCycleId = cycleId;
      positionState.cycleBuysBaseline = { cycleId: 'cycle-9999', count: 3 };
      await api.restoreAll();
      assert.equal(positionState.cycleBuys, 4);
    });

    it('restoreAll on a state saved without the field restores to the ledger count as before', async () => {
      const { api, positionState, fillLedger } = make();
      const cycleId = seedLedger(fillLedger, 4);
      positionState.activeCycleId = cycleId;
      delete positionState.cycleBuysBaseline;
      await api.restoreAll();
      assert.equal(positionState.cycleBuys, fillLedger.getCurrentCycleAllBuysCount());
      assert.equal(positionState.cycleBuys, 4);
    });
  });

  describe('batched startup getOrder lookups', () => {
    const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

    it('restoreStartupBodyTakeProfits prefetches getOrder in bounded batches (<= 8) and restores in original order', async () => {
      const count = 20;
      const bodies = Array.from({ length: count }, (_, i) => ({
        id: `body-${String(i).padStart(4, '0')}`,
        tier: 'ASTEROID',
        assetQty: 0.01,
        costBasis: 1,
        avgPrice: 100,
        tpOrderId: `tp-${i}`,
        tpPrice: 101,
        assetOnOrder: 0.01,
        buyOrders: [],
      }));
      // Fail the initial checkOfflineOrderFills snapshot so restoreStartupBodyTakeProfits
      // falls back to batched getOrder lookups for all 20 bodies, then return openOrders
      // for the fresh orphan-rectification snapshot.
      const openOrders = bodies.map(b => ({
        orderId: b.tpOrderId, side: 'SELL', status: 'OPEN', size: 0.01, price: 101, filledSize: 0,
      }));
      let inFlight = 0;
      let peakConcurrency = 0;
      let openOrdersCalls = 0;
      const restoredOrder = [];

      const { api, positionState } = make({
        loadLiveState: () => {
          positionState.celestialBodies = bodies;
          return true;
        },
      }, {
        adapter: {
          getOpenOrders: async () => {
            openOrdersCalls++;
            if (openOrdersCalls === 1) throw new Error('initial snapshot unavailable');
            return openOrders;
          },
          getOrder: async (orderId) => {
            inFlight++;
            if (inFlight > peakConcurrency) peakConcurrency = inFlight;
            // Reverse resolution delay within each batch so later items resolve first.
            const idx = Number(orderId.slice(3));
            await delay(1 + (7 - (idx % 8)) * 3);
            inFlight--;
            return { orderId, status: 'OPEN', filledSize: 0 };
          },
        },
        executor: {
          restoreBodyTpOrder: (bodyId, orderId) => {
            restoredOrder.push({ bodyId, orderId });
          },
        },
      });

      assert.equal(await api.restoreAll(), null);
      assert.ok(peakConcurrency > 1, `expected parallel getOrder calls, got peak=${peakConcurrency}`);
      assert.ok(peakConcurrency <= 8, `expected bounded concurrency <= 8, got peak=${peakConcurrency}`);
      assert.deepEqual(
        restoredOrder,
        bodies.map(b => ({ bodyId: b.id, orderId: b.tpOrderId })),
      );
      // 1 failed initial snapshot + 1 fresh snapshot before orphan rectification:
      // lazy getOpenOrders inside restoreStartupBodyTakeProfits must not fire when all TPs exist.
      assert.equal(openOrdersCalls, 2);
    });

    it('restoreStartupBodyTakeProfits keeps a TP tracked after a failed or not-found lookup and places no new sell', async () => {
      const bodies = [
        { id: 'body-0', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100, tpOrderId: 'tp-0', tpPrice: 101, assetOnOrder: 0.01, needsTpReprice: true, buyOrders: [] },
        { id: 'body-1', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100, tpOrderId: 'tp-1', tpPrice: 101, assetOnOrder: 0.01, needsTpReprice: true, buyOrders: [] },
        { id: 'body-2', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100, tpOrderId: 'tp-2', tpPrice: 101, assetOnOrder: 0.01, needsTpReprice: true, buyOrders: [] },
        { id: 'body-3', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100, tpOrderId: 'tp-3', tpPrice: 101, assetOnOrder: 0.01, needsTpReprice: true, buyOrders: [] },
      ];
      // Fail the initial checkOfflineOrderFills snapshot so restoreStartupBodyTakeProfits
      // queries getOrder for all 4 bodies; subsequent calls return [], so a TP startup
      // checked for absence would be cleared.
      let openOrdersCalls = 0;
      const restoredOrder = [];
      const placedFor = [];
      const { api, positionState } = make({
        loadLiveState: () => {
          positionState.celestialBodies = bodies;
          return true;
        },
        placeBodyTp: async (body) => { placedFor.push(body.id); return true; },
      }, {
        adapter: {
          getOpenOrders: async () => {
            openOrdersCalls++;
            if (openOrdersCalls === 1) {
              throw new Error('initial snapshot unavailable');
            }
            return [];
          },
          getOrder: async (orderId) => {
            const idx = Number(orderId.slice(3));
            await delay(1 + (3 - idx) * 4);
            if (orderId === 'tp-1') {
              throw Object.assign(new Error(`order ${orderId} not found`), { orderNotFound: true });
            }
            if (orderId === 'tp-2') {
              throw new Error('ETIMEDOUT');
            }
            return { orderId, status: 'OPEN', filledSize: 0 };
          },
        },
        executor: {
          restoreBodyTpOrder: (bodyId, orderId) => {
            restoredOrder.push({ bodyId, orderId });
          },
        },
      });

      assert.equal(await api.restoreAll(), null);
      // tp-1 (not found) and tp-2 (network error) keep their tracking, like the open TPs.
      assert.deepEqual(restoredOrder, [
        { bodyId: 'body-0', orderId: 'tp-0' },
        { bodyId: 'body-1', orderId: 'tp-1' },
        { bodyId: 'body-2', orderId: 'tp-2' },
        { bodyId: 'body-3', orderId: 'tp-3' },
      ]);
      // A not-found TP may have filled: the reconcile loop reads the history first.
      assert.equal(bodies[1].tpOrderId, 'tp-1');
      assert.equal(bodies[1].needsTpReprice, true);
      // Only the open TPs are repriced; no sell is requested for the not-found one.
      assert.deepEqual(placedFor, ['body-0', 'body-3']);
      // tp-2 suffered a transient error -> tracking preserved, not cleared.
      assert.equal(bodies[2].tpOrderId, 'tp-2');
      assert.equal(bodies[2].needsTpReprice, true);
    });

    it('checkOfflineOrderFills prefetches absent pending entries in bounded batches (<= 8) and books fills in order', async () => {
      const count = 20;
      const pendingEntries = new Map();
      pendingEntries.set('entry-open-0', { orderId: 'entry-open-0' });
      for (let i = 0; i < count; i++) {
        pendingEntries.set(`entry-${i}`, { orderId: `entry-${i}` });
      }
      pendingEntries.set('entry-open-1', { orderId: 'entry-open-1' });

      let inFlight = 0;
      let peakConcurrency = 0;
      let fillInFlight = 0;
      let maxFillConcurrency = 0;
      const queriedOrderIds = [];
      const filledOrderIds = [];

      const { api } = make({
        handleOrderFill: async (fillData) => {
          fillInFlight++;
          if (fillInFlight > maxFillConcurrency) maxFillConcurrency = fillInFlight;
          await delay(1);
          filledOrderIds.push(fillData.orderId);
          fillInFlight--;
          if (fillData.orderId === 'entry-3') {
            throw new Error('transient fill booking error');
          }
        },
      }, {
        adapter: {
          getOpenOrders: async () => [
            { orderId: 'entry-open-0', side: 'BUY', status: 'OPEN', size: 0.01, price: 100, filledSize: 0 },
            { orderId: 'entry-open-1', side: 'BUY', status: 'OPEN', size: 0.01, price: 100, filledSize: 0 },
          ],
          getOrder: async (orderId) => {
            queriedOrderIds.push(orderId);
            inFlight++;
            if (inFlight > peakConcurrency) peakConcurrency = inFlight;
            const idx = Number(orderId.slice(6));
            await delay(1 + (7 - (idx % 8)) * 3);
            inFlight--;
            if (idx === 5) return { orderId, status: 'CANCELLED', filledSize: 0 };
            return { orderId, status: 'FILLED', filledSize: 0.01, filledValue: 1, averageFilledPrice: 100 };
          },
        },
        executor: {
          getPendingEntries: () => pendingEntries,
          getOrderPlacedAt: () => 1000,
        },
      });

      const result = await api.checkOfflineOrderFills();
      assert.equal(result.entriesFilled, count - 1);
      assert.ok(peakConcurrency > 1, `expected parallel getOrder calls, got peak=${peakConcurrency}`);
      assert.ok(peakConcurrency <= 8, `expected bounded concurrency <= 8, got peak=${peakConcurrency}`);
      assert.equal(maxFillConcurrency, 1, 'handleOrderFill must remain strictly sequential');
      // Open entries must not be queried via getOrder.
      assert.ok(!queriedOrderIds.includes('entry-open-0'));
      assert.ok(!queriedOrderIds.includes('entry-open-1'));
      assert.equal(queriedOrderIds.length, count);
      // handleOrderFill must run in original insertion order (skipping empty-cancelled entry-5),
      // and continue past entry-3's contained error.
      const expectedFillOrder = Array.from({ length: count }, (_, i) => `entry-${i}`).filter(id => id !== 'entry-5');
      assert.deepEqual(filledOrderIds, expectedFillOrder);
    });
  });

  describe('shared startup open-order snapshot', () => {
    const { createEngineClientOrderId } = require('../src/engine/engine-client-order-id');

    for (const count of [0, 5, 15, 30]) {
      it(`clean restoreAll with ${count} resting body TPs calls getOpenOrders once and getOrder zero times`, async () => {
        const bodies = Array.from({ length: count }, (_, i) => ({
          id: `body-${String(i).padStart(4, '0')}`,
          tier: 'ASTEROID',
          assetQty: 0.01,
          costBasis: 1,
          avgPrice: 100,
          tpOrderId: `tp-${i}`,
          tpPrice: 101,
          assetOnOrder: 0.01,
          buyOrders: [],
        }));
        const openOrders = bodies.map((b, i) => ({
          orderId: b.tpOrderId,
          side: 'SELL',
          status: 'OPEN',
          size: 0.01,
          originalSize: 0.01,
          price: 101,
          filledSize: 0,
          filledSizeKnown: true,
          createdTime: new Date(1700000000000 + i * 1000).toISOString(),
        }));
        let openOrdersCalls = 0;
        let getOrderCalls = 0;
        const restored = [];

        const { api, positionState } = make({
          loadLiveState: () => {
            positionState.celestialBodies = bodies;
            return true;
          },
        }, {
          adapter: {
            getOpenOrders: async () => { openOrdersCalls++; return openOrders; },
            getOrder: async () => { getOrderCalls++; return { status: 'OPEN', filledSize: 0 }; },
          },
          executor: {
            restoreBodyTpOrder: (bodyId, orderId, _qty, _price, placedAt) => {
              restored.push({ bodyId, orderId, placedAt });
            },
          },
        });

        assert.equal(await api.restoreAll(), null);
        assert.equal(openOrdersCalls, 1, 'expected exactly one getOpenOrders call on clean startup');
        assert.equal(getOrderCalls, 0, 'expected zero getOrder calls for resting body TPs');
        assert.deepEqual(
          restored,
          bodies.map((b, i) => ({ bodyId: b.id, orderId: b.tpOrderId, placedAt: 1700000000000 + i * 1000 })),
        );
      });
    }

    it('checkOfflineOrderFills standalone return contract remains { entriesFilled }', async () => {
      const { api } = make();
      const result = await api.checkOfflineOrderFills();
      assert.deepEqual(Object.keys(result), ['entriesFilled']);
      assert.equal(result.entriesFilled, 0);
    });

    it('falls back to getOrder for absent or non-open/filled snapshot entries and fetches fresh open orders for absence corroboration and orphan rectification', async () => {
      const bodies = [
        { id: 'body-open', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100, tpOrderId: 'tp-open', tpPrice: 101, assetOnOrder: 0.01, buyOrders: [] },
        { id: 'body-filled-snap', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100, tpOrderId: 'tp-filled-snap', tpPrice: 101, assetOnOrder: 0.01, needsTpReprice: true, buyOrders: [] },
        { id: 'body-absent', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100, tpOrderId: 'tp-absent', tpPrice: 101, assetOnOrder: 0.01, needsTpReprice: true, buyOrders: [] },
      ];
      let openOrdersCalls = 0;
      const queriedIds = [];
      let absentLookups = 0;
      const restored = [];
      const placedFor = [];

      const { api, calls, positionState } = make({
        loadLiveState: () => {
          positionState.celestialBodies = bodies;
          return true;
        },
        placeBodyTp: async (body) => { placedFor.push(body.id); },
      }, {
        adapter: {
          getOpenOrders: async () => {
            openOrdersCalls++;
            return [
              { orderId: 'tp-open', side: 'SELL', status: 'OPEN', size: 0.01, price: 101, filledSize: 0, createdTime: '2026-01-01T00:00:00.000Z' },
              // Snapshot entry reports FILLED -> must not use fast path, must fall back to getOrder.
              { orderId: 'tp-filled-snap', side: 'SELL', status: 'FILLED', size: 0, price: 101, filledSize: 0.01 },
            ];
          },
          getOrder: async (orderId) => {
            queriedIds.push(orderId);
            if (orderId === 'tp-filled-snap') {
              return { orderId, status: 'FILLED', filledSize: 0.01 };
            }
            if (orderId === 'tp-absent') {
              absentLookups++;
              // Fail in checkOfflineOrderFills so restoreStartupBodyTakeProfits sees the terminal status
              // and evaluates isOrderConfirmedAbsent against a fresh getOpenOrders call.
              if (absentLookups === 1) throw new Error('transient lookup error');
              return { orderId, status: 'CANCELLED', filledSize: 0 };
            }
            throw new Error(`unexpected getOrder(${orderId})`);
          },
        },
        executor: {
          restoreBodyTpOrder: (bodyId, orderId) => { restored.push({ bodyId, orderId }); },
        },
      });

      assert.equal(await api.restoreAll(), null);
      assert.equal(openOrdersCalls, 3, 'initial snapshot + fresh absence corroboration + fresh orphan rectification');
      assert.ok(!queriedIds.includes('tp-open'), 'resting open TP must not call getOrder');
      assert.ok(queriedIds.includes('tp-filled-snap'), 'filled snapshot entry must fall back to getOrder');
      assert.ok(queriedIds.includes('tp-absent'), 'absent TP must fall back to getOrder');
      assert.deepEqual(restored, [{ bodyId: 'body-open', orderId: 'tp-open' }]);
      // body-filled-snap stays tracked as uncertain and is not repriced.
      assert.equal(bodies[1].tpOrderId, 'tp-filled-snap');
      assert.equal(bodies[1].needsTpReprice, true);
      assert.ok(!calls.includes('cancelBodyTpForReplace'));
      // body-absent was confirmed absent via fresh open-order corroboration, cleared, and replaced in placeMissingBodyTakeProfits.
      assert.equal(bodies[2].tpOrderId, null);
      assert.equal(bodies[2].needsTpReprice, false);
      assert.deepEqual(placedFor, ['body-absent']);
    });

    it('retains a persisted TP and places no replacement when it is absent from the initial snapshot, getOrder returns null, and it becomes visible during the ticker step', async () => {
      const tag = createEngineClientOrderId('coinbase', TEST_PAIR);
      const body = {
        id: 'body-delayed-tp',
        tier: 'ASTEROID',
        assetQty: 0.01,
        costBasis: 1,
        avgPrice: 100,
        tpOrderId: 'tp-delayed',
        tpPrice: 101,
        assetOnOrder: 0.01,
        buyOrders: [],
      };
      const restingTp = {
        orderId: 'tp-delayed',
        side: 'SELL',
        status: 'OPEN',
        size: 0.01,
        originalSize: 0.01,
        price: 101,
        filledSize: 0,
        filledSizeKnown: true,
        createdTime: '2026-01-01T00:00:00.000Z',
        clientOrderId: tag,
      };
      let tpVisibleInOpenOrders = false;
      let openOrdersCalls = 0;
      const restored = [];
      const placedFor = [];

      const { api, positionState } = make({
        loadLiveState: () => {
          positionState.celestialBodies = [body];
          return true;
        },
        placeBodyTp: async (b) => { placedFor.push(b.id); },
      }, {
        adapter: {
          getOpenOrders: async () => {
            openOrdersCalls++;
            return tpVisibleInOpenOrders ? [restingTp] : [];
          },
          getOrder: async () => null,
          getCurrentPrice: async () => {
            // Resting TP becomes visible during the intervening ticker step.
            tpVisibleInOpenOrders = true;
            return 100;
          },
        },
        executor: {
          restoreBodyTpOrder: (bodyId, orderId) => { restored.push({ bodyId, orderId }); },
        },
      });

      assert.equal(await api.restoreAll(), null);
      assert.equal(body.tpOrderId, 'tp-delayed', 'persisted TP must be retained after fresh absence corroboration sees it open');
      assert.deepEqual(restored, [{ bodyId: 'body-delayed-tp', orderId: 'tp-delayed' }]);
      assert.deepEqual(placedFor, [], 'must make zero replacement-placement calls while original TP is resting on exchange');
      assert.equal(openOrdersCalls, 3, 'initial empty snapshot + fresh absence corroboration + fresh orphan rectification');
    });

    it('fetches a fresh open-order snapshot for orphan rectification when a body lacks a TP and a resting sell appears during the ticker step', async () => {
      const tag = createEngineClientOrderId('coinbase', TEST_PAIR);
      const body = {
        id: 'body-missing-tp',
        tier: 'ASTEROID',
        assetQty: 0.01,
        costBasis: 1,
        avgPrice: 100,
        tpOrderId: null,
        tpPrice: 102,
        assetOnOrder: 0,
        buyOrders: [],
      };
      const restingSell = {
        orderId: 'tp-orphan-delayed',
        side: 'SELL',
        status: 'OPEN',
        size: 0.01,
        originalSize: 0.01,
        price: 102,
        filledSize: 0,
        filledSizeKnown: true,
        createdTime: '2026-01-01T00:00:00.000Z',
        clientOrderId: tag,
      };
      let sellVisibleInOpenOrders = false;
      let openOrdersCalls = 0;
      const placedFor = [];

      const { api, positionState } = make({
        loadLiveState: () => {
          positionState.celestialBodies = [body];
          return true;
        },
        placeBodyTp: async (b) => { placedFor.push(b.id); },
        planBodyTp: () => ({ tpPrice: 102 }),
      }, {
        adapter: {
          getOpenOrders: async () => {
            openOrdersCalls++;
            return sellVisibleInOpenOrders ? [restingSell] : [];
          },
          getCurrentPrice: async () => {
            sellVisibleInOpenOrders = true;
            return 100;
          },
        },
      });

      assert.equal(await api.restoreAll(), null);
      assert.equal(openOrdersCalls, 2, 'must fetch a fresh open-order snapshot before orphan rectification when any body lacks a TP');
      assert.equal(body.tpOrderId, 'tp-orphan-delayed', 'fresh orphan rectification must adopt the resting sell');
      assert.deepEqual(placedFor, [], 'must make zero replacement-placement calls once resting sell is adopted');
    });

    it('fetches a fresh open-order snapshot before orphan rectification when orphanGate has persisted entries', async () => {
      const body = { id: 'body-1', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100, tpOrderId: 'tp-1', tpPrice: 101, assetOnOrder: 0.01, buyOrders: [] };
      let openOrdersCalls = 0;
      const openTp = { orderId: 'tp-1', side: 'SELL', status: 'OPEN', size: 0.01, price: 101, filledSize: 0 };

      const { api, positionState } = make({
        loadLiveState: () => {
          positionState.celestialBodies = [body];
          positionState.orphanGate = {
            orders: {
              'gated-sell': { matchedBodyIds: ['body-other'], maxExecuted: 0, reason: 'cancel not confirmed', since: '2026-01-01T00:00:00.000Z' },
            },
          };
          return true;
        },
      }, {
        adapter: {
          getOpenOrders: async () => {
            openOrdersCalls++;
            return [openTp];
          },
          getOrder: async (orderId) => ({ orderId, status: 'OPEN', filledSize: 0 }),
        },
      });

      assert.equal(await api.restoreAll(), null);
      assert.equal(openOrdersCalls, 2, 'persisted orphanGate entries must force a fresh open-order snapshot before orphan rectification');
    });

    it('falls back to getOrder and fetches a fresh getOpenOrders before orphan rectification when the initial snapshot fails', async () => {
      const body = { id: 'body-1', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100, tpOrderId: 'tp-1', tpPrice: 101, assetOnOrder: 0.01, buyOrders: [] };
      let openOrdersCalls = 0;
      const queriedIds = [];
      const restored = [];

      const { api, positionState } = make({
        loadLiveState: () => {
          positionState.celestialBodies = [body];
          return true;
        },
      }, {
        adapter: {
          getOpenOrders: async () => {
            openOrdersCalls++;
            if (openOrdersCalls === 1) throw new Error('ETIMEDOUT');
            return [{ orderId: 'tp-1', side: 'SELL', status: 'OPEN', size: 0.01, price: 101, filledSize: 0 }];
          },
          getOrder: async (orderId) => {
            queriedIds.push(orderId);
            return { orderId, status: 'OPEN', filledSize: 0, createdTime: '2026-01-01T00:00:00.000Z' };
          },
        },
        executor: {
          restoreBodyTpOrder: (bodyId, orderId) => { restored.push({ bodyId, orderId }); },
        },
      });

      assert.equal(await api.restoreAll(), null);
      assert.equal(openOrdersCalls, 2);
      assert.deepEqual(queriedIds, ['tp-1']);
      assert.deepEqual(restored, [{ bodyId: 'body-1', orderId: 'tp-1' }]);
    });

    it('refreshes getOpenOrders before orphan rectification when checkOfflineOrderFills processes an offline fill', async () => {
      const pendingEntries = new Map([['entry-filled', { orderId: 'entry-filled' }]]);
      let openOrdersCalls = 0;

      const { api } = make({}, {
        adapter: {
          getOpenOrders: async () => {
            openOrdersCalls++;
            return [];
          },
          getOrder: async (orderId) => ({
            orderId, status: 'FILLED', filledSize: 0.01, filledValue: 1, averageFilledPrice: 100,
          }),
        },
        executor: {
          getPendingEntries: () => pendingEntries,
          getOrderPlacedAt: () => 1000,
        },
      });

      assert.equal(await api.restoreAll(), null);
      assert.equal(openOrdersCalls, 2, 'offline entry fill must invalidate the initial snapshot before orphan rectification');
    });

    it('refreshes getOpenOrders before orphan rectification when checkOfflineOrderFills runs bookTpCancelExecution', async () => {
      let openOrdersCalls = 0;
      const body = { id: 'body-cancel-exec', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100, tpOrderId: 'tp-cancel-exec', tpPrice: 101, assetOnOrder: 0.01, buyOrders: [] };

      const { api, positionState } = make({
        loadLiveState: () => {
          positionState.celestialBodies = [body];
          return true;
        },
        knownTpCancelExecution: (b) => (b.id === 'body-cancel-exec' ? { filledSize: 0.005 } : null),
      }, {
        adapter: {
          getOpenOrders: async () => {
            openOrdersCalls++;
            return [];
          },
          getOrder: async (orderId) => ({ orderId, status: 'CANCELLED', filledSize: 0 }),
        },
      });

      assert.equal(await api.restoreAll(), null);
      assert.equal(openOrdersCalls, 3, 'bookTpCancelExecution must trigger fresh absence corroboration and fresh orphan rectification');
    });

    it('refreshes getOpenOrders before orphan rectification when repriceStartupBodyTakeProfits cancels and replaces a TP', async () => {
      const tag = createEngineClientOrderId('coinbase', TEST_PAIR);
      const body = {
        id: 'body-reprice',
        tier: 'ASTEROID',
        assetQty: 0.01,
        costBasis: 1,
        avgPrice: 100,
        tpOrderId: 'old-tp',
        tpPrice: 101,
        assetOnOrder: 0.01,
        needsTpReprice: true,
        buyOrders: [],
      };
      const oldTpOrder = {
        orderId: 'old-tp', side: 'SELL', status: 'OPEN', size: 0.01, originalSize: 0.01, price: 101, filledSize: 0,
        createdTime: '2026-01-01T00:00:00.000Z', clientOrderId: tag,
      };
      const newTpOrder = {
        orderId: 'new-tp', side: 'SELL', status: 'OPEN', size: 0.01, originalSize: 0.01, price: 102, filledSize: 0,
        createdTime: '2026-01-01T00:01:00.000Z', clientOrderId: tag,
      };
      let openOrdersCalls = 0;
      const cancelledOrphans = [];

      const { api, positionState } = make({
        loadLiveState: () => {
          positionState.celestialBodies = [body];
          return true;
        },
        cancelBodyTpForReplace: async (b) => {
          b.tpOrderId = null;
          return 'cancelled';
        },
        placeBodyTp: async (b) => {
          b.tpOrderId = 'new-tp';
          b.tpPrice = 102;
        },
      }, {
        adapter: {
          getOpenOrders: async () => {
            openOrdersCalls++;
            // Initial snapshot has old-tp; post-reprice snapshot has new-tp only.
            return openOrdersCalls === 1 ? [oldTpOrder] : [newTpOrder];
          },
          cancelOrder: async (orderId) => {
            cancelledOrphans.push(orderId);
            return { success: true };
          },
        },
      });

      assert.equal(await api.restoreAll(), null);
      assert.equal(openOrdersCalls, 2, 'repricing must fetch a fresh open-order snapshot before orphan rectification');
      assert.equal(body.tpOrderId, 'new-tp');
      assert.equal(body.needsTpReprice, false);
      assert.deepEqual(cancelledOrphans, [], 'cancelled old-tp must never be misclassified as an orphan');
    });
  });
});

describe('startup honors a known TP fill the order status under-reports (#3808)', () => {
  const heldBody = (extra = {}) => ({
    id: 'body-known', tier: 'ASTEROID', assetQty: 0.01, costBasis: 1, avgPrice: 100,
    tpOrderId: 'tp-known', tpPrice: 101, assetOnOrder: 0.01, needsTpReprice: true, buyOrders: [],
    knownTpFilled: { orderId: 'tp-known', filledSize: 0.004 }, ...extra,
  });

  it('retains the TP through the whole startup when getOrder reports CANCELLED with 0 filled', async () => {
    const { api, calls, positionState } = make({
      loadLiveState: () => { positionState.celestialBodies = [heldBody()]; return true; },
    }, { adapter: { getOrder: async () => ({ status: 'CANCELLED', filledSize: 0 }) } });

    await api.restoreAll();

    const [body] = positionState.celestialBodies;
    assert.equal(body.tpOrderId, 'tp-known');
    assert.equal(body.assetOnOrder, 0.01);
    assert.deepEqual(body.knownTpFilled, { orderId: 'tp-known', filledSize: 0.004 });
    for (const call of ['removeBodyTracking', 'placeBodyTp', 'cancelBodyTpForReplace']) {
      assert.ok(!calls.includes(call), `${call} must not run`);
    }
  });

  it('still books a CANCELLED TP that reports its execution', async () => {
    const { api, calls, positionState } = make({}, {
      adapter: { getOrder: async () => ({ status: 'CANCELLED', filledSize: 0.004, filledValue: 0.404, averageFilledPrice: 101 }) },
    });
    positionState.celestialBodies = [heldBody()];
    await api.checkOfflineOrderFills();
    assert.deepEqual(calls.filter(c => c === 'handleOrderFill'), ['handleOrderFill']);
  });
});
