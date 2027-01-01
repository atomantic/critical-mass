'use strict';

/**
 * The reconcile loop for one fund: one pass (`reconcileTick`) and the steps it
 * dispatches — the entry-fill poll, the orphaned entry/ladder sweep, the
 * per-body TP check and the recovered-position merge —
 * plus `catchUpTerminalEntry`, which the orphan sweep shares with startup
 * recovery. Extracted verbatim from regime-engine (issue #1979); the engine
 * wires `createReconcileLoop({...})`, keeps the same `_test` entries and passes
 * `catchUpTerminalEntry` on to startup recovery.
 *
 * The engine still owns the cadence: `startReconciliation`, its interval
 * handle and the backup-fence / pending-write wrapper around each tick stay in
 * regime-engine. A pass takes the reconcile lock through the engine's own
 * `engineLocks` and holds it until every dispatched chain settles (#189). The
 * dedup stores the orphan sweep consults (`recentlyProcessedFills`,
 * `incompleteFillRetries`) are the engine's own, passed in by reference.
 *
 * Nothing here books P&L: a fill the loop detects is routed through the
 * engine's own `handleOrderFill` (or `bookTpCancelExecution`), so realized P&L
 * still comes only from the fill ledger's cycle-pair annotations
 * (refreshRealizedFromCyclePairs).
 *
 * An order the exchange no longer recognises is judged by the trade history:
 * Gemini and Crypto.com cannot look up its fills by order id either
 * (`readAbsentOrderFills`).
 *
 * `positionState` is passed directly: the engine keeps one object identity
 * (replacePositionState, #1594). `getIsRunning`, `getAdapter` and
 * `getOrderExecutor` are accessors because the engine
 * reassigns those bindings (start/stop, tests swapping the exchange deps).
 */

const celestialHierarchy = require('./celestial-hierarchy');
const { isOpenStatus, isFilledStatus, isCancelledStatus, isTerminalStatus, isOrderNotFoundError, isOrderConfirmedAbsent, isOrderStillOpen } = require('../shared-utils');
const { normalizeOrderStatusToFillData, isFullTpExecution, hasKnownTpFilled, hasPendingTpExecution } = require('./regime-pure-helpers');
const { isIncomplete, buildFill, fetchOrdersByIds } = require('../adapters/base-adapter');
// Shared with placement resolution: the time a new order gets to reach the
// exchange's history (here, history that lags a fresh fill), and the margin for
// a host clock running ahead of the exchange's.
const { CLIENT_ID_SETTLE_MS, CREATED_BEFORE_INTENT_MS } = require('../storage/placement-evidence');

/**
 * A history row in the order-fill shape the ledger ingests. Its `fee` is
 * already net of any rebate.
 * @param {import('../types').ReconciliationFill} row
 */
const toOrderFillRow = ({ timestamp, fee, rebate = 0, quoteAmount, ...row }) => buildFill({
  ...row,
  productId: undefined,
  commission: fee + rebate,
  rebate,
  netFee: fee,
  sizeInQuote: quoteAmount,
  // Empty when the row carries no time: the ledger then stamps the ingest time.
  tradeTime: timestamp > 0 ? new Date(timestamp).toISOString() : '',
});

/**
 * The order-status figures of an order the exchange no longer knows, summed
 * from its trades.
 * @param {Array<{size: number, price: number}>} fills
 */
const sumTrades = (fills) => {
  const filledSize = fills.reduce((sum, fill) => sum + Number(fill.size), 0);
  const filledValue = fills.reduce((sum, fill) => sum + Number(fill.size) * Number(fill.price), 0);
  return { filledSize, filledValue, averageFilledPrice: filledValue / filledSize };
};

/** @typedef {import('./regime-engine-context').FundContext} FundContext */
/** @typedef {Pick<import('../types').OrderExecutor, 'capabilities'|'checkPendingOrderFills'|'getPendingOrdersList'|'restorePendingOrder'|'markSettled'|'removeBodyTracking'>} ReconcileExecutor */
/**
 * @typedef {Pick<FundContext, 'exchange'|'productId'|'positionState'|'isRunning'|'incompleteFillRetries'|
 *   'lookupOrNull'|'cancelBodyTpForReplace'|'placeBodyTp'|'saveLiveState'> & {
 *   logger: FundContext['logger'],
 *   fillLedger: Pick<FundContext['fillLedger'], 'resumeBuyCorrections'|'resumeSellCorrections'|'getFillsForOrder'>,
 *   engineLocks: Pick<FundContext['engineLocks'], 'withReconcileLock'>,
 *   recentlyProcessedFills: {has: (id: string) => boolean},
 *   getAdapter: FundContext['getAdapter'],
 *   getOrderExecutor: () => ReconcileExecutor,
 *   orphanGate?: Pick<FundContext['orphanGate'], 'blocks'>
 * }} ReconcileContext
 */

/**
 * @typedef {object} ReconcileLoopDeps
 * @property {ReconcileContext} ctx
 * @property {ReturnType<typeof import('../engine/health-monitor').createHealthMonitor>} healthMonitor
 * @property {(entry?: {staleMs?: number}) => number|undefined} restoredEntryStaleMs
 * @property {(orderId: string, filledSize: number) => void} stampKnownFilledSize
 * @property {import('./regime-engine-context').HandleOrderFill} handleOrderFill
 * @property {ReturnType<typeof import('./regime-fill-handler').createFillHandler>['knownTpCancelExecution']} knownTpCancelExecution
 * @property {import('./regime-engine-context').BookTpCancelExecution} bookTpCancelExecution
 * @property {ReturnType<typeof import('./regime-tp-placement').createTpPlacement>['sizeBodyTpAt']} sizeBodyTpAt
 * @property {ReturnType<typeof import('./regime-placement-reconciler').createPlacementReconciler>['reconcilePendingPlacements']} reconcilePendingPlacements
 * @property {() => Promise<void>} completeOwedCycleReset
 * @property {() => Promise<void>} [recheckOrphanGate]
 * @property {() => Promise<void>} [retryOrphanRectification]
 */

/**
 * @param {ReconcileLoopDeps} deps
 */
