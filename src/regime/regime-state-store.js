// @ts-check
// Regime fund state: lifecycle constants, initial shapes, legacy-field
// migrations and the load/save entry points (split out of the former
// state-tracker facade). File I/O lives in fund-state-storage.

/**
 * @typedef {import('../types').RegimePositionState} RegimePositionState
 * @typedef {import('../types').RegimeState} RegimeState
 */

const { createInitialCelestialState, migrateFromLegacy } = require('./celestial-hierarchy');
const { createInitialRegimeState } = require('./regime-detector');
const { DEFAULT_MAX_USDC_DEPLOYED } = require('../config/config-schema');
const fundStateStorage = require('../storage/fund-state-storage');
const { getRegimeStateFile, saveFundRegimeState } = fundStateStorage;


/**
 * Fund lifecycle states. The operator drives transitions:
 *   ACTIVE → DRAINING (operator clicks Close): block new entries, leave TP in place
 *   DRAINING → ACTIVE (operator clicks Reactivate): allow entries again; TPs stay
 *   DRAINING → CLOSED (TP fills, or the position is already empty): engine auto-stops
 *   CLOSED → ACTIVE (operator clicks Reopen): allows the engine to start again
 */
const LIFECYCLE = Object.freeze({
  ACTIVE: 'active',
  DRAINING: 'draining',
  CLOSED: 'closed',
});

/**
 * Single definition of the DRAINING -> CLOSED auto-close rule: a draining
 * fund with no asset, no celestial bodies, and no resting buy orders is
 * closed. Mutates `position` (lifecycle, lifecycleChangedAt,
 * lifecycleClosedCycle); callers persist.
 * @param {Partial<import('../types').RegimePositionState>|null} position
 * @param {number} [now]
 * @returns {boolean} true if the position was transitioned to CLOSED
 */
/**
 * Operator return to active from draining or closed. Mutates `position`
 * (lifecycle, lifecycleChangedAt, lifecycleReason). Callers persist.
 * A running engine may only apply this to a draining fund; the closed
 * transition stays on the stopped reopen path.
 * @param {Partial<import('../types').RegimePositionState>|null|undefined} position
 * @param {number} [now]
 * @returns {boolean} true when the position was transitioned to ACTIVE
 */
const returnPositionToActive = (position, now = Date.now()) => {
  if (!position || (position.lifecycle !== LIFECYCLE.DRAINING && position.lifecycle !== LIFECYCLE.CLOSED)) return false;
  position.lifecycle = LIFECYCLE.ACTIVE;
  position.lifecycleChangedAt = now;
  position.lifecycleReason = null;
  return true;
};

const closeDrainedEmptyPosition = (position, now = Date.now()) => {
  if (!position || position.lifecycle !== LIFECYCLE.DRAINING) return false;
  const hasPosition = (position.totalAsset || 0) > 0 || (position.celestialBodies || []).length > 0;
  const hasRestingBuys = (position.pendingEntryOrders?.length || 0) > 0
    || (position.pendingLadderOrders?.length || 0) > 0;
  // A gated orphan sell may still be live; only a running engine settles it.
  const hasOrphanSell = Object.keys(position.orphanGate?.orders || {}).length > 0;
  if (hasPosition || hasRestingBuys || hasOrphanSell) return false;
  position.lifecycle = LIFECYCLE.CLOSED;
  position.lifecycleChangedAt = now;
  position.lifecycleClosedCycle = position.cyclesCompleted || 0;
  // With no rungs left a set flag is stale; a reopened fund must not inherit it.
  position.ladderActive = false;
  return true;
};


// ============================================================================
// Regime State Management
// ============================================================================

/**
 * Create initial regime position state
 * @returns {RegimePositionState}
 */
