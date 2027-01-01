// @ts-check
const { trackPendingWrite } = require('../storage/pending-writes');
/**
 * Regime Engine
 *
 * Main regime-aware trading engine that orchestrates:
 * - WebSocket connection for real-time data
 * - Periodic metrics calculation (ATR, RV, VWAP)
 * - Regime classification (HARVEST/CAUTION/TREND)
 * - Volatility-triggered entries
 * - Dynamic take-profit management
 * - Risk management and caps
 * - Health monitoring and SAFE mode
 *
 * Replaces fixed-interval DCA with adaptive volatility-driven trading.
 */

const timersPromises = require('node:timers/promises');
const { getAdapter } = require('../adapters');
const {
  getRegimeConfig, updateRegimeConfig, updateRegimeConfigIf, getBaseCurrency, getQuoteCurrency, getAggressivenessPresets,
} = require('../config/config-utils');
const { LEGACY_CELESTIAL_FLAG, LEGACY_AUTO_AGGRESSIVENESS_FLAG } = require('../config/config-schema');
const { createFillLedger, FillValidationError } = require('../ledger/fill-ledger');
const { projectBuyCorrection, applyBuyCorrectionCapital } = require('../ledger/buy-fill-correction');
const { applySellCorrectionCapital } = require('../ledger/sell-fill-correction');
const { createTradeWindow } = require('./trade-window');
const {
  createHealthMonitor,
  instrumentAdapterForHealth,
  isPersistenceOnlySafeReason,
} = require('../engine/health-monitor');
const { createTailEventsMonitor } = require('./tail-events');
const { createWebSocketFeed } = require('../websocket-feed');
const { createRegimeDetector } = require('./regime-detector');
const { createPositionSizer } = require('./position-sizer');
const { createRiskManager, computeFundEquity, resolveDrawdownCapitalBase } = require('./risk-manager');
const { resolveDepositedCapital, recordCapitalChange } = require('../ledger/deposited-capital');
const { createOrderExecutor } = require('../engine/order-executor');
const { createDryRunExecutor } = require('../engine/dry-run-executor');
const { validateExecutor } = require('../engine/executor-contract');
const { createTpOptimizer } = require('./tp-optimizer');
const { createSizeOptimizer } = require('./size-optimizer');
const { createLadderCalculator } = require('./ladder-calculator');
const { syncLadderStateAfterCancel } = require('./ladder-admission');
const { applyMarketMetrics, roundAsset, roundUSDC, roundPrice } = require('./volatility-utils');
const { createRollingCandleWindow } = require('../storage/candle-aggregator');
const { computeFlushStaggerMs } = require('../storage/chart-data-buffer');
const { createMacroRegime } = require('./macro-regime');
const { createAggressivenessController } = require('./aggressiveness-controller');
const { applyDerivedRealized } = require('../ledger/fill-ledger-realized');
const { calculateApyMetrics: _calculateApyMetrics, initializeApyTracking: _initializeApyTracking, valueHeldPosition } = require('../ledger/apy-calculator');
const { tradeEvents } = require('../trade-events');
const dryRunState = require('../engine/dry-run-state');
const {
  saveFundRegimeState,
  LIFECYCLE,
  createInitialRegimePositionState,
} = require('./regime-state-store');
const { createEngineStatePersistence } = require('./regime-state-persistence');
const { buildRegimeEngineStatus, runningFundSignature } = require('./regime-engine-status');
const { createPlacementReconciler } = require('./regime-placement-reconciler');
const { createStartupRecovery } = require('./regime-startup-recovery');
const { createOperatorActions } = require('./regime-operator-actions');
const { createReconcileLoop } = require('./regime-reconcile');
const { createOrphanGate } = require('../storage/orphan-gate');
const { createEntryEvaluator } = require('./regime-entry');
const { createTpPlacement } = require('./regime-tp-placement');
const { createAccountFeeRate } = require('./account-fee-rate');
const { createRecoveryPass } = require('./regime-recovery-pass');
const { handBackRecoveryBodies } = require('./recovery-targets');
const celestialHierarchy = require('./celestial-hierarchy');
const { createDryRunFillHandlers } = require('./regime-dry-run-fills');
const { fmtCurrency: fmtPrice, isFilledStatus, isCancelledStatus, isTerminalStatus, sleep, fundKey } = require('../shared-utils');
const { createContextLogger } = require('../logger');
const { createEngineLocks, FILL_DRAIN_MS } = require('../engine/engine-locks');
const { createCycleLifecycle } = require('./regime-cycle-lifecycle');
const { createDriftMonitor } = require('./regime-drift-monitor');
const { createOptimizerBridge } = require('./regime-optimizer-bridge');
const { createTtlStore } = require('../storage/ttl-store');
const { pruneCompletedMergeTps } = require('./regime-merge-tp-snapshots');
const {
  normalizeOrderStatusToFillData, makeFillDedupKey, isStrandedDustBody, spendableQuote, createQuoteBalanceReader,
  sumRestingBuyHolds,
} = require('./regime-pure-helpers');
const { createSellFillBooking } = require('./regime-sell-fill');
const { createBuyBooking } = require('./regime-buy-booking');
const { createFillHandler } = require('./regime-fill-handler');
const { createEntryTrancheRecovery } = require('./regime-entry-tranche-recovery');
const { LIVE_STATE_SAVE_INTERVAL_MS, DRY_RUN_STATE_SAVE_INTERVAL_MS } = require('../timing-constants');

/** Interval between periodic metrics/regime-classification updates (ms) */
const METRICS_INTERVAL_MS = 60000;
const HOURLY_SUMMARY_EVENT_MS = 60 * 60 * 1000;
/** Oldest ticker/trade price the macro score may use in place of the last hourly close. */
const MACRO_LIVE_PRICE_MAX_AGE_MS = 5 * 60 * 1000;
// How long the TP safety net may defer to merges/reconciles/fills before it
// warns (and then at most this often).
const TP_SAFETY_NET_DEFERRED_WARN_MS = 10 * 60 * 1000;

/**
 * @typedef {import('../types').RegimeStrategyConfig} RegimeStrategyConfig
 * @typedef {import('../types').MarketState} MarketState
 * @typedef {import('../types').RegimePositionState} RegimePositionState
 * @typedef {import('../types').RegimeState} RegimeState
 * @typedef {import('../types').ExchangeAdapter} ExchangeAdapter
 */

/**
 * Create initial market state
 * @returns {MarketState}
 */
const createInitialMarketState = () => ({
  lastPrice: 0,
  bid: 0,
  ask: 0,
  spread: 0,
  atr1m: 0,
  atr5m: 0,
  realizedVol: 0,
  volBaseline: 0,
  vwap: 0,
  vwapDistance: 0,
  recentSwing: 0,
  tradeImbalance: 0,
  // 24h rolling volume from the ticker feed — consumed by the candle cache's
  // volume-delta logic (server.js). Without this it was always 0 (issue #202).
  volume24h: 0,
  momentum: { magnitude: 0, direction: 'neutral' },
  trades: [],
  lastUpdate: 0,
  // ATH tracking for ladder mode
  ath: 0,
  athDistance: 0,
  athLastUpdate: 0,
});

/**
 * Create initial position state
 * Alias for createInitialRegimePositionState (unified factory in regime-state-store.js)
 * @returns {RegimePositionState}
 */
const createInitialPositionState = createInitialRegimePositionState;


/** Floor for `fillDriftSweepMs` — one full-history exchange fetch per minute. */
const MIN_FILL_DRIFT_SWEEP_MS = 60_000;

/**
 * Create regime engine instance.
 *
 * @param {string} exchange
 * @param {string} pair
 * @param {Object} exchangeConfig
 * @param {Object} [callbacks] - `onStatusUpdate(status)`; once a second `onMarketSample({ market, regime })`,
 *   and `getStatusDemand()` (src/ipc/status-demand.js) decides whether that tick also builds a status
 * @returns {Object}
 */
