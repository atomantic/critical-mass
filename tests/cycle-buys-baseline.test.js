// @ts-check
// Issue #2487: the time-based cycle-buys auto-reset must survive restarts.
// The counter is re-derived from the fill ledger at boot / reconcile / recalc;
// cycleBuysBaseline records the ledger's buy count at reset time so those
// re-derivations stay net of it while the ledger is still in the same cycle.
//
// Disk safety: throwaway pair '__test2487__' -> data/coinbase/__test2487__/,
// deleted in after().
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  deriveCycleBuys, applyCycleBuysAutoReset, clearCycleBuysBaseline, remapCycleBuysBaseline,
} = require('../src/cycle-buys-baseline');
const { createFillLedger } = require('../src/fill-ledger');
const { REGIME_DEFAULTS } = require('../shared/regime-fields.mjs');
const { createRiskManager } = require('../src/risk-manager');
const { createEntryEvaluator } = require('../src/regime-entry');
const { createEngineLocks } = require('../src/engine-locks');
const { restorePersistedCycleId } = require('../src/regime-fill-annotations');
const { createRegimeEngine } = require('../src/regime-engine');
const {
  createInitialRegimePositionState, saveFundRegimeState, loadFundRegimeState,
} = require('../src/regime-state-store');

const TEST_PAIR = '__test2487__';
const JUNK_DIR = path.join(require('../src/paths').DATA_DIR, 'coinbase', TEST_PAIR);
after(() => fs.rmSync(JUNK_DIR, { recursive: true, force: true }));

const HOUR_MS = 60 * 60 * 1000;
const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

let tradeSeq = 0;
/** Ingest `n` distinct buy orders into the ledger's current cycle (in memory). */
const addBuys = (ledger, n) => {
  for (let i = 0; i < n; i++) {
    tradeSeq++;
    ledger.ingestFill(
      { tradeId: `t2487-${tradeSeq}`, orderId: `o2487-${tradeSeq}`, side: 'buy', price: '50000', size: '0.001' },
      null, { skipPersist: true });
  }
};

const freshLedger = () => {
  fs.rmSync(JUNK_DIR, { recursive: true, force: true });
  const ledger = createFillLedger('coinbase', TEST_PAIR, TEST_PAIR);
  ledger.startNewCycle();
  return ledger;
};

describe('cycle-buys baseline helpers (#2487)', () => {
  it('deriveCycleBuys equals the ledger count when there is no baseline', () => {
    const ledger = freshLedger();
    addBuys(ledger, 3);
    assert.equal(deriveCycleBuys({}, ledger), 3);
    assert.equal(deriveCycleBuys({ cycleBuysBaseline: null }, ledger), 3);
  });

  it('deriveCycleBuys nets the baseline out within the same cycle and never goes negative', () => {
    const ledger = freshLedger();
    addBuys(ledger, 5);
    const cycleId = ledger.getCurrentCycleId();
    assert.equal(deriveCycleBuys({ cycleBuysBaseline: { cycleId, count: 5 } }, ledger), 0);
    addBuys(ledger, 2);
    assert.equal(deriveCycleBuys({ cycleBuysBaseline: { cycleId, count: 5 } }, ledger), 2);
    assert.equal(deriveCycleBuys({ cycleBuysBaseline: { cycleId, count: 99 } }, ledger), 0);
  });

  it('deriveCycleBuys ignores a baseline recorded for another cycle', () => {
    const ledger = freshLedger();
    addBuys(ledger, 4);
    assert.equal(deriveCycleBuys({ cycleBuysBaseline: { cycleId: 'cycle-999', count: 4 } }, ledger), 4);
    assert.equal(deriveCycleBuys({ cycleBuysBaseline: { cycleId: null, count: 4 } }, ledger), 4);
  });

  it('applyCycleBuysAutoReset zeroes the counter and records the ledger count for the current cycle', () => {
    const ledger = freshLedger();
    addBuys(ledger, 7);
    const pos = { cycleBuys: 7, cycleBuysBaseline: null };
    applyCycleBuysAutoReset(pos, ledger);
    assert.equal(pos.cycleBuys, 0);
    assert.deepEqual(pos.cycleBuysBaseline, { cycleId: ledger.getCurrentCycleId(), count: 7 });
    clearCycleBuysBaseline(pos);
    assert.equal(pos.cycleBuysBaseline, null);
  });

  it('remapCycleBuysBaseline follows a recalc renumbering and leaves other ids alone', () => {
    const pos = { cycleBuysBaseline: { cycleId: 'cycle-2', count: 5 } };
    assert.equal(remapCycleBuysBaseline(pos, {}), false);
    assert.equal(remapCycleBuysBaseline(pos, { 'cycle-9': 'cycle-10' }), false);
    assert.equal(remapCycleBuysBaseline(pos, { 'cycle-2': 'cycle-3' }), true);
    assert.deepEqual(pos.cycleBuysBaseline, { cycleId: 'cycle-3', count: 5 });
    assert.equal(remapCycleBuysBaseline({}, { 'cycle-2': 'cycle-3' }), false);
  });
});