const createInitialRegimePositionState = () => ({
  totalAsset: 0,
  totalCostBasis: 0,
  avgCostBasis: 0,
  cycleBuys: 0,
  // Ledger buy count recorded by the time-based cycle-buys auto-reset; see
  // cycle-buys-baseline.js. Null/absent = counter equals the ledger count (#2487).
  cycleBuysBaseline: null,
  // Durable operator-selected cycle boundary. Null preserves the fill-ledger
  // heuristic for state files written before cycle resets became persistent.
  activeCycleId: null,
  // When that cycle began (ms). Bounds which null-cycle fills recalculateCycles
  // may fold into it (#705); null = unknown (falls back to its earliest fill).
  activeCycleStartedAt: null,
  // Sell order id of a body TP that closed the last body and still owes its
  // cycle reset (#766); a retry of that fill completes the reset from it.
  pendingCycleResetFor: null,
  lastEntryPrice: 0,
  lastEntryTime: 0,
  // The newest buy order that filled, for the entryUnsoldWaitMs setting. Unlike
  // lastEntryTime, a bid cancelled unfilled never moves it.
  lastFilledBuy: null,
  // The running Minimum Buy window; see minimum-buy-rules.js. Null = none.
  minimumBuy: null,
  anchorPrice: 0,
  cyclesCompleted: 0,
  unrealizedPnL: 0,
  realizedPnL: 0,
  realizedAssetPnL: 0,
  assetOnOrder: 0,
  maxDrawdownSeen: 0,
  drawdownGuard: null,      // risk-manager drawdown tracker snapshot (peak, pause) — survives restarts
  scalingDisabled: false,
  scalingDisabledReason: null,
  // APY tracking fields
  engineStartTime: null,
  initialCapital: 0,
  originalCapital: 0,       // DEPRECATED: use depositedCapital instead
  depositedCapital: 0,      // Total user deposits (excludes profits) - updated when user adds capital
  // Pending entry orders (persisted across restarts)
  pendingEntryOrders: [],
  // Ladder mode state
  ladderActive: false,
  ladderPlacedAt: null,
  ladderLowerBound: 0,
  pendingLadderOrders: [],  // [{orderId, price, sizeUsdc, ladderIndex}]
  entryModeOverride: null,  // one-off 'ladder' | 'reactive' from the fund page; never written to config
  // Set when a Cash Pacing single order, placed instead of a ladder, opens the
  // cycle's position: that cycle stays in ladder mode. Cleared on cycle reset.
  ladderFallbackOpened: false,
  // Legacy satellite fields removed — migrated into celestialState on load
  // Celestial Hierarchy state
  celestialBodies: [],          // CelestialBody[]
  celestialState: {
    bodiesCompleted: 0,
    stateVersion: 1,
  },
  // Macro regime state (persisted for recovery)
  macroRegime: null,
  // Last complete all-time high read {ath, athLastUpdate, productId}, so a
  // restart reads only the daily candles since. Null = read the full history.
  athCache: null,
  // Persisted incremental drift-sweep cursor {engineStartMs, watermarkMs,
  // lastFullSweepAt, oldestUnresolvedOwnMs}, so restarts resume incrementally
  // instead of rescanning full history unless engineStartTime changes. Null
  // until the first complete sweep.
  fillDriftSweep: null,
  // Fund lifecycle — see LIFECYCLE constant exported from this module
  lifecycle: LIFECYCLE.ACTIVE,
  lifecycleChangedAt: null,
  lifecycleReason: null,
  lifecycleClosedCycle: null,
});

// Old BTC-named keys on disk. Names are built by concatenation so refactoring
// scripts do not rename them; this table is the only place they are spelled.
const legacyKey = (prefix, suffix) => prefix + suffix;
const LEGACY_FIELD_RENAMES = {
  position: [
    [legacyKey('total', 'BTC'), 'totalAsset'],
    [legacyKey('realizedBtc', 'PnL'), 'realizedAssetPnL'],
    [legacyKey('maxBtc', 'Exposure'), 'maxAssetExposure'],
    [legacyKey('btcOn', 'Order'), 'assetOnOrder'],
  ],
  celestialBody: [
    [legacyKey('btc', 'Qty'), 'assetQty'],
    [legacyKey('btcOn', 'Order'), 'assetOnOrder'],
  ],
};

// Retired celestialState mirrors of position.realizedPnL / realizedAssetPnL (#2644),
// including the BTC-named spelling. Dropped on load; realized P&L is derived from
// the cycle pairing.
const RETIRED_CELESTIAL_STATE_FIELDS = [
  'bodiesRealizedPnL',
  'bodiesRealizedAssetPnL',
  legacyKey('bodiesRealizedBtc', 'PnL'),
];

const renameLegacyFields = (obj, pairs) => {
  for (const [oldKey, newKey] of pairs) {
    if (oldKey in obj) {
      obj[newKey] = obj[oldKey];
      delete obj[oldKey];
    }
  }
};

