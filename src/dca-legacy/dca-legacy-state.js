// @ts-check
// The legacy Simple DCA state.json reader that outlives the Simple DCA engine:
// Convert DCA and GET /api/:exchange/state read a fund's state through it.
// migrateState upgrades pre-rename fields from older installs. Persistence is
// delegated to fund-state-storage, which owns file I/O.
const { getLegacyFibCycleSoldAsset } = require('../regime/fibonacci-utils');
const { loadRawConfig } = require('../config/config-utils');
const fundStateStorage = require('../storage/fund-state-storage');
const { getStateFile, saveState } = fundStateStorage;

/**
 * @typedef {import('../types').BotState} BotState
 * @typedef {import('../types').ExchangeConfig} ExchangeConfig
 * @typedef {BotState & {totalDaysRun?: number, lastRunDate?: string}} LegacyBotState
 */

/**
 * Create initial state structure
 * @param {Pick<ExchangeConfig, 'totalAllocation'>} config - Configuration object
 * @returns {BotState} Initial state
 */
const createInitialState = (config) => ({
  initialAllocation: config.totalAllocation,
  totalAllocated: 0,
  totalIntervalsRun: 0,
  usdcFundSize: config.totalAllocation,
  assetReserves: 0,
  outstandingOrdersUSDC: 0,
  outstandingOrdersAsset: 0,
  totalFees: 0,
  totalRebates: 0,
  netFees: 0,
  lastRunId: null,
  lastRunTimestamp: null,
  orders: [],
});

/**
 * Migrate old state format to new format
 * @param {LegacyBotState} state - State object
 * @returns {BotState} Migrated state
 */
const migrateState = (state) => {
  // Migrate totalDaysRun -> totalIntervalsRun
  if (state.totalDaysRun !== undefined && state.totalIntervalsRun === undefined) {
    state.totalIntervalsRun = state.totalDaysRun;
    delete state.totalDaysRun;
  }
  // Migrate lastRunDate -> lastRunId
  if (state.lastRunDate && !state.lastRunId) {
    state.lastRunId = `daily-migrated-${state.lastRunDate}`;
    state.lastRunTimestamp = new Date(state.lastRunDate).getTime();
    delete state.lastRunDate;
  }
  // Ensure new fields exist
  if (state.totalIntervalsRun === undefined) state.totalIntervalsRun = 0;
  if (state.lastRunId === undefined) state.lastRunId = null;
  if (state.lastRunTimestamp === undefined) state.lastRunTimestamp = null;

  // Migrate BTC-named fields to asset-agnostic names (old state files on disk)
  // NOTE: old key names are constructed to avoid being renamed by refactoring scripts
  const _old = (prefix, suffix) => prefix + suffix;
  if (_old('btc', 'Reserves') in state) {
    state.assetReserves = state[_old('btc', 'Reserves')];
    delete state[_old('btc', 'Reserves')];
  }
  if (_old('outstandingOrders', 'BTC') in state) {
    state.outstandingOrdersAsset = state[_old('outstandingOrders', 'BTC')];
    delete state[_old('outstandingOrders', 'BTC')];
  }
  if (_old('fibCumulative', 'BTC') in state) {
    state.fibCumulativeAsset = state[_old('fibCumulative', 'BTC')];
    delete state[_old('fibCumulative', 'BTC')];
  }
  if (state.assetReserves === undefined) state.assetReserves = 0;
  if (state.outstandingOrdersAsset === undefined) state.outstandingOrdersAsset = 0;

  // A Fibonacci cycle saved before the cycle-wide sold quantity was tracked
  // recovers it from its sell's coverage, so the next replacement does not
  // re-sell asset an earlier partial already sold (issue #1890).
  if (state.fibCycleSoldAsset === undefined && state.fibActiveSellOrderId) {
    state.fibCycleSoldAsset = getLegacyFibCycleSoldAsset(state);
  }

  // Migrate order-level BTC fields
  if (state.orders) {
    for (const order of state.orders) {
      if (_old('buyQuantity', 'BTC') in order) {
        order.buyQuantity = order[_old('buyQuantity', 'BTC')];
        delete order[_old('buyQuantity', 'BTC')];
      }
      if (_old('sellQuantity', 'BTC') in order) {
        order.sellQuantity = order[_old('sellQuantity', 'BTC')];
        delete order[_old('sellQuantity', 'BTC')];
      }
      if (_old('holdback', 'BTC') in order) {
        order.holdbackAsset = order[_old('holdback', 'BTC')];
        delete order[_old('holdback', 'BTC')];
      }
    }
  }

  return state;
};

/**
 * Load state from file
 * @param {Pick<ExchangeConfig, 'totalAllocation'>|null} [config] - Configuration for initial state if file doesn't exist
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @param {string} [pair] - Fund pair (default: the exchange's default fund)
 * @returns {BotState} Current state
 */
const loadState = (config = null, exchange = 'coinbase', pair) => {
  if (!config) {
    const raw = loadRawConfig();
    config = /** @type {ExchangeConfig} */ (raw.exchanges?.[exchange]
      ? { ...raw.global, ...raw.exchanges[exchange] }
      : raw);
  }

  const state = fundStateStorage.loadState(config, exchange, pair, { createInitialState, migrateState });

  // Sync usdcFundSize if totalAllocation changed in config. Apply IN MEMORY
  // only — do NOT persist from this read path. loadState is called from the
  // gateway's GET/status handlers, and a write here races the DCA engine's own
  // save (two processes writing state.json), which can clobber concurrent
  // accounting updates. The adjustment is idempotent across loads (it derives
  // from config.totalAllocation − disk initialAllocation each time), and the
  // engine's next legitimate save persists the corrected values (issue #108).
  if (config.totalAllocation !== state.initialAllocation) {
    const delta = config.totalAllocation - state.initialAllocation;
    state.usdcFundSize += delta;
    state.initialAllocation = config.totalAllocation;
  }

  return state;
};

/**
 * Async, stat-cached counterpart of `loadState` for gateway GET routes.
 * Applies `config.totalAllocation` adjustments on a fresh shallow copy so
 * cached state objects are never mutated.
 * @param {Pick<ExchangeConfig, 'totalAllocation'>|null} [config] - Configuration for initial state if file doesn't exist
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @param {string} [pair] - Fund pair (default: the exchange's default fund)
 * @returns {Promise<BotState>} Current state
 */
const loadStateAsync = async (config = null, exchange = 'coinbase', pair) => {
  if (!config) {
    const raw = loadRawConfig();
    config = /** @type {ExchangeConfig} */ (raw.exchanges?.[exchange]
      ? { ...raw.global, ...raw.exchanges[exchange] }
      : raw);
  }

  const cachedState = await fundStateStorage.loadStateAsync(config, exchange, pair, { createInitialState, migrateState });
  const state = /** @type {BotState} */ ({ ...cachedState });

  if (config.totalAllocation !== state.initialAllocation) {
    const delta = config.totalAllocation - state.initialAllocation;
    state.usdcFundSize += delta;
    state.initialAllocation = config.totalAllocation;
  }

  return state;
};

module.exports = {
  loadState,
  loadStateAsync,
  saveState,
  getStateFile,
  createInitialState,
  migrateState,
};