describe('cycle-buys auto-reset survives a restart (#2487)', () => {
  /** Run one reactive entry evaluation whose risk check signals the time-based auto-reset. */
  const runAutoResetEntry = async (positionState, fillLedger, riskManager) => {
    const config = {
      ...REGIME_DEFAULTS,
      entryMode: /** @type {const} */ ('reactive'), minIntervalMs: 0, maxIntervalMs: 1, kFactor: 1, entryOffsetBps: 5,
      maxUsdcDeployed: 1_000_000, baseSizeUsdc: 10, minOrderSizeUsdc: 1, maxOpenOrders: 50,
      maxCycleBuys: 100,
    };
    const core = {
      exchange: 'coinbase', productId: 'BTC-USD', isDryRun: false, config, logger: noopLogger, positionState,
      engineLocks: createEngineLocks({ logWarn() {} }),
      positionSizer: {
        calculateEntrySize: () => ({ sizeUsdc: 10 }),
        calculateBTCQuantity: (sizeUsdc, price) => sizeUsdc / price,
      },
      getAdapter: () => ({ getAccountBalance: async () => ({ available: 1000 }) }),
      getOrderExecutor: () => ({
        getPendingCounts: () => ({ entries: 0, ladderEntries: 0, bodies: 0, total: 0 }),
        placeLadderOrders: async () => assert.fail('unexpected ladder placement'),
        placeEntryBid: async () => ({ success: true, orderId: 'entry-1', price: 99.9, assetQty: 0.1 }),
      }),
      getPriceIncrement: () => 0.01,
      lookupOrNull: (label, subject, lookup) => lookup.catch(() => null),
      saveLiveState: () => {},
      fillLedger,
    };
    const live = { loggedEntryBlockKinds: new Set(), announcedCaps: new Set() };
    const api = createEntryEvaluator({
      core, exchangeConfig: { minOrderSize: 0 }, fundEventData: { pair: 'BTC-USD' },
      healthMonitor: { canPlaceEntry: () => ({ allowed: true }) },
      tailEvents: { canPlaceEntry: () => ({ allowed: true }) },
      regimeDetector: { allowsEntries: () => true, getMode: () => 'HARVEST' },
      getMacroRegime: () => null,
      riskManager,
      ladderCalculator: { getSummary: () => 'summary' },
      getMarketState: () => ({ spread: 0, atr5m: 0, vwap: 0, vwapDistance: 0, recentSwing: 0, tradeImbalance: 0,
        volume24h: 0, trades: [], lastUpdate: 0, lastPrice: 100, bid: 99.95, ask: 100.05, atr1m: 0, realizedVol: 0, volBaseline: 0, momentum: null }),
      getCycleResetGeneration: () => 0, getFlashCancelSweep: () => null,
      getLoggedEntryBlockKinds: () => live.loggedEntryBlockKinds,
      setLoggedEntryBlockKinds: (v) => { live.loggedEntryBlockKinds = v; },
      getBudgetExhaustedWarningLogged: () => false, setBudgetExhaustedWarningLogged: () => {},
      getAnnouncedCaps: () => live.announcedCaps, setAnnouncedCaps: (v) => { live.announcedCaps = v; },
      getLowBalancePauseLogged: () => false, setLowBalancePauseLogged: () => {},
      blockingPlacementIntents: () => [],
      captureEntryAdmission: () => () => true, captureReactiveEntryAdmission: () => () => true,
      getAllocatedCapital: () => 0,
      buildLadderFromMarket: () => ({ levels: [], lowerBound: 0, lowerBoundPct: 0, totalBudget: 0, athDistance: 0 }),
      abandonLadderPlacedAcrossReset: async () => false,
    });
    await api.evaluateEntryTrigger();
  };

  it('a fund at 980 buys auto-resets, books two more, restarts: cycleBuys is 2 and entries are allowed', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const ledger = freshLedger();
    addBuys(ledger, 980);
    const cycleId = ledger.getCurrentCycleId();
    const positionState = { ...createInitialRegimePositionState(), cycleBuys: 980, activeCycleId: cycleId };
    const riskManager = createRiskManager('coinbase', {
      maxAssetExposure: 0, maxUsdcDeployed: 1_000_000, maxCycleBuys: 100, cycleResetHours: 1,
      maxDrawdownPercent: 0, drawdownResetHours: 0,
    }, 'BTC-USD');
    assert.equal(riskManager.checkCycleBuysLimit(980).allowed, false);

    // The reset window elapses; the entry path auto-resets the counter.
    t.mock.timers.tick(HOUR_MS + 1);
    await runAutoResetEntry(positionState, ledger, riskManager);
    assert.equal(positionState.cycleBuys, 0);
    assert.deepEqual(positionState.cycleBuysBaseline, { cycleId, count: 980 });

    // Two more buys book after the reset.
    addBuys(ledger, 2);
    positionState.cycleBuys = 2;
    ledger.persist();
    saveFundRegimeState('coinbase', TEST_PAIR, { position: positionState, regime: {} });

    // Restart: a fresh ledger and state from disk, then the boot re-derive.
    const reloadedLedger = createFillLedger('coinbase', TEST_PAIR, TEST_PAIR);
    const saved = loadFundRegimeState('coinbase', TEST_PAIR).position;
    restorePersistedCycleId(reloadedLedger, saved, { info() {} }, 'coinbase');
    assert.equal(reloadedLedger.getCurrentCycleAllBuysCount(), 982, 'the ledger still holds every buy');
    assert.deepEqual(saved.cycleBuysBaseline, { cycleId, count: 980 }, 'the baseline is persisted with the state');
    saved.cycleBuys = deriveCycleBuys(saved, reloadedLedger);
    assert.equal(saved.cycleBuys, 2);

    const restartedRisk = createRiskManager('coinbase', {
      maxAssetExposure: 0, maxUsdcDeployed: 1_000_000, maxCycleBuys: 100, cycleResetHours: 1,
      maxDrawdownPercent: 0, drawdownResetHours: 0,
    }, 'BTC-USD');
    const limit = restartedRisk.checkCycleBuysLimit(saved.cycleBuys);
    assert.equal(limit.allowed, true);
    assert.equal(limit.shouldReset, false);
  });

  it('a saved state without cycleBuysBaseline restores to the ledger count as before', () => {
    const ledger = freshLedger();
    addBuys(ledger, 6);
    const legacyState = { ...createInitialRegimePositionState() };
    delete legacyState.cycleBuysBaseline;
    assert.equal(deriveCycleBuys(legacyState, ledger), ledger.getCurrentCycleAllBuysCount());
    assert.equal(deriveCycleBuys(legacyState, ledger), 6);
  });
});