// Mutates parsed regime-state data in place: ladderStep -> cycleBuys and the
// BTC-named -> asset-agnostic renames on position, celestialState and each body.
const migrateLegacyPositionFields = (data) => {
  const p = data.position;
  if (!p) return;
  if (p.ladderStep !== undefined && p.cycleBuys === undefined) {
    p.cycleBuys = p.ladderStep;
    delete p.ladderStep;
  }
  renameLegacyFields(p, LEGACY_FIELD_RENAMES.position);
  if (p.celestialState) {
    for (const key of RETIRED_CELESTIAL_STATE_FIELDS) delete p.celestialState[key];
  }
  for (const body of p.celestialBodies || []) renameLegacyFields(body, LEGACY_FIELD_RENAMES.celestialBody);
  // Retired (#2642): the held position is valued from its bodies on every read.
  delete p.heldAssetCostBasis;
};

/** Apply domain migrations to a loaded regime position, without writing. */
const migrateRegimePosition = (position, { exchange, pair, stateFile, logger, legacyMissingDeposited = false }) => {
  // Legacy states predating depositedCapital stored principal in originalCapital.
  // Carry it into depositedCapital only when no explicit config.depositedCapital
  // overrides it, so an explicit 0 on modern states stays distinct from missing (#2838).
  if (legacyMissingDeposited && Number(position.originalCapital) > 0) {
    const configDeposited = Number(require('../config/config-utils').getRegimeConfig(exchange, pair)?.depositedCapital);
    if (!(configDeposited > 0)) {
      position.depositedCapital = Number(position.originalCapital);
    }
  }
  // Fold legacy satellite* counters into celestialState (one-time migration)
  if (position.satellitesCompleted || position.satelliteRealizedPnL || position.satelliteRealizedBtcPnL) {
    const cs = position.celestialState || createInitialCelestialState();
    cs.bodiesCompleted = (cs.bodiesCompleted || 0) + (position.satellitesCompleted || 0);
    position.celestialState = cs;
    delete position.satellitesCompleted;
    delete position.satelliteRealizedPnL;
    delete position.satelliteRealizedBtcPnL;
    logger.info(`🔄 Folded legacy satellite counters into celestialState`, {
      stateFile,
      migration: 'legacy-satellite-counters',
    });
  }

  // The save counter is retired: nothing reads it.
  delete position._saveVersion;

  // Migrate legacy core+satellite state to celestial bodies if needed
  if (!position.celestialBodies || position.celestialBodies.length === 0) {
    const hasCorePosition = position.totalAsset > 0 && position.totalCostBasis > 0;
    const hasSatellites = position.satelliteTpOrders && position.satelliteTpOrders.length > 0;

    if (hasCorePosition || hasSatellites) {
      const configUtils = require('../config/config-utils');
      const regimeConfig = configUtils.getRegimeConfig(exchange, pair);
      const maxUsdcDeployed = regimeConfig.maxUsdcDeployed || DEFAULT_MAX_USDC_DEPLOYED;

      position.celestialBodies = migrateFromLegacy(position, maxUsdcDeployed);
      if (!position.celestialState) {
        position.celestialState = {
          bodiesCompleted: position.cyclesCompleted || 0,
          stateVersion: 1,
        };
      }

      const coreCount = hasCorePosition ? 1 : 0;
      const satCount = hasSatellites ? position.satelliteTpOrders.length : 0;
      logger.info(`🔄 Migrated ${coreCount} core + ${satCount} satellites → ${position.celestialBodies.length} celestial bodies`, {
        stateFile,
        migration: 'legacy-celestial-bodies',
        coreCount,
        satelliteCount: satCount,
        bodyCount: position.celestialBodies.length,
      });
    } else {
      position.celestialBodies = [];
      position.celestialState = position.celestialState || createInitialCelestialState();
    }
  }

  // Clean up legacy satellite fields from position (no longer used)
  delete position.satelliteTpOrders;
  delete position.satellitesCompleted;
  delete position.satelliteRealizedPnL;
  delete position.satelliteRealizedBtcPnL;
  // The Daily Buy Limit reads the open bodies; its own list of buys is retired.
  delete position.recentBuys;

  // The legacy single take-profit is retired (#2576): every sell belongs to a
  // body. A body that owns the saved order keeps it through its own tpOrderId
  // (the core migration above copies it); a resting sell no body owns is left
  // to startup's orphaned-order rectification, which cancels it only when it
  // carries this fund's client order id.
  delete position.activeTpOrderId;
  delete position.lastTpPrice;

  if (Object.hasOwn(position, '_cancelOnStartup')) {
    logger.warn(`⚠️ Dropping retired startup cancellation IDs: ${JSON.stringify(position._cancelOnStartup)}`, {
      stateFile,
    });
    delete position._cancelOnStartup;
  }
};

/**
 * Load regime state from file
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {{position: RegimePositionState, regime: RegimeState, tpOptimizer?: Object, sizeOptimizer?: Object}}
 */
