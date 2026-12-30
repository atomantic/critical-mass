// @ts-check
'use strict';

/**
 * Cycle turnover and the drain/close lifecycle for one fund. Extracted
 * verbatim from regime-engine (issue #3015): the cycle reset
 * (`resetCycle` / `resetCycleLocked`, plus `completeOwedCycleReset`, which the
 * reconcile loop runs to pay a reset a body TP close still owes), the
 * drain/close ladder and entry buy-cancel sweeps, and the operator `close()` /
 * `reactivate()` transitions.
 *
 * This module owns two pieces of runtime state the engine reads back:
 * `cycleResetGeneration` (the count of cycle turnovers; exposed to satellites
 * as `ctx.cycleResetGeneration`) and the in-flight `closeCancelSweep` promise
 * (stop() drains it). Both are read through getters.
 *
 * Nothing here books P&L: a reset only starts a new ledger cycle and re-tags
 * the buys that landed during its own ladder cancel (#711); realized P&L still
 * comes only from the fill ledger's cycle-pair annotations.
 *
 * The order executor is read through `ctx.getOrderExecutor()` at each use
 * because the engine reassigns that binding (start, tests swapping deps), and
 * `entryEvaluator` / `stopGeneration` are passed as accessors because the
 * engine declares or bumps them after this factory runs.
 */

const celestialHierarchy = require('./celestial-hierarchy');
const { tradeEvents } = require('../trade-events');
const { clearCycleBuysBaseline } = require('../ledger/cycle-buys-baseline');
const { syncLadderStateAfterCancel } = require('./ladder-admission');
const { LIFECYCLE, closeDrainedEmptyPosition, returnPositionToActive } = require('./regime-state-store');
const { isBuyAlreadyCommitted } = require('./regime-pure-helpers');
const { describePlacementIntents } = require('../storage/placement-intent-storage');
const { getPendingWrites } = require('../storage/pending-writes');
const { STATUS: MANUAL_TRADE_STATUS, INTENT_PHASE } = require('../ledger/manual-trade-store');

/** @typedef {import('./regime-engine-context').FundContext} FundContext */

/**
 * A reset's temporal baseline. requestedCycleId may be null for the first
 * cycle; IDs may be renamed by recalculation without a turnover. Only the
 * generation establishes supersession. baselineTradeIds excludes open-body
 * buys when an owed reset must carry them, and is null until a sweep is needed
 * when no pre-queue baseline was captured. resetCause is not persisted.
 * @typedef {Object} CycleResetContext
 * @property {string|null} requestedCycleId
 * @property {number} baselineTurnoverGeneration
 * @property {Set<string>|null} baselineTradeIds
 * @property {'close'|'operator'} resetCause
 */

/**
 * Public reset result, preserving the engine's existing return shape.
 * turnedOver=true means this invocation established the boundary.
 * turnedOver=false, duplicateClose=true means a prior TP close of the requested
 * cycle already counted it: the caller reverses its pre-persisted close count.
 * duplicateClose=false means supersession without that prior close (e.g. an
 * operator reset); the genuine TP close still earns its optimizer samples.
 * @typedef {{turnedOver: true}|{turnedOver: false, duplicateClose: boolean}} CycleResetResult
 */

/**
 * Used both before cancellation and after its await. The caller supplies the
 * appropriate baseline generation; closes of later cycles cannot duplicate
 * the requested cycle's close. Returns null when this reset may proceed.
 * @param {CycleResetContext} context
 * @param {{turnoverGeneration: number, closeGenerationByCycleId: Map<string|null, number>}} snapshot
 * @returns {CycleResetResult|null}
 */
const classifyResetSupersession = (context, snapshot) => {
  if (context.baselineTurnoverGeneration === snapshot.turnoverGeneration) return null;
  return {
    turnedOver: false,
    duplicateClose: (snapshot.closeGenerationByCycleId.get(context.requestedCycleId) ?? -1)
      > context.baselineTurnoverGeneration,
  };
};

/**
 * Window buys postdate the captured rows. Keep a fully sold buy with its sell;
 * carry unsold buys and buys still owned by an open body, even after a partial
 * sale. A TP merely placed has no recorded sell size and is therefore unsold.
 * Inputs are snapshots; this helper never reads or changes the ledger/bodies.
 * @param {{windowBuys: Array<Object>, soldOrderIds: Set<string>, openBuyOrderIds: Set<string>}} snapshot
 * @returns {Array<Object>}
 */
const selectCarryForwardBuys = ({ windowBuys, soldOrderIds, openBuyOrderIds }) =>
  windowBuys.filter(fill => !soldOrderIds.has(fill.sellOrderId) || openBuyOrderIds.has(fill.orderId));

/**
 * A placement whose outcome is not settled yet, so it may still buy for this
 * fund: a placement intent on disk, or a Manual Trades buy not booked into a
 * body. Only a running engine settles these, so a drained fund must not be
 * marked closed while one is open (#3168). Live funds only.
 * @param {string} exchange
 * @param {string} pair
 * @param {Pick<ReturnType<typeof import('../ledger/manual-trade-store').createManualTradeStore>, 'getAll'>} [manualTradeStore]
 * @returns {string|null} Operator-facing reason, or null when nothing is open
 */