describe('cycle-buys baseline ends with the cycle (#2487)', () => {
  const PRODUCT_DETAILS = { baseMinSize: '0.0001', baseIncrement: '0.00000001' };
  const makeEngine = () => {
    const eng = createRegimeEngine('coinbase', TEST_PAIR, { dryRun: false, productId: TEST_PAIR, maxCycleBuys: 3 }, {});
    eng._test.setRunning(true);
    eng._test.setProductDetails(PRODUCT_DETAILS);
    eng._test.setAdapter({ getOrder: async () => ({ filledSize: 0, status: 'OPEN' }), getOrderFills: async () => [], getPositions: async () => [] });
    eng._test.setOrderExecutor({
      cancelBodyTpOrder: async () => ({ cancelled: true }),
      checkPendingOrderFills: async () => ({ polled: 0, filled: 0, cancelled: 0 }),
      cancelAllLadderOrders: async () => ({ cancelled: 0 }),
      getPendingLadderOrders: () => [],
      markSettled: () => {}, removeBodyTracking: () => {}, handleOrderFill: () => {},
      getPendingCounts: () => ({ total: 0 }), isLadderOrder: () => false, getOrderPlacedAt: () => null,
    });
    return eng;
  };

  it('operator Reset Cycle clears the baseline and the new cycle counts from zero', async () => {
    fs.rmSync(JUNK_DIR, { recursive: true, force: true });
    const eng = makeEngine();
    after(() => eng._test.clearTimers());
    const ledger = eng.getFillLedger();
    ledger.startNewCycle();
    addBuys(ledger, 4);
    const pos = eng._getPositionState();
    applyCycleBuysAutoReset(pos, ledger);
    const oldCycleId = ledger.getCurrentCycleId();
    assert.equal(pos.cycleBuysBaseline?.cycleId, oldCycleId);

    const result = await eng.resetCycleBuys();
    assert.equal(result.success, true);
    assert.notEqual(ledger.getCurrentCycleId(), oldCycleId);
    assert.equal(pos.cycleBuysBaseline, null);

    addBuys(ledger, 2);
    assert.equal(deriveCycleBuys(pos, ledger), 2, 'only the new cycle\'s buys count');
    assert.equal(loadFundRegimeState('coinbase', TEST_PAIR).position.cycleBuysBaseline, null, 'the cleared baseline is what gets persisted');
  });

  it('a stale baseline left from a closed cycle never applies to the next one', () => {
    const ledger = freshLedger();
    addBuys(ledger, 5);
    const pos = { cycleBuys: 5, cycleBuysBaseline: null };
    applyCycleBuysAutoReset(pos, ledger);
    ledger.startNewCycle();
    addBuys(ledger, 3);
    assert.equal(deriveCycleBuys(pos, ledger), 3);
  });
});
