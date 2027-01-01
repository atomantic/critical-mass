// @ts-check
// The entry evaluator on its own, shared by the tests of its two buy paths.
const { createEntryEvaluator } = require('../../src/regime/regime-entry');
const { createEngineLocks } = require('../../src/engine/engine-locks');
const { createInitialRegimePositionState } = require('../../src/regime/regime-state-store');
const { REGIME_DEFAULTS } = require('../../shared/regime-fields.mjs');

/**
 * A live BTC-USD fund at $100 with nothing held or resting: the real entry
 * evaluator and locks, and fakes that record each call in order.
 * @param {Record<string, any>} [overrides] - Evaluator dependencies to replace
 */
const make = (overrides = {}) => {
  const calls = [];
  const logs = [];
  const logger = {
    info: (message) => { logs.push(['info', message]); },
    warn: (message) => { logs.push(['warn', message]); },
    error() {}, debug() {},
  };
  const locks = createEngineLocks({ logWarn() {} });
  // Real locks, recorded at the entry points an evaluation is expected to use.
  const engineLocks = {
    ...locks,
    withEntryLock: (fn) => { calls.push('withEntryLock'); return locks.withEntryLock(fn); },
    withLadderLock: (fn, opts) => { calls.push(['withLadderLock', opts]); return locks.withLadderLock(fn, opts); },
  };
  const positionState = createInitialRegimePositionState();
  const live = {
    adapter: { getAccountBalance: async (currency) => { calls.push(['getAccountBalance', currency]); return { available: 1000 }; } },
    orderExecutor: /** @type {import('../../src/regime/regime-entry').EntryExecutor} */ ({
      getPendingCounts: () => ({ entries: 0, ladderEntries: 0, bodies: 0, total: 0 }),
      placeEntryBid: async (...args) => {
        calls.push(['placeEntryBid', ...args.slice(0, 6)]);
        const accepted = { orderId: 'entry-1', price: 99.9, assetQty: 0.1 };
        args[6]?.onAccepted?.(accepted);
        return { success: true, ...accepted };
      },
      placeLadderOrders: async (levels, options) => {
        calls.push(['placeLadderOrders', levels.length]);
        const orders = levels.map((level, i) => ({ orderId: `rung-${i}`, ...level, ladderIndex: level.index }));
        for (const order of orders) options?.onAccepted?.({ ...order, placedAt: Date.now() });
        if (orders.length > 0) await options?.onBatchCommit?.();
        return { orders, failedCount: 0 };
      },
      cancelAllEntries: async () => { calls.push('cancelAllEntries'); return 0; },
      placeTakerBuy: async (sizeUsdc) => {
        calls.push(['placeTakerBuy', sizeUsdc]);
        return { success: true, filled: true, orderId: 'taker-1', price: 100.15, assetQty: sizeUsdc / 100.15 };
      },
      getPendingEntries: () => new Map(),
      getLowestBodyTpPrice: () => null,
    }),
    marketState: { spread: 0, atr5m: 0, vwap: 100, vwapDistance: 0, recentSwing: 0, tradeImbalance: 0,
        volume24h: 0, trades: [], lastUpdate: 0, lastPrice: 100, bid: 99.95, ask: 100.05, atr1m: 0, ath: 100, athLastUpdate: 1, realizedVol: 0, volBaseline: 0, momentum: null },
    priceIncrement: 0.01,
    cycleResetGeneration: 0,
    flashCancelSweep: null,
    blockingIntents: [],
    macroRegime: null,
  };
  const riskCheck = { allowed: true, reason: '' };
  const deps = {
    exchange: 'coinbase', productId: 'BTC-USD', isDryRun: false,
    config: {
      ...REGIME_DEFAULTS,
      entryMode: /** @type {const} */ ('reactive'), minIntervalMs: 0, maxIntervalMs: 1, kFactor: 1, entryOffsetBps: 5,
      maxUsdcDeployed: 500, baseSizeUsdc: 10, minOrderSizeUsdc: 1, maxOpenOrders: 50,
    },
    exchangeConfig: { minOrderSize: 0 }, logger, fundEventData: { pair: 'BTC-USD' },
    positionState, engineLocks, tpPlacementInFlight: new Set(),
    healthMonitor: { canPlaceEntry: () => ({ allowed: true }) },
    tailEvents: { canPlaceEntry: () => ({ allowed: true }) },
    regimeDetector: { allowsEntries: () => true, getMode: () => 'HARVEST' },
    positionSizer: {
      calculateEntrySize: () => { calls.push('calculateEntrySize'); return { sizeUsdc: 10 }; },
      calculateBTCQuantity: (sizeUsdc, price) => sizeUsdc / price,
      getRegimeScale: () => 1,
    },
    riskManager: {
      canPlaceEntry: () => { calls.push('riskManager.canPlaceEntry'); return riskCheck; },
      getState: () => ({ isDrawdownPaused: false }),
      checkCycleBuysLimit: () => ({ allowed: true, reason: null, shouldReset: false }),
      checkAssetCap: () => ({ allowed: true, reason: null }),
      checkUSDCCap: () => ({ allowed: true, reason: null }),
    },
    ladderCalculator: { getSummary: () => 'summary' },
    getAdapter: () => live.adapter,
    getOrderExecutor: () => live.orderExecutor,
    getPriceIncrement: () => live.priceIncrement,
    lookupOrNull: (label, subject, lookup) => lookup.catch(() => null),
    blockingPlacementIntents: () => live.blockingIntents,
    captureEntryAdmission: () => { calls.push('captureEntryAdmission'); return () => true; },
    captureReactiveEntryAdmission: () => { calls.push('captureReactiveEntryAdmission'); return () => true; },
    getAllocatedCapital: () => 0,
    buildLadderFromMarket: (marketState, budget, priceIncrement) => {
      calls.push(['buildLadderFromMarket', marketState.lastPrice, budget, priceIncrement]);
      return { levels: [{ index: 0, price: 99, sizeUsdc: 50, assetQty: 50 / 99, distancePct: 1 }, { index: 1, price: 98, sizeUsdc: 50, assetQty: 50 / 98, distancePct: 2 }], lowerBound: 98, lowerBoundPct: 2, totalBudget: 100, athDistance: 0 };
    },
    abandonLadderPlacedAcrossReset: async (generation, label) => { calls.push(['abandonLadderPlacedAcrossReset', generation, label]); return false; },
    saveLiveState: () => { calls.push('saveLiveState'); },
    macroRegime: undefined,
    ...overrides,
    fillLedger: { getCurrentCycleId: () => null, getCurrentCycleAllBuysCount: () => 0, getAllFills: () => [], ...overrides.fillLedger },
  };
  const {
    exchange, productId, isDryRun, config, logger: coreLogger, positionState: corePositionState, engineLocks: coreEngineLocks, positionSizer, tpPlacementInFlight,
    getAdapter, getOrderExecutor, getPriceIncrement, lookupOrNull, saveLiveState, fillLedger, macroRegime: macroOver,
    ...specific
  } = deps;
  if (macroOver !== undefined) live.macroRegime = macroOver;
  const ctx = {
    exchange, productId, isDryRun, config, logger: coreLogger, positionState: corePositionState, engineLocks: coreEngineLocks, positionSizer, tpPlacementInFlight,
    getAdapter, getOrderExecutor, getPriceIncrement, lookupOrNull, saveLiveState, fillLedger,
    get marketState() { return live.marketState; },
    get macroRegime() { return live.macroRegime; },
    get cycleResetGeneration() { return live.cycleResetGeneration; },
    get flashCancelSweep() { return live.flashCancelSweep; },
  };
  return { api: createEntryEvaluator({ ctx, ...specific }), calls, logs, positionState, live, locks, riskCheck, tpPlacementInFlight };
};

module.exports = { make };