const createRegimeEngine = (exchange, pair, exchangeConfig, callbacks = {}) => {
  const { productId } = exchangeConfig;
  const config = getRegimeConfig(exchange, pair);
  const baseCurrency = getBaseCurrency(productId);
  const logger = createContextLogger({ exchange, pair });

  // Exchange lookups whose failure the caller treats as "unknown" (null), not
  // as an error. The null result is unchanged, but a persistent auth,
  // rate-limit or transport failure must not be indistinguishable from "not
  // found": warn with the error text, at most once a minute per lookup so a
  // per-tick caller cannot flood the log.
  const LOOKUP_WARN_INTERVAL_MS = 60_000;
  const lookupWarnedAt = new Map();
  /** @type {import('./regime-engine-context').FundContext['lookupOrNull']} */
  const lookupOrNull = (label, subject, lookup) => lookup.catch(err => {
    const key = `${label}:${subject}`;
    const now = Date.now();
    if (now - (lookupWarnedAt.get(key) ?? -Infinity) >= LOOKUP_WARN_INTERVAL_MS) {
      if (lookupWarnedAt.size >= 500) lookupWarnedAt.clear();
      lookupWarnedAt.set(key, now);
      const message = err?.message ?? String(err);
      logger.warn(`⚠️ [${exchange}] ${label}(${subject}) failed on ${pair}: ${message} — treated as unknown`, {
        exchange, pair, lookup: label, subject, error: message,
      });
    }
    return null;
  });

  // Stale window to re-arm a restored resting entry with. A row saved by
  // placeEntryBid carries the adaptive window it was placed with; a row from
  // before that was persisted (or an orphan adopted at startup) has none, and
  // its offset is unknown. Fall back to the longest window the adaptive timeout
  // can produce (the maxIntervalMs cap, never below orderStaleMs) rather than the
  // floor: a deep bid restored with the floor is cancelled seconds after restart
  // though its window may have been minutes. The cap still bounds how long a
  // resting entry can block new reactive entries.
  const restoredEntryStaleMs = (savedEntry) => {
    if (Number.isFinite(savedEntry?.staleMs) && savedEntry.staleMs > 0) return savedEntry.staleMs;
    const longest = Math.max(config.orderStaleMs || 0, config.maxIntervalMs || 0);
    return longest > 0 ? longest : undefined;
  };

  // Prefix used in log lines and trade events to identify this fund
  const fundLabel = `${exchange}/${pair}`;

  // Throttled status update tracking
  let lastStatusUpdate = 0;
  const STATUS_UPDATE_INTERVAL = 1000; // 1 second throttle
  /** @type {string | null} Signature of the last status pushed while nobody streamed this fund. */
  let pushedSignature = null;

  // Dry-run mode flag - use exchange-level config (same as DCA engine)
  // This ensures the UI toggle at exchanges.coinbase.dryRun controls both engines
  const isDryRun = exchangeConfig.dryRun === true;
  const modeLabel = isDryRun ? '[DRY-RUN] ' : '';

  // Create adapter. `let` (not `const`) so the #196 merge↔fill concurrency
  // integration tests can swap in a mock adapter via the _test hooks; no
  // production path ever reassigns it.
  let adapter = getAdapter(exchange);

  // Create all component instances
  const fillLedger = createFillLedger(exchange, productId, pair);

  // Fund identity stamped on the notifier-facing events below (issue #1030),
  // so an exchange with several funds says which one tripped.
  const fundEventData = { pair };
  const healthMonitor = createHealthMonitor(exchange, config, {
    onSafeMode: (reason) => {
      // Publish BEFORE the cancel sweep starts: a slow or rejected cancel must
      // never delay or swallow the operator's SAFE warning (issue #1030).
      tradeEvents.safeMode(exchange, reason, fundEventData);
      if (callbacks.onHealthChange) {
        callbacks.onHealthChange('SAFE', reason);
      }
      return fencedWrite(`engine-safe-mode:${fundLabel}`, async () => {
        logger.warn(`⚠️ [${exchange}] SAFE mode: ${reason}`, { reason });
        // A disk fault is not an exchange fault (issue #532): the intervention is
        // to stop opening NEW entries (canPlaceEntry blocks them in SAFE), not to
        // cancel orders that are already resting. Pulling them because a write
        // failed would turn an unpersistable-state fault into an
        // unmanaged-position fault, which is strictly worse.
        if (!isPersistenceOnlySafeReason(reason)) {
          // Sweep only reactive `entry` orders here — deliberately NOT resting
          // `ladder_entry` rungs (`canPlaceEntry()` already blocks placing new
          // ladders while SAFE). Non-persistence SAFE mode is triggered by
          // transient health/API blips (WS drops, stale ticks, REST error or
          // rate-limit bursts); cancelling a full 10-30 rung ladder during a
          // rate-limit or REST-error burst would hammer the exchange with
          // cancel+verify calls, and pre-positioned rungs are designed to sit
          // on the book across brief blips (reconcile/startup catch up fills).
          // Explicit operator fund drain (`close()`) cancels ladder rungs.
          // A failed sweep is logged rather than thrown: the health monitor
          // never awaits this callback, so a rejection would go unhandled.
          await orderExecutor.cancelAllEntries().catch((err) => logger.error(
            `❌ [${exchange}] SAFE-mode entry cancel failed: ${err.message}`, { error: err.message, reason }
          ));
        }
      });
    },
    onActiveMode: () => {
      tradeEvents.activeMode(exchange, fundEventData);
      if (callbacks.onHealthChange) {
        callbacks.onHealthChange('ACTIVE', null);
      }
    },
    onAuthDenied: (reason, denialScope) => {
      const [logText, alertText] = denialScope === 'orders'
        ? ['Exchange is refusing new orders — trading paused until one is accepted', 'Exchange is refusing new orders — trading paused']
        : ['API key denied (check IP allowlist) — trading paused until access restored', 'API key denied — trading paused (check IP allowlist)'];
      logger.warn(`🔑 [${exchange}] ${logText}: ${reason}`, { reason });
      tradeEvents.emitTradeEvent('api_key_denied', exchange,
        `${alertText}: ${reason}`, { ...fundEventData, reason });
      // Deliberately NOT cancelling open orders here: cancelOrder is itself an
      // authenticated call that would fail (same IP block) and just churn. Live
      // orders are left untouched; new entries are blocked via canPlaceEntry.
      if (callbacks.onHealthChange) {
        callbacks.onHealthChange('AUTH_DENIED', reason, denialScope);
      }
    },
  });

  // The aggressiveness controller's wallet reading is informational: its
  // failures must not count toward SAFE mode, so it reads through the adapter
  // as it was before instrumentation.
  let uninstrumentedAdapter = adapter;
  // Instrument REST calls so adapter errors/latency/rate-limits actually drive
  // SAFE-mode triggers (issue #211-B — previously dead code with no call sites).
  adapter = instrumentAdapterForHealth(adapter, healthMonitor);

  const tailEvents = createTailEventsMonitor(exchange, config, {
    onFlashMove: (delta, multiple) => {
      tradeEvents.emitTradeEvent('flash_move', exchange, `Flash move: ${multiple.toFixed(1)}x ATR`, { ...fundEventData, delta, multiple });
      cancelReactiveEntriesOnFlash();
    },
    // Fired once per pause entry; a breach during an active pause is a no-op.
    onSpreadPause: (spreadBps, maxSpreadBps) => {
      tradeEvents.spreadPause(exchange, spreadBps, maxSpreadBps, fundEventData);
    },
    onRegimeTransition: (newMode, reason) => {
      regimeDetector.forceTransition(newMode, reason);
    },
  });

  const regimeDetector = createRegimeDetector(exchange, config, {
    onTransition: (prevMode, newMode, reason) => {
      tradeEvents.emitTradeEvent('regime_change', exchange, `${prevMode} -> ${newMode}`, { ...fundEventData, prevMode, newMode, reason });
    },
  }, productId);

  const positionSizer = createPositionSizer(exchange, config);
  const riskManager = createRiskManager(exchange, config, productId);

  // State (initialized before executor so dry-run can reference marketState)
  const marketState = createInitialMarketState();
  const tradeWindow = createTradeWindow(3 * 60 * 1000);
  Object.defineProperty(marketState, 'trades', { enumerable: false, get: tradeWindow.getTrades });
  const positionState = createInitialPositionState();
  const isAttachedBodyTp = (orderId) => (positionState.celestialBodies || []).some(b => b.tpOrderId === orderId);

  // positionState keeps one object identity for the engine's lifetime so
  // extracted sub-modules can capture it. Every "reassignment" goes through
  // here: clear own keys, then copy the new ones in (the caller evaluates
  // `next` before the clear, so spreads of the old state are safe).
  const replacePositionState = (next) => {
    if (next === positionState) return positionState;
    for (const key of Object.keys(positionState)) delete positionState[key];
    return Object.assign(positionState, next);
  };
  // Listener ownership is runtime state; persisted position projections must
  // remain cloneable during buy/sell economic correction transactions.
  let stateReloadSignalInstalled = false;
  let priceIncrement = 0.01; // Updated from the product increments in start()
  /** @type {import('../types').ProductIncrements|null} */
  let productDetails = null; // Cached from start() (or the metrics-tick retry) for min-order-size checks

  // Notifications advertise an HOURLY summary; the summary log itself runs on
  // every metrics tick, so the event is throttled separately.
  let lastHourlySummaryEventAt = Date.now();
  // Guard against concurrent ATH backfill requests
  let athUpdateInProgress = false;

  // Callbacks container for dry-run (populated after functions are defined)
  const dryRunCallbacks = {
    onBuyFill: null,
    onSellFill: null,
  };

  // Callbacks container for live mode fill detection (populated after functions are defined)
  const liveCallbacks = {
    onFillDetected: null,
  };

  /**
   * Raise a saved pending entry/ladder row's knownFilledSize high-water mark
   * (issues #673 and #764). Searches BOTH saved lists: the executor
   * fires onEntryCancelled for 'entry' and 'ladder_entry' orders alike, and a
   * ladder rung that loses its partial size is exposed to the same
   * under-reporting re-poll as a plain entry.
   *
   * Persists immediately when the mark rises: the stamp exists precisely for
   * the window in which the fill it describes may fail to book, and leaving it
   * to the periodic state-save timer would let a restart inside that window
   * lose it — startImpl's catch-up would then trust an under-reporting poll
   * and purge the real partial. Guarded save: this runs inside the executor's
   * cancel callback, where a disk-error throw must not abort the fill routing
   * that follows.
   * @param {string} orderId
   * @param {number} filledSize
   */
  const stampKnownFilledSize = (orderId, filledSize) => {
    if (!(filledSize > 0)) return;
    let raised = false;
    for (const list of ['pendingEntryOrders', 'pendingLadderOrders']) {
      const row = positionState[list]?.find(e => e.orderId === orderId);
      if (row && !((row.knownFilledSize || 0) >= filledSize)) {
        row.knownFilledSize = filledSize;
        raised = true;
      }
    }
    if (raised && !isDryRun) saveLiveStateGuarded('known-filled-size');
  };

  /**
   * order-executor's onEntryCancelled callback: fires from handleCancelledOrder
   * for every cancelled 'entry' / 'ladder_entry' order, just before any fill it
   * carries is routed through onFillDetected.
   * @param {string} orderId
   * @param {{filledSize?: number}} [info]
   */
  const handleEntryCancelled = (orderId, info) => {
    // A cancel that also carries a fill (info.filledSize > 0) is about
    // to be routed through onFillDetected right after this fires —
    // purging the saved row here, before that fill's outcome is known,
    // would orphan a real buy with nothing left to rediscover it if
    // processing fails and the #679 engine-level retry exhausts (issue
    // #673). Leave it: a successful fill removes it via
    // handleOrderFillImpl's own terminal-entry filter, and a failure
    // leaves it for reconcileTick's orphan sweep to catch up. Only a
    // genuinely empty cancel (nothing to book) is safe to purge here.
    const filledSize = info?.filledSize || 0;
    if (filledSize > 0) {
      // Stamp the resolved high-water mark onto the saved row itself
      // (issue #673): handleCancelledOrder resolved this
      // value via order-executor's own partialFillTracker fallback,
      // which it then deletes. A LATER independent re-poll of this
      // same (already-cancelled) order — the reconcile sweep, or startImpl's
      // offline catch-up — can get a status whose filledSize reads
      // back as 0/missing (the same adapter quirk
      // handleCancelledOrder's fallback exists for), and would
      // otherwise misread a real partial as an empty cancel and purge
      // it with nothing booked. Persisting it here survives a restart
      // too, since positionState is saved to disk. Ladder rungs get the
      // same stamp (issue #764).
      stampKnownFilledSize(orderId, filledSize);
      return;
    }
    // "Empty" per THIS cancel read — but a row already carrying a
    // knownFilledSize has a confirmed partial that was never booked (a
    // successful booking removes the row). That happens when a failed
    // catch-up re-armed executor tracking via restorePendingOrder, which
    // does not repopulate partialFillTracker, so the re-cancel resolves
    // filledSize from an under-reporting status alone (issue #764). Keep
    // the row for reconcileTick's orphan sweep, which books knownFilledSize.
    // Check both pendingEntryOrders and pendingLadderOrders because
    // handleCancelledOrder fires onEntryCancelled for both 'entry' and
    // 'ladder_entry' orders (#2810).
    for (const list of /** @type {const} */ (['pendingEntryOrders', 'pendingLadderOrders'])) {
      const savedRow = positionState[list]?.find(e => e.orderId === orderId);
      if (savedRow?.knownFilledSize > 0) {
        const label = list === 'pendingLadderOrders' ? 'Ladder entry' : 'Entry';
        logger.warn(
          `⚠️ [${exchange}] ${label} ${orderId.slice(0, 8)} re-cancelled with no reported fill, but a ${savedRow.knownFilledSize} partial is already known — keeping it for the orphan sweep instead of purging`,
          { orderId, knownFilledSize: savedRow.knownFilledSize }
        );
        return;
      }
    }
    if (positionState.pendingEntryOrders?.length > 0) {
      positionState.pendingEntryOrders = positionState.pendingEntryOrders.filter(e => e.orderId !== orderId);
    }
    // A Cash Pacing single order cancelled empty did not open the position:
    // a flat fund with no entry left resting is not a ladder cycle.
    if (positionState.ladderFallbackOpened && !(positionState.totalAsset > 0)
      && !(positionState.pendingEntryOrders?.length > 0) && !(orderExecutor.getPendingCounts().entries > 0)) {
      positionState.ladderFallbackOpened = false;
      if (!isDryRun) saveLiveStateGuarded('entry-cancelled');
    }
    if (positionState.pendingLadderOrders?.length > 0) {
      const before = positionState.pendingLadderOrders.length;
      positionState.pendingLadderOrders = positionState.pendingLadderOrders.filter(o => o.orderId !== orderId);
      const removed = positionState.pendingLadderOrders.length < before;
      const isDrainingOrClosed = Boolean(positionState.lifecycle && positionState.lifecycle !== LIFECYCLE.ACTIVE);
      if (removed && positionState.pendingLadderOrders.length === 0
        && (orderExecutor.getPendingCounts().ladderEntries || 0) === 0
        && (isDrainingOrClosed || !(positionState.totalAsset > 0))) {
        positionState.ladderActive = false;
        positionState.ladderPlacedAt = null;
        positionState.ladderLowerBound = 0;
        if (!isDryRun) saveLiveStateGuarded('entry-cancelled');
      }
    }
  };

  // Create order executor - use dry-run executor when dryRun is enabled
  // Callbacks are set up later after internal functions are defined.
  // `let` so the #196 concurrency tests can inject a mock; no production
  // reassignment.
  let orderExecutor = isDryRun
    ? createDryRunExecutor(exchange, config, marketState, {
        onBuyFill: (...args) => dryRunCallbacks.onBuyFill && dryRunCallbacks.onBuyFill(...args),
        onSellFill: (...args) => dryRunCallbacks.onSellFill && dryRunCallbacks.onSellFill(...args),
      }, productId)
    : createOrderExecutor(exchange, config, adapter, productId, {
        onFillDetected: (orderId, status) => liveCallbacks.onFillDetected && liveCallbacks.onFillDetected(orderId, status),
        isAttachedBodyTp,
        getRecordedSizeForOrder: (orderId) => fillLedger.getRecordedSizeForOrder(orderId),
        onEntryCancelled: (orderId, info) => handleEntryCancelled(orderId, info),
        // A stale-order timer is a top-level writer (#1959): during a backup
        // hold it parks before cancelling, then re-checks the order. stop()
        // clears unfired timers but wakes parked checks when it releases the
        // hold, so a check that parked across a stop is dropped instead of
        // reading and cancelling orders on the exchange while shutdown drains.
        withStaleCheckFence: (run) => {
          const stopsAtFire = stopGeneration;
          return fencedWrite(`engine-stale-order:${fundLabel}`,
            () => (stopGeneration === stopsAtFire ? run() : Promise.resolve()));
        },
      }, pair);

  validateExecutor(orderExecutor, isDryRun ? 'dry-run' : 'live');

  // Create TP optimizer for dynamic TP adjustment
  const tpOptimizer = createTpOptimizer(exchange, config, {
    onAdjustment: (adjustment) => {
      logger.info(
        `📊 [${exchange}] ${modeLabel}TP auto-adjusted: min=${adjustment.tpMinPercent}% max=${adjustment.tpMaxPercent}% holdbackRatio=${adjustment.holdbackRatio}`,
        adjustment
      );
    },
  }, productId);

  // Create Size optimizer for dynamic position sizing
  const sizeOptimizer = createSizeOptimizer(exchange, config, {
    onAdjustment: (adjustment) => {
      logger.info(`📊 [${exchange}] ${modeLabel}Size auto-adjusted: ${adjustment.reason}`, adjustment);
    },
  }, productId);

  // Create Ladder calculator for pre-positioned liquidity ladder mode
  const ladderCalculator = createLadderCalculator(exchange, config);
  // Single source of truth for ladder market inputs: placement, preview and re-ladder
  // must feed the calculator identically (#851 gates placement on the preview).
  // `budget` is the remaining cash after the cap and wallet limits; Cash Pacing
  // lets one ladder use only its share of it.
  const buildLadderFromMarket = (marketState, budget, priceIncrement, settings = undefined, floorPrice = undefined) => {
    const calculator = settings ? createLadderCalculator(exchange, { ...config, ...settings }) : ladderCalculator;
    return calculator.buildLadder(marketState.lastPrice, aggressivenessController.pacedLadderBudget(budget), {
      atr: marketState.atr1m,
      athDistance: marketState.athDistance || 0,
      ath: marketState.ath || 0,
      priceIncrement,
      // One-off operator target (manual preview/rebuild only); automatic entry never passes it.
      ...(floorPrice > 0 ? { floorPrice } : {}),
    });
  };

  // A quiet or dropped feed must not outrank the hourly candle close.
  const getLiveMacroPrice = () => (
    Date.now() - marketState.lastUpdate <= MACRO_LIVE_PRICE_MAX_AGE_MS ? marketState.lastPrice : 0
  );
  // Each finished macro update refreshes the aggressiveness controller (declared below).
  const buildMacroRegime = () => createMacroRegime(exchange, config, adapter, productId, getLiveMacroPrice, {
    onUpdated: (ok) => { refreshAggressiveness(ok); },
  });

  // Create Macro Regime detector (multi-timeframe EMA overlay)
  let macroRegime = config.macroEnabled ? buildMacroRegime() : null;

  let isRunning = false;
  let isStarting = false; // reentrancy guard for start() (#113)
  let stateRestored = false; // true once startImpl() has loaded persisted state (#2838)
  // Bumped by every stop(). A writer parked at the backup fence compares it
  // after the park to tell whether the engine was stopped meanwhile.
  let stopGeneration = 0;
  // Whether the latest metrics candle fetch failed (a degraded exchange); the
  // recovery pass holds off until a fetch succeeds.
  let lastMetricsFetchFailed = false;
  // Entry admission (#1009). An entry evaluation captures this generation
  // before its balance preflight; stop() and close() bump it synchronously and
  // a successful start opens a fresh one, so an evaluation still awaiting the
  // exchange when the fund stops or starts draining can never submit later —
  // not even after a restart revived isRunning.
  let entryAdmissionGeneration = 0;
  const invalidateEntryAdmission = () => { entryAdmissionGeneration += 1; };
  /**
   * Capture entry admission for one evaluation.
   * @returns {() => boolean} true while the same generation is open on a running ACTIVE fund
   */
  const captureEntryAdmission = () => {
    const generation = entryAdmissionGeneration;
    return () => generation === entryAdmissionGeneration
      && isRunning
      && (!positionState.lifecycle || positionState.lifecycle === LIFECYCLE.ACTIVE);
  };
  let wsFeed = null;
  let metricsInterval = null;
  const candleWindow = createRollingCandleWindow();
  let reconcileInterval = null;
  // Merge / reconcile / fill / entry / ladder-sweep mutual exclusion lives in
  // engine-locks.js (#580, #766). Fills wait (bounded) for an in-flight merge
  // or ladder sweep; a merge never waits on fills or on the ladder lock.
  // Manual operator merges are not gated on in-flight fills (deliberate).
  const engineLocks = createEngineLocks({
    logWarn: (msg) => logger.warn(msg),
  });
  // Every top-level engine writer passes the backup fence (#1945) inside its
  // tracked write: while a backup holds the fund's files it parks there and is
  // marked parked, so the backup drain joins everything else but never waits
  // on it. Work nested in a writer that already passed runs straight through.
  const fencedWrite = (label, run) => trackPendingWrite(label, () => engineLocks.withBackupFence(run));
  // Cooldown after a failed dust consolidation so a body that can't currently be
  // merged (e.g. target TP partially filled) doesn't re-attempt+re-log every
  // cycle (#189). 0 = no cooldown.
  let dustMergeRetryAfter = 0;
  // Bound on stop()'s wait for in-flight fill handlers (test-overridable).
  let fillDrainMs = FILL_DRAIN_MS;

  // Flash-move entry protection (#1028). With cancelEntriesOnFlash on, a flash
  // pulls resting reactive bids. Two fences keep a new reactive bid from
  // slipping past the sweep: bumping reactiveFlashEpoch fails admission for any
  // reactive evaluation captured before the flash (placeEntryBid re-checks it
  // just before dispatch), and evaluateReactiveEntry refuses to start while
  // flashCancelSweep is set. Ladder rungs (`ladder_entry`) and TPs are exempt:
  // cancelAllEntries only targets reactive `entry` orders, and the ladder path
  // uses the plain admission, untouched by the epoch.
  let reactiveFlashEpoch = 0;
  /** @type {Promise<void>|null} The one in-flight sweep; overlapping flashes coalesce onto it. */
  let flashCancelSweep = null;
  // Bound on the sweep's wait for an already-dispatched entry to land (test-overridable).
  let flashEntryWaitMs = FILL_DRAIN_MS;

  /**
   * Admission for one reactive evaluation: the shared #1009 admission plus the
   * flash fence. Ladder evaluations keep using captureEntryAdmission directly.
   * @returns {() => boolean}
   */
  const captureReactiveEntryAdmission = () => {
    const isAdmitted = captureEntryAdmission();
    const epoch = reactiveFlashEpoch;
    return () => isAdmitted() && epoch === reactiveFlashEpoch;
  };

  /**
   * Cancel resting reactive entries after a flash move (#1028). Synchronous
   * entry point for the tail monitor's callback: the fence is raised before it
   * returns, and the exchange work runs as a tracked pending write so stop()
   * and the fund drain wait for it. Fill/refusal ownership stays with
   * orderExecutor.cancelAllEntries (a refused or unverifiable cancel keeps the
   * order tracked; discovered fills route through onFillDetected).
   */
  const cancelReactiveEntriesOnFlash = () => {
    if (config.cancelEntriesOnFlash === false) return;
    reactiveFlashEpoch += 1;
    if (flashCancelSweep) return;
    flashCancelSweep = fencedWrite(`engine-flash-cancel:${fundLabel}`, async () => {
      logger.warn(`⚡ [${exchange}] Flash move — cancelling resting reactive entries (cancelEntriesOnFlash)`);
      // An entry already dispatched is not in pendingOrders until its response
      // lands; sweeping first would miss it. Wait (bounded) for the entry-lock
      // holder — the epoch bump makes any not-yet-dispatched reactive bid bail.
      // A placement that outlives the wait is swept around, and the fence
      // stays up for another sweep once it lands — even across stop(), whose
      // bounded wait moves on while the fund drain keeps joining this write.
      for (;;) {
        const deadline = Date.now() + flashEntryWaitMs;
        while (engineLocks.isEntryInProgress() && Date.now() < deadline) {
          await sleep(25);
        }
        const placementInFlight = engineLocks.isEntryInProgress();
        if (placementInFlight) {
          logger.warn(`⚠️ [${exchange}] Flash cancel: an entry placement is still in flight after ${flashEntryWaitMs / 1000}s — sweeping now and again once it lands`);
        }
        // A failed sweep is logged, not thrown: it must not end the loop while
        // a late placement still needs its follow-up sweep. Orders it could
        // not cancel stay tracked by the executor.
        await orderExecutor.cancelAllEntries().catch((err) => logger.error(
          `❌ [${exchange}] Flash entry cancel failed: ${err.message}`, { error: err.message }
        ));
        if (!placementInFlight) break;
      }
    }).catch((err) => logger.error(
      `❌ [${exchange}] Flash entry cancel sweep aborted: ${err.message}`, { error: err.message }
    )).finally(() => { flashCancelSweep = null; });
  };
  let stateSaveInterval = null;
  let stateSaveStaggerTimer = null;
  let fillDriftInterval = null;
  let fillDriftInFlight = false;
  /** @type {AbortController|null} Cancels an in-flight drift sweep's history read on stop (issue #966). */
  let fillDriftAbort = null;
  const FILL_DEDUP_TTL_MS = 5 * 60 * 1000;
  const POLL_FILL_DEDUP_TTL_MS = 60 * 1000;
  const recentlyProcessedFills = createTtlStore(POLL_FILL_DEDUP_TTL_MS); // Dedup guard: prevents double-processing when stale check and fill check race
  // Bounded engine-level retry for a polled fill whose adapter-side
  // completeness check (issue #679) still comes up short after the
  // adapter's own brief internal retry. Keyed by the SAME dedup key as
  // recentlyProcessedFills. A terminal order is already removed from
  // orderExecutor's pendingOrders by the time this callback runs
  // (checkPendingOrderFills deletes before invoking it), and exchanges
  // like Gemini have no order-event WebSocket — so "will retry on next
  // reconcile" is not actually true for this failure mode, and this map
  // exists to make it true.
  const incompleteFillRetries = new Map(); // dedupKey -> attempt count
  let incompleteFillMaxRetries = 5;
  let incompleteFillRetryDelayMs = 10000; // overridable via _test.setIncompleteFillRetryTiming for fast tests
  const recentlyProcessedSellFills = createTtlStore(FILL_DEDUP_TTL_MS); // Dedup guard: prevents sell orders from being processed twice across WS/reconcile/polling
  const recentlyProcessedBuyFills = createTtlStore(FILL_DEDUP_TTL_MS); // Dedup guard: prevents buy orders from being processed twice across WS/polling (would duplicate the body at full size)
  const tpPlacementInFlight = new Set(); // Dedup guard: prevents concurrent placeBodyTp calls for the same body
  // Orphan gate (persisted in positionState.orphanGate; see src/storage/orphan-gate.js):
  // no TP, TP replacement or merge for a body a gated orphan may be selling.
  const orphanGate = createOrphanGate({ positionState, logger, exchange, productId, baseCurrency });
  const recheckOrphanGate = async () => {
    const before = JSON.stringify(orphanGate.entries());
    try {
      await recheckOrphanGateOnce();
    } finally {
      // Entries released, or maxExecuted raised, must reach disk now, not at
      // the next periodic save. saveLiveState is declared below; this only
      // runs from a reconcile tick.
      if (JSON.stringify(orphanGate.entries()) !== before) saveLiveState();
    }
  };
  const recheckOrphanGateOnce = () => orphanGate.recheck({
    getOrder: (orderId) => adapter.getOrder(orderId),
    getOpenOrders: () => adapter.getOpenOrders(productId),
    // A still-live orphan's cancel is retried with the executor's confirmed
    // cancel; an order the fund tracks as a TP is never cancelled.
    cancel: async (orderId) => (typeof orderExecutor.safeCancelOrder === 'function'
      ? orderExecutor.safeCancelOrder(orderId)
      : { cancelled: false, filled: false, filledSize: 0 }),
    isTracked: isAttachedBodyTp,
  });

  // Transition-only logging guard (#187) for bodies currently lacking a TP.
  let lastTpNeedKey = null;            // sorted body-ids currently lacking a TP

  // Race 3: Merge-snapshot maps for fills arriving after body removal during merges
  // tpOrderId → body snapshot (active during merge operation)
  const pendingMergeTpOrders = new Map();
  // Retired TP snapshots are saved with the live position for late fill recovery.
  /** @type {Map<string, import('./regime-merge-tp-snapshots').CompletedMergeTp>} */
  const completedMergeTpOrders = new Map();
  /** A sell order the body-TP booking path (live body or merge snapshot) owns. */
  const isBodyTpSellOrder = (orderId) => pendingMergeTpOrders.has(orderId)
    || completedMergeTpOrders.has(orderId)
    || isAttachedBodyTp(orderId);
  const completeMergeSnapshot = (snapshot) => {
    const orderId = snapshot.tpOrderId;
    if (!orderId) return;
    pendingMergeTpOrders.delete(orderId);
    pruneCompletedMergeTps(completedMergeTpOrders);
    if (!completedMergeTpOrders.has(orderId)) {
      completedMergeTpOrders.set(orderId, { ...snapshot, retiredAt: Date.now() });
    }
  };

  // Track TTL timers for cleanup on shutdown
  const ttlTimers = new Set();

  /**
   * Hand a closed (drained) fund to the host's onLifecycleClosed callback on the
   * next tick, so teardown never waits on the call stack that requested it.
   * The whole deferral + async callback is one tracked pending write (visible
   * to restore drains from scheduling until teardown settles), and every sync
   * throw or async rejection is contained and logged here — an unowned
   * rejection would reach the process guard and kill every fund in the process.
   */
  const scheduleLifecycleClosed = () => {
    if (!callbacks.onLifecycleClosed) return;
    fencedWrite(`engine-lifecycle-close:${fundLabel}`, async () => {
      await timersPromises.setImmediate();
      await callbacks.onLifecycleClosed();
    }).catch((err) => logger.warn(`⚠️ [${exchange}] onLifecycleClosed callback error: ${err.message}`, { error: err.message }));
  };

  // Cohesive per-fund context passed to every satellite. Live mutable runtime
  // fields are exposed as read-only getters so satellites read current state
  // without per-field closure thunks.
  // The account's fees on this fund's pair, read from the exchange (live funds only: a dry
  // run keeps its modeled rate). Refreshed at start and from the metrics tick.
  const accountFeeRate = createAccountFeeRate({ exchange, productId, config, logger, getAdapter: () => adapter });

  /** @satisfies {import('./regime-engine-context').FundContext} */
  const fundContext = {
    exchange, pair, productId, baseCurrency, fundLabel, isDryRun, config, logger,
    positionState, marketState, fillLedger, positionSizer, engineLocks, orphanGate,
    tpPlacementInFlight, pendingMergeTpOrders, completedMergeTpOrders,
    recentlyProcessedFills, recentlyProcessedBuyFills, recentlyProcessedSellFills,
    incompleteFillRetries,
    get isRunning() { return isRunning; },
    get macroRegime() { return macroRegime; },
    get productDetails() { return productDetails; },
    // cycleLifecycle is declared below; satellites only read this at runtime.
    get cycleResetGeneration() { return cycleLifecycle.getCycleResetGeneration(); },
    get flashCancelSweep() { return flashCancelSweep; },
    get lastMetricsFetchFailed() { return lastMetricsFetchFailed; },
    getAdapter: () => adapter,
    getOrderExecutor: () => orderExecutor,
    getPriceIncrement: () => priceIncrement,
    getFeeRate: () => accountFeeRate.get(),
    getTakerFeeRate: () => accountFeeRate.getTaker(),
    lookupOrNull,
    saveLiveState: () => saveLiveState(),
    placeBodyTp: (body) => placeBodyTp(body),
    cancelBodyTpForReplace: (body, context) => cancelBodyTpForReplace(body, context),
    clearDustWaitLog: (bodyId) => clearDustWaitLog(bodyId),
    saveLiveStateGuarded: (source) => saveLiveStateGuarded(source),
  };

  // State persistence (dry-run + live save/load, SIGUSR1 reload, realized-P&L refresh).
  // isExtendInFlight (regime-operator-actions) and the episode-state helpers are
  // declared later in this closure, so they are passed as thunks that resolve at
  // call time.
  const {
    restoreSavedDryRunConfig, snapshotDryRunState, saveDryRunState, saveDryRunStateGuarded, loadDryRunState,
    refreshRealizedFromCyclePairs, syncActiveCycleIdAfterRecalc, resyncLiveCycleCountersAfterRecalc,
    saveLiveState, saveLiveStateGuarded, reloadStateFromDisk, loadLiveState, flushDeferredSave,
  } = createEngineStatePersistence({
    ctx: fundContext,
    replacePositionState, createInitialPositionState,
    tpOptimizer, sizeOptimizer, regimeDetector, healthMonitor,
    isExtendInFlight: () => isExtendInFlight(),
    persistEpisodeState: () => persistEpisodeState(),
    restoreEpisodeState: (saved) => restoreEpisodeState(saved),
  });

  // APY calculation delegates to extracted module
  const calculateApyMetrics = () => _calculateApyMetrics(positionState, config, marketState);
  const initializeApyTracking = () => _initializeApyTracking(
    positionState, config, exchange,
    isDryRun ? () => orderExecutor.getFilledOrders() : undefined,
    productId
  );

  // Optimizer bridge (regime-optimizer-bridge): records body TP fills and
  // cycle closes for the TP / size optimizers and applies their adjustments
  // to the fund config. getAllocatedCapital is declared below.
  const {
    handleTpAdjustment, handleSizeAdjustment,
    recordBodyFillForOptimizer, recordCycleForSizeOptimizer,
    resaveAfterSizeOptimizerLive, resaveAfterSizeOptimizerDryRun,
  } = createOptimizerBridge({
    ctx: fundContext,
    fundEventData, tpOptimizer, sizeOptimizer, fencedWrite,
    getAllocatedCapital: () => getAllocatedCapital(),
    saveLiveStateGuarded, saveDryRunState,
  });

  // Aggressiveness controller: the recommended level, Auto-follow and the
  // Cash Pacing getters. The wallet reading matches the entry code's (the paper
  // balance in dry-run), but a failed one never counts toward SAFE mode.
  const readQuoteBalance = createQuoteBalanceReader({
    isDryRun, config, getAllocatedCapital: () => getAllocatedCapital(),
    getOrderExecutor: () => orderExecutor, getAdapter: () => uninstrumentedAdapter, lookupOrNull,
  });
  const aggressivenessController = createAggressivenessController({
    exchange, pair, isDryRun, config, logger, fundEventData,
    getPresets: getAggressivenessPresets,
    getMacroRegime: () => macroRegime,
    getAllocatedCapital: () => getAllocatedCapital(),
    getRestingHolds: () => sumRestingBuyHolds(orderExecutor),
    readSpendable: async () => {
      const balance = await readQuoteBalance(getQuoteCurrency(productId));
      const available = balance ? parseFloat(String(balance.available)) : NaN;
      return Number.isFinite(available) ? spendableQuote(available) : null;
    },
    readSavedConfig: () => getRegimeConfig(exchange, pair),
    // Re-checked under the config write lock: a manual save that turned
    // Auto-follow off after the controller's read still wins.
    saveConfig: (updates) => updateRegimeConfigIf(exchange, pair, updates,
      (saved) => saved.aggressivenessAutoFollow === true),
    emitTradeEvent: (type, ex, message, data) => tradeEvents.emitTradeEvent(type, ex, message, data),
    now: () => Date.now(),
    isRunning: () => isRunning,
  });
  // A top-level writer: it passes the backup fence and joins the fund drain.
  // Called from the macro timer, never inside the entry or ladder lock.
  const refreshAggressiveness = (/** @type {boolean} */ ok) => fencedWrite(
    `engine-aggressiveness:${fundLabel}`, () => aggressivenessController.refresh(ok),
  ).catch(err => logger.warn(`⚠️ [${exchange}] Aggressiveness refresh failed: ${err.message}`, { error: err.message }));

  const scheduleFillDriftSweep = () => {
    clearInterval(fillDriftInterval);
    fillDriftInterval = null;
    // Exchange-vs-ledger drift check. Deliberately on its own timer rather
    // than inside reconcileTick: it is a read-only network sweep and must
    // never hold the reconcile lock behind a slow or hung trade fetch.
    // 0 disables. Any positive value is clamped to a floor: the sweep is a
    // full-history exchange fetch, and a misconfigured `fillDriftSweepMs: 1`
    // would queue one every millisecond, exhausting the rate limit the trading
    // path depends on.
    const configuredSweepMs = config.fillDriftSweepMs ?? 0;
    const driftSweepMs = configuredSweepMs > 0
      ? Math.max(configuredSweepMs, MIN_FILL_DRIFT_SWEEP_MS)
      : 0;
    if (configuredSweepMs > 0 && driftSweepMs !== configuredSweepMs) {
      logger.warn(`⚠️ [${exchange}] fillDriftSweepMs ${configuredSweepMs}ms is below the ${MIN_FILL_DRIFT_SWEEP_MS}ms floor — using the floor`, {
        configured: configuredSweepMs,
        applied: driftSweepMs,
      });
    }
    if (driftSweepMs > 0) {
      fillDriftInterval = setInterval(() => {
        // A slow exchange can outlast the interval; never stack sweeps.
        // A long Crypto.com history now completes over many paced steps
        // (issue #966), so this guard also spans that whole traversal.
        if (fillDriftInFlight) return;
        fillDriftInFlight = true;
        const abort = new AbortController();
        fillDriftAbort = abort;
        sweepLedgerDrift(abort.signal)
          .catch(err => {
            logger.error(`❌ [${exchange}] Ledger drift sweep failed: ${err.message}`, { error: err.message });
          })
          .finally(() => {
            fillDriftInFlight = false;
            if (fillDriftAbort === abort) fillDriftAbort = null;
          });
      }, driftSweepMs);
    } else {
      fillDriftAbort?.abort();
    }
  };

  const installStateReloadSignal = () => {
    // SIGUSR1: reload state from disk (for applying manual state fixes without restart).
    // One listener per fund, so a single signal reloads EVERY live fund in this
    // exchange process, not just the one whose files were edited. Each fund
    // decides independently: a fund mid-fill defers (see reloadStateFromDisk)
    // while the idle ones reload — re-send the signal for the deferred fund.
    if (!isDryRun && !stateReloadSignalInstalled) {
      process.on('SIGUSR1', reloadStateFromDisk);
      stateReloadSignalInstalled = true;
    }
  };

  const restoreStartupDryRunState = () => {
    // Try to load saved dry-run state
    const loaded = loadDryRunState();
    if (!loaded) {
      logger.info(`🧪 [${exchange}] [DRY-RUN] No saved state, starting fresh`);
      replacePositionState(createInitialPositionState());
    }
  };

  /**
   * Start the regime engine
   * @returns {Promise<{success: boolean, error?: string, autoClosed?: boolean}>}
   */
  const startImpl = async () => {
    if (exchangeConfig.regime?.[LEGACY_CELESTIAL_FLAG] === false) {
      logger.warn('The Enable Celestial Bodies setting was removed. Celestial bodies are now always shown.');
    }
    if (exchangeConfig.regime?.[LEGACY_AUTO_AGGRESSIVENESS_FLAG] === true) {
      logger.warn('The Auto Aggressiveness setting was removed. Cash Pacing replaces it and is off for this fund: turn it on in the Recommended Aggressiveness panel to use it.');
    }
    logger.info(`🚀 [${exchange}] ${modeLabel}Starting regime engine for ${productId}`);

    // Fetch product increments for price tick size (affects TP price rounding).
    // A failed fetch leaves productDetails null; the metrics tick retries it.
    productDetails = await adapter.getProductIncrements(productId).catch((err) => {
      logger.warn(
        `⚠️ [${exchange}] Could not fetch product increments: ${err.message}, using default price increment (retrying every minute)`,
        { error: err.message, productId }
      );
      return null;
    });
    applyProductIncrements();
    // Before any take-profit is placed, so its fee floor uses the account's rate.
    if (!isDryRun) await accountFeeRate.refresh();

    stateRestored = false;
    // Recover state from exchange (skip in dry-run mode). The live sequence
    // lives in regime-startup-recovery (issue #1601).
    if (!isDryRun) {
      const blocked = await startupRecovery.restoreAll();
      if (blocked) return blocked;
    } else {
      restoreStartupDryRunState();
    }
    stateRestored = true;

    // If the fund restarted while DRAINING (e.g. a crash/stop interrupted
    // close()'s cancel sweep, or a rung failed to cancel before shutdown),
    // cancel any restored resting entry/ladder buy orders before auto-closing
    // or resuming the drain (#2810). TP sell orders remain untouched.
    if (positionState.lifecycle === LIFECYCLE.DRAINING && hasPendingBuyOrders()) {
      logger.info(`🧹 [${exchange}] Draining fund restarted with resting buy orders — cancelling entries and ladder rungs`);
      await runCloseBuyCancelSweep();
    }

    // Hydrate before the feed connects or any entry evaluation can run.
    hydrateDrawdownState();

    // Initialize APY tracking if not already set (preserves existing tracking from saved state)
    initializeApyTracking();

    if (autoCloseDrainedFund()) {
      return { success: true, autoClosed: true };
    }

    // Start WebSocket feed
    await connectWebSocket();

    // Start periodic metrics updates
    startMetricsUpdater();

    // Read the latest settings after the asynchronous startup work.
    if (config.macroEnabled) {
      // An instance that already exists was hydrated when the position loaded.
      if (!macroRegime) {
        macroRegime = buildMacroRegime();
        if (positionState.macroRegime) macroRegime.restoreState(positionState.macroRegime);
      }
      macroRegime.start();
    } else {
      macroRegime = null;
    }

    // Start reconciliation and state saving
    if (!isDryRun) {
      scheduleReconciliation();
      // Refresh realized P&L from buy↔sell cycle pairing on startup
      refreshRealizedFromCyclePairs();
      // Start periodic state saving for live mode (every 5 minutes)
      // Guarded: a bare `setInterval(saveLiveState, ...)` turns a full disk into
      // an uncaughtException that kills the process from a timer tick (#532).
      startStateSaveTimer(() => saveLiveStateGuarded('state-save-timer'), LIVE_STATE_SAVE_INTERVAL_MS);
      scheduleFillDriftSweep();
    } else {
      // Start periodic state saving for dry-run (every 60 seconds)
      startStateSaveTimer(() => saveDryRunStateGuarded('state-save-timer'), DRY_RUN_STATE_SAVE_INTERVAL_MS);
    }

    invalidateEntryAdmission();
    isRunning = true;

    // Recovered partial rows of a body's own buy order (#752) grow that body
    // through extendBody now that the engine is live: it cancels the body's TP
    // BEFORE growing it, so a stale TP that fills first can never book the
    // recovered quantity as zero-cost holdback.
    extendBodiesFromRecoveredBuyRows();

    // Start Gemini heartbeat to prevent order auto-cancellation.
    // Owner key: the adapter is a per-exchange singleton shared across funds,
    // and its heartbeat is refcounted per owner so stopping one fund cannot
    // kill another fund's heartbeat.
    if (!isDryRun && adapter.startHeartbeat) {
      adapter.startHeartbeat(fundLabel);
    }

    logger.info(`✅ [${exchange}] ${modeLabel}Regime engine started`);

    installStateReloadSignal();

    return { success: true };
  };

  /** @type {ReturnType<typeof startImpl> | null} */
  let startPromise = null;
  /**
   * Public start(): reentrancy-guarded wrapper around startImpl.
   *
   * isRunning is only set true near the END of startImpl (after recovery +
   * order checks), so two near-simultaneous start() calls (API double-tap)
   * could both pass an isRunning-only guard and spin up duplicate intervals /
   * WS feeds / SIGUSR1 handlers / TPs. The isStarting flag closes that window
   * without disturbing the recovery path that relies on isRunning being false
   * until ready. The try/finally is essential: startImpl awaits unguarded work
   * (startup recovery, getCurrentPrice, connectWebSocket) that can reject on a
   * transient exchange error — clearing isStarting in finally keeps a failed
   * start RETRYABLE instead of permanently bricking the engine instance (#113).
   * @returns {Promise<{success: boolean, error?: string, autoClosed?: boolean}>}
   */
  const start = async () => {
    if (isRunning || isStarting) {
      logger.warn(`⚠️ [${exchange}] ${modeLabel}Regime engine already ${isRunning ? 'running' : 'starting'}`);
      return { success: false, error: 'Engine already running' };
    }
    isStarting = true;
    // A prior stop() closed the fill gate; startup recovery books fills.
    engineLocks.openFillGate();
    try {
      startPromise = startImpl();
      return await startPromise;
    } finally {
      startPromise = null;
      isStarting = false;
    }
  };

  const stopStateSaveTimer = () => {
    clearTimeout(stateSaveStaggerTimer);
    clearInterval(stateSaveInterval);
    stateSaveStaggerTimer = null;
    stateSaveInterval = null;
  };

  /**
   * Save periodically at this fund's own phase, so funds sharing the process do
   * not fsync on the same tick (#3632). The first save comes within one interval.
   * @param {() => void} save
   * @param {number} intervalMs
   */
  const startStateSaveTimer = (save, intervalMs) => {
    stopStateSaveTimer();
    stateSaveStaggerTimer = setTimeout(() => {
      stateSaveStaggerTimer = null;
      save();
      stateSaveInterval = setInterval(save, intervalMs);
    }, computeFlushStaggerMs(fundKey(exchange, pair), intervalMs));
  };

  /**
   * Stop the regime engine
   */
  const stop = async () => {
    // Close entry admission before any await: an entry still in its balance
    // preflight must not submit once stop() has been requested (#1009).
    invalidateEntryAdmission();
    // A stop must outlive startup before releasing its resources. Failed
    // partial starts also own sockets/timers even though isRunning is false.
    if (startPromise) await startPromise.catch(() => {});
    const wasRunning = isRunning;

    logger.info(`🛑 [${exchange}] Stopping regime engine`);

    // Mark as not running FIRST to prevent callbacks from taking action
    isRunning = false;
    stopGeneration += 1;
    // A stop ends any backup hold on this fund: writers parked at the fence
    // wake into a stopping engine (fills are refused once the gate closes
    // below, and recovered on the next start) instead of waiting it out. The
    // backup window sees the released fence and refuses its pause (#1945).
    releaseBackupHold();

    // Persist-then-cleanup, with the teardown in `finally`: a throwing state
    // save used to abandon stop() before the timer/websocket cleanup below, so
    // a "stopped" engine kept ticking and kept writing. The rejection still
    // reaches callers (the backup-restore quiescence gate, issue #429) — the
    // engine is quiet, but its last state was not saved.
    try {
      // A partial recovery is not a valid snapshot: never overwrite durable
      // state merely to dispose an attempt that failed before running.
      if (!wasRunning) return;
      // A flash-cancel sweep (#1028) or close() buy-cancel sweep (#2810) routes
      // any fills it discovers through the fill gate, so let them settle before
      // the gate closes. Bounded like the fill drain; the fund drain after
      // stop() still joins their pending writes. The sweeps and the fill drain
      // share ONE fillDrainMs budget, so stop()'s waits stay inside the
      // shutdown watchdog's budget (engine-shutdown.js).
      const drainDeadline = Date.now() + fillDrainMs;
      const closeCancelSweep = cycleLifecycle.getCloseCancelSweep();
      const inFlightSweeps = [
        flashCancelSweep && { name: 'flash entry cancel', promise: flashCancelSweep },
        closeCancelSweep && { name: 'close buy cancel', promise: closeCancelSweep },
      ].filter(Boolean);
      if (inFlightSweeps.length > 0) {
        let timer;
        const settled = await Promise.race([
          Promise.all(inFlightSweeps.map(s => s.promise)).then(() => true),
          new Promise((resolve) => { timer = setTimeout(() => resolve(false), fillDrainMs); }),
        ]);
        clearTimeout(timer);
        if (!settled) {
          const names = inFlightSweeps.map(s => s.name).join(' and ');
          logger.warn(`⚠️ [${exchange}] Shutdown: ${names} still in flight after ${fillDrainMs / 1000}s — saving state anyway; startup recovery will repair`);
        }
      }
      // Let fill handlers already past their gate finish (TP placement,
      // cancel/replace) so the snapshot below includes their writes and the
      // process is not killed between ledger ingest and TP booking. New
      // top-level fills are refused first; the drain is bounded so a hung
      // exchange call cannot block shutdown.
      engineLocks.closeFillGate();
      const drain = await engineLocks.waitForFillsIdle(Math.max(0, drainDeadline - Date.now()));
      if (!drain.idle) {
        logger.warn(
          `⚠️ [${exchange}] Shutdown: ${drain.pending} fill handler(s) still in flight after ${fillDrainMs / 1000}s (orders: ${drain.orderIds.join(', ')}) — saving state anyway; startup recovery will repair`,
          { pending: drain.pending, orderIds: drain.orderIds }
        );
      }
      // Save state before stopping
      if (isDryRun) {
        dryRunState.forceSave(exchange, snapshotDryRunState(), pair);
      } else {
        // Save live state on shutdown
        saveLiveState({ force: true });
        // Force-persist the fill ledger: if the on-disk file became
        // unreadable mid-run (truncation, partial write by another tool,
        // etc.), the dirty-flag short-circuit + existsSync check would
        // skip the write, and the next cold start's load() would fail on
        // the corrupt file even though a recoverable in-memory ledger
        // existed. force=true rewrites the healthy snapshot unconditionally.
        fillLedger.persist({ force: true });
        logger.info(`💾 [${exchange}] Saved live state and fill ledger`);
      }
    } finally {
      if (stateReloadSignalInstalled) {
        process.removeListener('SIGUSR1', reloadStateFromDisk);
        stateReloadSignalInstalled = false;
      }
      // Deregister this fund from the shared heartbeat (the adapter only
      // clears the timer when no other fund still needs it). Mirrors the
      // !isDryRun condition in start() so a dry-run engine can never
      // deregister a live fund's heartbeat.
      if (!isDryRun && adapter.stopHeartbeat) {
        adapter.stopHeartbeat(fundLabel);
      }

      // Stop intervals first
      if (metricsInterval) {
        clearInterval(metricsInterval);
        metricsInterval = null;
      }
      candleWindow.reset();

      if (reconcileInterval) {
        clearInterval(reconcileInterval);
        reconcileInterval = null;
      }

      stopStateSaveTimer();

      if (fillDriftInterval) {
        clearInterval(fillDriftInterval);
        fillDriftInterval = null;
      }
      // A sweep still walking exchange history must not outlive the engine.
      if (fillDriftAbort) {
        fillDriftAbort.abort();
        fillDriftAbort = null;
      }

      // Stop macro regime
      if (macroRegime) {
        macroRegime.stop();
      }

      tailEvents.cleanup();

      // Clear engine-owned retry timers; expiring records own their own timers.
      for (const t of ttlTimers) clearTimeout(t);
      ttlTimers.clear();
      recentlyProcessedFills.clear();
      recentlyProcessedSellFills.clear();
      recentlyProcessedBuyFills.clear();
      pendingMergeTpOrders.clear();
      completedMergeTpOrders.clear();

      // Clear order executor stale timers
      if (orderExecutor.clearTimers) orderExecutor.clearTimers();

      // Disconnect WebSocket last (callbacks will check isRunning)
      if (wsFeed) {
        wsFeed.disconnect();
        wsFeed = null;
      }
    }

    logger.info(`✅ [${exchange}] Regime engine stopped`);
  };

  /**
   * Connect to WebSocket feed
   */
  const connectWebSocket = async () => {
    const credentials = adapter.loadCredentials();

    wsFeed = createWebSocketFeed(exchange, {
      productId,
      apiKey: credentials.apiKey,
      apiSecret: credentials.apiSecret,
      getCredentials: () => adapter.loadCredentials(),
      onTicker: (data) => { if (isRunning) handleTicker(data); },
      onTrade: (data) => { if (isRunning) handleTrade(data); },
      onOrderUpdate: (data) => onWsOrderUpdate(data),
      onConnect: () => {
        if (isRunning) healthMonitor.recordWsStatus(true);
      },
      onDisconnect: () => {
        if (isRunning) {
          healthMonitor.recordWsStatus(false);
          // Clear the flash-move anchor so the first tick after the gap doesn't
          // fire a spurious flash-move against a stale pre-disconnect price (#211-D).
          tailEvents.resetLastPrice();
        }
      },
      onError: (error) => {
        if (isRunning) logger.error(`❌ [${exchange}] WebSocket error: ${error.message}`, { error: error.message });
      },
    });

    wsFeed.connect();
  };

  /**
   * WebSocket order-event callback: one tracked, backup-fenced write per event.
   * @param {Object} data - Order update
   */
  const onWsOrderUpdate = (data) => {
    if (!isRunning) return;
    fencedWrite(`engine-order:${fundLabel}`, () => handleOrderUpdate(data)).catch(err => logger.error(
      `❌ [${exchange}] handleOrderUpdate error: ${err.message}`,
      { orderId: data.orderId, error: err.message }
    ));
  };

  /**
   * Handle ticker update from WebSocket
   * @param {Object} data - Ticker data
   */
  const handleTicker = (data) => {
    marketState.lastPrice = data.price;
    marketState.bid = data.bid;
    marketState.ask = data.ask;
    marketState.spread = data.ask - data.bid;
    // Carry 24h rolling volume through to the candle cache (issue #202). WS feeds
    // emit it; nullish-coalesce so a feed without it keeps the prior value.
    marketState.volume24h = data.volume24h ?? marketState.volume24h;
    marketState.lastUpdate = Date.now();

    healthMonitor.recordTickerUpdate();

    // Process tail event checks
    tailEvents.processTicker(data, marketState.atr1m);

    // Ticker-driven work is skipped, not queued, while a backup holds the
    // fund's files (#1945): the next tick after release re-evaluates it.
    const backupFenced = engineLocks.isBackupFenced();

    // Evaluate entry trigger (fire-and-forget, catch to prevent unhandled rejection)
    if (!backupFenced) {
      fencedWrite(`engine-entry:${fundLabel}`, () => evaluateEntryTrigger()).catch(err => logger.warn(
        `⚠️ [${exchange}] Entry evaluation failed: ${err.message}`,
        { error: err.message }
      ));
    }

    // In dry-run mode, check if any orders should fill based on current price
    if (isDryRun && !backupFenced) {
      orderExecutor.checkTpFills(data.price);
      orderExecutor.checkEntryFills(data.price);
    }

    // Value the held position once, on the server (#2642): the admin reads
    // position.unrealizedPnL instead of recomputing it.
    positionState.unrealizedPnL = valueHeldPosition(positionState, data.price).unrealizedPnL;

    // Emit throttled status update
    const now = Date.now();
    if (callbacks.onStatusUpdate && now - lastStatusUpdate >= STATUS_UPDATE_INTERVAL) {
      lastStatusUpdate = now;
      publishTick();
    }
  };

  /** One 1 Hz tick: sample the market, then push the status if the gateway needs it. */
  const publishTick = () => {
    // Not only for display: risk limits and dry-run saves read these figures.
    refreshRealizedFromCyclePairs();
    callbacks.onMarketSample?.({ market: marketState, regime: regimeDetector.getState() });
    const demand = callbacks.getStatusDemand?.() ?? 'stream';
    if (demand === 'none') return;
    const signature = demand === 'changes' ? runningFundSignature({ orderExecutor, positionState }) : null;
    if (signature !== null && signature === pushedSignature) return;
    callbacks.onStatusUpdate(getState());
    pushedSignature = signature;
  };

  /**
   * Handle trade from WebSocket
   * @param {Object} data - Trade data
   */
  const handleTrade = (data) => {
    // Update lastPrice from trade data (fallback when ticker isn't providing updates)
    if (data.price && data.price > 0) {
      marketState.lastPrice = data.price;
      marketState.lastUpdate = Date.now();
    }

    marketState.tradeImbalance = tradeWindow.add(data, Date.now());
  };

  /** The fund's saved entry or ladder row for an order, if it has one. */
  const findSavedEntry = (orderId) => [
    ...(positionState.pendingEntryOrders || []), ...(positionState.pendingLadderOrders || []),
  ].find(o => o.orderId === orderId);

  /**
   * Handle order update from WebSocket. Only a terminal update for an order
   * this fund already tracks is acted on. Open, queued and partial updates
   * (including the snapshot sent on every connect) are left to polling.
   * @param {Object} data - Order data
   */
  const handleOrderUpdate = async (data) => {
    healthMonitor.recordOrderUpdate();
    if (!isTerminalStatus(data)) return;
    // The user channel reports every order on the product: the operator's own
    // trades, other tools, and live orders seen by a dry-run fund. Booking those
    // would turn a manual buy into a body with a take-profit. It can also report
    // this fund's order before its placement has been recorded; booking a TP
    // sale then would mark it untracked. Polling settles that one.
    const savedEntry = findSavedEntry(data.orderId);
    if (!savedEntry && !isBodyTpSellOrder(data.orderId)) {
      logger.info(`ℹ️ [${exchange}] WS ${data.status} for ${data.side} ${data.orderId}: not an order this fund tracks — not booked from the WebSocket`,
        { orderId: data.orderId, status: data.status, filledSize: data.filledSize });
      return;
    }
    // The client order id identifies a Manual Trades recovery buy the exchange
    // reports before its placement call returns an order id (issue #3128).
    const identity = data.clientOrderId ? { clientOrderId: data.clientOrderId } : {};
    // Booking drops a take-profit from tracking before its final cleanup; mark
    // the order settled so that cleanup does not report it as an orphan.
    orderExecutor.markSettled(data.orderId);

    if (isCancelledStatus(data)) {
      // Polling may already know of a larger fill than this update reports, or
      // the update may carry no size. Keep the order tracked for polling then.
      const tracked = orderExecutor.getPendingOrdersList().find(o => o.orderId === data.orderId);
      if (!(data.filledSize >= Math.max(tracked?.filledSize || 0, savedEntry?.knownFilledSize || 0))) return;
      // A cancelled order with a fill still bought/sold that filled portion.
      // Route it through handleOrderFill BEFORE dropping tracking so the fill
      // isn't lost — otherwise the asset sits untracked (the polling path's
      // handleCancelledOrder already does this; the WS path previously didn't,
      // losing fills on exchanges with no order-events WS fallback) (issue #107 M3).
      if (data.filledSize > 0) {
        // A cancel-AFTER-FULL-fill (completionPercentage >= 100) is a TERMINAL
        // fill, not a partial — route it as FILLED so a fully-filled body TP
        // completes instead of being relisted as a residual body. Only treat it
        // as partial when it's genuinely under-filled. Mirrors the polling path,
        // which checks completionPercentage >= 100 before CANCELLED (issue #107).
        const fullyFilled = isFilledStatus(data);
        logger.warn(`⚠️ [${exchange}] WS ${data.status} ${data.orderId} with ${data.filledSize} ${fullyFilled ? 'full' : 'partial'} fill — routing through handleOrderFill before dropping tracking`);
        await handleOrderFill(normalizeOrderStatusToFillData(data.orderId, data.side, data, identity));
      }
      orderExecutor.handleOrderCancel(data.orderId);
      if (data.filledSize > 0) {
        retireTrackedEntry(data.orderId);
      } else if (savedEntry) {
        // Settle an empty cancel as polling does: losing the last ladder rung
        // of a flat fund also ends the ladder.
        handleEntryCancelled(data.orderId);
        saveLiveState();
      }
    } else {
      await handleOrderFill(normalizeOrderStatusToFillData(data.orderId, data.side, data, identity));
    }
  };

  const { recoverUnbookedOwnedEntryTranches, sealLegacyClosure } = createEntryTrancheRecovery({ ctx: fundContext });

  // The booking paths call back into fill dispatch for execution discovered
  // during a TP cancel. Late calls also read the active placement functions.
  const { handleBuyOrderFill, retireTrackedEntry } = createBuyBooking({
    ctx: fundContext,
    completeMergeSnapshot,
    bookMergeTpCancelExecution: (body, snapshot, execution, context) =>
      bookMergeTpCancelExecution(body, snapshot, execution, context),
    placeBodyTpWithRetry: (body, context) => placeBodyTpWithRetry(body, context),
    sizeBodyTpAt: (body, price) => sizeBodyTpAt(body, price),
    calculateDynamicTpPercent: () => calculateDynamicTpPercent(),
    saveLiveStateGuarded,
  });
  const { handleOrderFill, cancelBodyTpForReplace, knownTpCancelExecution, bookTpCancelExecution, bookMergeTpCancelExecution } =
    createFillHandler({
      ctx: fundContext,
      FillValidationError,
      isBodyTpSellOrder, fencedWrite, handleBuyOrderFill, completeMergeSnapshot,
      getManualTradeStore: () => callbacks.getManualTradeStore?.(),
      handleSellOrderFill: (fillData, dedupRef, keepEntryTracked, evidence) =>
        handleSellOrderFill(fillData, dedupRef, keepEntryTracked, evidence),
    });

  /** Derive the price tick from the loaded product increments and hand it to the executor. */
  const applyProductIncrements = () => {
    if (productDetails?.quoteIncrement) {
      priceIncrement = parseFloat(productDetails.quoteIncrement) || 0.01;
      logger.info(`📏 [${exchange}] Price increment: ${priceIncrement}`);
    }
    orderExecutor.setPriceIncrement(priceIncrement);
  };

  // While the start-time fetch is missing, the metrics tick retries it; once
  // loaded the adapter's own cache serves every later read.
  let productIncrementsRetryInFlight = false;
  const retryMissingProductIncrements = async () => {
    if (productDetails || productIncrementsRetryInFlight) return;
    productIncrementsRetryInFlight = true;
    try {
      const increments = await adapter.getProductIncrements(productId);
      if (!productDetails && increments) {
        productDetails = increments;
        applyProductIncrements();
      }
    } catch {
      // Still unavailable: stay on the default tick and try again next tick.
    } finally {
      productIncrementsRetryInFlight = false;
    }
  };

  /**
   * Start periodic metrics updater
   */
  const startMetricsUpdater = () => {
    // A stalled exchange can outlast the interval (each candle request may take
    // minutes with retries); never stack metrics runs on top of each other.
    let metricsInFlight = false;
    // updateMetrics is async and awaits exchange/order calls that can reject;
    // an unhandled rejection in a bare interval callback would crash the
    // process, so guard every invocation.
    const runMetrics = () => {
      if (metricsInFlight) return;
      metricsInFlight = true;
      fencedWrite(`engine-metrics:${fundLabel}`, async () => {
        await updateMetrics();
        // A live fund continues its drain after each reconcile pass.
        if (isDryRun && isRunning) await continueDrain();
      })
        .catch((err) =>
          logger.error(`❌ [${exchange}] Metrics update crashed: ${err.message}`, { error: err.message })
        )
        .finally(() => {
          metricsInFlight = false;
        });
    };
    metricsInterval = setInterval(() => {
      retryMissingProductIncrements();
      if (!isDryRun) accountFeeRate.refresh();
      runMetrics();
    }, METRICS_INTERVAL_MS);
    // Initial update
    runMetrics();
  };

  /**
   * Fetch and update the ATH (All-Time High) from daily candles, once a day.
   * Every mode keeps it fresh: a one-off ladder from the fund page needs it
   * even while the saved mode is single orders.
   *
   * The first scan reads the full history. `athLastUpdate` is set only once
   * every page was read; until then the ladder treats the ATH as unknown
   * (isAthKnown in ladder-admission.js): a high from part of the history would
   * put the ladder floor too low. Once a complete ATH is known (this process or
   * the saved `athCache`), only the days since `athLastUpdate` are read, and a
   * failed read leaves both values as they were.
   */
  const updateATH = async () => {
    // A restored or day-old ATH still has to follow the current price.
    marketState.athDistance = ladderCalculator.calculateATHDistance(marketState.lastPrice, marketState.ath);

    // Prevent concurrent ATH backfills
    if (athUpdateInProgress) return;

    // Check if ATH data is fresh enough (refresh daily)
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    if (marketState.athLastUpdate && (now - marketState.athLastUpdate) < dayMs) {
      return;
    }

    athUpdateInProgress = true;

    const fetchAndComputeATH = async () => {
      // 300 days is the most every exchange returns per request (Crypto.com's cap).
      const pageSec = 300 * 24 * 60 * 60;
      const maxPages = 20;
      const initialWaveSize = 2;
      const waveSize = 4;
      const daySec = 24 * 60 * 60;
      // A complete ATH only needs the days since it was read, plus two for late
      // or revised bars. Whole UTC days, so the oldest window holds a daily bar.
      const known = marketState.ath > 0 && marketState.athLastUpdate > 0;
      const lowerSec = known ? (Math.floor(marketState.athLastUpdate / 1000 / daySec) - 2) * daySec : -Infinity;

      const allCandles = [];
      let endSec = Math.floor(now / 1000);
      let oldestMs = Infinity;
      let failed = false;
      let done = false;

      let page = 0;
      while (!done && page < maxPages && endSec > lowerSec) {
        const currentWaveSize = Math.min(page === 0 ? initialWaveSize : waveSize, maxPages - page);
        const waveWindows = [];
        for (let i = 0; i < currentWaveSize && endSec > lowerSec; i++) {
          const startSec = Math.max(endSec - pageSec, lowerSec);
          waveWindows.push({ startSec, endSec });
          endSec = startSec;
        }
        page += waveWindows.length;

        const waveResults = await Promise.all(
          waveWindows.map(({ startSec, endSec: winEndSec }) =>
            adapter.getCandles(productId, startSec, winEndSec, 'ONE_DAY')
              .then(batch => ({ batch, err: null }), err => ({ batch: null, err }))
          )
        );

        for (const { batch, err } of waveResults) {
          if (err) {
            logger.warn(`⚠️ [${exchange}] Failed to fetch ATH data, retrying on the next metrics update: ${err.message}`, { error: err.message });
            failed = true;
            done = true;
            break;
          }

          // Recent days always have candles, so a refresh that gets none has failed.
          if (known && !batch?.some(c => c.high > 0)) {
            logger.warn(`⚠️ [${exchange}] ATH refresh got no usable candles, retrying on the next metrics update`);
            failed = true;
            done = true;
            break;
          }

          // A short page is not the end of the history; only a page with nothing
          // older is. Gemini returns the same candles for every range.
          const batchOldestMs = Math.min(...(batch || []).map(c => c.timestamp));
          if (!batch?.length || !(batchOldestMs < oldestMs)) {
            done = true;
            break;
          }
          allCandles.push(...batch);
          oldestMs = batchOldestMs;
        }
      }

      // A refresh stopped by the page limit has not covered the gap.
      if (known && !done && endSec > lowerSec) {
        logger.warn(`⚠️ [${exchange}] ATH refresh hit the page limit before covering the gap, keeping the previous ATH`);
        failed = true;
      }

      // One malformed candle must not turn the whole maximum into NaN.
      const fetchedAth = ladderCalculator.calculateATHFromCandles(allCandles.filter(c => c.high > 0));
      if (!(fetchedAth > 0) || (known && failed)) return;

      const ath = known || failed ? Math.max(marketState.ath, fetchedAth) : fetchedAth;
      const athDistance = ladderCalculator.calculateATHDistance(marketState.lastPrice, ath);

      marketState.ath = ath;
      marketState.athDistance = athDistance;
      if (failed) return;
      marketState.athLastUpdate = now;

      const distancePct = (Math.abs(athDistance) * 100).toFixed(1);
      logger.info(`📊 [${exchange}] ATH updated: ${fmtPrice(ath)} (${allCandles.length} candles), current price ${athDistance < 0 ? `${distancePct}% below` : `${distancePct}% above`} ATH`);
    };

    await fetchAndComputeATH().finally(() => {
      athUpdateInProgress = false;
    });
  };

  /**
   * Seed the risk manager's trackers from the persisted snapshot once
   * per engine instance, so a restart keeps an active pause and the peak.
   */
  let drawdownStateHydrated = false;
  const hydrateDrawdownState = (saved = positionState.drawdownGuard) => {
    if (drawdownStateHydrated) return;
    drawdownStateHydrated = true;
    riskManager.restoreState(saved);
  };

  /** Restore durable episode markers once during state loading, before recovery saves. */
  const restoreEpisodeState = (saved) => {
    if (!saved) return;
    hydrateDrawdownState(saved.drawdownGuard);
    entryEvaluator.restoreAnnouncedCaps(saved.announcedCaps);
    if (typeof saved.lastHourlySummaryEventAt === 'number' && Number.isFinite(saved.lastHourlySummaryEventAt)) {
      lastHourlySummaryEventAt = saved.lastHourlySummaryEventAt;
    }
  };

  /** Mirror all restart-sensitive episodes on every save, including shutdown. */
  const persistEpisodeState = () => {
    persistDrawdownState();
    positionState.announcedCaps = entryEvaluator.getAnnouncedCaps();
    positionState.lastHourlySummaryEventAt = lastHourlySummaryEventAt;
  };

  /** Mirror the tracker into positionState (persisted with regime-state.json). */
  const persistDrawdownState = () => {
    const snapshot = riskManager.getPersistedState();
    positionState.drawdownGuard = snapshot;
    positionState.maxDrawdownSeen = snapshot.maxDrawdownSeen;
  };

  /** Tell the operator that drawdown stopped new buys, or no longer does. */
  const announceDrawdownTransition = (result) => {
    const limitPercent = config.maxDrawdownPercent;
    if (result.isPaused) {
      tradeEvents.drawdownPause(exchange, {
        drawdownPercent: result.drawdownPercent,
        limitPercent,
        // A depleted pause has no start time, so the timed reset never ends it.
        resetHours: result.drawdownPausedAt ? config.drawdownResetHours : 0,
        equityDepleted: riskManager.getState().equityDepleted,
      }, fundEventData);
    } else if (result.pauseEndedBy) {
      tradeEvents.drawdownResumed(exchange, {
        reason: result.pauseEndedBy,
        drawdownPercent: result.drawdownPercent,
        limitPercent,
        resetHours: config.drawdownResetHours,
      }, fundEventData);
    }
  };

  /**
   * Evaluate the maxDrawdownPercent guard (issue #693). Runs once per metrics
   * tick, independent of candle fetches (it needs only the live mark price).
   * checkAllCaps / canPlaceEntry and the ladder guard read the resulting pause
   * on every subsequent entry evaluation. Equity unit: computeFundEquity.
   * @returns {Object|null} updateDrawdown result, or null when no price yet
   */
  const refreshDrawdownGuard = () => {
    hydrateDrawdownState();
    const price = marketState.lastPrice;
    if (!(price > 0)) return null;
    // A fill / merge / reset mid-flight can leave bodies and the ledger out of
    // step (e.g. a TP's body already removed but its sell not yet paired),
    // which would read as a transient equity drop. Skip this sample; the
    // previous pause state stands until the next tick.
    if (engineLocks.isMutatingPosition()) return null;
    // realizedPnL / realizedAssetPnL are derived lazily from the ledger; refresh
    // them so a just-filled TP's proceeds and holdback are in the equity.
    refreshRealizedFromCyclePairs();
    const { equity, capitalBase } = computeFundEquity(positionState, config, price);
    const wasPaused = riskManager.getState().isDrawdownPaused;
    const result = riskManager.updateDrawdown(equity, capitalBase);
    persistDrawdownState();
    if (result.isPaused !== wasPaused) {
      // Flush a pause-state transition to disk now, so a crash before the
      // 5-minute save timer cannot restart the engine without the pause.
      // Saved before the alert, so a restart does not repeat it.
      if (!isDryRun) saveLiveStateGuarded('drawdown-guard');
      announceDrawdownTransition(result);
    }
    return result;
  };

  /**
   * Update volatility metrics via REST API
   */
  const updateMetrics = async () => {
    // Check health status (allows auto-recovery from SAFE mode). Pass the live
    // open-order count so a flat engine is exempt from the stale-orders check
    // (issue #211-A) — nothing can go stale when there are no resting orders.
    healthMonitor.checkHealth({ openOrderCount: orderExecutor.getPendingCounts().total });

    // Drawdown guard first — before the candle fetch can early-return, so a
    // candle-endpoint outage never silently disables it.
    refreshDrawdownGuard();

    // Fetch candles with error handling - metrics update is non-critical
    let fetchFailed = false;

    const { candles1m, candles5m } = await candleWindow.refresh(adapter, productId).catch(err => {
      logger.warn(`⚠️ [${exchange}] Metrics update failed (using cached): ${err.message}`, { error: err.message });
      fetchFailed = true;
      return { candles1m: [], candles5m: [] };
    });
    lastMetricsFetchFailed = fetchFailed;

    // If fetch failed, skip metrics update but continue with regime classification using cached values
    if (fetchFailed) {
      // Still log hourly summary with cached metrics
      logHourlySummary();
      // Placing a TP needs no candle data (falls back to tpMinPercent), so the
      // candle-fetch failure must NOT block the TP-replacement safety net — a
      // body whose TP placement failed would otherwise have no resting sell for
      // as long as the candle endpoint errors, even with a healthy order API.
      // The reconcile loop only repairs bodies that already HAVE a tpOrderId,
      // so this is the only path that covers a missing TP (issue #107 M4).
      await ensureTakeProfitPlaced();
      return;
    }

    applyMarketMetrics(marketState, candles1m, candles5m, config);

    // Feed volatility data to TP optimizer for continuous vol-based sampling
    if (config.tpAutoManaged && marketState.atr5m > 0 && marketState.lastPrice > 0) {
      const volAdj = tpOptimizer.recordVolatilitySample({
        atr5m: marketState.atr5m,
        lastPrice: marketState.lastPrice,
      });
      if (volAdj) handleTpAdjustment(volAdj);
    }

    // Update ATH for ladder mode (daily refresh) - run async to avoid blocking metrics interval
    updateATH().catch(err => logger.warn(`⚠️ [${exchange}] ATH update failed: ${err.message}`, { error: err.message }));

    // Classify regime with updated metrics
    regimeDetector.classify(marketState);

    // Update stale order timeout based on regime
    // HARVEST: normal timeout (1.0x)
    // CAUTION: faster repricing (0.7x) - uncertain markets need quicker adjustments
    // TREND: fastest repricing (0.5x) - trending markets move quickly
    if (orderExecutor.capabilities?.liveReconciliation) {
      const regime = regimeDetector.getMode();
      const multiplier = regime === 'CAUTION' ? 0.7 : regime === 'TREND' ? 0.5 : 1.0;
      orderExecutor.setStaleTimeoutMultiplier(multiplier);
    }

    // Log hourly summary
    logHourlySummary();

    // Place TP order if we have a position but no active TP order (e.g., after recovery)
    await ensureTakeProfitPlaced();
  };

  /**
   * Auto-consolidate one stranded sub-min "dust" body per cycle (#189). A body
   * whose entire qty rounds below the exchange minimum can never get a TP placed,
   * so it would otherwise sit idle forever with its value stranded. Fold it into
   * the NEAREST other body (by avg price) via the locked merge primitive so the
   * combined qty can clear the minimum and get a TP. Merging into the nearest
   * body (rather than relying on tpPrice ordering) also handles the all-dust case
   * — two sub-min bodies with no resting TP still merge and accumulate.
   *
   * Deferred (not failed) while a merge/reconcile is in flight, so it never sets
   * the failure cooldown just because the engine was momentarily busy; a genuine
   * merge failure (e.g. target TP partially filled) backs off for a few minutes
   * so it doesn't re-attempt and re-log every cycle.
   */
  const consolidateDustBodies = async () => {
    if (isDryRun || !productDetails?.baseMinSize) return;
    if (engineLocks.isMutatingPosition()) return; // busy → retry next tick (no cooldown)
    if (Date.now() < dustMergeRetryAfter) return;        // backing off after a failed attempt
    const bodies = positionState.celestialBodies || [];
    if (bodies.length < 2) return;
    const baseMinSize = parseFloat(productDetails.baseMinSize);
    const baseIncrement = parseFloat(productDetails.baseIncrement) || 0.00000001;

    const feeRate = accountFeeRate.get();
    // A body a gated orphan may be selling is never merged, as dust or as
    // the target (the merge would need a new TP for it); skipped, not failed.
    const mergeable = bodies.filter(b => !orphanGate.blocks(b.id));
    const dust = mergeable.find(b => isStrandedDustBody(b, baseMinSize, baseIncrement, {
      effectiveMaxTpPct: config.tpMaxPercent * (celestialHierarchy.getTierConfig(b.tier)?.tpMaxScale || 1),
      feeRate,
    }));
    if (!dust) return;

    // Pick the nearest OTHER body by avg price as the merge target.
    let target = null;
    let bestDist = Infinity;
    for (const b of mergeable) {
      if (b.id === dust.id) continue;
      const dist = Math.abs((b.avgPrice || 0) - (dust.avgPrice || 0));
      if (dist < bestDist) { bestDist = dist; target = b; }
    }
    if (!target) return;
    // Busy, not failed: a TP placement for either body refuses the merge.
    if (tpPlacementInFlight.has(dust.id) || tpPlacementInFlight.has(target.id)) return;

    const result = await manualMergeBody(dust.id, { targetId: target.id, label: 'Auto-consolidation (dust)' })
      .catch((err) => ({ success: false, message: err.message }));
    if (!result.success) {
      dustMergeRetryAfter = Date.now() + 300000; // 5 min backoff (bounds failure re-log)
      logger.warn(`⚠️ [${exchange}] Dust auto-consolidation deferred: ${result.message}`);
    }
  };

  // When the TP safety net started deferring to a mutation, and when it last
  // said so. A stuck lock flag would otherwise leave bodies without TPs silently.
  let tpSafetyNetDeferredSince = null;
  let tpSafetyNetDeferredWarnedAt = 0;
  let tpSafetyNetInFlight = false;
  const warnIfTpSafetyNetDeferredLong = () => {
    const now = Date.now();
    tpSafetyNetDeferredSince ??= now;
    if (now - tpSafetyNetDeferredSince < TP_SAFETY_NET_DEFERRED_WARN_MS) return;
    if (now - tpSafetyNetDeferredWarnedAt < TP_SAFETY_NET_DEFERRED_WARN_MS) return;
    tpSafetyNetDeferredWarnedAt = now;
    const flags = engineLocks.getFlags();
    const busy = [
      ...(flags.mergeInProgress ? ['merge'] : []),
      ...(flags.reconcileInProgress ? ['reconcile'] : []),
      ...(flags.fillInProgress > 0 ? [`${flags.fillInProgress} fill(s)`] : []),
    ].join(', ') || 'a mutation';
    logger.warn(
      `⚠️ [${exchange}] TP safety net deferred for ${Math.round((now - tpSafetyNetDeferredSince) / 60000)} min by an in-progress ${busy} — bodies without a TP stay unprotected until it clears`,
      { deferredMs: now - tpSafetyNetDeferredSince, busy }
    );
  };

  /**
   * Place a TP for any held position that lacks a resting sell order. Extracted
   * from updateMetrics so it can run even when candle fetch fails (TP placement
   * doesn't need candles). No-op in dry-run or when fully covered.
   */
  const ensureTakeProfitPlaced = async () => {
    if (isDryRun || positionState.totalAsset <= 0) return;
    // The metrics tick and the post-reconcile call can overlap; one pass at a
    // time, so two never place TPs for the same bodies (#2486).
    if (tpSafetyNetInFlight) return;
    // A merge, reconcile or fill in flight can leave a body without a TP for
    // an await — a roll-up clears the source's tpOrderId before removing the
    // source — and re-places the right TP itself. Placing one here in that
    // window orphans it (Coinbase BTC-USDC, 2026-11-21). Retry next tick.
    if (engineLocks.isMutatingPosition()) {
      warnIfTpSafetyNetDeferredLong();
      return;
    }
    tpSafetyNetDeferredSince = null;
    tpSafetyNetInFlight = true;
    try {
      await runTpSafetyNet();
    } finally {
      tpSafetyNetInFlight = false;
    }
  };

  /** The safety net's pass itself; only ensureTakeProfitPlaced calls it. */
  const runTpSafetyNet = async () => {
    // Recover stranded sub-min dust first so a merged body gets its TP below.
    await consolidateDustBodies();
    const bodies = positionState.celestialBodies || [];
    const bodiesWithoutTp = bodies.filter(b => !b.tpOrderId);
    // Only bodies are ever given a TP: asset no body owns is never sold
    // automatically (#2576), so a fund with no bodies places nothing.
    if (bodiesWithoutTp.length > 0) {
      // Log only when the set of TP-needing bodies changes — a body stuck below
      // the exchange min (see placeBodyTp) otherwise re-logs every cycle.
      const tpNeedKey = bodiesWithoutTp.map(b => b.id).sort().join(',');
      if (tpNeedKey !== lastTpNeedKey) {
        logger.info(`📝 [${exchange}] Position without TP order detected — bodies=${bodies.length} (${bodiesWithoutTp.length} need TP: ${bodiesWithoutTp.map(b => b.id.slice(-8)).join(',')}), avgCost=${fmtPrice(positionState.avgCostBasis)}, cycleBuys=${positionState.cycleBuys}`);
        lastTpNeedKey = tpNeedKey;
      }
      // A merge can start inside any one body's placement await; stop the
      // pass as soon as one does (placeTakeProfitOrder re-checks per body).
      await placeTakeProfitOrder({ yieldWhile: () => engineLocks.isMutatingPosition() });
    } else {
      lastTpNeedKey = null;
    }
  };

  // Detect-only ledger drift sweep and position-coverage check
  // (regime-drift-monitor). Owns the published `fillDrift` / `positionCoverage`
  // verdicts; the sweep's cadence stays here (scheduleFillDriftSweep).
  const driftMonitor = createDriftMonitor({
    ctx: fundContext,
    getManualTradeStore: () => callbacks.getManualTradeStore?.(),
  });
  const { sweepLedgerDrift } = driftMonitor;

  /**
   * Schedule periodic reconciliation
   */
  const scheduleReconciliation = () => {
    clearInterval(reconcileInterval);
    reconcileInterval = setInterval(() => {
      // A tick that lands under a backup fence is skipped, like a busy lock.
      if (engineLocks.isBackupFenced()) return;
      fencedWrite(`engine-reconcile:${fundLabel}`, reconcileThenEnsureTp)
        .catch((err) => logger.error(`❌ [${exchange}] TP safety net after reconcile failed: ${err.message}`, { error: err.message }));
    }, config.reconcileIntervalMs);
  };

  /**
   * One reconcile pass, then the TP safety net (#2486), then the recovery
   * pass. The metrics and reconcile intervals start in the same tick and stay
   * phase-locked, so the metrics tick's safety net always found the
   * multi-second reconcile lock held and never ran. Running it here, once the
   * pass settles, covers it. The recovery pass runs here for the same reason.
   */
  const reconcileThenEnsureTp = async () => {
    try {
      await reconcileTick();
    } catch (err) {
      logger.error(`Reconcile failed: ${err.message}`);
    }
    // withReconcileLock attaches its release to the pass's promise before
    // returning it, so that release runs before this await resumes and the
    // lock is already free here.
    if (!isRunning) return;
    await ensureTakeProfitPlaced();
    if (!isRunning) return;
    try {
      await runRecoveryPass();
    } catch (err) {
      logger.error(`❌ [${exchange}] Recovery pass failed: ${err.message}`, { error: err.message });
    }
    if (!isRunning) return;
    // Last, so a slow manual-order lookup never delays the engine's own TPs.
    try {
      await callbacks.settlePendingManualTrades?.(() => isRunning);
    } catch (err) {
      logger.error(`❌ [${exchange}] Pending manual trade check failed: ${err.message}`, { error: err.message });
    }
    if (!isRunning) return;
    try {
      await continueDrain();
    } catch (err) {
      logger.error(`❌ [${exchange}] Could not close the drained fund (will retry): ${err.message}`, { error: err.message });
    }
  };

  // Take-profit placement (regime-tp-placement): the dynamic TP percent, the
  // per-body TP (sized after the tier holdback) with its single retry, and
  // placeTakeProfitOrder, which places every body's missing TP. Owns the
  // dust-wait log throttle (`dustWaitLoggedQty`) internally.
  const {
    calculateDynamicTpPercent, placeBodyTp, placeBodyTpWithRetry, placeTakeProfitOrder,
    planBodyTp, sizeBodyTpAt, sellFeeRateFor, linkBodyBuysToTp,
    clearDustWaitLog, getDustWaitLoggedQty, setDustWaitLoggedQty,
  } = createTpPlacement({
    ctx: fundContext,
    regimeDetector,
    saveLiveStateGuarded,
  });

  // Cycle turnover and the drain/close lifecycle (regime-cycle-lifecycle):
  // resetCycle and the owed-reset catch-up, the drain/close buy-cancel sweeps,
  // close() and reactivate(). Owns cycleResetGeneration and the in-flight
  // close cancel sweep. entryEvaluator is declared below; only a reset reads it.
  const cycleLifecycle = createCycleLifecycle({
    ctx: fundContext,
    fundEventData, riskManager,
    getEntryEvaluator: () => entryEvaluator,
    getStopGeneration: () => stopGeneration,
    fencedWrite, invalidateEntryAdmission, scheduleLifecycleClosed,
    getManualTradeStore: () => callbacks.getManualTradeStore?.(),
    saveLiveState, saveLiveStateGuarded, saveDryRunState,
  });
  const {
    completeOwedCycleReset, resetCycle, resetCycleLocked,
    hasPendingBuyOrders, autoCloseDrainedFund, continueDrain, sweepLadderOrdersForDrain, runCloseBuyCancelSweep,
    close, reactivate,
  } = cycleLifecycle;

  /**
   * Log hourly summary
   */
  const logHourlySummary = () => {
    const now = Date.now();
    if (now - lastHourlySummaryEventAt < HOURLY_SUMMARY_EVENT_MS) return;
    lastHourlySummaryEventAt = now;
    const regime = regimeDetector.getMode();
    const counts = orderExecutor.getPendingCounts();
    const riskSummary = riskManager.getSummary(positionState);

    logger.info(
      `📊 [${exchange}] ${modeLabel}Hour: regime=${regime} entries=${counts.entries} ` +
      `exposure=${riskSummary} ` +
      `atr=${fmtPrice(marketState.atr1m)} vol=${marketState.realizedVol.toFixed(2)}%`
    );

    if (orphanGate.entries().length > 0) {
      logger.warn(`🚧 [${exchange}] Orphan gate: ${orphanGate.entries().length} order(s) — no TP, TP replacement or merge for the bodies each names; every other body trades normally: ${orphanGate.describe()}`);
    }

    const drawdown = (riskManager.getState().currentDrawdownPercent || 0).toFixed(1);
    tradeEvents.regimeHourlySummary(exchange, regime, counts.entries, riskSummary, drawdown, fundEventData);
  };

  // Set up dry-run callbacks now that all functions are defined
  if (isDryRun) {
    const { onBuyFill, onSellFill } = createDryRunFillHandlers({
      ctx: fundContext,
      celestialHierarchy, tradeEvents,
      resetCycle, recordBodyFillForOptimizer, recordCycleForSizeOptimizer,
      saveDryRunState, resaveAfterSizeOptimizerDryRun,
      roundPrice, roundAsset, roundUSDC, fmtPrice, calculateDynamicTpPercent,
    });
    // The executor fires these without awaiting them; pass the backup fence
    // like every other fill writer (#1945) and contain a rejection here.
    const fencedDryRunFill = (side, handler) => (...args) => fencedWrite(`engine-dry-run-fill:${fundLabel}`, () => handler(...args))
      .catch((err) => logger.error(`❌ [${exchange}] ${modeLabel}Dry-run ${side} fill handling failed: ${err.message}`, { side, error: err.message }));
    dryRunCallbacks.onBuyFill = fencedDryRunFill('buy', onBuyFill);
    dryRunCallbacks.onSellFill = fencedDryRunFill('sell', onSellFill);
  }

  // Set up live mode fill detection callback (backup for when WebSocket misses fills)
  if (!isDryRun) {
    liveCallbacks.onFillDetected = (orderId, status) => fencedWrite(`engine-fill:${fundLabel}`, async () => {
      // Partial-fill detection from polling reuses this callback. Dedup
      // on the (orderId, filledSize) tuple so a partial fill that grows
      // (e.g. 0.02 → 0.05 → 0.08) is processed once per advance instead
      // of being swallowed by orderId-only dedup. Terminal full-fill
      // callbacks keep orderId-only dedup since filledSize is final.
      // A terminal buy (including CANCELLED with an already-booked partial)
      // still needs retirement even when its cumulative fill size is unchanged.
      const isTerminal = isTerminalStatus(status);
      const terminalBuy = status.side?.toLowerCase() === 'buy' && isTerminal;
      const dedupKey = makeFillDedupKey(orderId, status.isPartialFill && !terminalBuy, status.filledSize);
      if (recentlyProcessedFills.has(dedupKey)) {
        logger.warn(`⚠️ [${exchange}] Duplicate fill callback for ${dedupKey}, skipping`);
        return;
      }
      recentlyProcessedFills.add(dedupKey);
      logger.info(`🔄 [${exchange}] Processing fill detected via polling: ${orderId} side=${status.side}${status.isPartialFill ? ' [PARTIAL]' : ''}`);
      // Convert status to the format handleOrderFill expects. isPartialFill
      // must propagate so handleOrderFill's cancelPartialFillOrder guard
      // (and partial-fill branch dedup) fires for polling-detected partials.
      const fillData = normalizeOrderStatusToFillData(orderId, status.side, status, {
        ...(!status.status && !isFilledStatus(status) && { status: 'FILLED' }),
        placedAt: status.placedAt, // Passed from order executor for fill time tracking
        isPartialFill: status.isPartialFill === true,
      });
      // handleOrderFill awaits network and persistence work. On failure,
      // DELETE this outer polling dedup key so a still-pending order (a
      // partial fill) is re-detected and re-processed by the next reconcile's
      // checkPendingOrderFills poll (ingestFill dedups by tradeId, so
      // already-ingested fills aren't double-counted on retry). handleOrderFill
      // clears its OWN inner buy/sell dedup key on throw (see its wrapper), so
      // every caller path retries cleanly. Note: a reject after the buy
      // branch's cycleBuys++/body push but during TP placement can still
      // double-count those in-memory — tracked for an ingest-guarded refactor
      // (issue #131).
      //
      // A TERMINAL fill (FILLED, or CANCELLED-with-a-booked-partial) is
      // different: checkPendingOrderFills / handleCancelledOrder already
      // deleted this order from pendingOrders before invoking this callback,
      // so "next reconcile" below can no longer rediscover it — a rejection
      // here would otherwise strand it forever on an exchange with no
      // order-event WS (Gemini/Crypto.com). This is true regardless of the
      // specific error: handleOrderFillImpl's own getOrderFills-failure
      // fallback (order-status synthetic booking) already absorbs the common
      // incompleteFills/lookup-failure case, but ANY other throw for a
      // terminal fill has the identical "will never be revisited" problem
      // (a rethrown lookup failure carries no incompleteFills flag, for
      // instance — issue #679 follow-up). A
      // still-PARTIALLY_FILLED order legitimately stays tracked and IS
      // re-detected by the next reconcile poll, so it keeps the original
      // "log and wait" behavior below.
      try {
        if (await handleOrderFill(fillData) === false) {
          recentlyProcessedFills.delete(dedupKey);
          return false;
        }
        incompleteFillRetries.delete(dedupKey);
      } catch (err) {
        recentlyProcessedFills.delete(dedupKey);
        if (isTerminal) {
          const attempt = (incompleteFillRetries.get(dedupKey) || 0) + 1;
          if (attempt <= incompleteFillMaxRetries) {
            incompleteFillRetries.set(dedupKey, attempt);
            logger.warn(
              `⚠️ [${exchange}] Terminal fill processing for ${orderId} failed (${err.message}) — scheduling engine-level retry ${attempt}/${incompleteFillMaxRetries} in ${incompleteFillRetryDelayMs}ms`,
              { orderId, side: status.side, error: err.message, attempt, incompleteFills: err.incompleteFills === true }
            );
            const retryTimer = setTimeout(() => {
              ttlTimers.delete(retryTimer);
              if (!isRunning) return; // engine stopped while this retry was pending
              liveCallbacks.onFillDetected(orderId, status);
            }, incompleteFillRetryDelayMs);
            ttlTimers.add(retryTimer);
            return;
          }
          incompleteFillRetries.delete(dedupKey);
          logger.error(
            `❌ [${exchange}] Terminal fill processing for ${orderId} still failing after ${attempt - 1} engine-level retries — giving up automatically; operator must reconcile (the periodic ledger-drift sweep will surface it; repair a buy with Manual Trades "Import buy")`,
            { orderId, side: status.side, error: err.message }
          );
          return;
        }
        logger.error(
          `❌ [${exchange}] Error processing polled fill ${orderId} (side=${status.side}): ${err.message} — will retry on next reconcile`,
          { orderId, side: status.side, error: err.message }
        );
        return false;
      }
    });
  }

  /**
   * Get current state summary
   * @returns {Object}
   */
  const getState = () => {
    refreshRealizedFromCyclePairs();
    // A fill can change the bodies between ticks; value them at the same
    // price this snapshot's APY uses so every emitted status agrees (#2642).
    positionState.unrealizedPnL = valueHeldPosition(positionState, marketState.lastPrice).unrealizedPnL;
    return buildRegimeEngineStatus({
      exchange, pair, isRunning, isDryRun, config, marketState, positionState,
      regimeDetector, macroRegime, healthMonitor, tailEvents, riskManager,
      orderExecutor, aggressivenessController,
      fillDrift: driftMonitor.getFillDrift(),
      positionCoverage: driftMonitor.getPositionCoverage(),
      entryGate: entryEvaluator.getEntryGate(),
      calculateApyMetrics,
      tpOptimizer, sizeOptimizer, fillLedger,
      feeRate: accountFeeRate.get(),
    });
  };

  /**
   * Resume engine (manual)
   */
  const resume = () => {
    healthMonitor.resume();
  };

  // Sell settlement shares the engine's ledger, fill dedup and merge snapshots.
  // Read the active executor on demand so startup and test swaps stay visible.
  const { handleSellOrderFill } = createSellFillBooking({
    ctx: fundContext,
    callbacks,
    isBodyTpSellOrder, bookTpCancelExecution,
    recordBodyFillForOptimizer, recordCycleForSizeOptimizer, resaveAfterSizeOptimizerLive,
    resetCycle, getState,
  });

  // Placement-intent reconciliation (adopt / clear / block). Callers hold the engine lock.
  const {
    reconcilePlacementIntent, reconcilePendingPlacements, blockingPlacementIntents,
  } = createPlacementReconciler({
    ctx: fundContext,
  });

  // The reconcile loop (regime-reconcile): one pass and the steps it dispatches,
  // plus the terminal-entry catch-up it shares with startup recovery. The
  // interval, its handle and the fence around each tick stay here
  // (scheduleReconciliation). Built here, after every collaborator it captures is
  // declared and before startup recovery, which takes catchUpTerminalEntry.
  const {
    catchUpTerminalEntry, reconcileEntryFills, sweepOrphanedSavedOrders,
    reconcileBodyTps, reconcileTick,
  } = createReconcileLoop({
    ctx: fundContext,
    healthMonitor,
    restoredEntryStaleMs, stampKnownFilledSize,
    handleOrderFill, knownTpCancelExecution, bookTpCancelExecution, sizeBodyTpAt,
    reconcilePendingPlacements, completeOwedCycleReset, recheckOrphanGate,
    // Declared below; only called from a reconcile tick, after start().
    retryOrphanRectification: () => startupRecovery.retryOrphanRectification(),
  });

  // Built here, after every collaborator it captures is declared; startImpl
  // only reaches it once start() runs, after the factory has returned.
  const startupRecovery = createStartupRecovery({
    ctx: fundContext,
    replacePositionState, createInitialPositionState,
    restoredEntryStaleMs, calculateDynamicTpPercent,
    handleOrderFill, knownTpCancelExecution, bookTpCancelExecution, catchUpTerminalEntry,
    planBodyTp, sizeBodyTpAt, sellFeeRateFor, linkBodyBuysToTp,
    isRectificationUnsafe: () => tpPlacementInFlight.size > 0 || engineLocks.getFlags().fillInProgress > 0,
    recoverUnbookedOwnedEntryTranches, sealLegacyClosure,
    loadLiveState, refreshRealizedFromCyclePairs,
    syncActiveCycleIdAfterRecalc, resyncLiveCycleCountersAfterRecalc,
  });

  /**
   * Get current status (alias for getState for API consistency)
   * @returns {Object}
   */
  const getStatus = () => getState();

  /**
   * Update configuration
   * Tracks manual capital additions to depositedCapital
   * @param {Object} updates - Config updates
   */
  const updateConfig = (updates) => {
    // During start() before state restoration finishes, positionState is still
    // the blank factory-initial object — never write it over disk (#2838).
    const canMutatePosition = !isStarting || stateRestored;
    const prevConfigDeposited = config.depositedCapital;
    const prevMaxUsdc = config.maxUsdcDeployed;
    const prevDeposited = canMutatePosition
      && updates.maxUsdcDeployed !== undefined
      && updates.maxUsdcDeployed !== prevMaxUsdc
      && updates.depositedCapital === undefined
      ? resolveDrawdownCapitalBase(positionState, config)
      : 0;
    const reconcileChanged = updates.reconcileIntervalMs !== undefined
      && updates.reconcileIntervalMs !== config.reconcileIntervalMs;
    const fillDriftChanged = updates.fillDriftSweepMs !== undefined
      && updates.fillDriftSweepMs !== config.fillDriftSweepMs;

    // Apply config fields before any saveDryRunState() so configOverrides
    // snapshots the post-edit budget instead of reverting it on restart (#2838).
    Object.assign(config, updates);

    // Direct depositedCapital edit - sync to position state (including explicit
    // 0 resets when config.depositedCapital was already 0 while positionState
    // held an initialized deposit or stale originalCapital, #2838).
    if (canMutatePosition && updates.depositedCapital !== undefined) {
      const raw = Number(updates.depositedCapital);
      if (Number.isFinite(raw) && raw >= 0) {
        const nextDeposited = raw > 0 ? roundUSDC(raw) : 0;
        const prevPrincipal = resolveDepositedCapital(positionState, { depositedCapital: prevConfigDeposited });
        config.depositedCapital = nextDeposited;
        if (nextDeposited !== prevConfigDeposited
          || nextDeposited !== positionState.depositedCapital
          || (nextDeposited === 0 && Number(positionState.originalCapital) > 0)) {
          positionState.depositedCapital = nextDeposited;
          positionState.originalCapital = 0;
          recordCapitalChange(positionState, prevPrincipal, nextDeposited);
          logger.info(`💵 [${exchange}] Deposited capital set to ${nextDeposited > 0 ? `$${nextDeposited.toFixed(2)}` : 'auto-derive'}`);
          if (!isDryRun) saveLiveState();
          else saveDryRunState();
        }
      }
    }
    // Track manual capital additions (user deposits, not profits)
    // Skip auto-adjust when depositedCapital was explicitly provided (already handled above)
    if (canMutatePosition && updates.maxUsdcDeployed !== undefined && updates.maxUsdcDeployed !== prevMaxUsdc && updates.depositedCapital === undefined) {
      const capitalChange = updates.maxUsdcDeployed - prevMaxUsdc;
      if (capitalChange !== 0) {
        // Withdrawals floor at 0; clear legacy originalCapital so a withdrawal
        // to $0 stays in house-money mode instead of reverting to it (#2838).
        positionState.depositedCapital = roundUSDC(Math.max(0, prevDeposited + capitalChange));
        positionState.originalCapital = 0;
        recordCapitalChange(positionState, prevDeposited, positionState.depositedCapital);
        if (capitalChange > 0) {
          logger.info(`💵 [${exchange}] Capital deposit: +$${capitalChange.toFixed(2)} (deposited: $${positionState.depositedCapital.toFixed(2)})`);
        } else {
          logger.info(`💸 [${exchange}] Capital withdrawal: $${Math.abs(capitalChange).toFixed(2)} (deposited: $${positionState.depositedCapital.toFixed(2)})`);
        }
        // Persist the deposit tracking, and mirror it into config so the
        // persisted principal never lags the engine-tracked one (#2517).
        // config.json is never written from dry-run (#2516).
        config.depositedCapital = positionState.depositedCapital;
        if (!isDryRun) {
          saveLiveState();
          updateRegimeConfig(exchange, pair, { depositedCapital: positionState.depositedCapital });
        } else {
          saveDryRunState();
        }
      }
    }

    // Turning Recovery Targets off hands every stranded body's resting sell to
    // the operator as a manual target, so nothing moves unexpectedly.
    if (canMutatePosition && config.recoveryTargetsEnabled !== true) {
      const handedBack = handBackRecoveryBodies(positionState.celestialBodies || []);
      if (handedBack > 0) {
        logger.info(`🔧 [${exchange}] Recovery Targets off: ${handedBack} stranded bodies keep their sells as manual targets`);
        if (!isDryRun) saveLiveState();
        else saveDryRunState();
      }
    }

    if (isRunning) {
      if (Boolean(macroRegime) !== Boolean(config.macroEnabled)) {
        // An entry still awaiting preflight must re-evaluate sizing and offsets
        // under the new macro setting before it can submit.
        invalidateEntryAdmission();
        if (config.macroEnabled) {
          macroRegime = buildMacroRegime();
          macroRegime.start();
        } else {
          macroRegime.stop();
          macroRegime = null;
        }
      } else {
        macroRegime?.updateConfig();
      }

      if (!isDryRun) {
        if (reconcileChanged) scheduleReconciliation();
        if (fillDriftChanged) scheduleFillDriftSweep();
      }
    }
    aggressivenessController.onConfigUpdated();

    logger.info(`🔧 [${exchange}] Regime engine config updated`);
  };

  /**
   * Reset dry-run state: clears all simulated orders and history, and returns
   * the paper-tuned config and both optimizers to the saved settings. A live
   * fund is refused.
   * @returns {boolean}
   */
  const resetDryRun = () => {
    if (isDryRun) {
      // First, so a config that cannot be read leaves the paper run intact.
      restoreSavedDryRunConfig();
      aggressivenessController.onConfigUpdated();
      tpOptimizer.reset();
      sizeOptimizer.reset();
      orderExecutor.resetDryRunState();
      replacePositionState(createInitialPositionState());
      // Only start() did this, so APY stayed untracked until a restart.
      initializeApyTracking();
      // Drop the in-memory risk manager's drawdown peak/pause too — otherwise
      // it survives the positionState wipe and the next metrics tick writes
      // the stale peak/pause right back into the fresh state (issue #742).
      riskManager.resetDrawdown();
      riskManager.resetCycleTracking();
      entryEvaluator.clearAnnouncedCaps();
      lastHourlySummaryEventAt = Date.now();
      // Clear saved state file
      dryRunState.clearState(exchange, pair);
      return true;
    }
    return false;
  };

  /**
   * Force resume from drawdown pause (manual override)
   * Resets peak equity to current level to allow trading to continue
   * @returns {{success: boolean, message: string}}
   */
  const forceResumeDrawdown = () => {
    hydrateDrawdownState();
    const riskState = riskManager.getState();
    if (!riskState.isDrawdownPaused) {
      return { success: false, message: 'Not in drawdown pause' };
    }

    // New peak = current fund equity, in the SAME unit updateDrawdown compares
    // against (computeFundEquity). The old P&L-unit value (market value − cost)
    // would re-base the peak to a number unrelated to the tracked equity.
    // Without a mark price there is no equity to re-base to, and clearing the
    // pause alone would just re-pause on the next tick.
    const price = marketState.lastPrice;
    if (!(price > 0)) {
      return { success: false, message: 'No market price yet — try again once the price feed is live' };
    }
    // Same reason refreshDrawdownGuard skips mid-mutation samples: a fill or
    // merge in flight can leave bodies and ledger momentarily inconsistent.
    if (engineLocks.isMutatingPosition()) {
      return { success: false, message: 'Position update in progress — try again in a moment' };
    }
    refreshRealizedFromCyclePairs();
    const { equity: currentEquity, capitalBase } = computeFundEquity(positionState, config, price);
    if (!(currentEquity > 0)) {
      return { success: false, message: `Fund equity is depleted ($${currentEquity.toFixed(2)}) — cannot re-base the drawdown peak` };
    }

    riskManager.forceResume(currentEquity, capitalBase);
    persistDrawdownState();
    if (!isDryRun) saveLiveStateGuarded('drawdown-resume');
    logger.info(`▶️ [${exchange}] Drawdown pause manually cleared, peak reset to $${currentEquity.toFixed(2)}`);

    return { success: true, message: `Resumed, peak reset to $${currentEquity.toFixed(2)}` };
  };

  const getOpenBodyCost = () => (positionState.celestialBodies || [])
    .reduce((sum, body) => sum + (body.costBasis || 0), 0);

  /**
   * Compute allocated capital defensively: use totalCostBasis but floor at
   * celestial body sum in case totalCostBasis is stale (e.g. after mode switch).
   */
  const getAllocatedCapital = () => Math.max(positionState.totalCostBasis || 0, getOpenBodyCost());

  /**
   * A ladder placement normally owns the ladder lock start to finish, so no
   * cycle reset can run under it. The one exception is a reset whose bounded
   * wait timed out and proceeded anyway (#766): it swept only the rungs placed
   * so far, and marking the rest active would leave a ladder resting into
   * the new cycle that nothing sweeps. Detect that and cancel it.
   * @param {number} generationAtStart - cycleResetGeneration when placement began
   * @param {string} label - log label
   * @returns {Promise<boolean>} true when the placed ladder was abandoned
   */
  const abandonLadderPlacedAcrossReset = async (generationAtStart, label) => {
    if (cycleLifecycle.getCycleResetGeneration() === generationAtStart) return false;
    logger.warn(`⚠️ [${exchange}] ${label}: a cycle reset ran while the ladder was being placed (its ladder-lock wait timed out) — cancelling the ladder just placed`);
    const cancelResult = await orderExecutor.cancelAllLadderOrders();
    const ladderSync = syncLadderStateAfterCancel(positionState, orderExecutor, cancelResult);
    if (ladderSync.hasRemaining) {
      logger.warn(`⚠️ [${exchange}] ${label}: abandoning ladder across reset retained ${ladderSync.retainedCount} uncancelled/unbooked ladder order(s)`, {
        remainingTracked: ladderSync.remainingTracked,
        orderIds: ladderSync.remainingOrders.map(o => o.orderId),
      });
    }
    saveLiveState();
    return true;
  };

  /**
   * If the fund left ACTIVE (e.g. close() transitioned it to DRAINING or
   * CLOSED) while placeLadderOrders was in flight, cancel any rungs that
   * already went out and do not mark the ladder active (unless a rung fails to
   * cancel, in which case it stays tracked in pendingLadderOrders).
   * Callers already hold the ladder lock (#2810).
   * @param {Array<any>} placedOrders - result.orders returned by placeLadderOrders
   * @param {string} label - log label
   * @returns {Promise<boolean>} true when the fund is no longer ACTIVE and placement was abandoned
   */
  const abandonLadderPlacedDuringDrain = async (placedOrders, label) => {
    if (!positionState.lifecycle || positionState.lifecycle === LIFECYCLE.ACTIVE) return false;
    if (placedOrders && placedOrders.length > 0) {
      logger.warn(`⚠️ [${exchange}] ${label}: fund became ${positionState.lifecycle} while ladder was being placed — cancelling ${placedOrders.length} newly placed rung(s)`);
      const existing = positionState.pendingLadderOrders || [];
      const existingIds = new Set(existing.map(o => o.orderId));
      positionState.pendingLadderOrders = [
        ...existing,
        ...placedOrders.filter(o => !existingIds.has(o.orderId)),
      ];
      await sweepLadderOrdersForDrain();
    } else if (!isDryRun) {
      saveLiveStateGuarded('abandon-ladder-drain');
    }
    return true;
  };

  // Entry evaluation (regime-entry): the mode-aware trigger, the reactive and
  // ladder entry paths and executeEntry. Owns its log / alert latches
  // internally; cycle reset and episode persistence call its latch methods.
  const entryEvaluator = createEntryEvaluator({
    ctx: fundContext,
    exchangeConfig, fundEventData,
    healthMonitor, tailEvents, regimeDetector, riskManager, ladderCalculator,
    blockingPlacementIntents, captureEntryAdmission, captureReactiveEntryAdmission,
    getAllocatedCapital, buildLadderFromMarket, abandonLadderPlacedAcrossReset, abandonLadderPlacedDuringDrain,
    cancelAutoSwitchedLadder: () => cancelLadder({ keepMode: true }),
    cashPacing: aggressivenessController,
  });
  const { evaluateEntryTrigger, evaluateLadderEntry } = entryEvaluator;

  // Operator-triggered actions (position update/recalc, roll-up / Collapse All,
  // cycle reset, TP edits, ladder preview/rebuild/cancel, body inject/extend).
  // Each takes the same engineLocks hold and backup fence it took inline.
  // Built here, after every collaborator it captures is declared.
  const {
    extendBodiesFromRecoveredBuyRows, recalculateAndRefresh,
    manualMergeBody, batchRollupBodies, rollupAllBodies, resetCycleBuys,
    setBodyTpPercent, setBodyTpPrice, clearBodyManualTp, previewBodySplit, splitBody,
    previewLadder, rebuildLadder, cancelLadder,
    injectBody, extendBody, isExtendInFlight,
  } = createOperatorActions({
    ctx: fundContext,
    callbacks,
    riskManager, ladderCalculator,
    captureEntryAdmission, getState, getStatus,
    bookTpCancelExecution, bookMergeTpCancelExecution, completeMergeSnapshot,
    placeBodyTpWithRetry, planBodyTp,
    resetCycle, getAllocatedCapital, buildLadderFromMarket, abandonLadderPlacedAcrossReset, abandonLadderPlacedDuringDrain,
    cashPacing: aggressivenessController,
    refreshRealizedFromCyclePairs,
    syncActiveCycleIdAfterRecalc, resyncLiveCycleCountersAfterRecalc,
  });

  // Recovery Targets (regime-recovery-pass): adopt or re-target stranded
  // bodies' sells, then auto-collapse one same-target group. Run by
  // reconcileThenEnsureTp after each live reconcile tick.
  const { runRecoveryPass } = createRecoveryPass({
    ctx: fundContext,
    planBodyTp,
    // Forwarded: createOperatorActions types its actions as bare Functions.
    batchRollupBodies: (opts) => batchRollupBodies(opts),
    isSafeMode: () => healthMonitor.getState().mode === 'SAFE',
  });

  fillLedger.setBuyCorrectionHandler(correction => {
    const next = projectBuyCorrection(positionState, correction);
    const derived = fillLedger.getDerivedRealizedPnL();
    applyDerivedRealized(next, derived);
    saveFundRegimeState(exchange, pair, { position: next, regime: regimeDetector.getState(),
      tpOptimizer: tpOptimizer.exportState(), sizeOptimizer: sizeOptimizer.exportState() });
    // Keep existing body references alive for any suspended fill/cancel path.
    for (const body of positionState.celestialBodies || []) {
      const projected = next.celestialBodies?.find(row => row.id === body.id);
      if (projected) Object.assign(body, projected);
    }
    const bodies = positionState.celestialBodies;
    Object.assign(positionState, next, { celestialBodies: bodies });
    config.maxUsdcDeployed = applyBuyCorrectionCapital(exchange, pair, correction);
  });

  fillLedger.setSellCorrectionHandler(correction => {
    const next = structuredClone(positionState);
    next.appliedSellCorrections = [...new Set([...(next.appliedSellCorrections || []), correction.id])];
    const derived = fillLedger.getDerivedRealizedPnL();
    applyDerivedRealized(next, derived);
    saveFundRegimeState(exchange, pair, { position: next, regime: regimeDetector.getState(),
      tpOptimizer: tpOptimizer.exportState(), sizeOptimizer: sizeOptimizer.exportState() });
    const bodies = positionState.celestialBodies;
    Object.assign(positionState, next, { celestialBodies: bodies });
    config.maxUsdcDeployed = applySellCorrectionCapital(exchange, pair, correction);
  });

  /** Publish one generation of this fund's files as the backup fence holder. */
  const flushForBackup = () => engineLocks.runAsBackupHolder(() => {
    if (isDryRun) dryRunState.forceSave(exchange, snapshotDryRunState(), pair);
    else { saveLiveState(); fillLedger.persist({ force: true }); }
  });

  /**
   * Reopen the backup fence. Parked writers run once, in arrival order, and a
   * state save deferred during the hold is written now. Idempotent.
   */
  const releaseBackupHold = () => {
    if (!engineLocks.isBackupFenceHeld()) return;
    engineLocks.releaseBackupFence();
    flushDeferredSave();
  };

  /**
   * Quiesce this fund in place for a backup (#1945): close the backup fence
   * so every new writer parks, let the writers already past it finish
   * (bounded), then publish one generation of its files. The engine, its
   * websockets and its market data keep running throughout. Fails closed —
   * the fence is reopened and nothing is reported quiesced — when a writer
   * outlives the bound, the flush throws, or a stop ends the hold meanwhile.
   * @param {number} [timeoutMs]
   * @returns {Promise<{quiesced: boolean, error?: string}>}
   */
  const holdForBackup = async (timeoutMs = fillDrainMs) => {
    engineLocks.holdBackupFence();
    const idle = await engineLocks.waitForBackupIdle(timeoutMs);
    if (!engineLocks.isBackupFenceHeld()) return { quiesced: false, error: 'The fund stopped during the backup hold' };
    if (!idle.idle) {
      releaseBackupHold();
      const orders = idle.orderIds.length ? `; orders: ${idle.orderIds.join(', ')}` : '';
      return { quiesced: false, error: `Engine writers still in flight after ${timeoutMs / 1000}s (${idle.busy.join(', ')}${orders})` };
    }
    try {
      flushForBackup();
    } catch (err) {
      releaseBackupHold();
      return { quiesced: false, error: err.message };
    }
    return { quiesced: true };
  };

  return {
    start,
    stop,
    flushForBackup,
    holdForBackup,
    releaseBackupHold,
    isBackupHeld: () => engineLocks.isBackupFenceHeld(),
    getStatus,
    getHealth: () => ({ isRunning, health: healthMonitor.getState() }),
    getBodyBuyOrders: () => celestialHierarchy.buildBodyBuyOrders(positionState),
    resume,
    close,
    reactivate,
    reconcilePlacementIntent,
    updateConfig,
    getFillPage: input => fillLedger.getFillPage(input, marketState.lastPrice),
    getFillAggregates: input => fillLedger.getFillAggregates(input),
    getFillLedger: () => fillLedger,
    recalculateAndRefresh,
    forceResumeDrawdown,
    manualMergeBody,
    rollupAllBodies,
    resetCycleBuys,
    setBodyTpPercent,
    setBodyTpPrice,
    clearBodyManualTp,
    previewBodySplit,
    splitBody,
    previewLadder,
    rebuildLadder,
    cancelLadder,
    injectBody,
    extendBody,
    getFillDrift: driftMonitor.getFillDrift,
    // Dry-run specific methods
    isDryRun,
    isStateRestored: () => !isStarting || stateRestored,
    resetDryRun,
    // Expose internals for testing
    _getMarketState: () => marketState,
    _getPositionState: () => positionState,
    _getConfig: () => config,
    // #196 merge↔fill concurrency surface: setters to drive deterministic
    // interleavings and inject mock exchange deps, plus direct handles on the
    // internal closures the integration tests exercise. Test-only — never call
    // from production code.
    _test: {
      sealLegacyClosure: () => sealLegacyClosure(),
      handleTpAdjustment: (a) => handleTpAdjustment(a),
      handleSizeAdjustment: (a) => handleSizeAdjustment(a),
      refreshAggressiveness: (ok) => refreshAggressiveness(ok),
      aggressivenessConfigUpdated: () => aggressivenessController.onConfigUpdated(),
      setRunning: (v) => { isRunning = v; },
      forceRegimeMode: (mode, reason) => regimeDetector.forceTransition(mode, reason),
      placeTakeProfitOrder: (options) => placeTakeProfitOrder(options),
      setProductDetails: (v) => { productDetails = v; },
      setAdapter: (v) => { adapter = v; uninstrumentedAdapter = v; },
      setOrderExecutor: (v) => { orderExecutor = v; },
      handleTicker: (data) => handleTicker(data),
      evaluateEntryTrigger: () => evaluateEntryTrigger(),
      evaluateLadderEntry: () => evaluateLadderEntry(),
      startMetricsUpdater: () => startMetricsUpdater(),
      updateATH: () => updateATH(),
      scheduleReconciliation: () => scheduleReconciliation(),
      setMergeInProgress: engineLocks._test.setMergeInProgress,
      setReconcileInProgress: engineLocks._test.setReconcileInProgress,
      setFillInProgress: engineLocks._test.setFillInProgress,
      setDustMergeRetryAfter: (v) => { dustMergeRetryAfter = v; },
      setFillDrainMs: (v) => { fillDrainMs = v; },
      setFlashEntryWaitMs: (v) => { flashEntryWaitMs = v; },
      setMacroRegime: (v) => { macroRegime = v; },
      setLastMetricsFetchFailed: (v) => { lastMetricsFetchFailed = v; },
      reconcileThenEnsureTp: () => reconcileThenEnsureTp(),
      runRecoveryPass: () => runRecoveryPass(),
      getFlashCancelSweep: () => flashCancelSweep,
      getCloseCancelSweep: cycleLifecycle.getCloseCancelSweep,
      // Speeds up the incompleteFills engine-level retry (issue #679
      // follow-up) for tests — production keeps the 10s/5-attempt default.
      setIncompleteFillRetryTiming: (delayMs, maxRetries) => {
        incompleteFillRetryDelayMs = delayMs;
        if (maxRetries !== undefined) incompleteFillMaxRetries = maxRetries;
      },
      getIncompleteFillRetryCount: (dedupKey) => incompleteFillRetries.get(dedupKey) || 0,
      getFlags: () => ({ isRunning, dustMergeRetryAfter, ...engineLocks.getFlags() }),
      consolidateDustBodies,
      getDustWaitLoggedQty,
      setDustWaitLoggedQtyForTest: setDustWaitLoggedQty,
      mergeBody: manualMergeBody,
      handleOrderFill,
      handlePolledFill: (orderId, status) => liveCallbacks.onFillDetected(orderId, status),
      handleWsOrderUpdate: (data) => onWsOrderUpdate(data),
      handleEntryCancelled,
      getMergeTpSnapshots: () => ({ pending: new Map(pendingMergeTpOrders), completed: new Map(completedMergeTpOrders) }),
      sweepLedgerDrift,
      getFillDrift: driftMonitor.getFillDrift,
      getPositionCoverage: driftMonitor.getPositionCoverage,
      reconcileTick,
      reconcileEntryFills,
      sweepOrphanedSavedOrders,
      reconcileBodyTps,
      reconcilePendingPlacements,
      checkOfflineOrderFills: () => startupRecovery.checkOfflineOrderFills(),
      loadLiveState,
      loadDryRunState,
      // Background persistence guards (issue #532)
      saveLiveStateGuarded,
      saveDryRunStateGuarded,
      reloadStateFromDisk,
      getHealth: () => healthMonitor.getState(),
      healthMonitor,
      getPositionState: () => positionState,
      // Clear retry and expiring-record timers so tests can exit promptly.
      clearTimers: () => {
        for (const t of ttlTimers) clearTimeout(t);
        ttlTimers.clear();
        recentlyProcessedFills.clear();
        recentlyProcessedSellFills.clear();
        recentlyProcessedBuyFills.clear();
        completedMergeTpOrders.clear();
        // Flush (and so clear) the dry-run save debounce, as flushForBackup does.
        // Best effort: tests that stub the save path or the order executor must still tear down.
        if (isDryRun) {
          try {
            dryRunState.forceSave(exchange, snapshotDryRunState(), pair);
          } catch { /* teardown-only hook; the save failure is the test's own concern */ }
        }
      },
      getExpiringStoreSizes: () => ({
        polling: recentlyProcessedFills.size,
        buy: recentlyProcessedBuyFills.size,
        sell: recentlyProcessedSellFills.size,
      }),
      expiringStores: {
        polling: recentlyProcessedFills,
        buy: recentlyProcessedBuyFills,
        sell: recentlyProcessedSellFills,
      },
      getExpiringTimerCount: () => recentlyProcessedFills.pendingTimerCount
        + recentlyProcessedBuyFills.pendingTimerCount
        + recentlyProcessedSellFills.pendingTimerCount,
      updateMetrics,
      ensureTakeProfitPlaced,
      planBodyTp,
      placeBodyTp,
      refreshDrawdownGuard,
      getOrderExecutor: fundContext.getOrderExecutor,
      resetCycle: () => resetCycle(),
      // A reset that timed out on the ladder lock and proceeded unserialised.
      resetCycleUnserialised: (opts = {}) => resetCycleLocked(null, opts.resetKind || 'close'),
      checkAllCaps: () => riskManager.checkAllCaps(positionState),
    },
  };
};

module.exports = {
  createRegimeEngine,
};