const loadRegimeState = (exchange = 'coinbase', pair) =>
  fundStateStorage.loadRegimeState(exchange, pair, {
    createInitialRegimePositionState, createInitialRegimeState,
    migrateLegacyPositionFields, migrateRegimePosition,
  });

const loadFundRegimeState = (exchange, pair) => {
  if (!pair) throw new Error('loadFundRegimeState requires an explicit pair');
  return loadRegimeState(exchange, pair);
};

/**
 * Cached, read-only variant of loadFundRegimeState for status builders.
 * Returns a deeply frozen cached reference without cloning; callers MUST NOT
 * mutate the returned object. Writers use the uncached loadFundRegimeState.
 * @param {string} exchange
 * @param {string} pair
 */
const loadFundRegimeStateReadOnly = (exchange, pair) => {
  if (!pair) throw new Error('loadFundRegimeStateReadOnly requires an explicit pair');
  return fundStateStorage.loadRegimeStateReadOnly(exchange, pair, {
    createInitialRegimePositionState, createInitialRegimeState,
    migrateLegacyPositionFields, migrateRegimePosition,
  });
};

/**
 * Non-throwing, cached read-only variant for status listings (GET /api/exchanges).
 * One corrupt or unreadable fund must not fail the whole listing, so the error
 * is returned as an operator-facing message instead of thrown. Healthy funds use
 * the stat-keyed read-only cache. Error results are not cached, so a repaired
 * file is picked up on the next call.
 * @param {string} exchange
 * @param {string} pair
 * @returns {{state: Object|null, error: string|null}}
 */
const loadFundRegimeStateReadOnlySafe = (exchange, pair) => {
  try {
    return { state: loadFundRegimeStateReadOnly(exchange, pair), error: null };
  } catch (err) {
    return { state: null, error: err.message };
  }
};

/**
 * Async, non-throwing, cached read-only variant for status listings (GET /api/exchanges).
 * One corrupt or unreadable fund must not fail the whole listing, so the error
 * is returned as an operator-facing message instead of thrown. Healthy funds use
 * the stat-keyed read-only cache. Error results are not cached, so a repaired
 * file is picked up on the next call.
 * @param {string} exchange
 * @param {string} pair
 * @returns {Promise<{state: Object|null, error: string|null}>}
 */
const loadFundRegimeStateReadOnlySafeAsync = async (exchange, pair) => {
  try {
    if (!pair) throw new Error('loadFundRegimeStateReadOnlySafeAsync requires an explicit pair');
    const state = await fundStateStorage.loadRegimeStateReadOnlyAsync(exchange, pair, {
      createInitialRegimePositionState, createInitialRegimeState,
      migrateLegacyPositionFields, migrateRegimePosition,
    });
    return { state, error: null };
  } catch (err) {
    return { state: null, error: err.message };
  }
};

/** Drop a fund's read-only cache entry (fund started running or was removed). */
const evictFundRegimeStateReadOnly = (exchange, pair) =>
  fundStateStorage.evictReadOnlyRegimeState(exchange, pair);

/**
 * Non-throwing wrapper around `loadRegimeState` for callers that must survive a
 * corrupt state file rather than die on it (issue #532).
 *
 * `loadRegimeState` throws by design on unreadable/non-object JSON (issue #108)
 * so nothing boots on top of a zeroed position. That is right for trading and
 * wrong for reporting and for process supervision: an IPC handler would surface
 * the throw as an unstructured exception, and the engine's startup path would
 * exit(1) into a PM2 restart loop against the very same file. PM2 only counts
 * restarts as unstable in the first min_uptime x max_restarts after the process
 * was created, so a long-lived process is restarted every restart_delay forever
 * while resting orders sit on the exchange with no process watching them.
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {{state: Object|null, error: string|null}} State, or the operator-facing repair message
 */
const loadRegimeStateSafe = (exchange, pair) => {
  try {
    return { state: loadRegimeState(exchange, pair), error: null };
  } catch (err) {
    return { state: null, error: err.message };
  }
};

module.exports = {
  LIFECYCLE,
  returnPositionToActive,
  closeDrainedEmptyPosition,
  getRegimeStateFile,
  createInitialRegimePositionState,
  createInitialRegimeState,
  loadRegimeState,
  loadFundRegimeState,
  loadFundRegimeStateReadOnly,
  loadFundRegimeStateReadOnlySafe,
  loadFundRegimeStateReadOnlySafeAsync,
  evictFundRegimeStateReadOnly,
  loadRegimeStateSafe,
  saveFundRegimeState,
};