const describeUnsettledPlacement = (exchange, pair, manualTradeStore) => {
  if (describePlacementIntents(exchange, pair).length > 0) return 'an unresolved order placement';
  const hasManualBuy = manualTradeStore?.getAll().some(trade => trade.status === MANUAL_TRADE_STATUS.BUY_PENDING
    || (trade.status !== MANUAL_TRADE_STATUS.DISMISSED
      && (trade.recoveryIntent || trade.bodyIntent?.phase === INTENT_PHASE.PENDING)));
  return hasManualBuy ? 'a manual trade buy in progress' : null;
};

/**
 * @typedef {object} CycleLifecycleDeps
 * @property {FundContext} ctx
 * @property {Record<string, any>} fundEventData - Fund identity stamped on trade events
 * @property {{resetCycleTracking: () => void}} riskManager
 * @property {() => {resetCycleLatches: () => void}} getEntryEvaluator - Declared after this factory runs
 * @property {() => number} getStopGeneration - Bumped by every engine stop()
 * @property {<T>(label: string, run: () => Promise<T>) => Promise<T>} fencedWrite
 * @property {() => void} invalidateEntryAdmission
 * @property {() => void} scheduleLifecycleClosed
 * @property {() => Parameters<typeof describeUnsettledPlacement>[2]} getManualTradeStore
 * @property {() => void} saveLiveState
 * @property {(label: string) => void} saveLiveStateGuarded
 * @property {() => void} saveDryRunState
 */

/**
 * @param {CycleLifecycleDeps} deps
 */