const createReconcileLoop = ({
  ctx,
  healthMonitor,
  restoredEntryStaleMs, stampKnownFilledSize,
  // Live fill pipeline and TP placement
  handleOrderFill, knownTpCancelExecution, bookTpCancelExecution, sizeBodyTpAt,
  // Steps a pass runs before it dispatches its own
  reconcilePendingPlacements, completeOwedCycleReset,
  // Re-check the orphan gate (orphan-gate.js) so an entry leaves once its order ends unfilled
  recheckOrphanGate = async () => {},
  // Re-run an owed orphan-rectification pass (regime-startup-recovery.js), with backoff
  retryOrphanRectification = async () => {},
}) => {
  const {
    exchange, productId, logger, positionState, fillLedger,
    engineLocks, recentlyProcessedFills, incompleteFillRetries,
    getAdapter, getOrderExecutor, lookupOrNull, cancelBodyTpForReplace, placeBodyTp,
    saveLiveState,
    orphanGate = { blocks: () => false },
  } = ctx;
  /**
   * Build the payload orderExecutor.restorePendingOrder expects from a saved
   * pendingEntryOrders/pendingLadderOrders row, shared by catchUpTerminalEntry's
   * failure path and reconcileTick's still-resting orphan re-arm.
   * @param {{price?: number, assetQty?: number, sizeUsdc?: number, placedAt?: number, staleMs?: number, ladderIndex?: number}} savedEntry
   * @param {'entry'|'ladder_entry'} entryType
   */
  const buildRestoreSpec = (savedEntry, entryType) => {
    const restoreSpec = {
      type: entryType,
      price: savedEntry.price,
      size: savedEntry.assetQty,
      sizeUsdc: savedEntry.sizeUsdc,
      placedAt: savedEntry.placedAt || Date.now(),
    };
    if (entryType === 'entry') restoreSpec.staleMs = restoredEntryStaleMs(savedEntry);
    if (entryType === 'ladder_entry' && savedEntry.ladderIndex !== undefined) {
      restoreSpec.ladderIndex = savedEntry.ladderIndex;
    }
    return restoreSpec;
  };

  /**
   * Route a single already-terminal (FILLED, or CANCELLED/EXPIRED with a
   * partial) saved entry/ladder order through the canonical fill pipeline —
   * or report it safe to retire when it's a genuinely empty cancel.
   *
   * Shared by startImpl's offline entry catch-up and reconcileTick's orphan
   * sweep (issues #673, #764), so both honor a saved row's knownFilledSize
   * and handle a failed handleOrderFill the same retry-safe way (issue #679's
   * stricter getOrderFills contract: a throw must not silently drop a real
   * fill).
   *
   * @param {{orderId: string, price?: number, assetQty?: number, sizeUsdc?: number, placedAt?: number, ladderIndex?: number, knownFilledSize?: number}} savedEntry
   * @param {Parameters<typeof normalizeOrderStatusToFillData>[2]} orderStatus - already known to be terminal (FILLED/CANCELLED/EXPIRED/FAILED)
   * @param {'entry'|'ladder_entry'} [entryType]
   * @param {Object[]} [confirmedFills] - Trade rows to book, for an order the
   *   exchange no longer knows. A failed booking then does not re-arm executor
   *   tracking (the lookup would fail forever and block new entries): the
   *   saved row stays and the sweep retries.
   * @returns {Promise<{outcome: 'filled'|'empty'|'failed', error?: Error}>}
   */
  const catchUpTerminalEntry = async (savedEntry, orderStatus, entryType = 'entry', confirmedFills = undefined) => {
    const isFullFilled = isFilledStatus(orderStatus);
    // A later independent poll of an already-cancelled order can under-report
    // filledSize versus what was already resolved (via order-executor's own
    // partialFillTracker high-water mark) at the moment it was first detected
    // cancelled — the same adapter quirk handleCancelledOrder's own fallback
    // exists for. onEntryCancelled stamps that resolved value onto the saved
    // row as knownFilledSize before this function ever sees it; never trust a
    // fresh read that's SMALLER than what's already confirmed known (issue #673).
    const partialSize = Math.max(parseFloat(String(orderStatus.filledSize || 0)), savedEntry.knownFilledSize || 0);
    if (!isFullFilled && partialSize <= 0) {
      return { outcome: 'empty' }; // truly empty cancel — safe for the caller to purge, no fill to record
    }
    logger.info(
      `📥 [${exchange}] Catching up terminal ${entryType} ${savedEntry.orderId.slice(0, 8)}: status=${orderStatus.status}, filled=${partialSize}`,
      { orderId: savedEntry.orderId, entryType, status: orderStatus.status, filledSize: partialSize }
    );
    getOrderExecutor().markSettled(savedEntry.orderId);
    try {
      await handleOrderFill(normalizeOrderStatusToFillData(savedEntry.orderId, 'buy', orderStatus, {
        placedAt: savedEntry.placedAt,
        // Override with the max-of-known size computed above — orderStatus's
        // own (possibly stale) filledSize must not silently win over a
        // confirmed higher known value.
        filledSize: partialSize,
        ...(confirmedFills && { confirmedFills }),
      }));
      return { outcome: 'filled' };
    } catch (err) {
      // The status lookup above already proved this order has a real fill —
      // losing this catch-up attempt must not silently drop it. Re-arm
      // executor tracking for the SAME orderId so the ordinary live polling
      // path (checkPendingOrderFills → onFillDetected, with its own #679
      // bounded engine-level retry) rediscovers and re-processes it on the
      // next tick, instead of leaving it an orphan indefinitely.
      const retry = confirmedFills ? 'keeping the row for the next reconcile' : 're-arming tracking for retry instead of dropping it';
      logger.warn(
        `⚠️ [${exchange}] Failed to catch up terminal ${entryType} ${savedEntry.orderId.slice(0, 8)}: ${err.message} — ${retry}`,
        { orderId: savedEntry.orderId, entryType, error: err.message, incompleteFills: err.incompleteFills === true }
      );
      // Persist the size this attempt resolved onto the saved row (issue
      // #764): restorePendingOrder does not repopulate the executor's
      // partialFillTracker, so if the re-armed order is later re-detected
      // cancelled through checkPendingOrderFills → handleCancelledOrder with
      // an under-reporting status, knownFilledSize is the only record of the
      // partial. Stamp the caller's row object too — startImpl re-adds its
      // pre-catch-up snapshot row when handleOrderFill already dropped the
      // live one before throwing.
      if (partialSize > 0) {
        savedEntry.knownFilledSize = Math.max(savedEntry.knownFilledSize || 0, partialSize);
        stampKnownFilledSize(savedEntry.orderId, partialSize);
      }
      if (!confirmedFills) {
        getOrderExecutor().restorePendingOrder(savedEntry.orderId, buildRestoreSpec(savedEntry, entryType));
      }
      return { outcome: 'failed', error: err };
    }
  };

  /**
   * Reconcile step: poll the executor for entry fills the WebSocket may have
   * missed and stamp order-status liveness. Returns the dispatched chain, or null.
   */
  const reconcileEntryFills = () => {
    // Check for entry fills that WebSocket might have missed
    if (!getOrderExecutor().capabilities?.liveReconciliation) return null;
    return /** @type {Required<import('../types').OrderExecutor>} */ (getOrderExecutor()).checkPendingOrderFills()
      .then(result => {
        // A SUCCESSFUL order-status poll proves the order-status REST path
        // is alive even when no WS order event has arrived. lastOrderUpdateMs
        // was otherwise refreshed ONLY by WS order events, so a resting TP
        // that legitimately goes quiet for >staleOrdersMs (default 60s, equal
        // to reconcileIntervalMs) tripped stale_orders → SAFE during normal
        // operation. Gate on result.polled > 0 (at least one getOrder
        // round-trip actually returned) — NOT on mere promise resolution:
        // getOrder failures are swallowed to null, so resolving with zero
        // successful polls (REST down, or no pending orders) must NOT stamp
        // liveness, or the stale-orders net couldn't detect a simultaneously
        // dead WS feed + dead REST poll (issue #110 M6).
        if (result.polled > 0) healthMonitor.recordOrderUpdate();
        if (result.filled > 0 || result.cancelled > 0) {
          logger.info(`🔄 [${exchange}] Reconcile fill check: ${result.filled} filled, ${result.cancelled} cancelled`);
        }
        return result.statuses;
      })
      .catch(err => {
        logger.error(`❌ [${exchange}] Fill check failed: ${err.message}`, { error: err.message });
        return undefined;
      });
  };

  // When each order's fill lookup was first refused as not found, the trades
  // history then showed for it, and the bounded backoff for re-probing direct
  // fills on a parked partial TP. In memory only: a restart waits out the
  // settle time again. Cleared once the order is found again or dropped.
  const MAX_PARTIAL_TP_DIRECT_PROBE_BACKOFF_MS = 60 * 60_000;
  const notFoundSince = new Map();
  const historyFills = new Map();
  const partialTpDirectBackoff = new Map();
  const forgetNotFound = (orderId) => {
    notFoundSince.delete(orderId);
    historyFills.delete(orderId);
    partialTpDirectBackoff.delete(orderId);
  };
  const canProbePartialTpDirect = (orderId, now) => {
    const state = partialTpDirectBackoff.get(orderId);
    return !state || now - state.lastProbeAt >= state.intervalMs;
  };
  const recordPartialTpDirectNotFound = (orderId, now) => {
    const prev = partialTpDirectBackoff.get(orderId);
    const intervalMs = prev
      ? Math.min(prev.intervalMs * 2, MAX_PARTIAL_TP_DIRECT_PROBE_BACKOFF_MS)
      : CLIENT_ID_SETTLE_MS;
    partialTpDirectBackoff.set(orderId, { lastProbeAt: now, intervalMs });
  };

  /**
   * Earliest timestamp at which a body's take-profit can have filled (never
   * before the body's first buy).
   * @param {import('./celestial-hierarchy').CelestialBody} body
   */
  const bodyTpSinceMs = (body) => {
    const starts = [body.createdAt ?? 0, ...(body.buyOrders || []).map(buy => buy.filledAt ?? 0)].filter(ms => ms > 0);
    return starts.length > 0 ? Math.min(...starts) : undefined;
  };

  /**
   * Earliest history-scan start among orders currently in positionState that
   * are already past the settle window in `notFoundSince` without fresh
   * `historyFills`, so the first scan in a pass covers the whole batch once.
   * @param {number} now
   */
  const earliestSettledNotFoundStartMs = (now) => {
    let earliest = Infinity;
    /**
     * @param {string|null|undefined} orderId
     * @param {number|undefined} sinceMs
     */
    const consider = (orderId, sinceMs) => {
      if (!orderId || !sinceMs) return;
      const firstSeen = notFoundSince.get(orderId);
      if (firstSeen === undefined || now - firstSeen < CLIENT_ID_SETTLE_MS) return;
      const cached = historyFills.get(orderId);
      if (cached && now - cached.readAt < CLIENT_ID_SETTLE_MS) return;
      const startMs = sinceMs - CREATED_BEFORE_INTENT_MS;
      if (startMs < earliest) earliest = startMs;
    };
    for (const row of positionState.pendingEntryOrders || []) consider(row.orderId, row.placedAt);
    for (const row of positionState.pendingLadderOrders || []) consider(row.orderId, row.placedAt);
    for (const body of positionState.celestialBodies || []) {
      if (body.tpOrderId) consider(body.tpOrderId, bodyTpSinceMs(body));
    }
    return earliest;
  };

  /**
   * Per-pass lazy memoization for shared exchange reads (open orders and trade
   * history), matching startup recovery's `getStartupTpOpenOrders` pattern.
   * Cached positive or unknown/incomplete evidence can conservatively hold;
   * any cached negative absence snapshot (including one acquired earlier for
   * the same order before direct/history awaits) never authorizes an auto-book,
   * destructive purge, or TP replacement without a fresh read.
   */
  const createPassCache = () => {
    /** @type {Promise<any> | undefined} */
    let openOrders;
    /** @type {{ startMs: number, promise: Promise<any> } | undefined} */
    let reconciliationFills;
    const fetchOpenOrders = () => {
      const promise = lookupOrNull(
        'getOpenOrders', productId, getAdapter().getOpenOrders(productId)
      );
      openOrders = promise;
      return promise;
    };
    return {
      /**
       * @param {string} orderId
       * @param {{ freshForNegative?: boolean }} [options]
       */
      getOpenOrders: async (orderId, { freshForNegative = false } = {}) => {
        const current = openOrders;
        if (!current) return fetchOpenOrders();
        const cached = await current;
        if (!freshForNegative) return cached;
        if (!isOrderConfirmedAbsent(cached, orderId)) return cached;
        return fetchOpenOrders();
      },
      /**
       * @param {string} orderId
       * @param {number} requestedStartMs
       */
      getReconciliationFills: (orderId, requestedStartMs) => {
        if (reconciliationFills && requestedStartMs >= reconciliationFills.startMs) {
          return reconciliationFills.promise;
        }
        const startMs = reconciliationFills
          ? requestedStartMs
          : Math.min(requestedStartMs, earliestSettledNotFoundStartMs(Date.now()));
        const promise = lookupOrNull(
          'getReconciliationFills',
          orderId,
          getAdapter().getReconciliationFills(productId, startMs)
        );
        reconciliationFills = { startMs, promise };
        return promise;
      },
    };
  };

  /** Drop a saved entry/ladder row from positionState and persist. */
  const purgeSavedEntry = (savedEntry, entryType) => {
    if (entryType === 'ladder_entry') {
      positionState.pendingLadderOrders = (positionState.pendingLadderOrders || [])
        .filter(o => o.orderId !== savedEntry.orderId);
    } else {
      positionState.pendingEntryOrders = (positionState.pendingEntryOrders || [])
        .filter(e => e.orderId !== savedEntry.orderId);
    }
    forgetNotFound(savedEntry.orderId);
    saveLiveState();
  };

  const ORDER_NOT_FOUND = Symbol('order-not-found');

  /**
   * Authoritative direct per-order fill lookup. Returns ORDER_NOT_FOUND when
   * the exchange explicitly reports the order missing, null when the lookup
   * fails or is incomplete (conservatively hold), or `{ fills, fromHistory: false, probedDirect: true }`
   * when direct fills are available (clearing `notFoundSince`/`historyFills`
   * only when `forgetOnMatch` is true).
   * @param {string} orderId
   * @param {{ forgetOnMatch?: boolean }} [options]
   * @returns {Promise<typeof ORDER_NOT_FOUND | null | {fills: Array<{size: number, price: number, tradeId?: string}>, fromHistory: false, probedDirect: true}>}
   */
  const probeAbsentOrderDirect = async (orderId, { forgetOnMatch = true } = {}) => {
    const direct = await lookupOrNull('getOrderFills', orderId, getAdapter().getOrderFills(orderId).catch((err) => {
      if (isOrderNotFoundError(err)) return ORDER_NOT_FOUND;
      throw err;
    }));
    if (direct === ORDER_NOT_FOUND) return ORDER_NOT_FOUND;
    if (!Array.isArray(direct) || isIncomplete(direct)) return null;
    if (forgetOnMatch) forgetNotFound(orderId);
    return { fills: direct, fromHistory: false, probedDirect: true };
  };

  /**
   * The fills of an order whose status lookup says it does not exist. An
   * adapter that can still list them by order id answers directly. Gemini and
   * Crypto.com start that read with the same order lookup, so once the order
   * has stayed not-found for the settle time, the trade history answers.
   * @param {string} orderId
   * @param {number|undefined} sinceMs - When the order can first have filled
   * @param {boolean} [cacheEmpty] - Also hold an empty history for the settle
   *   time, for a row no empty read can retire
   * @param {ReturnType<typeof createPassCache>} [passCache]
   * @returns {Promise<{fills: Array<{size: number, price: number, tradeId?: string}>, fromHistory: boolean, probedDirect: boolean}|null>}
   *   null when unknown
   */
  const readAbsentOrderFills = async (orderId, sinceMs, cacheEmpty = false, passCache = createPassCache()) => {
    // An order its trades cannot resolve stays parked, possibly for days: do
    // not re-probe getOrderFills or walk the whole history again on every pass
    // while positive (or conservatively-holding) cached evidence is fresh.
    const cached = historyFills.get(orderId);
    if (cached && Date.now() - cached.readAt < CLIENT_ID_SETTLE_MS) {
      const hasCachedFills = cached.fills.some(fill => Number(fill?.size) > 0);
      if (hasCachedFills || cacheEmpty) return { fills: cached.fills, fromHistory: true, probedDirect: false };
    }
    let probedDirect = false;
    let firstSeen = notFoundSince.get(orderId);
    if (firstSeen === undefined) {
      const direct = await probeAbsentOrderDirect(orderId);
      probedDirect = true;
      if (direct !== ORDER_NOT_FOUND) return direct;
      firstSeen = Date.now();
      notFoundSince.set(orderId, firstSeen);
    }
    if (Date.now() - firstSeen < CLIENT_ID_SETTLE_MS || !sinceMs) return null;
    const history = await passCache.getReconciliationFills(orderId, sinceMs - CREATED_BEFORE_INTENT_MS);
    if (!Array.isArray(history) || isIncomplete(history)) return null;
    // A trade once seen stays evidence, even if a later read no longer has it.
    const rows = history.filter(row => row?.orderId === orderId).map(toOrderFillRow);
    const fills = [...new Map([...(cached?.fills ?? []), ...rows].map(fill => [fill.tradeId, fill])).values()];
    const hasExecutedFills = fills.some(fill => Number(fill?.size) > 0);
    // Before returning a negative (zero-fill) result that can authorize a
    // destructive purge or TP replacement, confirm with a fresh authoritative
    // direct lookup in case getOrderFills recovered since the initial 404.
    if (!hasExecutedFills && !cacheEmpty && !probedDirect) {
      const direct = await probeAbsentOrderDirect(orderId);
      probedDirect = true;
      if (direct !== ORDER_NOT_FOUND) return direct;
    }
    if (fills.length > 0 || cacheEmpty) historyFills.set(orderId, { readAt: Date.now(), fills });
    return { fills, fromHistory: true, probedDirect };
  };

  /**
   * A saved entry/ladder order the exchange no longer knows (confirmed absent
   * from a complete open-order listing). An order with no execution is retired,
   * so ladder rebuild and fund close unblock. A filled one is booked from its
   * trade rows through handleOrderFill, once they cover any size already known
   * to have filled. Anything less, or a history that cannot be read yet, keeps
   * the row for a later tick. Fills an adapter still lists by order id are not
   * booked here: Manual Trades reads them the same way.
   * @param {{orderId: string, knownFilledSize?: number, placedAt?: number}} savedEntry
   * @param {'entry'|'ladder_entry'} entryType
   * @param {Error} err
   * @param {ReturnType<typeof createPassCache>} [passCache]
   */
  const retireAbsentSavedEntry = async (savedEntry, entryType, err, passCache = createPassCache()) => {
    const { orderId } = savedEntry;
    let knownFilledSize = savedEntry.knownFilledSize || 0;
    const keep = (why, next) => logger.warn(
      `⚠️ [${exchange}] Reconcile: saved ${entryType} ${orderId.slice(0, 8)} not found on exchange, but ${why} — keeping the row; ${next}`,
      { orderId, entryType, knownFilledSize, error: err.message }
    );
    const recheck = 'checking again on a later reconcile';
    const read = await readAbsentOrderFills(orderId, savedEntry.placedAt, knownFilledSize > 0, passCache);
    if (!read) {
      return keep('its fills are not confirmed yet', savedEntry.placedAt
        ? recheck
        : 'it has no placement time to read the history from, so check the order on the exchange');
    }
    // Another path may have taken the order, or raised its known size, while
    // its fills were read.
    const savedRow = () => [...(positionState.pendingEntryOrders || []), ...(positionState.pendingLadderOrders || [])]
      .find(row => row.orderId === orderId);
    const current = savedRow();
    if (!current || recentlyProcessedFills.has(orderId) || incompleteFillRetries.has(orderId)) return;
    knownFilledSize = current.knownFilledSize || 0;
    const executed = read.fills.filter(fill => Number(fill?.size) > 0);
    const trades = sumTrades(executed);
    const filled = trades.filledSize;
    // Preserve positive evidence before awaiting another exchange read. An
    // intervening OPEN response can forget the in-memory history, but must not
    // allow a later empty direct lookup (including after restart) to purge it.
    stampKnownFilledSize(orderId, filled);
    // The tolerance is for summing trades: no trades never cover a known fill.
    if (filled < knownFilledSize - 1e-8 || (knownFilledSize > 0 && !(filled > 0))) {
      return keep(`its trades show ${filled} of the ${knownFilledSize} known to have filled`,
        `${recheck}; if this persists, check the order on the exchange`);
    }
    if (!(filled > 0)) {
      if (!await confirmTpAbsent(orderId, 'not found', entryType, passCache, { freshForNegative: true })) return;
      const refreshed = savedRow();
      if (!refreshed || recentlyProcessedFills.has(orderId) || incompleteFillRetries.has(orderId)) return;
      knownFilledSize = refreshed.knownFilledSize || 0;
      if (knownFilledSize > 0) {
        return keep(`its trades show ${filled} of the ${knownFilledSize} known to have filled`,
          `${recheck}; if this persists, check the order on the exchange`);
      }
      logger.warn(
        `⚠️ [${exchange}] Reconcile: saved ${entryType} ${orderId.slice(0, 8)} not found on exchange and never filled — purging row`,
        { orderId, entryType, error: err.message }
      );
      purgeSavedEntry(savedEntry, entryType);
      return;
    }
    if (!read.fromHistory) {
      stampKnownFilledSize(orderId, filled);
      return keep('the exchange still reports fills for it', 'import the fill through Manual Trades');
    }
    // Before auto-booking and retiring a saved entry from shared trade history,
    // confirm with a fresh authoritative direct lookup (in case getOrderFills
    // recovered with more complete fills since the initial 404) and fresh
    // negative open-order confirmation (in case the order is still resting).
    const requiredFilled = Math.max(knownFilledSize, filled);
    if (!read.probedDirect) {
      const direct = await probeAbsentOrderDirect(orderId, { forgetOnMatch: false });
      if (direct === null) {
        stampKnownFilledSize(orderId, requiredFilled);
        return keep('its fills are not confirmed yet', recheck);
      }
      if (direct !== ORDER_NOT_FOUND) {
        const refreshed = savedRow();
        if (!refreshed || recentlyProcessedFills.has(orderId) || incompleteFillRetries.has(orderId)) return;
        knownFilledSize = refreshed.knownFilledSize || 0;
        const highWater = Math.max(knownFilledSize, filled);
        const directExecuted = direct.fills.filter(fill => Number(fill?.size) > 0);
        const directFilled = sumTrades(directExecuted).filledSize;
        if (directFilled < highWater - 1e-8 || !(directFilled > 0)) {
          // Contradictory empty or reduced direct result: keep historyFills,
          // notFoundSince, and durable knownFilledSize until reconciled.
          stampKnownFilledSize(orderId, highWater);
          return keep(`its trades show ${directFilled} of the ${highWater} known to have filled`,
            `${recheck}; if this persists, check the order on the exchange`);
        }
        stampKnownFilledSize(orderId, Math.max(highWater, directFilled));
        forgetNotFound(orderId);
        return keep('the exchange still reports fills for it', 'import the fill through Manual Trades');
      }
    }
    if (!await confirmTpAbsent(orderId, 'not found', entryType, passCache, { freshForNegative: true })) return;
    const latest = savedRow();
    if (!latest || recentlyProcessedFills.has(orderId) || incompleteFillRetries.has(orderId)) return;
    knownFilledSize = latest.knownFilledSize || 0;
    if (filled < knownFilledSize - 1e-8) {
      return keep(`its trades show ${filled} of the ${knownFilledSize} known to have filled`,
        `${recheck}; if this persists, check the order on the exchange`);
    }
    // Saved first, so a failed booking or a later empty read cannot purge a filled order.
    stampKnownFilledSize(orderId, filled);
    await catchUpTerminalEntry(latest, { status: 'CANCELLED', ...trades }, entryType, executed);
    if (!savedRow()) forgetNotFound(orderId);
  };

  /**
   * Reconcile step: re-detect saved entry/ladder orders that fell out of executor
   * tracking (issue #673). Returns the dispatched chain, or null.
   * @param {ReturnType<typeof createPassCache>} [passCache]
   */
  const sweepOrphanedSavedOrders = (passCache = createPassCache()) => {
    // Sweep for saved entry/ladder orders that have fallen out of the
    // executor's own tracking without ever reaching a terminal outcome in
    // positionState (issue #673). checkPendingOrderFills (above) and
    // handleCancelledOrder both delete a terminal order from
    // orderExecutor's pendingOrders BEFORE invoking onFillDetected, and
    // onFillDetected's engine-level retry (issue #679) is bounded — once it
    // exhausts its retries it gives up, but only a SUCCESSFUL
    // handleOrderFill removes the row from positionState.pendingEntryOrders
    // / pendingLadderOrders. Nothing else re-polled those lists at
    // runtime — only the startup catch-up did — so a transient error after
    // a buy fill could leave it invisible to both the executor and the
    // fill pipeline until the process restarted. This sweep re-detects the
    // gap every reconcile tick instead.
    if (!getOrderExecutor().capabilities?.liveReconciliation) return null;
    return (async () => {
      const trackedIds = new Set(
        /** @type {Required<import('../types').OrderExecutor>} */ (getOrderExecutor()).getPendingOrdersList()
          .filter(o => o.type === 'entry' || o.type === 'ladder_entry')
          .map(o => o.orderId)
      );
      // Dedupe by orderId (entry list wins ties) rather than concatenating
      // both lists directly — an orderId should never legitimately sit in
      // both, but if a stray duplicate row ever did, processing it twice
      // in the same pass would waste a redundant getOrder/handleOrderFill
      // round trip and, on a failure, let the second restorePendingOrder
      // call silently overwrite the first with the wrong type/ladderIndex
      // (issue #673).
      const orphanMap = new Map();
      for (const savedEntry of positionState.pendingEntryOrders || []) {
        if (!orphanMap.has(savedEntry.orderId)) orphanMap.set(savedEntry.orderId, { savedEntry, entryType: 'entry' });
      }
      for (const savedEntry of positionState.pendingLadderOrders || []) {
        if (!orphanMap.has(savedEntry.orderId)) orphanMap.set(savedEntry.orderId, { savedEntry, entryType: 'ladder_entry' });
      }
      // The dedup key for any terminal buy collapses to the bare
      // orderId (makeFillDedupKey), regardless of isPartialFill/size.
      // If the polling callback path is already mid-flight or
      // engine-level-retrying (issue #679) this exact order, skip it
      // BEFORE spending a getOrder round trip — let it finish instead
      // of racing a second handleOrderFill call for the same orderId.
      // shouldSkipOwnedBuyRecommit dedups any true overlap that slips past
      // this, but avoiding the race (and the wasted network call) is
      // cheaper than relying on that alone. If it eventually exhausts
      // its retries, both maps clear the key and this sweep catches it
      // up on a later tick.
      const orphans = [...orphanMap.values()].filter(
        ({ savedEntry }) => !trackedIds.has(savedEntry.orderId)
          && !recentlyProcessedFills.has(savedEntry.orderId)
          && !incompleteFillRetries.has(savedEntry.orderId)
      );

      if (orphans.length > 0) {
        const outcomes = await fetchOrdersByIds(
          getAdapter(),
          orphans.map(({ savedEntry }) => savedEntry.orderId),
          {
            concurrency: 8,
            context: 'orphan saved order sweep',
            onWarn: (msg, meta) => logger.warn(`⚠️ [${exchange}] ${msg}`, meta),
          }
        );

        for (const { savedEntry, entryType } of orphans) {
          if (recentlyProcessedFills.has(savedEntry.orderId) || incompleteFillRetries.has(savedEntry.orderId)) {
            continue;
          }

          const outcome = outcomes.get(savedEntry.orderId);
          if (!outcome) continue;
          if (outcome.status === 'rejected') {
            const err = outcome.reason;
            // An explicit not-found only retires the row once a complete
            // open-order listing also lacks the id (same rule as body TPs).
            // Any doubt keeps the row for the next tick.
            if (isOrderNotFoundError(err) && await confirmTpAbsent(savedEntry.orderId, 'not found', entryType, passCache)) {
              await retireAbsentSavedEntry(savedEntry, entryType, err, passCache);
              continue;
            }
            logger.warn(
              `⚠️ [${exchange}] Reconcile: could not check orphaned ${entryType} ${savedEntry.orderId.slice(0, 8)} (untracked by executor): ${err.message} — will retry next tick`,
              { orderId: savedEntry.orderId, entryType, error: err.message }
            );
            continue;
          }

          const orderStatus = outcome.value;
          forgetNotFound(savedEntry.orderId);
          if (!isTerminalStatus(orderStatus)) {
            // Still live on the exchange (OPEN/PARTIALLY_FILLED) — re-arm
            // executor tracking instead of merely skipping it, so the
            // ordinary checkPendingOrderFills polling path (with its own
            // advancing-partial routing via partialFillTracker) picks it
            // back up on the next tick. Without this, an order that fell
            // out of tracking while still resting would only ever be
            // re-checked by THIS sweep's own terminal-only gate, silently
            // missing any intermediate partial fill until it eventually
            // reaches a terminal state (issue #673).
            getOrderExecutor().restorePendingOrder(savedEntry.orderId, buildRestoreSpec(savedEntry, entryType));
            continue;
          }

          logger.warn(
            `⚠️ [${exchange}] Reconcile: orphaned ${entryType} ${savedEntry.orderId.slice(0, 8)} is ${orderStatus.status} but missing from executor tracking — catching up`,
            { orderId: savedEntry.orderId, entryType, status: orderStatus.status }
          );
          const result = await catchUpTerminalEntry(savedEntry, orderStatus, entryType);
          // Truly empty cancel — safe to purge, nothing to record.
          if (result.outcome === 'empty') purgeSavedEntry(savedEntry, entryType);
        }
      }
    })().catch(err => {
      logger.error(`❌ [${exchange}] Orphaned entry/ladder sweep failed: ${err.message}`, { error: err.message });
    });
  };

  /**
   * Historical order reads can briefly report a live order as cancelled or missing.
   * @param {string} orderId
   * @param {string} status
   * @param {string} [kind]
   * @param {ReturnType<typeof createPassCache>} [passCache]
   * @param {{ freshForNegative?: boolean }} [options]
   */
  const confirmTpAbsent = async (orderId, status, kind = 'TP', passCache = createPassCache(), options = {}) => {
    const openOrders = await passCache.getOpenOrders(orderId, options);
    if (isOrderConfirmedAbsent(openOrders, orderId)) return true;
    if (isOrderStillOpen(openOrders, orderId)) forgetNotFound(orderId);
    logger.warn(
      `⚠️ [${exchange}] ${kind} ${orderId} reported ${status}, but the open-order listing did not confirm absence — retaining tracking`,
      { orderId, status }
    );
    return false;
  };

  /**
   * A body TP the exchange no longer knows may still have executed. Before it
   * is re-placed, read its fills from the exchange and the local ledger; any
   * execution is booked through handleOrderFill on the merged set and the TP
   * keeps its identity, so the body is never sold twice.
   * @param {import('./celestial-hierarchy').CelestialBody} body
   * @param {string} orderId
   * @param {ReturnType<typeof createPassCache>} [passCache]
   * @returns {Promise<'none'|'unknown'|'routed'>} `none`: no fill anywhere, safe to
   *   re-place; `unknown`: the exchange fills are not confirmed, retry next tick;
   *   `routed`: fills were sent to handleOrderFill
   */
  const routeAbsentTpFills = async (body, orderId, passCache = createPassCache()) => {
    const readKnownTpFilledSize = () => (
      body.knownTpFilled?.orderId === orderId && Number(body.knownTpFilled.filledSize) > 0
        ? Number(body.knownTpFilled.filledSize)
        : 0
    );
    const isCurrentTp = () => body.tpOrderId === orderId
      && (positionState.celestialBodies || []).includes(body);
    const stampKnownTpFilledSize = (size) => {
      if (!(size > 0) || !isCurrentTp()) return;
      if (size > readKnownTpFilledSize()) {
        body.knownTpFilled = { orderId, filledSize: size };
        saveLiveState();
      }
    };
    const initialKnownTpFilled = readKnownTpFilledSize();
    // The TP cannot have sold before the body's first buy.
    const remote = await readAbsentOrderFills(orderId, bodyTpSinceMs(body), initialKnownTpFilled > 0, passCache);
    if (!remote) {
      logger.warn(
        `⚠️ [${exchange}] Body ${body.id.slice(-8)} TP ${orderId.slice(0, 8)} not found on exchange, but its fills are not confirmed yet — retaining tracking for the next reconcile`,
        { bodyId: body.id, orderId, orderType: 'body_tp' }
      );
      return 'unknown';
    }
    const executed = (fills) => fills.filter(fill => Number(fill?.size) > 0);
    const totalSize = (fills) => fills.reduce((sum, fill) => sum + Number(fill.size), 0);
    // Merge real trades from both sources by trade ID: the exchange may have
    // aged out some the ledger holds, and the ledger may lack some the
    // exchange still reports. A synthetic coverage row stands in for real
    // trades it overlaps, so it is never added to them: the ledger's own rows
    // are used instead when they cover more than the merged real trades.
    const mergeWithLedger = (sourceFills) => {
      const remoteFills = executed(sourceFills);
      const remoteIds = new Set(remoteFills.map(fill => fill.tradeId));
      const ledgerFills = executed(fillLedger.getFillsForOrder(orderId)).filter(fill => fill.side === 'sell');
      const ledgerOnlyTrades = ledgerFills.filter(fill => !fill.syntheticCoverage && !remoteIds.has(fill.tradeId));
      const realFills = [...remoteFills, ...ledgerOnlyTrades];
      const fills = totalSize(ledgerFills) > totalSize(realFills) ? ledgerFills : realFills;
      return { fills, ledgerFills, filledSize: totalSize(fills) };
    };
    // Do not stamp an old body or its successor TP after an asynchronous read.
    if (!isCurrentTp()) return 'unknown';
    let { fills, ledgerFills, filledSize } = mergeWithLedger(remote.fills);
    const knownTpFilledSize = readKnownTpFilledSize();
    // Persist observed execution before the second direct/open-order lookup
    // can contradict or discard the per-pass history cache.
    stampKnownTpFilledSize(filledSize);
    if (filledSize < knownTpFilledSize - 1e-8 || (knownTpFilledSize > 0 && !(filledSize > 0))) {
      logger.warn(
        `⚠️ [${exchange}] Body ${body.id.slice(-8)} TP ${orderId.slice(0, 8)} not found on exchange, but its trades show ${filledSize} of the ${knownTpFilledSize} known to have filled — retaining tracking for the next reconcile`,
        { bodyId: body.id, orderId, orderType: 'body_tp', filledSize, knownTpFilledSize }
      );
      return 'unknown';
    }
    if (!(filledSize > 0)) return 'none';
    // A partial goes through the partial-sell freeze, which cannot confirm an
    // order the exchange no longer knows: it stays tracked for the operator.
    let fullTp = isFullTpExecution(body, filledSize);
    let bookingFromHistory = remote.fromHistory;
    // Before auto-booking a full TP execution (which retires the body) from
    // shared trade history — or periodically (with bounded backoff) when broad
    // history only shows a partial fill — confirm with a fresh authoritative
    // direct lookup in case getOrderFills recovered full fills since the
    // initial 404, preserving durable positive high-water if direct fails or
    // contradicts history.
    const shouldProbeDirect = remote.fromHistory && !remote.probedDirect
      && (fullTp || canProbePartialTpDirect(orderId, Date.now()));
    if (shouldProbeDirect) {
      const highWater = Math.max(knownTpFilledSize, filledSize);
      const direct = await probeAbsentOrderDirect(orderId, { forgetOnMatch: false });
      if (direct === null) {
        stampKnownTpFilledSize(highWater);
        logger.warn(
          `⚠️ [${exchange}] Body ${body.id.slice(-8)} TP ${orderId.slice(0, 8)} not found on exchange, but its fills are not confirmed yet — retaining tracking for the next reconcile`,
          { bodyId: body.id, orderId, orderType: 'body_tp' }
        );
        return 'unknown';
      }
      if (!isCurrentTp()) return 'unknown';
      if (direct === ORDER_NOT_FOUND) {
        if (!fullTp) recordPartialTpDirectNotFound(orderId, Date.now());
      } else {
        const directMerged = mergeWithLedger(direct.fills);
        const requiredSize = Math.max(readKnownTpFilledSize(), highWater);
        if (!(directMerged.filledSize > 0) || directMerged.filledSize < requiredSize - 1e-8) {
          // Contradictory empty or reduced direct result: preserve historyFills,
          // notFoundSince, and durable body.knownTpFilled until reconciled.
          stampKnownTpFilledSize(requiredSize);
          logger.warn(
            `⚠️ [${exchange}] Body ${body.id.slice(-8)} TP ${orderId.slice(0, 8)} not found on exchange, but direct lookup returned ${directMerged.filledSize} of the ${requiredSize} known to have filled — retaining tracking for the next reconcile`,
            { bodyId: body.id, orderId, orderType: 'body_tp', filledSize: directMerged.filledSize, knownTpFilledSize: requiredSize }
          );
          return 'unknown';
        }
        stampKnownTpFilledSize(directMerged.filledSize);
        forgetNotFound(orderId);
        ({ fills, ledgerFills, filledSize } = directMerged);
        fullTp = isFullTpExecution(body, filledSize);
        bookingFromHistory = false;
      }
    }
    if (fullTp && bookingFromHistory) {
      if (!await confirmTpAbsent(orderId, 'not found', 'TP', passCache, { freshForNegative: true }) || !isCurrentTp()) {
        return 'unknown';
      }
      // Other paths may have observed more execution during the open-order read.
      if (filledSize < readKnownTpFilledSize() - 1e-8) return 'unknown';
    }
    logger.warn(
      `⚠️ [${exchange}] Body ${body.id.slice(-8)} TP ${orderId.slice(0, 8)} not found on exchange but has ${filledSize} filled — booking it instead of re-placing`,
      { bodyId: body.id, orderId, orderType: 'body_tp', filledSize, source: fills === ledgerFills ? 'ledger' : 'merged trades' }
    );
    getOrderExecutor().markSettled(orderId);
    await handleOrderFill(normalizeOrderStatusToFillData(orderId, 'sell', {
      status: fullTp ? 'FILLED' : 'CANCELLED',
      ...sumTrades(fills),
    }, { confirmedFills: fills }));
    if (body.tpOrderId !== orderId) forgetNotFound(orderId);
    return 'routed';
  };

  /**
   * Reconcile step: check each celestial body TP for fills/cancellations the
   * WebSocket may have missed. Returns one dispatched chain per body with a TP.
   * @param {import('../types').PolledOrderStatuses|null} [statuses]
   * @param {ReturnType<typeof createPassCache>} [passCache]
   */
  const reconcileBodyTps = (statuses, passCache = createPassCache()) => {
    const readOrder = (id) => {
      if (!statuses?.has(id)) return getAdapter().getOrder(id);
      const cached = statuses.get(id);
      if (cached == null) return Promise.resolve(null);
      return 'lookupError' in cached ? Promise.reject(cached.lookupError) : Promise.resolve(cached);
    };
    // Check celestial body TP orders for fills/cancellations that WebSocket might have missed
    const chains = [];
    for (const body of [...(positionState.celestialBodies || [])]) {
      const orderId = body.tpOrderId;
      if (!orderId) continue;
      chains.push(readOrder(orderId)
        .then(async (bodyStatus) => {
          if (bodyStatus) forgetNotFound(orderId);
          if (body.tpOrderId !== orderId) return;
          if (isFilledStatus(bodyStatus)) {
            const tierCfg = celestialHierarchy.getTierConfig(body.tier);
            logger.info(
              `${tierCfg.emoji} [${exchange}] Reconcile detected body TP ${body.tpOrderId} filled`,
              { bodyId: body.id, orderId: body.tpOrderId, orderType: 'body_tp', status: bodyStatus.status }
            );
            const fillData = normalizeOrderStatusToFillData(body.tpOrderId, 'sell', bodyStatus);
            getOrderExecutor().markSettled(body.tpOrderId);
            await handleOrderFill(fillData);
          } else if (isCancelledStatus(bodyStatus)) {
            // A cancel-for-replace whose booking failed (#670) left the
            // execution it knew about on the body; retry with it rather
            // than trusting a status that may omit the filled size.
            const knownExecution = knownTpCancelExecution(body, bodyStatus);
            if (knownExecution) {
              getOrderExecutor().markSettled(body.tpOrderId);
              await bookTpCancelExecution(body, body.tpOrderId, knownExecution, 'Reconcile retry');
            } else if (bodyStatus.filledSize > 0) {
              // Route partials through handleOrderFill before re-placing — otherwise
              // they're lost (Gemini has no order-events WS, and polling drops the
              // order from pendingOrders once it sees CANCELLED).
              logger.warn(
                `⚠️ [${exchange}] Reconcile detected body ${body.id.slice(-8)} TP ${body.tpOrderId.slice(0, 8)} ${bodyStatus.status} with ${bodyStatus.filledSize} partial fill — routing through handleOrderFill`,
                {
                  bodyId: body.id,
                  orderId: body.tpOrderId,
                  status: bodyStatus.status,
                  filledSize: bodyStatus.filledSize,
                }
              );
              getOrderExecutor().markSettled(body.tpOrderId);
              await handleOrderFill(normalizeOrderStatusToFillData(body.tpOrderId, 'sell', bodyStatus));
            } else if (hasKnownTpFilled(body)) {
              logger.warn(
                `⚠️ [${exchange}] Reconcile: body ${body.id.slice(-8)} TP ${orderId.slice(0, 8)} reported ${bodyStatus.status} with 0 filled, but ${body.knownTpFilled?.filledSize} was previously observed — retaining tracking`,
                { bodyId: body.id, orderId, status: bodyStatus.status, knownTpFilledSize: body.knownTpFilled?.filledSize }
              );
            } else if (await confirmTpAbsent(orderId, bodyStatus.status, 'TP', passCache, { freshForNegative: true }) && body.tpOrderId === orderId) {
              logger.warn(
                `⚠️ [${exchange}] Reconcile detected body ${body.id.slice(-8)} TP ${orderId.slice(0, 8)} ${bodyStatus.status} — clearing for re-placement`,
                { bodyId: body.id, orderId, status: bodyStatus.status }
              );
              getOrderExecutor().removeBodyTracking(orderId);
              body.tpOrderId = null;
              body.tpPrice = 0;
              body.assetOnOrder = 0;
              if (body.needsTpReprice) body.needsTpReprice = false;
              saveLiveState();
              await placeBodyTp(body);
            }
          } else if (isOpenStatus(bodyStatus)) {
            // A body a gated orphan may be selling keeps its working TP as it
            // is: a freeze or a re-size cancels it, and the gate forbids the
            // re-place. Its fill books once the order is terminal.
            if (orphanGate.blocks(body.id)) return;
            if (bodyStatus.filledSize > 0) {
              // Route partials through handleOrderFill — cancelPartialFillOrder
              // freezes the order and the partial-fill branch resizes the body,
              // which also handles the stale-size case implicitly.
              logger.warn(
                `⚠️ [${exchange}] Reconcile: body ${body.id.slice(-8)} TP ${body.tpOrderId.slice(0, 8)} has ${bodyStatus.filledSize} partial fill while OPEN — routing through handleOrderFill`,
                {
                  bodyId: body.id,
                  orderId: body.tpOrderId,
                  status: bodyStatus.status,
                  filledSize: bodyStatus.filledSize,
                }
              );
              getOrderExecutor().markSettled(body.tpOrderId);
              await handleOrderFill(normalizeOrderStatusToFillData(body.tpOrderId, 'sell', bodyStatus));
            } else {
              // A sale of this TP still waits to be booked: re-placing for
              // the un-reduced body would list it again.
              if (hasPendingTpExecution(body)) return;
              // Keep the working TP if the body is now too small to place a replacement.
              const sized = sizeBodyTpAt(body, body.tpPrice);
              if ('dust' in sized || !(sized.sellQty > 0)) return;
              const { sellQty } = sized;
              const sizeStale = sized.incrementApplied !== false && Math.abs(sellQty - body.assetOnOrder) > 0.00000001;
              if (body.needsTpReprice || sizeStale) {
                logger.warn(`⚠️ [${exchange}] Reconcile: body ${body.id.slice(-8)} TP stale (onOrder=${body.assetOnOrder}, expected=${sellQty}) — cancelling for re-place`);
                const outcome = await cancelBodyTpForReplace(body, 'Reconcile stale-size');
                if (outcome === 'cancelled') {
                  body.needsTpReprice = false;
                  saveLiveState();
                  await placeBodyTp(body);
                } else if (outcome === 'booked' && body.needsTpReprice) {
                  body.needsTpReprice = false;
                  saveLiveState();
                }
              }
            }
          }
        }, async (err) => {
          if (!isOrderNotFoundError(err) || body.tpOrderId !== orderId) return;
          if (!await confirmTpAbsent(orderId, 'not found', 'TP', passCache) || body.tpOrderId !== orderId) return;
          const knownExecution = knownTpCancelExecution(body, null);
          if (knownExecution) {
            getOrderExecutor().markSettled(orderId);
            await bookTpCancelExecution(body, orderId, knownExecution, 'Reconcile retry (not found)');
            return;
          }
          // An exchange can age out a filled order or 404 one briefly after
          // it fills. Re-place only once no fills exist for it (#2992).
          if (await routeAbsentTpFills(body, orderId, passCache) !== 'none' || body.tpOrderId !== orderId) return;
          if (!await confirmTpAbsent(orderId, 'not found', 'TP', passCache, { freshForNegative: true })
            || body.tpOrderId !== orderId || !(positionState.celestialBodies || []).includes(body)) return;
          if (hasKnownTpFilled(body)) return;
          logger.warn(
            `⚠️ [${exchange}] Body ${body.id.slice(-8)} TP ${orderId.slice(0, 8)} not found on exchange — clearing for re-placement`,
            { bodyId: body.id, orderId, orderType: 'body_tp', error: err.message }
          );
          getOrderExecutor().removeBodyTracking(orderId);
          forgetNotFound(orderId);
          body.tpOrderId = null;
          body.tpPrice = 0;
          body.assetOnOrder = 0;
          if (body.needsTpReprice) body.needsTpReprice = false;
          saveLiveState();
          await placeBodyTp(body);
        })
        // Terminal guard: this getOrder chain is fire-and-forget inside the
        // loop, and both status and rejection handlers above await
        // handleOrderFill / placeBodyTp, which can themselves reject. Without
        // this, such a rejection escapes as an unhandled rejection and
        // crashes the process (Node ≥15) — the reconcile loop re-checks this
        // body on the next tick anyway (issue #99).
        .catch(err => {
          logger.error(
            `❌ [${exchange}] Body ${body.id.slice(-8)} TP reconcile handler error: ${err.message}`,
            { bodyId: body.id, orderId, orderType: 'body_tp', error: err.message }
          );
        }));
    }
    return chains;
  };

  /**
   * One reconciliation pass. Extracted from the setInterval callback so the
   * #196 lock-release integration test can drive a single tick directly (via the
   * _test hooks) without a lingering interval. Behaviour is identical to the
   * inlined callback it replaced.
   */
  const reconcileTick = () => {
    if (!ctx.isRunning) return; // Guard against firing after stop
    return engineLocks.withReconcileLock(async () => {
      // Collect every async chain this tick dispatches so the reconcile lock is
      // held until ALL of them settle — the body-TP chains cancel/replace
      // TPs fire-and-forget, and clearing the flag on the recovery promise alone
      // would let a merge (or the next reconcile tick) race an in-flight TP
      // re-placement (#189 review).
      // A pending correction that cannot be applied throws by design, and a
      // placement-intent read can fail on disk. Neither may abort the pass:
      // fill polling, the orphan sweep and TP reconciliation still run. Fill
      // ingestion resumes corrections itself and fails closed, and a new
      // placement still refuses while an intent is unresolved (#2992).
      const logStepFailure = (label) => (err) => {
        logger.error(`❌ [${exchange}] ${label} failed (will retry next reconcile): ${err.message}`, { error: err.message });
      };
      try { fillLedger.resumeBuyCorrections(); } catch (err) { logStepFailure('Buy correction resume')(err); }
      try { fillLedger.resumeSellCorrections(); } catch (err) { logStepFailure('Sell correction resume')(err); }
      await reconcilePendingPlacements().catch(logStepFailure('Pending placement reconcile'));
      await recheckOrphanGate().catch((err) => {
        logger.warn(`⚠️ [${exchange}] Orphan gate re-check failed (will retry next reconcile): ${err.message}`, { error: err.message });
      });
      await retryOrphanRectification().catch((err) => {
        logger.warn(`⚠️ [${exchange}] Orphaned-order rectification re-run failed (will retry): ${err.message}`, { error: err.message });
      });
      await completeOwedCycleReset().catch((err) => {
        logger.error(`❌ [${exchange}] Owed cycle reset failed (will retry next reconcile): ${err.message}`, { error: err.message });
      });
      const passCache = createPassCache();
      const poll = reconcileEntryFills();
      const pending = [poll, sweepOrphanedSavedOrders(passCache)].filter(Boolean);
      const statuses = await poll;
      pending.push(...reconcileBodyTps(statuses, passCache));

      // Release the lock only after every dispatched chain settles (#189 review).
      return Promise.allSettled(pending);
    });
  };

  return {
    catchUpTerminalEntry,
    reconcileEntryFills,
    sweepOrphanedSavedOrders,
    reconcileBodyTps,
    reconcileTick,
  };
};

module.exports = { createReconcileLoop };