const createCycleLifecycle = ({
  ctx,
  fundEventData, riskManager, getEntryEvaluator, getStopGeneration,
  fencedWrite, invalidateEntryAdmission, scheduleLifecycleClosed, getManualTradeStore,
  saveLiveState, saveLiveStateGuarded, saveDryRunState,
}) => {
  const { exchange, pair, fundLabel, isDryRun, logger, positionState, fillLedger, engineLocks } = ctx;

  // Number of cycle turnovers resetCycleLocked has performed. A reset with a
  // captured baseline compares it (not the cycle id, which an operator
  // recalculation can rename) to tell whether an earlier reset closed its cycle.
  let cycleResetGeneration = 0;
  /** @type {Promise<void>|null} In-flight close() buy-cancel sweep (entries + ladder rungs). */
  let closeCancelSweep = null;
  // True while the in-flight sweep is a tick's retry, which must not hold up reactivate().
  let isRetrySweep = false;
  // An operator who tried to reactivate during the sweep was told to try again:
  // leave an empty fund open for that retry instead of closing it at sweep end.
  let reactivateRequested = false;

  /**
   * Finish a cycle reset a body TP close still owes (#766) — its fill booked
   * the sell, then resetCycle threw, and the fill may never be re-delivered
   * (the WS path does not retry; polling retries are bounded and lost on
   * restart). Run from the reconcile tick, so it also covers a restart.
   * Skipped while a sweep or fill is in flight (either may be finishing it).
   */
  const completeOwedCycleReset = async () => {
    const owedFor = positionState.pendingCycleResetFor;
    if (!owedFor) return;
    if (engineLocks.isLadderBusy() || engineLocks.getFlags().fillInProgress > 0) return;
    const preserveOpenBodyBuys = (positionState.celestialBodies || []).length > 0;
    if (preserveOpenBodyBuys) {
      logger.warn(`⚠️ [${exchange}] Owed cycle reset for ${String(owedFor).slice(0, 8)} will carry buys owned by the open body into the new cycle`);
    }
    logger.warn(`🔁 [${exchange}] Completing the cycle reset owed by ${String(owedFor).slice(0, 8)}`);
    await resetCycle({ preserveOpenBodyBuys });
    saveLiveState();
    fillLedger.persist();
  };

  /**
   * Reset for new cycle. Serialised with every other ladder sweep (#766):
   * a TP close that lands mid-rebuild waits for it to finish, then cancels
   * the ladder it just placed. Reentrant, so a reset reached from inside a
   * sweep's own mid-cancel booking runs through.
   *
   * @param {{preserveOpenBodyBuys?: boolean, resetKind?: 'close'|'operator'}} [opts]
   *   - Treat buys owned by currently open bodies as post-close fills when
   *   paying an owed reset. Operator resets do not represent a completed
   *   trading cycle for optimizer accounting.
   * @returns {Promise<CycleResetResult>}
   */
  const resetCycle = async ({ preserveOpenBodyBuys = false, resetKind = 'close' } = {}) => {
    const turnoverKind = resetKind === 'operator' ? 'operator' : 'close';
    // Buys that land while this reset waits its turn postdate the close just
    // like the sweep's own (#711 — see resetCycleLocked), e.g. a rung of the
    // ladder the in-flight rebuild just placed. Snapshot the closing cycle
    // before queueing so they are carried too. An owed reset can also mark
    // buys owned by currently open bodies as post-close fills.
    let resetContext = null;
    if (engineLocks.isLadderBusy() || preserveOpenBodyBuys) {
      const cycleId = fillLedger.getCurrentCycleId();
      const cycleFills = cycleFillsFor(cycleId);
      const openBodyBuyTradeIds = preserveOpenBodyBuys
        ? new Set(cycleFills
          .filter(fill => fill.side === 'buy' && isBuyAlreadyCommitted(positionState.celestialBodies, fill.orderId))
          .map(fill => fill.tradeId))
        : new Set();
      resetContext = {
        requestedCycleId: cycleId,
        baselineTurnoverGeneration: cycleResetGeneration,
        resetCause: turnoverKind,
        baselineTradeIds: new Set(cycleFills.filter(fill => !openBodyBuyTradeIds.has(fill.tradeId)).map(fill => fill.tradeId)),
      };
    }
    return engineLocks.withLadderLock(() => resetCycleLocked(resetContext, turnoverKind), {
      onTimeout: 'proceed',
      label: 'Cycle reset',
      exchange,
    });
  };

  // The generation that closed each cycle. An operator turnover can supersede
  // a queued TP reset without making that TP close a duplicate, and a later TP
  // can close a different cycle before an earlier timed-out reset returns, so
  // a single latest-close generation is not enough for close accounting.
  const closeResetGenerationByCycleId = new Map();

  /**
   * A fresh ledger has no live cycle until its first reset: its fills are
   * stamped null, so the closing "cycle" is the null-cycle rows.
   * @param {string|null} cycleId - fillLedger.getCurrentCycleId() at call time
   */
  const cycleFillsFor = (cycleId) => (cycleId
    ? fillLedger.getCurrentCycleFills()
    : fillLedger.getAllFills().filter(f => f.cycleId == null));

  /**
   * @param {CycleResetContext|null} queuedContext -
   *   baseline captured before waiting; null means capture at lock entry
   * @param {'close'|'operator'} [resetKind='close']
   * @returns {Promise<CycleResetResult>}
   */
  const resetCycleLocked = async (queuedContext, resetKind = 'close') => {
    // Capture before the only await (ladder cancellation). Null is a real
    // first-cycle identity; generation, not a recalculatable ID, detects turnover.
    const closingCycleId = fillLedger.getCurrentCycleId();
    const resetContext = queuedContext || {
      requestedCycleId: closingCycleId,
      baselineTurnoverGeneration: cycleResetGeneration,
      baselineTradeIds: null,
      resetCause: resetKind,
    };
    const queuedSupersession = classifyResetSupersession(resetContext, {
      turnoverGeneration: cycleResetGeneration,
      closeGenerationByCycleId: closeResetGenerationByCycleId,
    });
    if (queuedSupersession) {
      logger.info(`🔄 [${exchange}] Queued cycle reset skipped — the cycle it was asked to close was already closed while it waited (now ${closingCycleId})`);
      positionState.pendingCycleResetFor = null;
      return queuedSupersession;
    }
    const closingCycleFills = () => cycleFillsFor(closingCycleId);
    let preSweepTradeIds = resetContext.baselineTradeIds;
    // A timed-out lock permits overlap: compare again after cancellation using
    // the generation at entry, while retaining the originally requested cycle.
    const sweepContext = { ...resetContext, baselineTurnoverGeneration: cycleResetGeneration };

    // Cancel remaining ladder orders - check both positionState and executor tracking
    const executorLadderOrders = ctx.getOrderExecutor().getPendingLadderOrders();
    const hasTrackedLadder = (positionState.pendingLadderOrders && positionState.pendingLadderOrders.length > 0) || executorLadderOrders.length > 0;
    let cancelResult = null;
    if (positionState.ladderActive || hasTrackedLadder) {
      preSweepTradeIds = preSweepTradeIds || new Set(closingCycleFills().map(f => f.tradeId));
      cancelResult = await ctx.getOrderExecutor().cancelAllLadderOrders();
      const cancelled = cancelResult?.cancelled || 0;
      const partialFills = cancelResult?.partialFills || 0;
      if (cancelled > 0) logger.info(`🧹 [${exchange}] Cancelled ${cancelled} unfilled ladder orders${partialFills > 0 ? ` (${partialFills} partially filled during the cancel and were booked)` : ''}`);
      // Two resets that both timed out on the ladder lock can overlap here;
      // only the first to finish its sweep turns the cycle over (#766).
      const sweepSupersession = classifyResetSupersession(sweepContext, {
        turnoverGeneration: cycleResetGeneration,
        closeGenerationByCycleId: closeResetGenerationByCycleId,
      });
      if (sweepSupersession) {
        logger.info(`🔄 [${exchange}] Cycle reset skipped after its sweep — a concurrent reset already turned the cycle over`);
        return sweepSupersession;
      }
    }

    // Reset ladder state — sync from executor tracking and retain any rung that
    // failed to cancel, filled during cancel, or carries an unbooked known
    // partial so nothing is silently dropped (#2810, #2812).
    const ladderSync = syncLadderStateAfterCancel(positionState, ctx.getOrderExecutor(), cancelResult);
    if (ladderSync.hasRemaining) {
      logger.warn(
        `⚠️ [${exchange}] Cycle reset retained ${ladderSync.retainedCount} uncancelled/unbooked ladder order(s)`,
        { remainingTracked: ladderSync.remainingTracked, orderIds: ladderSync.remainingOrders.map(o => o.orderId) }
      );
    }

    // A one-off mode lasts one cycle; a one-off ladder with rungs retained
    // above keeps its mark so booking them still ends it.
    positionState.entryModeOverride = ladderSync.hasRemaining && positionState.entryModeOverride === 'ladder' ? 'ladder' : null;
    positionState.ladderFallbackOpened = false;

    // Reset cycle counters and entry tracking
    positionState.cycleBuys = 0;
    // A new cycle starts below; any auto-reset baseline named the closing one (#2487)
    clearCycleBuysBaseline(positionState);
    positionState.anchorPrice = 0;
    positionState.scalingDisabled = false;
    positionState.scalingDisabledReason = null;
    getEntryEvaluator().resetCycleLatches();

    // Position totals come only from the remaining bodies (zeros when none).
    const bodies = positionState.celestialBodies || [];
    celestialHierarchy.syncPositionState(positionState, bodies);

    // Buys that landed during the sweep — ingested under the closing cycle
    // (ingestFill stamps the cycle live at ingest time) but not in the
    // pre-sweep snapshot. Sells stay put: a sell landing in that window closes
    // buys of the cycle it was ingested under — so a window buy whose body a
    // TP already closed (possible across a queued reset's wait, #766) stays
    // with that sell in the closing cycle rather than splitting the pair. A
    // TP only placed (sellOrderId is stamped at placement) does not count, and
    // neither does a partial sale: a body that still owns the buy is open.
    const windowBuys = preSweepTradeIds
      ? closingCycleFills().filter(f => f.side === 'buy' && !preSweepTradeIds.has(f.tradeId))
      : [];
    // Snapshot sale evidence and body ownership synchronously at the same point
    // as the original carry decision; a placed TP alone is not a booked sale.
    const soldOrderIds = new Set();
    const openBuyOrderIds = new Set();
    for (const fill of windowBuys) {
      if (fill.sellOrderId && fillLedger.getRecordedSizeForOrder(fill.sellOrderId) > 0) {
        soldOrderIds.add(fill.sellOrderId);
        if (isBuyAlreadyCommitted(bodies, fill.orderId)) openBuyOrderIds.add(fill.orderId);
      }
    }
    const sweepBuys = selectCarryForwardBuys({ windowBuys, soldOrderIds, openBuyOrderIds });

    // Persist the boundary in regime-state.json with the other operator-owned
    // position state. The fill ledger remains the fallback for legacy state
    // files that predate this marker.
    positionState.activeCycleId = fillLedger.startNewCycle();
    cycleResetGeneration++;
    if (resetContext.resetCause === 'close') closeResetGenerationByCycleId.set(closingCycleId, cycleResetGeneration);
    // Any completed turnover pays off a body TP close's owed reset (#766).
    positionState.pendingCycleResetFor = null;
    // Persist WHEN the cycle began too: it is the boundary recalculateCycles
    // uses to fold null-cycle fills the engine missed during downtime into
    // this cycle, and an empty post-reset cycle has no fill to infer it from (#705).
    positionState.activeCycleStartedAt = fillLedger.getCurrentCycleStartedAt();

    // Those sweep buys belong to the cycle just started: re-tag them, and
    // count the orders a surviving body already owns toward the new cycle's
    // buy steps — cycleBuys was zeroed above, and without this a mid-cancel
    // body contributes nothing to the maxCycleBuys cap until a restart's
    // ledger auto-correct (#711). A carried row no body owns yet (booking
    // still in flight, or deferred to a retry) is counted by its own commit,
    // which now lands in the new cycle.
    if (sweepBuys.length > 0) {
      for (const fill of sweepBuys) fillLedger.updateFillCycleId(fill.tradeId, positionState.activeCycleId);
      const carriedOrderIds = [...new Set(sweepBuys.map(f => f.orderId))];
      positionState.cycleBuys = carriedOrderIds.filter(id => isBuyAlreadyCommitted(bodies, id)).length;
      fillLedger.persist();
      logger.info(`🔀 [${exchange}] Carried ${sweepBuys.length} buy fill(s) (${carriedOrderIds.length} order(s)) that landed during the ladder cancel into ${positionState.activeCycleId}; cycleBuys=${positionState.cycleBuys}`, {
        closingCycleId,
        newCycleId: positionState.activeCycleId,
        orderIds: carriedOrderIds,
        cycleBuys: positionState.cycleBuys,
      });
    }
    riskManager.resetCycleTracking();

    const bodyCount = bodies.length;
    const bodyLabel = bodyCount > 0 ? `, ${bodyCount} celestial bodies preserved` : '';
    logger.info(`🔄 [${exchange}] Cycle reset, starting new cycle${bodyLabel}`);
    // Only a reset that actually turned the cycle over reaches here — the
    // stale/duplicate queued resets returned above without announcing.
    tradeEvents.cycleReset(exchange, positionState.cyclesCompleted, positionState.realizedPnL || 0, {
      ...fundEventData,
      resetKind: resetContext.resetCause,
      closedCycleId: closingCycleId,
      cycleId: positionState.activeCycleId,
    });

    // If the fund is draining, this cycle's TP fill is the trigger to close —
    // unless uncancelled buy orders or open bodies still remain (#2810). Defer
    // the engine stop to next tick so the current call stack (saveLiveState,
    // fillLedger.persist, etc.) finishes cleanly first.
    if (positionState.lifecycle === LIFECYCLE.DRAINING) {
      const unsettled = describeUnsettledOrder();
      if (hasPendingBuyOrders() || bodies.length > 0 || unsettled) {
        logger.warn(
          `⚠️ [${exchange}] Fund cycle drained, but still has ${unsettled || 'resting buy orders or open bodies'} — keeping lifecycle DRAINING instead of closing`,
          {
            openBodies: bodies.length,
            pendingLadderOrders: positionState.pendingLadderOrders?.length || 0,
            pendingEntryOrders: positionState.pendingEntryOrders?.length || 0,
          }
        );
      } else {
        positionState.lifecycle = LIFECYCLE.CLOSED;
        positionState.lifecycleChangedAt = Date.now();
        positionState.lifecycleClosedCycle = positionState.cyclesCompleted;
        announceClosed();
      }
    }
    return { turnedOver: true };
  };

  /** Publish a DRAINING → CLOSED transition and hand the engine to the host to stop. */
  const announceClosed = () => {
    logger.info(`🛑 [${exchange}] Fund drained — closing engine after cycle ${positionState.cyclesCompleted}`);
    tradeEvents.emitTradeEvent('fund_closed', exchange, `Fund closed after cycle ${positionState.cyclesCompleted}`, {
      ...fundEventData,
      cyclesCompleted: positionState.cyclesCompleted,
      reason: positionState.lifecycleReason,
    });
    scheduleLifecycleClosed();
  };

  /** An order outside normal tracking that may still be live, or null. */
  const describeUnsettledOrder = () => {
    if (isDryRun) return null;
    if (ctx.orphanGate.entries().length > 0) return 'an unverified sell order';
    return describeUnsettledPlacement(exchange, pair, getManualTradeStore());
  };

  const FILL_WRITE_LABELS = ['engine-order', 'engine-fill', 'engine-booking', 'engine-dry-run-fill']
    .map(name => `${name}:${fundLabel}`);
  /**
   * True while a fill or position change is in flight. The tracked writes cover
   * a fill before it reaches the fill gate, and dry-run fills, which skip it.
   */
  const isPositionInFlight = () => engineLocks.isMutatingPosition()
    || engineLocks.isLadderBusy()
    || engineLocks.isEntryInProgress()
    || ctx.tpPlacementInFlight.size > 0
    || ctx.incompleteFillRetries.size > 0
    || getPendingWrites().some(({ label }) => FILL_WRITE_LABELS.includes(label));

  let lastCloseBlocker = null;
  /**
   * Close a draining fund that holds nothing (#3168). A fund with a position
   * closes through its take-profit's cycle reset; this covers the fund that has
   * none. A closed fund is no longer managed, so anything that could still buy
   * or book defers the close to the next check: the reconcile tick (live) or
   * the metrics tick (dry-run).
   * @returns {boolean} true when this call closed the fund
   */
  const autoCloseDrainedFund = () => {
    if (positionState.lifecycle !== LIFECYCLE.DRAINING) return false;
    if (positionState.totalAsset > 0 || positionState.celestialBodies?.length > 0) return false;
    const blocker = (hasPendingBuyOrders() && 'resting buy orders')
      || (ctx.getOrderExecutor().getPendingCounts().total > 0 && 'an open order')
      || describeUnsettledOrder()
      || (isPositionInFlight() && 'a fill or position change in flight');
    if (blocker) {
      if (blocker !== lastCloseBlocker) logger.warn(`⚠️ [${exchange}] Draining fund still has ${blocker} — deferring auto-close until cleared`);
      lastCloseBlocker = blocker;
      return false;
    }
    lastCloseBlocker = null;
    const { lifecycle, lifecycleChangedAt, lifecycleClosedCycle } = positionState;
    if (!closeDrainedEmptyPosition(positionState)) return false;
    try {
      if (isDryRun) saveDryRunState();
      else saveLiveState();
    } catch (err) {
      // Stay draining so the next check retries the close.
      Object.assign(positionState, { lifecycle, lifecycleChangedAt, lifecycleClosedCycle });
      throw err;
    }
    announceClosed();
    return true;
  };

  /**
   * True when the fund still has any resting reactive entry or ladder buy
   * order tracked by either the executor or positionState. `ladderActive` is not
   * consulted: booking or purging the last rung can leave it set.
   * @returns {boolean}
   */
  const hasPendingBuyOrders = () => {
    const counts = ctx.getOrderExecutor().getPendingCounts();
    return counts.entries > 0
      || counts.ladderEntries > 0
      || (positionState.pendingEntryOrders?.length || 0) > 0
      || (positionState.pendingLadderOrders?.length || 0) > 0;
  };

  /**
   * Locked body of the drain/close ladder cancel sweep (#2810). Callers MUST
   * already hold the ladder lock (via `cancelLadderForClose` or an active
   * placement's `abandonLadderPlacedDuringDrain`). Retains any rungs the
   * executor failed to cancel, rungs that filled during cancel, or rungs with
   * an unbooked known partial so nothing is silently dropped.
   * @returns {Promise<void>}
   */
  const sweepLadderOrdersForDrain = async () => {
    let executorLadderOrders = ctx.getOrderExecutor().getPendingLadderOrders();
    const hasTrackedLadder = (positionState.pendingLadderOrders && positionState.pendingLadderOrders.length > 0)
      || executorLadderOrders.length > 0;
    if (!positionState.ladderActive && !hasTrackedLadder) return;

    // Ensure every saved ladder rung without an already-known partial fill is
    // tracked by the executor before sweeping (e.g. if a previous restart
    // loaded pendingLadderOrders with ladderActive=false and skipped restore).
    if (!isDryRun && positionState.pendingLadderOrders?.length > 0) {
      const trackedIds = new Set(executorLadderOrders.map(o => o.orderId));
      let restored = false;
      for (const saved of positionState.pendingLadderOrders) {
        if (!saved?.orderId || trackedIds.has(saved.orderId) || (saved.knownFilledSize || 0) > 0) continue;
        ctx.getOrderExecutor().restorePendingOrder(saved.orderId, {
          type: 'ladder_entry',
          price: saved.price,
          size: saved.assetQty ?? (saved.price > 0 ? (saved.sizeUsdc || 0) / saved.price : 0),
          sizeUsdc: saved.sizeUsdc,
          ladderIndex: saved.ladderIndex,
          placedAt: saved.placedAt || Date.now(),
        });
        trackedIds.add(saved.orderId);
        restored = true;
      }
      if (restored) executorLadderOrders = ctx.getOrderExecutor().getPendingLadderOrders();
    }

    const attemptedIds = new Set(executorLadderOrders.map(o => o.orderId));
    let result = null;
    let cancelError = null;
    try {
      result = await ctx.getOrderExecutor().cancelAllLadderOrders();
    } catch (err) {
      cancelError = err;
    }

    const remainingOrders = ctx.getOrderExecutor().getPendingLadderOrders();
    const remainingIds = new Set(remainingOrders.map(o => o.orderId));
    const cancelled = result?.cancelled || 0;
    const partialFills = result?.partialFills || 0;
    const remainingTracked = result
      ? (result.remainingTracked ?? remainingOrders.length)
      : remainingOrders.length;

    // Retain any rung still tracked by the executor (cancel failed or filled
    // during cancel), any rung carrying an unbooked known partial fill, and
    // any saved rung the executor wasn't tracking (never attempted by this
    // sweep — left for reconcile's orphan sweep).
    if (positionState.pendingLadderOrders?.length > 0) {
      positionState.pendingLadderOrders = isDryRun
        ? positionState.pendingLadderOrders.filter(o => remainingIds.has(o.orderId))
        : positionState.pendingLadderOrders.filter(
            (o) => remainingIds.has(o.orderId) || (o.knownFilledSize || 0) > 0 || !attemptedIds.has(o.orderId)
          );
    }

    const hasRemaining = remainingTracked > 0 || (positionState.pendingLadderOrders?.length || 0) > 0;
    if (!hasRemaining) {
      positionState.ladderActive = false;
      positionState.ladderPlacedAt = null;
      positionState.ladderLowerBound = 0;
    } else {
      // Keep ladderActive true whenever any rung remains tracked so a restart
      // runs restoreStartupLadderOrders and re-adopts/cancels it (#2810).
      positionState.ladderActive = true;
    }

    const unbookedFillIds = new Set((result?.unbookedFills || []).map(u => u.orderId));
    if (cancelled > 0 || unbookedFillIds.size > 0) {
      logger.info(
        `🧹 [${exchange}] Cancelled ${cancelled} ladder order(s) during close`
        + `${partialFills > 0 ? ` (${partialFills} partially filled during cancel)` : ''}`
        + `${unbookedFillIds.size > 0 ? ` (${unbookedFillIds.size} filled during cancel — awaiting polling)` : ''}`,
        { cancelled, partialFills, remainingTracked, unbookedFills: unbookedFillIds.size }
      );
    }

    if (cancelError) {
      logger.warn(
        `⚠️ [${exchange}] Failed to cancel ladder orders during close: ${cancelError.message}`
        + `${remainingOrders.length > 0 ? ` (${remainingOrders.length} rung(s) retained in pendingLadderOrders)` : ''}`,
        { error: cancelError.message, remainingTracked, orderIds: remainingOrders.map(o => o.orderId) }
      );
    } else {
      const failedOrderIds = remainingOrders
        .map(o => o.orderId)
        .filter(id => !unbookedFillIds.has(id));
      const failedCount = Math.max(failedOrderIds.length, Math.max(0, remainingTracked - unbookedFillIds.size));
      if (failedCount > 0) {
        logger.warn(
          `⚠️ [${exchange}] ${failedCount} ladder order(s) failed to cancel during close — retaining in pendingLadderOrders`,
          { remainingTracked, failedCount, orderIds: failedOrderIds }
        );
      }
    }

    if (!isDryRun) {
      saveLiveStateGuarded('close-ladder-cancel');
    }
  };

  /**
   * Cancel resting ladder buy orders during close()/startup-drain under the
   * ladder lock (#2810). Uses `onTimeout: 'refuse'` and retries until the lock
   * is free so this sweep never runs concurrently alongside an in-flight
   * `placeLadderOrders` holder; exits if the engine stops meanwhile (startup
   * recovery sweeps any restored bids on restart).
   * @returns {Promise<void>}
   */
  const cancelLadderForClose = async () => {
    const stopsAtStart = getStopGeneration();
    for (;;) {
      let ran = false;
      await engineLocks.withLadderLock(async () => {
        ran = true;
        // The fund may have been reactivated while this waited for the lock.
        if (positionState.lifecycle === LIFECYCLE.DRAINING) await sweepLadderOrdersForDrain();
      }, {
        onTimeout: 'refuse',
        label: 'Fund close',
        exchange,
      });
      if (ran) return;
      if (getStopGeneration() !== stopsAtStart) return;
      logger.warn(`⚠️ [${exchange}] Fund close waiting for in-flight ladder sweep to finish before cancelling ladder orders`);
    }
  };

  /**
   * Sweep both resting reactive entry bids and resting ladder buy orders while
   * draining, leaving TP sell orders untouched.
   * @returns {Promise<void>}
   */
  const runCloseBuyCancelSweep = async () => {
    // Reactivate can land after this sweep was queued. Leave any bids that
    // are still open once the fund is active again.
    if (positionState.lifecycle !== LIFECYCLE.DRAINING) return;
    await Promise.all([
      ctx.getOrderExecutor().cancelAllEntries()
        .then((cancelled) => {
          if (isDryRun && positionState.pendingEntryOrders?.length > 0) {
            positionState.pendingEntryOrders = [];
          } else if (!isDryRun && cancelled > 0) {
            saveLiveStateGuarded('close-entry-cancel');
          }
        })
        .catch((err) => {
          logger.warn(`⚠️ [${exchange}] Failed to cancel entries during close: ${err.message}`, { error: err.message });
        }),
      cancelLadderForClose().catch((err) => {
        logger.warn(`⚠️ [${exchange}] Failed to cancel ladder orders during close: ${err.message}`, { error: err.message });
      }),
    ]);
  };

  /**
   * Launch (or coalesce onto) the fenced background close() buy-cancel sweep.
   * @param {{retry?: boolean}} [opts]
   * @returns {Promise<void>}
   */
  const startCloseCancelSweep = ({ retry = false } = {}) => {
    isRetrySweep = retry;
    if (closeCancelSweep) return closeCancelSweep;
    reactivateRequested = false;
    const sweep = fencedWrite(`engine-close-cancel:${fundLabel}`, async () => {
      await runCloseBuyCancelSweep();
      // A stopped engine leaves the close to the next start or status read.
      if (ctx.isRunning && !reactivateRequested) autoCloseDrainedFund();
    })
      .catch((err) => {
        logger.warn(`⚠️ [${exchange}] Close order cancellation failed: ${err.message}`, { error: err.message });
      })
      .finally(() => {
        if (closeCancelSweep === sweep) closeCancelSweep = null;
      });
    closeCancelSweep = sweep;
    return sweep;
  };

  /**
   * Periodic drain step (reconcile tick, or metrics tick for dry-run): cancel
   * again any buy order an earlier sweep could not, otherwise close the fund if
   * it is empty. Skipped while a sweep is in flight, which ends with the same
   * close check; a retry also waits out an in-flight fill, whose saved order
   * the sweep would otherwise track again. Awaited, so a backup joins the sweep.
   * @returns {Promise<void>}
   */
  const continueDrain = async () => {
    if (positionState.lifecycle !== LIFECYCLE.DRAINING || closeCancelSweep) return;
    if (!hasPendingBuyOrders()) autoCloseDrainedFund();
    else if (!isPositionInFlight()) await startCloseCancelSweep({ retry: true });
  };

  /**
   * Mark fund as draining: block all new entries, cancel any pending entry
   * and ladder buy orders, and let the current take-profit cycle complete
   * naturally. When the cycle's TP fills, resetCycle() transitions the
   * lifecycle to closed and invokes callbacks.onLifecycleClosed so the host
   * process can stop the engine. A fund that holds nothing has no TP to wait
   * for and closes once the cancel sweep ends (autoCloseDrainedFund).
   * @param {string} [reason]
   * @returns {{success: boolean, lifecycle?: string, error?: string}}
   */
  const close = (reason) => {
    if (positionState.lifecycle === LIFECYCLE.CLOSED) {
      return { success: false, error: 'Fund is already closed' };
    }
    if (positionState.lifecycle === LIFECYCLE.DRAINING) {
      // If resting entry or ladder buy orders remain (e.g., a prior cancel
      // attempt failed or was interrupted), re-run the buy-cancel sweep so
      // calling close() again can clear them (#2810).
      if (hasPendingBuyOrders()) {
        invalidateEntryAdmission();
        startCloseCancelSweep();
      }
      return { success: false, error: 'Fund is already draining' };
    }
    positionState.lifecycle = LIFECYCLE.DRAINING;
    invalidateEntryAdmission();
    positionState.lifecycleChangedAt = Date.now();
    positionState.lifecycleReason = reason || null;
    if (!isDryRun) {
      saveLiveState();
    }
    // Cancel pending reactive entries and resting ladder buy orders so the
    // order book doesn't keep live bids while draining. TP orders are NOT
    // touched — they're what drains the cycle.
    startCloseCancelSweep();
    logger.info(`🚦 [${exchange}] Fund draining${reason ? ` (${reason})` : ''} — new entries blocked, awaiting TP fill`);
    tradeEvents.emitTradeEvent('fund_draining', exchange, `Fund draining${reason ? `: ${reason}` : ''}`, {
      ...fundEventData,
      reason: reason || null,
      cyclesCompleted: positionState.cyclesCompleted,
    });
    return { success: true, lifecycle: LIFECYCLE.DRAINING };
  };

  /**
   * Cancel a drain: DRAINING → ACTIVE. Open take-profit orders stay.
   * Refuses while the close cancel sweep is still pulling buy orders, and
   * refuses a closed fund (that path is the stopped reopen).
   * @param {{ expectedLifecycle?: string }} [options]
   * @returns {{success: boolean, lifecycle?: string, statusCode?: number, error?: string}}
   */
  const reactivate = (options) => {
    const expectedLifecycle = typeof options?.expectedLifecycle === 'string' && options.expectedLifecycle.trim()
      ? options.expectedLifecycle.trim()
      : null;
    if (expectedLifecycle && positionState.lifecycle !== expectedLifecycle) {
      const currentLifecycle = positionState.lifecycle || LIFECYCLE.ACTIVE;
      return {
        success: false,
        statusCode: 409,
        error: `Fund lifecycle is ${currentLifecycle}, expected ${expectedLifecycle}`,
      };
    }
    if (positionState.lifecycle === LIFECYCLE.CLOSED) {
      return { success: false, error: 'Fund is closed. Stop the engine, then reopen it.' };
    }
    if (positionState.lifecycle !== LIFECYCLE.DRAINING) {
      return { success: false, error: 'Fund is already active' };
    }
    if (closeCancelSweep && !isRetrySweep) {
      reactivateRequested = true;
      return { success: false, error: 'Fund is still cancelling buy orders from the close. Try again in a moment.' };
    }
    const { lifecycle, lifecycleChangedAt, lifecycleReason } = positionState;
    returnPositionToActive(positionState);
    if (isDryRun) {
      saveDryRunState();
    } else {
      try {
        saveLiveState();
      } catch (err) {
        // A failed save must not let live entries resume behind the operator's back.
        Object.assign(positionState, { lifecycle, lifecycleChangedAt, lifecycleReason });
        const error = `Could not save reactivation: ${err.message}`;
        logger.error(error);
        return { success: false, error };
      }
    }
    logger.info(`🔓 [${exchange}] Fund reactivated — new entries allowed, take-profit orders unchanged`);
    tradeEvents.emitTradeEvent('fund_reactivated', exchange, 'Fund reactivated — new entries allowed', {
      ...fundEventData,
      cyclesCompleted: positionState.cyclesCompleted,
    });
    return { success: true, lifecycle: LIFECYCLE.ACTIVE };
  };

  return {
    completeOwedCycleReset,
    resetCycle,
    resetCycleLocked,
    hasPendingBuyOrders,
    autoCloseDrainedFund,
    continueDrain,
    sweepLadderOrdersForDrain,
    runCloseBuyCancelSweep,
    close,
    reactivate,
    getCycleResetGeneration: () => cycleResetGeneration,
    getCloseCancelSweep: () => closeCancelSweep,
  };
};

module.exports = { createCycleLifecycle, describeUnsettledPlacement, classifyResetSupersession, selectCarryForwardBuys };
