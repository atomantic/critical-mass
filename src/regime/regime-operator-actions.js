'use strict';

/**
 * Operator-triggered actions for one fund: the externally-driven position
 * update and recalc, body roll-up / Collapse All, body split, the operator cycle reset,
 * manual TP edits and rebuild, ladder preview / rebuild / cancel, and body
 * inject / extend (with the recovered-row body growth that runs through
 * extend). Extracted verbatim from regime-engine (issue #1978); the engine
 * wires `createOperatorActions({...})` and exposes the same public methods and
 * `_test.mergeBody`.
 *
 * Every action takes the same locks it took inline, through the engine's own
 * `engineLocks`: the merge lock for roll-ups, the ladder lock for ladder
 * rebuild / cancel, the backup fence for extend, and a tracked pending write
 * for each recovered-row growth run. Nothing here books P&L: a roll-up merges
 * bodies and re-places one TP, and realized P&L still comes only from the fill
 * ledger's cycle-pair annotations (refreshRealizedFromCyclePairs).
 *
 * `positionState` is passed directly: the engine keeps one object identity
 * (replacePositionState, #1594). `getIsRunning`, `getAdapter`,
 * `getOrderExecutor`, `getMarketState`, `getPriceIncrement` and
 * `getCycleResetGeneration` are accessors because the engine reassigns those
 * bindings (start/stop, tests swapping the exchange deps, product details,
 * each cycle reset).
 */

const { trackPendingWrite } = require('../storage/pending-writes');
const { getQuoteCurrency } = require('../config/config-utils');
const { LIFECYCLE } = require('./regime-state-store');
const { classifyBodyTpCancellation } = require('../engine/cancellation-result');
const { tradeEvents } = require('../trade-events');
const celestialHierarchy = require('./celestial-hierarchy');
const { fmtCurrency: fmtPrice } = require('../shared-utils');
const { snapshotBody, spendableQuote, createQuoteBalanceReader, sumRestingBuyHolds } = require('./regime-pure-helpers');
const { NO_CASH_PACING, levelLabel } = require('./aggressiveness-controller');
const { reshapeRecovery, markReshaped } = require('./recovery-targets');
const { restorePersistedCycleId, planBodyGrowthFromRecoveredBuyRows } = require('./regime-fill-annotations');
const { trimLadderToLimits } = require('./ladder-calculator');
const { listSplitUnits, planSplitHalves, suggestSplitCuts, applyBodySplit } = require('./body-split');
const {
  allowsMacroLadderEntries,
  checkLadderCycleAndMacro,
  isAthKnown,
  planAdmittedLadder,
  syncLadderStateAfterCancel,
  placeAndCommitLadder,
} = require('./ladder-admission');

/**
 * @typedef {import('./regime-engine-context').FundContext} FundContext
 * @typedef {Pick<import('../types').OrderExecutor, 'cancelBodyTpOrder'|'cancelAllEntries'|'cancelAllLadderOrders'|'placeLadderOrders'|'getPendingCounts'|'getPendingEntries'|'getPendingLadderOrders'>} OperatorExecutor
 * @typedef {{
 *   getOrder: (id: string) => Promise<{filledSize?: number}|null>,
 *   getAccountBalance: (currency: string) => Promise<{available: number|string, total?: number|string, hold?: number|string}>
 * }} OperatorAdapter
 * @typedef {Pick<FundContext, 'exchange'|'pair'|'productId'|'baseCurrency'|'fundLabel'|'logger'|
 *   'positionState'|'marketState'|'fillLedger'|'engineLocks'|'pendingMergeTpOrders'|'tpPlacementInFlight'|
 *   'isRunning'|'cycleResetGeneration'|'getPriceIncrement'|
 *   'lookupOrNull'|'cancelBodyTpForReplace'|'placeBodyTp'|'saveLiveState'|'saveLiveStateGuarded'> & {
 *   config: FundContext['config'],
 *   isDryRun?: boolean,
 *   macroRegime?: FundContext['macroRegime'],
 *   clearDustWaitLog?: FundContext['clearDustWaitLog'],
 *   orphanGate?: Pick<FundContext['orphanGate'], 'blocks'|'describeFor'>,
 *   getAdapter: () => OperatorAdapter,
 *   getOrderExecutor: () => OperatorExecutor
 * }} OperatorContext
 */

/**
 * @typedef {object} OperatorActionsDeps
 * @property {OperatorContext} ctx
 * @property {{onStatusUpdate?: (state: object) => void}} callbacks
 * @property {ReturnType<typeof import('./risk-manager').createRiskManager>} riskManager
 * @property {ReturnType<typeof import('./ladder-calculator').createLadderCalculator>} ladderCalculator
 * @property {() => () => boolean} captureEntryAdmission
 * @property {() => object} getState
 * @property {() => object} getStatus
 * @property {import('./regime-engine-context').BookTpCancelExecution} bookTpCancelExecution
 * @property {import('./regime-engine-context').BookMergeTpCancelExecution} bookMergeTpCancelExecution
 * @property {(snapshot: import('./regime-engine-context').MergeSnapshot) => void} completeMergeSnapshot
 * @property {ReturnType<typeof import('./regime-tp-placement').createTpPlacement>['placeBodyTpWithRetry']} placeBodyTpWithRetry
 * @property {ReturnType<typeof import('./regime-tp-placement').createTpPlacement>['planBodyTp']} planBodyTp
 * @property {(options?: {preserveOpenBodyBuys?: boolean, resetKind?: string}) => Promise<object>} resetCycle
 * @property {() => number} getAllocatedCapital
 * @property {(market: import('../types').MarketState, budget: number, priceIncrement: number, settings?: object, floorPrice?: number) => import('./ladder-calculator').LadderResult} buildLadderFromMarket
 * @property {(generation: number, label: string) => Promise<boolean>} abandonLadderPlacedAcrossReset
 * @property {(placedOrders: Array<any>, label: string) => Promise<boolean>} [abandonLadderPlacedDuringDrain]
 * @property {import('./aggressiveness-controller').CashPacing} [cashPacing] The fund's Cash Pacing answers (off when absent)
 * @property {ReturnType<typeof import('./regime-state-persistence').createEngineStatePersistence>['refreshRealizedFromCyclePairs']} refreshRealizedFromCyclePairs
 * @property {ReturnType<typeof import('./regime-state-persistence').createEngineStatePersistence>['syncActiveCycleIdAfterRecalc']} syncActiveCycleIdAfterRecalc
 * @property {ReturnType<typeof import('./regime-state-persistence').createEngineStatePersistence>['resyncLiveCycleCountersAfterRecalc']} resyncLiveCycleCountersAfterRecalc
 */

const DOLLAR_QUOTES = new Set(['USD', 'USDC', 'USDT', 'USDS', 'BUSD', 'DAI', 'PYUSD', 'GUSD', 'RLUSD', 'USDG']);

/**
 * Amounts in ladder refusals, in the pair's quote currency. Dollar quotes use
 * `$`; any other quote shows up to eight decimals and the currency code.
 * @param {string} quote
 */
const ladderAmounts = (quote) => {
  const isDollar = DOLLAR_QUOTES.has(quote.toUpperCase());
  const coin = (/** @type {number} */ n) => Number.isFinite(n)
    ? `${n.toFixed(8).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')} ${quote}`
    : '-';
  return {
    /** A computed amount (two decimals for dollars). */
    amount: (/** @type {number} */ n) => (isDollar ? `$${n.toFixed(2)}` : coin(n)),
    /** A configured limit (as entered for dollars). */
    limit: (/** @type {number} */ n) => (isDollar ? `$${n}` : coin(Number(n))),
    price: (/** @type {number} */ n) => (isDollar ? fmtPrice(n) : coin(n)),
    /** Preserve explicit quote suffixes in legacy dollar messages only. */
    code: isDollar ? ` ${quote}` : '',
  };
};

/**
 * @param {OperatorActionsDeps} deps
 * @returns {{extendBodiesFromRecoveredBuyRows: Function, recalculateAndRefresh: Function, _mergeBodyImpl: Function, manualMergeBody: Function, batchRollupBodies: Function, rollupAllBodies: Function, resetCycleBuys: Function, setBodyTpPercent: Function, setBodyTpPrice: Function, clearBodyManualTp: Function, previewBodySplit: Function, splitBody: Function, previewLadder: Function, rebuildLadder: Function, cancelLadder: Function, injectBody: Function, extendBody: Function, isExtendInFlight: () => boolean}}
 */
const createOperatorActions = ({
  ctx,
  callbacks,
  riskManager, ladderCalculator,
  captureEntryAdmission, getState, getStatus,
  // Live fill pipeline and TP placement
  bookTpCancelExecution, bookMergeTpCancelExecution, completeMergeSnapshot,
  placeBodyTpWithRetry, planBodyTp,
  // Cycle reset and the ladder helpers shared with ladder entry
  resetCycle, getAllocatedCapital, buildLadderFromMarket, abandonLadderPlacedAcrossReset,
  abandonLadderPlacedDuringDrain = async () => false,
  cashPacing = NO_CASH_PACING,
  // State persistence (regime-state-persistence)
  refreshRealizedFromCyclePairs,
  syncActiveCycleIdAfterRecalc, resyncLiveCycleCountersAfterRecalc,
}) => {
  const {
    exchange, productId, baseCurrency, fundLabel, config, logger, positionState, fillLedger,
    engineLocks, pendingMergeTpOrders, tpPlacementInFlight, orphanGate, getAdapter, getOrderExecutor, getPriceIncrement,
    lookupOrNull, cancelBodyTpForReplace, placeBodyTp, saveLiveState, clearDustWaitLog = () => {},
  } = ctx;
  const readQuoteBalance = createQuoteBalanceReader({
    isDryRun: ctx.isDryRun, config, getAllocatedCapital, getOrderExecutor, getAdapter, lookupOrNull,
  });
  /** Operator refusal for an action on a body a gated orphan may be selling. */
  const gatedMessage = (action, body) => `${action}: body ${body.id.slice(-8)} is held by the orphan gate (${orphanGate.describeFor(body.id)}) — resolve that orphan first; other bodies are unaffected`;

  /** Tail of the serialized extendBodiesFromRecoveredBuyRows runs. */
  let recoveredGrowthChain = Promise.resolve();

  /**
   * Grow each body that owns recovered partial rows of its own buy order
   * (planBodyGrowthFromRecoveredBuyRows, #752) via extendBody, which cancels
   * the body's TP BEFORE growing it and re-places it at the new size. Runs at
   * start (once live) and after an operator recalc. Fire-and-forget (callers
   * don't wait on exchange round trips) but serialized, and idempotent —
   * extendBody merges only the order's remaining shortfall, so a failed or
   * repeated attempt is simply retried by the next recalc or start.
   *
   * Backup fence (#1959): each run is its own tracked write, registered once
   * the previous run settles and executed inside that write's context.
   * extendBody passes the fence per body, so a hold parks the run before its
   * next TP cancel/re-place and marks this write parked: the process-wide
   * drain skips it instead of waiting out its bound. A run queued behind a
   * parked one is not registered yet, so it cannot stall the drain either.
   * @returns {Promise<void>}
   */
  const extendBodiesFromRecoveredBuyRows = () => {
    // Each run plans against the bodies as they are when it starts; extendBody
    // re-finds the body and recomputes its shortfall after any park.
    const runGrowth = async () => {
      const { plans, skipped } = planBodyGrowthFromRecoveredBuyRows({ fillLedger, celestialBodies: positionState.celestialBodies, baseCurrency });
      for (const { buyOrderId, reason } of skipped) {
        logger.warn(`⚠️ [${exchange}] Recovered buy rows of ${String(buyOrderId).slice(0, 8)} not merged into a body (${reason}) — manual review`, { buyOrderId, reason });
      }
      for (const { body, buyOrderId, totals } of plans) {
        try {
          const res = await extendBody(body.id, totals, buyOrderId);
          if (!res.success) logger.warn(`⚠️ [${exchange}] Could not grow body ${body.id.slice(-8)} from recovered rows of buy ${String(buyOrderId).slice(0, 8)}: ${res.error}`, { bodyId: body.id, buyOrderId, error: res.error });
        } catch (err) {
          logger.error(`❌ [${exchange}] Growing body ${body.id.slice(-8)} from recovered rows of buy ${String(buyOrderId).slice(0, 8)} failed: ${err.message}`, { bodyId: body.id, buyOrderId, error: err.message });
        }
      }
    };
    // Chain onto any earlier run so back-to-back recalcs never overlap.
    recoveredGrowthChain = recoveredGrowthChain
      .then(() => trackPendingWrite(`engine-growth:${fundLabel}`, runGrowth))
      .catch((err) => {
        logger.error(`❌ [${exchange}] Recovered-row body growth failed: ${err.message}`, { error: err.message });
      });
    return recoveredGrowthChain;
  };

  /**
   * Recompute cycle boundaries on the engine's OWN ledger and re-derive P&L
   * from the cycle-pair source of truth. Used by the regime:recalculate
   * handler so it never has to (a) instantiate a second ledger on the same
   * file (lost-update race), (b) write FIFO/closed-trades totals as
   * realizedPnL, or (c) blind-merge a rebuilt position into the live engine
   * (which would resurrect stale bodies). It mutates
   * derived accounting fields, including live-cycle counters when orphan
   * fills are recovered. A body owning recovered rows of its own buy order is
   * then grown through extendBody, which re-places that body's TP (#752).
   * @returns {{cyclesCompleted:number, realizedPnL:number, realizedAssetPnL:number, cycleBuys:number, cycleDetails:any[], orphansFixed:number, activeCycleId:string|null}}
   */
  const recalculateAndRefresh = () => {
    // Anchor the ledger on the durable boundary first so renumbering keeps
    // THAT cycle last and reports its rename in idMap (#675).
    restorePersistedCycleId(fillLedger, positionState, logger, exchange);
    const recalc = fillLedger.recalculateCycles();
    syncActiveCycleIdAfterRecalc(recalc);
    resyncLiveCycleCountersAfterRecalc(recalc);
    positionState.cyclesCompleted = recalc.cyclesCompleted;
    // Source of truth — cycle pairs, NOT FIFO/closed-trades. Also updates
    // realizedAssetPnL; saveLiveState persists both.
    refreshRealizedFromCyclePairs();
    saveLiveState();
    extendBodiesFromRecoveredBuyRows();
    return {
      cyclesCompleted: recalc.cyclesCompleted,
      realizedPnL: positionState.realizedPnL,
      realizedAssetPnL: positionState.realizedAssetPnL,
      cycleBuys: positionState.cycleBuys,
      cycleDetails: recalc.cycleDetails,
      orphansFixed: recalc.orphansFixed,
      activeCycleId: recalc.activeCycleId,
    };
  };

  const annotateMergedSourceBuys = (source, merged) => {
    for (const srcId of (source.sourceOrderIds || [])) {
      fillLedger.annotateFillsByOrderId(srcId, { bodyId: merged.id, bodyTier: merged.tier });
    }
    for (const buyOrder of (source.buyOrders || [])) {
      if (buyOrder.orderId && buyOrder.orderId !== 'core-migration') {
        fillLedger.annotateFillsByOrderId(buyOrder.orderId, { bodyId: merged.id, bodyTier: merged.tier });
      }
    }
  };

  /**
   * Total, deterministic body order: TP price (none sorts first), then average
   * price, then id, so bodies tied on a TP still have a "next-highest".
   * @param {any} a @param {any} b
   */
  const byTpThenPrice = (a, b) => (a.tpPrice || 0) - (b.tpPrice || 0) || a.avgPrice - b.avgPrice || a.id.localeCompare(b.id);

  /**
   * Whether a body picked before an exchange call is still open: a fill
   * handled meanwhile can close it or sell it out.
   * @param {any} body
   */
  const isHeld = (body) => (positionState.celestialBodies || []).includes(body) && body.assetQty > 0;

  /**
   * TP% cap for a merged body, from the target as it was before the merge:
   * never above the target's TP%, and, when dearer buys raised the average,
   * never above its sell price (the planner's fee floor still wins). Null
   * without a prior TP.
   * @param {any} target @param {number} mergedAvgPrice
   */
  const mergeTpCap = (target, mergedAvgPrice) => (target.tpPrice > 0 && target.avgPrice > 0
    ? (target.tpPrice / Math.max(target.avgPrice, mergedAvgPrice) - 1) * 100
    : null);

  /**
   * Manually merge a body into the next-highest body by TP price.
   * Cancels both TPs, combines all buys, re-places a single merged TP.
   * @param {string} bodyId - ID of the source body (lower TP) to roll up
   * @returns {Promise<{success: boolean, message: string, mergedBody?: Object, skipped?: boolean}>}
   */
  // Inner merge primitive — assumes the caller holds the merge lock (see the
  // manualMergeBody wrapper). opts.targetId forces a specific merge target
  // (used by the dust consolidator, which must NOT rely on tpPrice ordering —
  // a restored sub-min body can carry a stale tpPrice); opts.label customises
  // the log prefix (#189). opts.deferPlacement leaves the merged body without a
  // TP: Collapse All places one after its last merge.
  const _mergeBodyImpl = async (bodyId, opts = {}) => {
    const { targetId = null, label = 'Manual roll-up', canBegin, deferPlacement = false } = opts;
    if (!ctx.isRunning) {
      return { success: false, message: 'Engine not running' };
    }
    const bodies = positionState.celestialBodies || [];
    if (bodies.length < 2) {
      return { success: false, message: 'Need at least 2 bodies to merge' };
    }
    const source = bodies.find(b => b.id === bodyId);
    if (!source) {
      return { success: false, message: `Body ${bodyId} not found` };
    }

    let target;
    if (targetId != null) {
      // Explicit target (dust consolidation): merge source INTO this body.
      target = bodies.find(b => b.id === targetId && b.id !== source.id);
      if (!target) {
        return { success: false, message: `Target body ${targetId} not found` };
      }
    } else {
      // Default: merge into the next-highest body by tpPrice (lowest tpPrice
      // above source's), else one tied with it.
      const others = bodies.filter(b => b.id !== source.id).sort(byTpThenPrice);
      target = others.find(b => b.tpPrice > source.tpPrice) || others.find(b => b.tpPrice === source.tpPrice);
      if (!target) {
        return { success: false, message: 'No higher body to merge into (this is the highest)' };
      }
    }

    // A TP placement in flight for either body would land after the merge
    // cleared (or removed) that body's TP — an orphaned sell (2026-11-21).
    const placing = [source, target].find(b => tpPlacementInFlight?.has(b.id));
    if (placing) {
      return { success: false, message: `A TP placement for body ${placing.id.slice(-8)} is in flight — try again` };
    }

    // A gated orphan may be selling a candidate body's asset: never merge it
    // (the merge cancels its TP and needs a new one the gate forbids).
    const gated = [source, target].find(b => orphanGate?.blocks(b.id));
    if (gated) return { success: false, message: gatedMessage('Merge refused', gated) };

    // Check both orders for partial fills before merging
    for (const body of [source, target]) {
      if (body.tpOrderId) {
        if (body.pendingTpCancelExecution?.orderId === body.tpOrderId) {
          return { success: false, message: `Body ${body.id.slice(-8)} has a TP sale pending reconciliation — cannot merge` };
        }
        const orderStatus = await lookupOrNull('getOrder', body.tpOrderId, getAdapter().getOrder(body.tpOrderId));
        if (orderStatus && orderStatus.filledSize > 0) {
          const which = body === source ? 'Source' : 'Target';
          return { success: false, message: `${which} body ${body.id.slice(-8)} has a partially filled TP order (${orderStatus.filledSize} filled) — cannot merge` };
        }
      }
    }

    // Automatic callers can lose eligibility during the exchange reads.
    if (canBegin && !canBegin()) {
      return { success: false, skipped: true, message: 'Merge is no longer eligible' };
    }
    if (!isHeld(source) || !isHeld(target)) {
      return { success: false, message: 'A body closed while the merge was being checked — try again' };
    }

    logger.info(`🔗 [${exchange}] ${label}: merging body ${source.id.slice(-8)} (TP ${fmtPrice(source.tpPrice)}) → ${target.id.slice(-8)} (TP ${fmtPrice(target.tpPrice)})`);

    // Race 3: snapshot both bodies before cancelling TPs
    // If a TP fills between cancel and state removal, the fill handler uses the snapshot
    const sourceSnapshot = snapshotBody(source);
    const targetSnapshot = snapshotBody(target);
    if (source.tpOrderId) pendingMergeTpOrders.set(source.tpOrderId, sourceSnapshot);
    if (target.tpOrderId) pendingMergeTpOrders.set(target.tpOrderId, targetSnapshot);

    // Snapshot holders are read after cancellation: the source's live TP ID
    // is cleared before the target leg, so that leg uses sourceSnapshot.
    const cancelMergeLeg = async ({ leg, body, snapshot, dropSnapshots, restoreSource }) => {
      const cancelResult = await getOrderExecutor().cancelBodyTpOrder(body.id, body.tpOrderId);
      const outcome = classifyBodyTpCancellation(cancelResult);
      if (outcome === 'filled' || outcome === 'unresolved') {
        for (const pending of dropSnapshots) {
          if (pending.tpOrderId) pendingMergeTpOrders.delete(pending.tpOrderId);
        }
        const reason = outcome === 'filled' ? 'already filled' : 'cancel failed';
        const action = restoreSource ? 'restoring source TP' : 'aborting roll-up';
        logger.warn(`⚠️ [${exchange}] ${leg} body ${body.id.slice(-8)} TP ${reason}, ${action}`);
        if (restoreSource) {
          await placeBodyTp(source);
          saveLiveState();
        }
        return { abort: { success: false, message: `${leg} TP ${reason}${restoreSource ? ', source restored' : ''}` } };
      }
      if (outcome === 'cancelled_with_execution') {
        // Keep the executed body's snapshot until booking moves it to completed;
        // the other leg has either not been touched or needs its TP restored.
        for (const pending of dropSnapshots) {
          if (pending !== body && pending.tpOrderId) pendingMergeTpOrders.delete(pending.tpOrderId);
        }
        const bookingResult = await bookMergeTpCancelExecution(body, snapshot, cancelResult, 'Roll-up');
        const booking = bookingResult === 'booked' ? 'booked' : 'booking deferred to reconciliation';
        logger.warn(`⚠️ [${exchange}] ${leg} body ${body.id.slice(-8)} TP filled ${cancelResult.filledSize} ${baseCurrency} during cancel — ${booking} ${snapshot.tpOrderId.slice(-8)}, ${restoreSource ? 'restoring source TP, ' : ''}aborting roll-up (#368)`);
        if (restoreSource) {
          await placeBodyTp(source);
          saveLiveState();
        }
        return { abort: { success: false, message: `${leg} TP filled during cancel (${cancelResult.filledSize} ${baseCurrency}) — ${booking}, ${restoreSource ? 'source restored, ' : ''}roll-up aborted` } };
      }
      body.tpOrderId = null;
      body.tpPrice = 0;
      body.assetOnOrder = 0;
      return { outcome };
    };

    // A throw (e.g. a rejected cancelOrder) must not leave the Race-3 snapshots
    // registered: handleOrderFillImpl checks pendingMergeTpOrders BEFORE the live
    // body, so a stale entry would book a later full TP fill without closing the
    // cycle (#1342). Entries already moved by completeMergeSnapshot are gone from
    // pending, so this only drops the unconsumed ones.
    let merged;
    try {
      const sourceCancel = await cancelMergeLeg({
        leg: 'Source', body: source, snapshot: sourceSnapshot,
        dropSnapshots: [source, target], restoreSource: false,
      });
      if (sourceCancel.abort) return sourceCancel.abort;

      const targetCancel = await cancelMergeLeg({
        leg: 'Target', body: target, snapshot: targetSnapshot,
        dropSnapshots: [sourceSnapshot, target], restoreSource: true,
      });
      if (targetCancel.abort) return targetCancel.abort;

      // Only a fill that outwaited the merge lock can close a body here.
      if (!isHeld(source) || !isHeld(target)) {
        completeMergeSnapshot(sourceSnapshot);
        completeMergeSnapshot(targetSnapshot);
        for (const body of [source, target]) {
          if (isHeld(body) && !body.tpOrderId) await placeBodyTpWithRetry(body, 'Roll-up aborted');
        }
        saveLiveState();
        return { success: false, message: 'A body closed during the roll-up — roll-up aborted, try again' };
      }

      // Merge bodies (pure data)
      // A stranded input keeps the result stranded, capped at the higher target.
      // mergeBodies mutates and returns target, so a stale target.recovery is
      // overwritten or removed below.
      const reshaped = reshapeRecovery([source.recovery, target.recovery], Date.now());
      merged = celestialHierarchy.mergeBodies(target, source, config.maxUsdcDeployed, logger);
      if (merged.manualTpPct != null) delete merged.recovery;
      else if (reshaped) merged.recovery = reshaped;

      // Remove source from celestialBodies
      positionState.celestialBodies = positionState.celestialBodies.filter(b => b.id !== source.id);
      clearDustWaitLog(source.id);

      // Retain both cancelled orders for late-arriving fills.
      completeMergeSnapshot(sourceSnapshot);
      completeMergeSnapshot(targetSnapshot);
    } catch (err) {
      for (const snap of [sourceSnapshot, targetSnapshot]) {
        if (snap.tpOrderId && pendingMergeTpOrders.get(snap.tpOrderId) === snap) {
          pendingMergeTpOrders.delete(snap.tpOrderId);
        }
      }
      throw err;
    }

    // Check cascading promotions and sync aggregates
    celestialHierarchy.checkPromotions(positionState.celestialBodies, config.maxUsdcDeployed, logger);
    celestialHierarchy.syncPositionState(positionState, positionState.celestialBodies);

    // Re-annotate source body's fills with merged body's ID
    annotateMergedSourceBuys(source, merged);
    // Persist the merged position and both old sells before placing a new TP.
    saveLiveState();

    // Place new combined TP (handles holdback, annotation for ALL source buy fills).
    // Cap TP% from the pre-merge target so the merge does not push the sell price up.
    if (!deferPlacement) {
      const cap = mergeTpCap(targetSnapshot, merged.avgPrice);
      if (cap != null) merged._maxTpPct = cap;
      await placeBodyTpWithRetry(merged, 'Roll-up');
      saveLiveState();
    }

    fillLedger.persist();

    const tierCfg = celestialHierarchy.getTierConfig(merged.tier);
    logger.info(`${tierCfg.emoji} [${exchange}] Roll-up complete: body ${merged.id.slice(-8)} now ${merged.tier} (${merged.assetQty.toFixed(6)} ${baseCurrency}, $${merged.costBasis.toFixed(2)}, ${merged.buyOrders?.length || 0} buys)`);

    tradeEvents.emitTradeEvent('body_rollup', exchange, `${tierCfg.emoji} Merged → ${merged.tier}: ${merged.assetQty.toFixed(6)} ${baseCurrency}`, {
      mergedBodyId: merged.id,
      mergedTier: merged.tier,
      assetQty: merged.assetQty,
      costBasis: merged.costBasis,
      avgPrice: merged.avgPrice,
      sourceBodyId: source.id,
      buyCount: merged.buyOrders?.length || 0,
    });

    // Push updated status via WebSocket so dashboard animation refreshes immediately
    if (callbacks.onStatusUpdate) callbacks.onStatusUpdate(getState());

    return {
      success: true,
      message: `Merged ${source.id.slice(-8)} → ${merged.id.slice(-8)} (${merged.tier})`,
      mergedBody: {
        id: merged.id,
        tier: merged.tier,
        assetQty: merged.assetQty,
        costBasis: merged.costBasis,
        avgPrice: merged.avgPrice,
        buyCount: merged.buyOrders?.length || 0,
      },
    };
  };

  /**
   * Public single-body merge. Acquires the merge lock (deferring if a merge or
   * reconcile is already running) so a metrics-timer dust merge can't interleave
   * with an operator roll-up or the reconcile loop (#189). Nested callers that
   * already hold the lock (rollupAllBodies) reenter rather than self-deadlocking.
   * Refused while a fill is being handled, as are Collapse All and a split (#3166).
   * @param {string} bodyId
   * @param {{targetId?: string, label?: string, canBegin?: () => boolean, deferPlacement?: boolean}} [opts]
   */
  const manualMergeBody = async (bodyId, opts = {}) =>
    engineLocks.withMergeLock(() => _mergeBodyImpl(bodyId, opts), { refuseDuringFill: true });

  /** Bounded concurrency cap for exchange getOrder / cancelBodyTpOrder calls during batch roll-ups. */
  const ROLLUP_EXCHANGE_CONCURRENCY = 12;

  /**
   * Run an async worker over `items` with at most `concurrency` in-flight calls.
   * Stops dispatching new items if any call throws or `shouldContinue` returns
   * false, waits for all already-active workers to settle, and returns per-item
   * settled outcomes so callers never discard completed exchange side effects.
   * @template T, R
   * @param {T[]} items
   * @param {number} concurrency
   * @param {(item: T, index: number) => Promise<R>} fn
   * @param {() => boolean} [shouldContinue]
   * @returns {Promise<{
   *   results: Array<{status: 'fulfilled', item: T, value: R} | {status: 'rejected', item: T, reason: any} | {status: 'skipped', item: T}>,
   *   hasError: boolean,
   *   firstError: any,
   *   stoppedInactive: boolean,
   * }>}
   */
  const mapWithConcurrencySettled = async (items, concurrency, fn, shouldContinue) => {
    /** @type {Array<{status: 'fulfilled', item: T, value: R} | {status: 'rejected', item: T, reason: any} | {status: 'skipped', item: T}>} */
    const results = items.map((item) => ({ status: /** @type {const} */ ('skipped'), item }));
    if (!items.length) return { results, hasError: false, firstError: undefined, stoppedInactive: false };
    let nextIndex = 0;
    let hasError = false;
    let firstError;
    let stoppedInactive = false;
    const workerCount = Math.min(Math.max(1, concurrency), items.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (!hasError && !stoppedInactive && nextIndex < items.length) {
        if (shouldContinue && !shouldContinue()) {
          stoppedInactive = true;
          return;
        }
        const idx = nextIndex++;
        try {
          const value = await fn(items[idx], idx);
          results[idx] = { status: 'fulfilled', item: items[idx], value };
        } catch (err) {
          results[idx] = { status: 'rejected', item: items[idx], reason: err };
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
          return;
        }
      }
    }));
    return { results, hasError, firstError, stoppedInactive };
  };

  /**
   * Run an async worker over `items` with at most `concurrency` in-flight calls.
   * Stops starting new items if any call throws, waits for already-active
   * workers to settle so no dangling exchange callbacks race cleanup, and
   * rethrows the first error.
   * @template T, R
   * @param {T[]} items
   * @param {number} concurrency
   * @param {(item: T, index: number) => Promise<R>} fn
   * @returns {Promise<R[]>}
   */
  const mapWithConcurrency = async (items, concurrency, fn) => {
    const settled = await mapWithConcurrencySettled(items, concurrency, fn);
    if (settled.hasError) throw settled.firstError;
    return settled.results.map((r) => /** @type {{status: 'fulfilled', item: T, value: R}} */ (r).value);
  };

  /**
   * Shared batch roll-up primitive for Collapse All and recovery auto-collapse.
   * Assumes the caller already holds `engineLocks.withMergeLock`.
   *
   * Validates all participating bodies up front, runs missing `getOrder`
   * partial-fill checks and `cancelBodyTpOrder` calls in bounded parallel,
   * merges cleanly cancelled sources into `target` in deterministic
   * `byTpThenPrice` order, persists state + fill ledger once before placing
   * the single combined TP, then persists once after and broadcasts status once.
   *
   * @param {{
   *   target: any,
   *   sources: any[],
   *   label?: string,
   *   prefetchedOrders?: Map<string, {filledSize?: number}|null>,
   *   canContinue?: () => boolean,
   *   isTargetEligible?: (body: any) => boolean,
   *   isSourceEligible?: (body: any) => boolean,
   *   concurrency?: number,
   * }} opts
   * @returns {Promise<{
   *   success: boolean,
   *   mergedCount: number,
   *   mergedIds: string[],
   *   finalBody: {id: string, tier: string, assetQty: number, costBasis: number, avgPrice: number, buyCount: number}|null,
   *   refusal: string|null,
   *   unsold: boolean,
   *   targetFailed: boolean,
   * }>}
   */
  const batchRollupBodies = async ({
    target,
    sources,
    label = 'Collapse all',
    prefetchedOrders,
    canContinue,
    isTargetEligible,
    isSourceEligible,
    concurrency = ROLLUP_EXCHANGE_CONCURRENCY,
  }) => {
    const empty = (refusal = null, targetFailed = false) => ({
      success: !refusal && !targetFailed,
      mergedCount: 0,
      mergedIds: [],
      finalBody: null,
      refusal,
      unsold: false,
      targetFailed,
    });

    if (!ctx.isRunning) return empty('Engine not running', true);
    if (canContinue && !canContinue()) return empty(null, false);
    if (!target || !isHeld(target)) return empty('Target body not found', true);
    if (isTargetEligible && !isTargetEligible(target)) return empty(null, false);

    // Up-front safety validation on target before touching any exchange state.
    if (tpPlacementInFlight?.has(target.id)) {
      return empty(`A TP placement for body ${target.id.slice(-8)} is in flight — try again`, true);
    }
    if (orphanGate?.blocks(target.id)) {
      return empty(gatedMessage('Merge refused', target), true);
    }
    if (target.tpOrderId && target.pendingTpCancelExecution?.orderId === target.tpOrderId) {
      return empty(`Body ${target.id.slice(-8)} has a TP sale pending reconciliation — cannot merge`, true);
    }

    // Deduplicate and validate sources up front.
    const seen = new Set([target.id]);
    const eligibleSources = [];
    let refusal = null;
    for (const source of [...(sources || [])].sort(byTpThenPrice)) {
      if (!source || seen.has(source.id) || !isHeld(source)) continue;
      seen.add(source.id);
      if (isSourceEligible && !isSourceEligible(source)) continue;
      if (tpPlacementInFlight?.has(source.id)) {
        refusal ??= `A TP placement for body ${source.id.slice(-8)} is in flight — try again`;
        continue;
      }
      if (orphanGate?.blocks(source.id)) {
        refusal ??= gatedMessage('Merge refused', source);
        continue;
      }
      if (source.tpOrderId && source.pendingTpCancelExecution?.orderId === source.tpOrderId) {
        refusal ??= `Body ${source.id.slice(-8)} has a TP sale pending reconciliation — cannot merge`;
        continue;
      }
      eligibleSources.push(source);
    }

    if (eligibleSources.length === 0) return empty(refusal, false);

    // Capture target pricing before any TP cancellation clears it.
    const targetBefore = { tpPrice: target.tpPrice, avgPrice: target.avgPrice };

    // Phase 1: Bounded-parallel getOrder partial-fill checks for orders not pre-fetched.
    const orderStatuses = new Map(prefetchedOrders || []);
    const bodiesToCheck = [...eligibleSources, target].filter(
      (b) => b.tpOrderId && !orderStatuses.has(b.tpOrderId)
    );
    if (bodiesToCheck.length > 0) {
      const checked = await mapWithConcurrency(bodiesToCheck, concurrency, async (b) => ({
        orderId: b.tpOrderId,
        status: await lookupOrNull('getOrder', b.tpOrderId, getAdapter().getOrder(b.tpOrderId)),
      }));
      for (const { orderId, status } of checked) {
        orderStatuses.set(orderId, status);
      }
    }

    // Check partial-fill status on sources first so refusal reports the lowest source if all fail.
    const cleanCheckedSources = [];
    for (const source of eligibleSources) {
      if (source.tpOrderId) {
        const status = orderStatuses.get(source.tpOrderId);
        if (status && status.filledSize > 0) {
          refusal ??= `Source body ${source.id.slice(-8)} has a partially filled TP order (${status.filledSize} filled) — cannot merge`;
          continue;
        }
      }
      cleanCheckedSources.push(source);
    }

    if (target.tpOrderId) {
      const targetStatus = orderStatuses.get(target.tpOrderId);
      if (targetStatus && targetStatus.filledSize > 0) {
        return empty(
          refusal ?? `Target body ${target.id.slice(-8)} has a partially filled TP order (${targetStatus.filledSize} filled) — cannot merge`,
          true
        );
      }
    }

    // Re-check runtime state after async pre-checks.
    if (!ctx.isRunning) return empty('Engine not running', true);
    if (canContinue && !canContinue()) return empty(null, false);
    if (!isHeld(target)) return empty('A body closed while the merge was being checked — try again', true);
    if (isTargetEligible && !isTargetEligible(target)) return empty(null, false);

    const readySources = cleanCheckedSources.filter(
      (s) => isHeld(s) && (!isSourceEligible || isSourceEligible(s))
    );
    if (readySources.length === 0) return empty(refusal, false);

    // Phase 2: Register Race-3 snapshots for every participating body with an active TP.
    const targetEntry = { body: target, snapshot: snapshotBody(target), isTarget: true };
    const sourceEntries = readySources.map((source) => ({
      body: source,
      snapshot: snapshotBody(source),
      isTarget: false,
    }));
    const allEntries = [...sourceEntries, targetEntry];

    for (const entry of allEntries) {
      if (entry.body.tpOrderId) {
        pendingMergeTpOrders.set(entry.body.tpOrderId, entry.snapshot);
      }
    }

    const dropUnconsumedSnapshots = (entries) => {
      for (const { snapshot } of entries) {
        if (snapshot.tpOrderId && pendingMergeTpOrders.get(snapshot.tpOrderId) === snapshot) {
          pendingMergeTpOrders.delete(snapshot.tpOrderId);
        }
      }
    };

    const isRollupActive = () => Boolean(ctx.isRunning && (!canContinue || canContinue()));

    try {
      // Bounded-parallel TP cancellations across all participating bodies.
      // Stops dispatching new cancellations if any leg throws or the engine/caller
      // becomes inactive, while awaiting active workers and preserving every settled
      // outcome so confirmed cancellations and partial executions are never dropped.
      const cancelBatch = await mapWithConcurrencySettled(
        allEntries,
        concurrency,
        async (entry) => {
          if (!entry.body.tpOrderId) {
            return {
              entry,
              hadTpOrder: false,
              cancelResult: { cancelled: true, filled: false, filledSize: 0 },
              outcome: /** @type {const} */ ('cancelled'),
              cancelledOrderId: null,
            };
          }
          const cancelledOrderId = entry.body.tpOrderId;
          const cancelResult = await getOrderExecutor().cancelBodyTpOrder(entry.body.id, cancelledOrderId);
          const outcome = classifyBodyTpCancellation(cancelResult);
          return { entry, hadTpOrder: true, cancelResult, outcome, cancelledOrderId };
        },
        isRollupActive
      );

      // Phase 3: Process EVERY settled cancel outcome before any abort/cleanup/merge.
      // Book every cancelled_with_execution leg first so durable pendingTpCancelExecution
      // and exact cycle-pairing P&L are preserved regardless of sibling errors, and
      // immediately clear live TP tracking on every confirmed clean cancel.
      /** @type {Map<typeof targetEntry, string>} */
      const executionMessages = new Map();
      /** @type {Array<{entry: typeof targetEntry, kind: 'cancelled'|'cancelled_with_execution'|'filled'|'unresolved'|'rejected'|'skipped', hadTpOrder: boolean, error?: any}>} */
      const legOutcomes = [];

      for (const settled of cancelBatch.results) {
        const entry = settled.item;
        const leg = entry.isTarget ? 'Target' : 'Source';

        if (settled.status === 'skipped') {
          dropUnconsumedSnapshots([entry]);
          legOutcomes.push({ entry, kind: 'skipped', hadTpOrder: false });
          continue;
        }

        if (settled.status === 'rejected') {
          dropUnconsumedSnapshots([entry]);
          const errMsg = settled.reason?.message || String(settled.reason);
          logger.warn(`⚠️ [${exchange}] ${leg} body ${entry.body.id.slice(-8)} TP cancel threw: ${errMsg}`, {
            bodyId: entry.body.id,
            orderId: entry.snapshot.tpOrderId,
            error: errMsg,
          });
          legOutcomes.push({ entry, kind: 'rejected', hadTpOrder: Boolean(entry.snapshot.tpOrderId), error: settled.reason });
          continue;
        }

        const { cancelResult, outcome, hadTpOrder, cancelledOrderId } = settled.value;
        if (outcome === 'cancelled_with_execution') {
          let booking = 'booking deferred to reconciliation';
          try {
            const bookingResult = await bookMergeTpCancelExecution(entry.body, entry.snapshot, cancelResult, label);
            booking = bookingResult === 'booked' ? 'booked' : 'booking deferred to reconciliation';
          } catch (bookErr) {
            if (entry.snapshot.tpOrderId) completeMergeSnapshot(entry.snapshot);
            if (entry.snapshot.tpOrderId && !entry.body.pendingTpCancelExecution) {
              entry.body.pendingTpCancelExecution = {
                orderId: entry.snapshot.tpOrderId,
                filledSize: cancelResult.filledSize || 0,
                ...(cancelResult.filledValue > 0 && { filledValue: cancelResult.filledValue }),
                ...(cancelResult.averageFilledPrice > 0 && { averageFilledPrice: cancelResult.averageFilledPrice }),
                ...(Number.isFinite(cancelResult.totalFees) && { totalFees: cancelResult.totalFees }),
              };
            }
            logger.warn(`⚠️ [${exchange}] ${leg} body ${entry.body.id.slice(-8)} TP cancel execution booking threw: ${bookErr.message}`, {
              bodyId: entry.body.id,
              orderId: entry.snapshot.tpOrderId,
              error: bookErr.message,
            });
          }
          logger.warn(`⚠️ [${exchange}] ${leg} body ${entry.body.id.slice(-8)} TP filled ${cancelResult.filledSize} ${baseCurrency} during cancel — ${booking} ${entry.snapshot.tpOrderId.slice(-8)} (#368)`);
          executionMessages.set(entry, `${leg} TP filled during cancel (${cancelResult.filledSize} ${baseCurrency}) — ${booking}`);
          legOutcomes.push({ entry, kind: 'cancelled_with_execution', hadTpOrder });
        } else if (outcome === 'filled' || outcome === 'unresolved') {
          dropUnconsumedSnapshots([entry]);
          const reason = outcome === 'filled' ? 'already filled' : 'cancel failed';
          logger.warn(`⚠️ [${exchange}] ${leg} body ${entry.body.id.slice(-8)} TP ${reason}`);
          legOutcomes.push({ entry, kind: outcome, hadTpOrder });
        } else {
          // Confirmed clean cancel — clear TP fields on the live body immediately so
          // persisted/live state never points at an already-cancelled exchange sell.
          // A fill that outwaited the merge lock may have given this body a new TP
          // while sibling cancels were running; that order is live, so keep it.
          if ((entry.body.tpOrderId ?? null) === cancelledOrderId) {
            entry.body.tpOrderId = null;
            entry.body.tpPrice = 0;
            entry.body.assetOnOrder = 0;
          }
          legOutcomes.push({ entry, kind: 'cancelled', hadTpOrder });
        }
      }

      /**
       * Preserve late-fill snapshots for confirmed-cancelled legs, drop all other
       * unconsumed Race-3 snapshots, restore protection on every held confirmed-cancelled
       * leg (or durably mark unsold via cleared tpOrderId), persist state, and return
       * an explicit refusal.
       * @param {string} abortRefusal
       */
      const abortAndRestore = async (abortRefusal) => {
        for (const r of legOutcomes) {
          if (r.kind === 'cancelled' && r.hadTpOrder) {
            completeMergeSnapshot(r.entry.snapshot);
          }
        }
        dropUnconsumedSnapshots(allEntries);

        const toRestore = legOutcomes
          .filter((r) => r.kind === 'cancelled' && r.hadTpOrder && isHeld(r.entry.body) && !r.entry.body.tpOrderId)
          .map((r) => r.entry);

        if (toRestore.length > 0) {
          await mapWithConcurrencySettled(toRestore, concurrency, async (entry) => {
            try {
              if (entry.isTarget) {
                const cap = mergeTpCap(targetBefore, entry.body.avgPrice);
                if (cap != null) entry.body._maxTpPct = cap;
              }
              await placeBodyTp(entry.body);
            } catch (restoreErr) {
              const errMsg = restoreErr?.message || String(restoreErr);
              logger.warn(`⚠️ [${exchange}] Failed to restore TP for body ${entry.body.id.slice(-8)} after roll-up abort: ${errMsg}`, {
                bodyId: entry.body.id,
                error: errMsg,
              });
            }
          });
        }

        const unsold = toRestore.some((entry) => isHeld(entry.body) && !entry.body.tpOrderId);
        saveLiveState();
        return {
          success: false,
          mergedCount: 0,
          mergedIds: /** @type {string[]} */ ([]),
          finalBody: null,
          refusal: abortRefusal,
          unsold,
          targetFailed: true,
        };
      };

      // If any cancel worker threw or the engine/caller became inactive during
      // cancellation, do not merge; preserve snapshots, restore protection on all
      // held confirmed-cancelled legs, persist, and return an explicit refusal.
      if (cancelBatch.hasError || cancelBatch.stoppedInactive || !isRollupActive()) {
        let abortRefusal;
        if (cancelBatch.hasError) {
          const firstRejected = legOutcomes.find((r) => r.kind === 'rejected');
          const leg = firstRejected?.entry.isTarget ? 'Target' : 'Source';
          const errMsg = cancelBatch.firstError?.message || String(cancelBatch.firstError);
          abortRefusal = `${leg} TP cancel error (${errMsg}) — roll-up aborted`;
        } else if (!ctx.isRunning) {
          abortRefusal = 'Engine not running — roll-up aborted';
        } else {
          abortRefusal = 'Roll-up became inactive during cancellation — roll-up aborted';
        }
        return await abortAndRestore(abortRefusal);
      }

      // A cleanly cancelled body holds no TP. One that has a TP now, or is placing
      // one, was re-protected by a fill during the cancels: merging it would leave
      // that sell live on the exchange with no body owning it.
      const isReprotected = (body) => Boolean(body.tpOrderId) || Boolean(tpPlacementInFlight?.has(body.id));
      const REPROTECTED_REFUSAL = 'A body got a new take-profit during the roll-up — try again';

      const targetCancel = legOutcomes.find((r) => r.entry.isTarget);
      const sourceCancels = legOutcomes.filter((r) => !r.entry.isTarget);

      // If the target leg failed, filled, or closed, abort cleanly, preserve
      // confirmed-cancelled source late-fill snapshots, and restore their TPs.
      if (!targetCancel || targetCancel.kind !== 'cancelled' || !isHeld(target) || isReprotected(target)) {
        let targetRefusal;
        if (!targetCancel || !isHeld(target)) {
          targetRefusal = 'A body closed during the roll-up — roll-up aborted, try again';
        } else if (targetCancel.kind === 'cancelled') {
          targetRefusal = REPROTECTED_REFUSAL;
        } else if (targetCancel.kind === 'cancelled_with_execution') {
          targetRefusal = `${executionMessages.get(targetCancel.entry)}, sources restored, roll-up aborted`;
        } else {
          const reason = targetCancel.kind === 'filled' ? 'already filled' : 'cancel failed';
          targetRefusal = `Target TP ${reason}, sources restored`;
        }
        return await abortAndRestore(targetRefusal);
      }

      // Partition source legs: keep cleanly cancelled still-held sources, exclude others.
      const cleanSources = [];
      for (const { entry, kind } of sourceCancels) {
        if (kind === 'cancelled' && isHeld(entry.body) && isReprotected(entry.body)) {
          completeMergeSnapshot(entry.snapshot);
          refusal ??= REPROTECTED_REFUSAL;
        } else if (kind === 'cancelled' && isHeld(entry.body)) {
          cleanSources.push(entry);
        } else if (kind === 'cancelled') {
          // Cancelled on exchange, then closed by a fill that outwaited the lock.
          completeMergeSnapshot(entry.snapshot);
          refusal ??= 'A body closed during the roll-up — roll-up aborted, try again';
        } else if (kind === 'cancelled_with_execution') {
          refusal ??= executionMessages.get(entry);
        } else {
          const reason = kind === 'filled' ? 'already filled' : 'cancel failed';
          refusal ??= `Source TP ${reason}`;
        }
      }

      // If no cleanly cancelled sources remain, restore target's TP and return.
      if (cleanSources.length === 0) {
        completeMergeSnapshot(targetEntry.snapshot);
        let unsold = false;
        if (isHeld(target) && !target.tpOrderId) {
          const cap = mergeTpCap(targetBefore, target.avgPrice);
          if (cap != null) target._maxTpPct = cap;
          await placeBodyTpWithRetry(target, label);
          unsold = !target.tpOrderId;
          saveLiveState();
        }
        return {
          success: false,
          mergedCount: 0,
          mergedIds: [],
          finalBody: null,
          refusal: refusal ?? 'No eligible sources remained',
          unsold,
          targetFailed: false,
        };
      }

      // Phase 4: Merge all cleanly cancelled sources into target in deterministic byTpThenPrice order.
      cleanSources.sort((a, b) => byTpThenPrice(a.body, b.body));
      const mergedIds = [];
      let merged = target;
      for (const { body: source, snapshot: sourceSnapshot } of cleanSources) {
        const reshaped = reshapeRecovery([source.recovery, merged.recovery], Date.now());
        merged = celestialHierarchy.mergeBodies(merged, source, config.maxUsdcDeployed, logger);
        if (merged.manualTpPct != null) delete merged.recovery;
        else if (reshaped) merged.recovery = reshaped;

        positionState.celestialBodies = positionState.celestialBodies.filter(b => b.id !== source.id);
        clearDustWaitLog(source.id);
        completeMergeSnapshot(sourceSnapshot);
        mergedIds.push(source.id);
      }
      completeMergeSnapshot(targetEntry.snapshot);

      celestialHierarchy.checkPromotions(positionState.celestialBodies, config.maxUsdcDeployed, logger);
      celestialHierarchy.syncPositionState(positionState, positionState.celestialBodies);

      // Re-annotate merged source buys (and target buys if promoted) with the final merged id & tier.
      for (const { body: source } of cleanSources) {
        annotateMergedSourceBuys(source, merged);
      }
      if (merged.tier !== targetEntry.snapshot.tier) {
        annotateMergedSourceBuys(targetEntry.snapshot, merged);
      }

      // Phase 5: Persist merged state and buy-fill annotations once BEFORE placing
      // the single combined TP, then place TP, then one final save + one status broadcast.
      let unsold = false;
      try {
        saveLiveState();
        fillLedger.persist();
      } finally {
        const currentTarget = (positionState.celestialBodies || []).find(b => b.id === target.id);
        if (currentTarget && !currentTarget.tpOrderId) {
          const cap = mergeTpCap(targetBefore, currentTarget.avgPrice);
          if (cap != null) currentTarget._maxTpPct = cap;
          await placeBodyTpWithRetry(currentTarget, label);
          unsold = !currentTarget.tpOrderId;
        }
      }

      saveLiveState();

      const tierCfg = celestialHierarchy.getTierConfig(merged.tier);
      logger.info(`${tierCfg.emoji} [${exchange}] ${label} complete: body ${merged.id.slice(-8)} now ${merged.tier} (${merged.assetQty.toFixed(6)} ${baseCurrency}, $${merged.costBasis.toFixed(2)}, ${merged.buyOrders?.length || 0} buys, ${mergedIds.length} merged)`);

      tradeEvents.emitTradeEvent('body_rollup', exchange, `${tierCfg.emoji} Merged → ${merged.tier}: ${merged.assetQty.toFixed(6)} ${baseCurrency}`, {
        mergedBodyId: merged.id,
        mergedTier: merged.tier,
        assetQty: merged.assetQty,
        costBasis: merged.costBasis,
        avgPrice: merged.avgPrice,
        sourceBodyId: mergedIds[mergedIds.length - 1],
        mergedCount: mergedIds.length,
        buyCount: merged.buyOrders?.length || 0,
      });

      if (callbacks.onStatusUpdate) callbacks.onStatusUpdate(getState());

      return {
        success: !refusal && !unsold,
        mergedCount: mergedIds.length,
        mergedIds,
        finalBody: {
          id: merged.id,
          tier: merged.tier,
          assetQty: merged.assetQty,
          costBasis: merged.costBasis,
          avgPrice: merged.avgPrice,
          buyCount: merged.buyOrders?.length || 0,
        },
        refusal,
        unsold,
        targetFailed: false,
      };
    } catch (err) {
      dropUnconsumedSnapshots(allEntries);
      throw err;
    }
  };

  /**
   * Collapse every celestial body into a single body with one TP order.
   * Checks all orders and cancels all TPs in bounded parallel, merges all
   * cleanly cancelled sources into the highest body, persists once, and
   * places one combined TP order.
   * @returns {Promise<{success: boolean, message: string, mergedCount?: number, finalBody?: Object}>}
   */
  const rollupAllBodies = async () => {
    if (!ctx.isRunning) return { success: false, message: 'Engine not running' };
    const startCount = (positionState.celestialBodies || []).length;
    if (startCount < 2) {
      return { success: false, message: `Need at least 2 bodies to collapse, found ${startCount}` };
    }
    const gatedBody = (positionState.celestialBodies || []).find(b => orphanGate?.blocks(b.id));
    if (gatedBody) return { success: false, message: gatedMessage('Collapse refused', gatedBody) };
    // Acquire the merge lock ONCE for the whole collapse (defer to any in-flight
    // merge/reconcile).
    return engineLocks.withMergeLock(async () => {
      logger.info(`🔗 [${exchange}] Collapse-all triggered: ${startCount} bodies → 1`);

      const sources = [...(positionState.celestialBodies || [])].sort(byTpThenPrice);
      const target = sources.pop();
      const result = await batchRollupBodies({
        target,
        sources,
        label: 'Collapse all',
      });

      const outcome = result.refusal
        ? `Collapse aborted after ${result.mergedCount} merges: ${result.refusal}`
        : `Collapsed ${startCount} bodies into 1 (${result.mergedCount} merges)`;
      return {
        success: !result.refusal && !result.unsold,
        message: result.unsold
          ? `${outcome} — ${result.mergedCount > 0 ? 'the combined sell could not be placed and is' : 'one or more cancelled sells could not be restored and are'} pending reconciliation`
          : outcome,
        mergedCount: result.mergedCount,
        ...(!result.refusal && { finalBody: result.finalBody || null }),
      };
    }, { refuseDuringFill: true });
  };

  // ── Body split (the reverse of a roll-up) ──────────────────────────────

  /** @param {string} orderId */
  const legacyConsumedFraction = (orderId) => fillLedger.getBuyOrderConsumption?.(orderId)?.consumedCostFraction ?? 0;

  /**
   * The automatic TP a split half would get: the normal planner on the half as
   * applyBodySplit would build it, buys included, so the observed buy fee rate
   * and base-asset fees price it as the live split will.
   * @param {Object} half - A body from applyBodySplit
   */
  const planSplitHalfTp = (half) => {
    const plan = planBodyTp(/** @type {any} */ (half));
    if ('skip' in plan) return { skip: plan.skip, tpPrice: plan.tpPrice || 0 };
    return {
      tpPrice: plan.tpPrice,
      tpPct: plan.finalTpPct,
      sellQty: plan.sellQty,
      holdbackQty: plan.holdbackQty,
    };
  };

  /** @type {Record<string, string>} */
  const TP_SKIP_REASONS = {
    dust: 'below the exchange minimum order size',
    at_or_below_avg: 'no TP above its average cost',
    zero_sell_qty: 'no sellable quantity',
    negative_pnl: 'no profitable TP',
    full_qty_negative_pnl: 'no profitable TP',
  };

  /**
   * Plan both halves of a split, with their automatic TPs. `halves` is null
   * when the split cannot be made; `error` says why (a half with no
   * placeable TP is reported but still planned, for the preview).
   * @param {Object} body
   * @param {import('./body-split').SplitUnit[]} units
   * @param {Set<string>} movedIds
   */
  const planSplit = (body, units, movedIds) => {
    const halves = planSplitHalves(body, units, movedIds, config.maxUsdcDeployed);
    if ('error' in halves) return { error: halves.error, halves: null, moved: null, kept: null };
    // applyBodySplit reassigns fields rather than mutating arrays, so a shallow
    // copy leaves the real body untouched.
    const keptBody = /** @type {any} */ ({ ...body });
    const movedTp = planSplitHalfTp(applyBodySplit(keptBody, halves));
    const keptTp = planSplitHalfTp(keptBody);
    /** @param {string} which @param {{skip?: string}} tp */
    const describe = (which, tp) => (tp.skip ? `${which} half has ${TP_SKIP_REASONS[tp.skip] || tp.skip}` : null);
    return {
      error: describe('The cheaper', movedTp) || describe('The pricier', keptTp),
      halves,
      moved: { ...halves.moved, buyCount: halves.moved.orderIds.length, tp: movedTp },
      kept: { ...halves.kept, buyCount: halves.kept.orderIds.length, tp: keptTp },
    };
  };

  /**
   * Refusals shared by the split preview and the split itself.
   * @param {string} bodyId
   * @returns {{refusal: {success: false, message: string}} | {body: Object, units: import('./body-split').SplitUnit[]}}
   */
  const findSplittableBody = (bodyId) => {
    if (!ctx.isRunning) return { refusal: { success: false, message: 'Engine not running' } };
    if (typeof bodyId !== 'string' || !bodyId.trim()) return { refusal: { success: false, message: 'bodyId is required' } };
    const bodies = positionState.celestialBodies || [];
    const body = bodies.find(b => b.id === bodyId);
    if (!body) return { refusal: { success: false, message: `Body ${bodyId.slice(-8)} not found` } };
    if (orphanGate?.blocks(body.id)) return { refusal: { success: false, message: gatedMessage('Split refused', body) } };
    const maxBodies = config.maxCelestialBodies || 10;
    if (bodies.length >= maxBodies) {
      return { refusal: { success: false, message: `Already at the ${maxBodies}-body limit — roll up a body or raise Max Celestial Bodies first` } };
    }
    const units = listSplitUnits(body, legacyConsumedFraction);
    if (units.length < 2) return { refusal: { success: false, message: 'This TP covers a single buy — nothing to split' } };
    return { body, units };
  };

  /**
   * Preview every split point of a body: its buys cheapest first, the
   * suggested points, and for each point the two halves with their automatic
   * TPs. A point index `k` moves the `k` cheapest buys to a new body.
   * @param {string} bodyId
   */
  const previewBodySplit = (bodyId) => {
    const found = findSplittableBody(bodyId);
    if ('refusal' in found) return found.refusal;
    const { body, units } = found;
    // A cut's order ids are the first `k` of `units`, so they are not repeated
    // per cut: on a body with hundreds of buys that list alone outgrew the IPC
    // frame limit and the engine dropped the gateway connection.
    /** @param {{orderIds: string[]}|null} half */
    const withoutOrderIds = (half) => {
      if (!half) return half;
      const { orderIds, ...summary } = half;
      return summary;
    };
    const cuts = [];
    for (let k = 1; k < units.length; k++) {
      const { error, moved, kept } = planSplit(body, units, new Set(units.slice(0, k).map(u => u.orderId)));
      cuts.push({ cut: k, error, moved: withoutOrderIds(moved), kept: withoutOrderIds(kept) });
    }
    return {
      success: true,
      body: {
        id: body.id, tier: body.tier, assetQty: body.assetQty, costBasis: body.costBasis,
        avgPrice: body.avgPrice, tpPrice: body.tpPrice,
      },
      units: units.map(({ orderId, price, assetQty, costBasis, filledAt }) => ({ orderId, price, assetQty, costBasis, filledAt })),
      suggestions: suggestSplitCuts(units, body.avgPrice),
      cuts,
    };
  };

  /**
   * Split a body in two: the buys in `movedOrderIds` move to a new body and
   * the rest stay. Under the merge lock (fills wait, like a roll-up), the old
   * TP is cancelled with the roll-up's snapshot protection, the body is
   * divided, the moved buys are re-annotated, and each half gets a TP at its
   * automatic target, pinned as a manual target so auto-collapse and recovery
   * re-targeting leave the operator's split alone. Nothing here books P&L.
   * @param {string} bodyId
   * @param {{movedOrderIds?: string[]}} [opts]
   */
  const splitBody = (bodyId, { movedOrderIds = [] } = {}) => engineLocks.withMergeLock(async () => {
    const found = findSplittableBody(bodyId);
    if ('refusal' in found) return found.refusal;
    const { body } = found;
    const movedIds = new Set(movedOrderIds);
    const unknown = movedOrderIds.find(id => !found.units.some(u => u.orderId === id));
    if (unknown) return { success: false, message: `Buy ${String(unknown).slice(0, 8)} is no longer part of this TP — reopen the split` };
    const preflight = planSplit(body, found.units, movedIds);
    if (preflight.error) return { success: false, message: `Split refused: ${preflight.error}` };

    if (tpPlacementInFlight?.has(body.id)) {
      return { success: false, message: `A TP placement for body ${body.id.slice(-8)} is in flight — try again` };
    }
    if (body.tpOrderId) {
      if (body.pendingTpCancelExecution?.orderId === body.tpOrderId) {
        return { success: false, message: `Body ${body.id.slice(-8)} has a TP sale pending reconciliation — cannot split` };
      }
      const orderStatus = await lookupOrNull('getOrder', body.tpOrderId, getAdapter().getOrder(body.tpOrderId));
      if (orderStatus && orderStatus.filledSize > 0) {
        return { success: false, message: `Body ${body.id.slice(-8)} has a partially filled TP order (${orderStatus.filledSize} filled) — cannot split` };
      }
    }

    logger.info(`✂️ [${exchange}] Split: body ${body.id.slice(-8)} (TP ${fmtPrice(body.tpPrice)}) → ${movedIds.size} cheaper buy(s) to a new body`);

    // Race 3 (as in a roll-up): a TP fill reported after the cancel books
    // against the pre-split snapshot instead of the divided body.
    const snapshot = snapshotBody(body);
    /** @type {Object} */
    let created;
    try {
      if (body.tpOrderId) {
        pendingMergeTpOrders.set(body.tpOrderId, snapshot);
        const cancelResult = await getOrderExecutor().cancelBodyTpOrder(body.id, body.tpOrderId);
        const outcome = classifyBodyTpCancellation(cancelResult);
        if (outcome === 'filled' || outcome === 'unresolved') {
          pendingMergeTpOrders.delete(snapshot.tpOrderId);
          return { success: false, message: `TP ${outcome === 'filled' ? 'already filled' : 'cancel failed'} — split aborted` };
        }
        if (outcome === 'cancelled_with_execution') {
          // The split never took place. Book against the intact body so a
          // full sale of the last body also closes the cycle.
          pendingMergeTpOrders.delete(snapshot.tpOrderId);
          const bookingResult = await bookTpCancelExecution(body, snapshot.tpOrderId, cancelResult, 'Split', { nested: true });
          const booking = bookingResult === 'booked' ? 'booked' : 'booking deferred to reconciliation';
          logger.warn(`⚠️ [${exchange}] Split: body ${body.id.slice(-8)} TP filled ${cancelResult.filledSize} ${baseCurrency} during cancel — ${booking}, split aborted`);
          saveLiveState();
          return { success: false, message: `TP filled during cancel (${cancelResult.filledSize} ${baseCurrency}) — ${booking}, split aborted` };
        }
        body.tpOrderId = null;
        body.tpPrice = 0;
        body.assetOnOrder = 0;
      }

      // Re-plan on the body as it is now: a fill past its bounded wait may
      // have changed it during the cancel.
      if (!isHeld(body)) {
        if (snapshot.tpOrderId) completeMergeSnapshot(snapshot);
        saveLiveState();
        return { success: false, message: 'The body sold out during the cancel — split aborted' };
      }
      const plan = planSplit(body, listSplitUnits(body, legacyConsumedFraction), movedIds);
      if (plan.error || !plan.halves) {
        logger.warn(`⚠️ [${exchange}] Split: body ${body.id.slice(-8)} changed during the cancel (${plan.error}) — re-placing its TP`);
        if (snapshot.tpOrderId) completeMergeSnapshot(snapshot);
        await placeBodyTpWithRetry(body, 'Split aborted');
        saveLiveState();
        const replaced = body.tpOrderId ? 'the original TP was re-placed' : 'its TP could not be re-placed and is pending reconciliation';
        return { success: false, message: `Split aborted: ${plan.error} — ${replaced}` };
      }
      created = applyBodySplit(body, plan.halves);
      positionState.celestialBodies.push(created);
      if (snapshot.tpOrderId) completeMergeSnapshot(snapshot);
    } catch (err) {
      if (snapshot.tpOrderId && pendingMergeTpOrders.get(snapshot.tpOrderId) === snapshot) {
        pendingMergeTpOrders.delete(snapshot.tpOrderId);
      }
      throw err;
    }

    celestialHierarchy.syncPositionState(positionState, positionState.celestialBodies);
    const movedBuyIds = new Set([...created.buyOrders.map((/** @type {{orderId: string}} */ e) => e.orderId), ...created.sourceOrderIds]);
    for (const orderId of movedBuyIds) {
      fillLedger.annotateFillsByOrderId(orderId, { bodyId: created.id, bodyTier: created.tier });
    }

    // Save both holders of the original order's buys before placing either TP.
    saveLiveState();

    // Each half sells at its automatic target, pinned so it stays put.
    for (const half of [created, body]) {
      const plan = planBodyTp(half, { mayCross: true });
      if (!('skip' in plan)) half.manualTpPct = plan.finalTpPct;
      await placeBodyTpWithRetry(half, 'Split');
    }

    saveLiveState();
    fillLedger.persist();

    // The old TP is gone, so the split stays saved even when a half's sell
    // failed both attempts: report that half as pending reconciliation (the
    // next reconcile re-places it) rather than as fully placed.
    const summary = (/** @type {Object} */ b) => ({
      id: b.id, tier: b.tier, assetQty: b.assetQty, costBasis: b.costBasis, avgPrice: b.avgPrice,
      tpPrice: b.tpOrderId ? b.tpPrice : 0, tpPlaced: Boolean(b.tpOrderId), buyCount: b.buyOrders?.length || 0,
    });
    const sellText = (/** @type {Object} */ b) => (b.tpOrderId ? `sell at ${fmtPrice(b.tpPrice)}` : 'sell pending reconciliation');
    const tpPending = !created.tpOrderId || !body.tpOrderId;
    const message = `Split ${body.id.slice(-8)}: ${created.buyOrders.length} buy(s) → ${created.id.slice(-8)} (${sellText(created)}), ${body.buyOrders?.length || 0} kept (${sellText(body)})`;
    if (tpPending) logger.warn(`⚠️ [${exchange}] ${message}`);
    else logger.info(`✂️ [${exchange}] ${message}`);
    tradeEvents.emitTradeEvent('body_split', exchange, `✂️ ${message}`, {
      sourceBodyId: body.id, newBodyId: created.id,
      kept: summary(body), moved: summary(created), tpPending,
    });
    if (callbacks.onStatusUpdate) callbacks.onStatusUpdate(getState());
    return { success: true, tpPending, message, bodies: [summary(created), summary(body)] };
  }, { refuseDuringFill: true });

  /**
   * Operator action: reset the accumulation cycle to re-enable buying after the
   * cycle buy-limit (maxCycleBuys) has paused new entries. Reuses the engine's
   * persistent resetCycle() primitive — sets cycleBuys=0, starts a new fill-ledger
   * cycle (so getCurrentCycleAllBuysCount() reads 0 and the reset survives a
   * restart), preserves open celestial bodies and their take-profits, and resets
   * risk-manager cycle tracking. Persists immediately so the new cycle boundary
   * survives a kill.
   * @returns {Promise<{success: boolean, message: string, status?: Object}>}
   */
  const resetCycleBuys = async () => {
    if (!ctx.isRunning) return { success: false, message: 'Engine not running' };
    // Also gate on in-flight fills (as consolidateDustBodies does via
    // isMutatingPosition): a fill mid-handling may be ingested into the ledger
    // under the about-to-be-superseded cycle but not yet reflected in
    // positionState.cycleBuys — resetting the cycle boundary underneath it
    // desyncs cycleBuys from the ledger and a restart's auto-correct can
    // silently erase a real buy step (issue #232 follow-up).
    if (engineLocks.isMutatingPosition()) {
      return { success: false, message: engineLocks.describeBusy('position') };
    }
    // An operator reset must not queue behind (or, after the wait bound, run
    // alongside) a ladder rebuild/cancel/reset in flight (#766) — refuse like
    // rebuildLadder/cancelLadder. Uncontended, resetCycle below takes the
    // ladder lock synchronously, so nothing can slip in between.
    if (engineLocks.isLadderBusy()) {
      return { success: false, message: engineLocks.describeBusy('ladder') };
    }
    // resetCycle() treats a DRAINING lifecycle as "this cycle boundary is the
    // close trigger" and transitions straight to CLOSED (stopping the engine
    // via onLifecycleClosed) — an operator clicking "resume buying" while the
    // fund happens to also be draining must not silently close/stop it
    // instead (issue #232 follow-up).
    if (positionState.lifecycle === LIFECYCLE.DRAINING || positionState.lifecycle === LIFECYCLE.CLOSED) {
      return { success: false, message: `Fund lifecycle is ${positionState.lifecycle} — cycle reset is not applicable` };
    }
    logger.info(`🔄 [${exchange}] Operator reset-cycle: cycleBuys ${positionState.cycleBuys} -> 0, starting new cycle`);
    await resetCycle({ resetKind: 'operator' });
    await saveLiveState();
    return { success: true, message: 'Cycle reset — buying re-enabled', status: getStatus() };
  };

  /**
   * Cancel a body's resting TP ahead of a manual re-place. Returns null when
   * the cancel is clean, else the refusal result for the operator.
   * @param {Object} body
   * @param {string} context
   * @returns {Promise<{success: false, message: string, status: Object}|null>}
   */
  const cancelTpOrRefuse = async (body, context) => {
    const outcome = await cancelBodyTpForReplace(body, context);
    if (outcome === 'cancelled') return null;
    // A tranche that sold during the cancel was booked by the helper, which
    // also re-placed a right-sized TP — the operator can retry against the
    // reduced body.
    const reason = {
      filled: 'already filled',
      unresolved: 'cancel failed',
      booked: 'sold during cancel — sale booked and the TP re-sized to what the body still holds; retry to apply the new TP',
      booking_failed: 'sold during cancel — booking deferred to reconciliation',
    }[outcome];
    saveLiveState();
    const state = getState();
    if (callbacks.onStatusUpdate) callbacks.onStatusUpdate(state);
    return { success: false, message: `Existing TP ${reason}`, status: state };
  };

  // Hold the same structure lock as the recovery reprice so an operator edit
  // cannot race either recovery phase. Fills can still book during cancellation.
  /** @param {() => Promise<{success: boolean, message: string, status?: Object}>} edit */
  const withTpEditLock = async (edit) => engineLocks.withReconcileLock(edit)
    || { success: false, message: engineLocks.describeBusy('structure') };

  /**
   * Manually set the TP% for a specific celestial body.
   * Cancels the existing TP, then re-places it at the specified percentage above avgPrice.
   * The override is subject to the fee floor (cannot be set so low it loses money).
   * A target the market has already passed rests just above the market as a
   * maker order, unless `sellNow` lets it sell immediately as a taker.
   * @param {string} bodyId
   * @param {number} tpPct - Desired TP% (e.g. 2.5 means 2.5% above avgPrice)
   * @param {{sellNow?: boolean}} [options]
   * @returns {Promise<{success: boolean, message: string, rested?: boolean, status?: Object}>}
   */
  const setBodyTpPercent = (bodyId, tpPct, { sellNow = false } = {}) => withTpEditLock(async () => {
    if (!ctx.isRunning) return { success: false, message: 'Engine not running' };
    if (typeof bodyId !== 'string' || !bodyId.trim()) return { success: false, message: 'bodyId is required' };
    if (!Number.isFinite(tpPct) || tpPct <= 0) return { success: false, message: 'tpPct must be a positive number' };

    const body = (positionState.celestialBodies || []).find(b => b.id === bodyId);
    if (!body) return { success: false, message: `Body ${bodyId.slice(-8)} not found` };
    // Refused before the cancel: a candidate's TP could not be re-placed.
    if (orphanGate?.blocks(body.id)) return { success: false, message: gatedMessage('TP edit refused', body) };

    // Refused before the cancel: an unplaceable target must not cost the body its sell.
    const planned = planBodyTp(body, { overrideTpPct: tpPct, mayCross: true, sellNow });
    if ('skip' in planned) {
      return { success: false, message: `Could not place TP at ${tpPct.toFixed(2)}% — ${TP_SKIP_REASONS[planned.skip] || planned.skip}` };
    }

    if (body.tpOrderId) {
      const refused = await cancelTpOrRefuse(body, 'Manual TP edit');
      if (refused) return refused;
    }

    const hadManualTpPct = Object.hasOwn(body, 'manualTpPct');
    const prevManualTpPct = body.manualTpPct;
    // A manual target always wins over a recovery target; restored on failure.
    const prevRecovery = body.recovery;
    delete body.recovery;
    body.manualTpPct = tpPct;
    body._overrideTpPct = tpPct;
    if (sellNow) body._tpMayCross = true;
    const placed = await placeBodyTp(body);
    delete body._tpMayCross;

    if (!placed) {
      if (hadManualTpPct) body.manualTpPct = prevManualTpPct;
      else delete body.manualTpPct;
      if (prevRecovery) body.recovery = prevRecovery;
      saveLiveState();
      const state = getState();
      if (callbacks.onStatusUpdate) callbacks.onStatusUpdate(state);
      return { success: false, message: `Could not place TP at ${tpPct.toFixed(2)}% — below fee floor or invalid`, status: state };
    }

    const tierCfg = celestialHierarchy.getTierConfig(body.tier);
    logger.info(`${tierCfg.emoji} [${exchange}] Manual TP% set: body ${body.id.slice(-8)} @ ${tpPct.toFixed(2)}% → ${fmtPrice(body.tpPrice)}`);

    saveLiveState();
    const state = getState();
    if (callbacks.onStatusUpdate) callbacks.onStatusUpdate(state);

    // The market had already passed the requested price, so the sell rests above it.
    const rested = body.tpPrice > planned.tpPrice + (getPriceIncrement() || 0.01) / 2;
    return {
      success: true,
      message: `TP set to ${body.tpPrice ? fmtPrice(body.tpPrice) : `${tpPct.toFixed(2)}%`} for body ${bodyId.slice(-8)}`
        + (rested ? ` — the market is already above ${fmtPrice(planned.tpPrice)}, so the sell rests just above it as a maker order` : ''),
      ...(rested ? { rested: true } : {}),
      status: state,
    };
  });

  /**
   * Manually set the TP limit price for a specific celestial body.
   * Converts to TP% internally and delegates to the same placement flow.
   * @param {string} bodyId
   * @param {number} limitPrice - Desired limit price (must be above avgPrice + fee floor)
   * @param {{sellNow?: boolean}} [options]
   * @returns {Promise<{success: boolean, message: string, rested?: boolean, status?: Object}>}
   */
  const setBodyTpPrice = async (bodyId, limitPrice, options) => {
    if (!ctx.isRunning) return { success: false, message: 'Engine not running' };
    if (typeof bodyId !== 'string' || !bodyId.trim()) return { success: false, message: 'bodyId is required' };
    if (!Number.isFinite(limitPrice) || limitPrice <= 0) return { success: false, message: 'limitPrice must be a positive number' };

    const body = (positionState.celestialBodies || []).find(b => b.id === bodyId);
    if (!body) return { success: false, message: `Body ${bodyId.slice(-8)} not found` };
    if (orphanGate?.blocks(body.id)) return { success: false, message: gatedMessage('TP edit refused', body) };
    if (body.avgPrice <= 0) return { success: false, message: 'Body has no avg price' };
    if (limitPrice <= body.avgPrice) return { success: false, message: `Price must be above avg cost ${fmtPrice(body.avgPrice)}` };

    const tpPct = ((limitPrice - body.avgPrice) / body.avgPrice) * 100;
    return setBodyTpPercent(bodyId, tpPct, options);
  };

  /**
   * Hand a manual TP target back to the engine ("back to auto"): cancels the
   * resting TP, drops manualTpPct and re-places through the normal planner
   * (which may price it as a recovery target or at markup).
   * @param {string} bodyId
   * @returns {Promise<{success: boolean, message: string, status?: Object}>}
   */
  const clearBodyManualTp = (bodyId) => withTpEditLock(async () => {
    if (!ctx.isRunning) return { success: false, message: 'Engine not running' };
    if (typeof bodyId !== 'string' || !bodyId.trim()) return { success: false, message: 'bodyId is required' };

    const body = (positionState.celestialBodies || []).find(b => b.id === bodyId);
    if (!body) return { success: false, message: `Body ${bodyId.slice(-8)} not found` };
    if (orphanGate?.blocks(body.id)) return { success: false, message: gatedMessage('TP edit refused', body) };
    if (body.manualTpPct == null) return { success: false, message: `Body ${bodyId.slice(-8)} has no manual target` };

    const planned = planBodyTp({ ...body, manualTpPct: undefined });
    if ('skip' in planned) {
      return { success: false, message: `Could not place an automatic TP (${TP_SKIP_REASONS[planned.skip] || planned.skip}) — the manual target is kept` };
    }

    if (body.tpOrderId) {
      const refused = await cancelTpOrRefuse(body, 'Back to auto');
      if (refused) return refused;
    }

    const prevManualTpPct = body.manualTpPct;
    delete body.manualTpPct;
    const placed = await placeBodyTp(body);

    if (!placed) {
      body.manualTpPct = prevManualTpPct;
      saveLiveState();
      const state = getState();
      if (callbacks.onStatusUpdate) callbacks.onStatusUpdate(state);
      return { success: false, message: 'Could not place an automatic TP — the manual target is kept', status: state };
    }

    logger.info(`🔁 [${exchange}] Manual TP cleared: body ${body.id.slice(-8)} is automatic again → ${fmtPrice(body.tpPrice)}`);
    saveLiveState();
    const state = getState();
    if (callbacks.onStatusUpdate) callbacks.onStatusUpdate(state);
    return {
      success: true,
      message: `TP for body ${bodyId.slice(-8)} is automatic again at ${fmtPrice(body.tpPrice)}`,
      status: state,
    };
  });

  const amounts = ladderAmounts(getQuoteCurrency(productId));

  /**
   * A one-off target floor must sit below the market: a floor at or above the
   * price leaves nothing to ladder.
   * @param {number|undefined} floorPrice
   * @returns {{success: false, message: string}|null}
   */
  const refuseTargetFloor = (floorPrice) => {
    if (floorPrice == null) return null;
    const price = ctx.marketState.lastPrice;
    if (!(floorPrice > 0) || !(floorPrice < price)) {
      return { success: false, message: `Target price ${amounts.price(floorPrice)} must be below the current price ${amounts.price(price)}` };
    }
    return null;
  };

  /**
   * Without a target price the floor is measured from the ATH, so a ladder
   * cannot be planned until the full price history has been read (#3161).
   * @param {number|undefined} floorPrice
   * @returns {{success: false, message: string}|null}
   */
  const refuseUnknownAth = (floorPrice) => {
    if (floorPrice != null || isAthKnown(ctx.marketState)) return null;
    return { success: false, message: 'The all-time high is not known yet because the full price history has not loaded. Try again in a minute, or set a target price.' };
  };

  /**
   * Refusal when Cash Pacing leaves one ladder less than the base size of the
   * remaining cash; null when the share is enough or pacing does not apply.
   * @param {number} remaining - Remaining cash after the cap and wallet limits
   * @returns {{success: false, message: string}|null}
   */
  const refuseSmallPacedLadder = (remaining) => {
    const base = config.baseSizeUsdc || 50;
    const share = cashPacing.pacedLadderBudget(remaining);
    if (share >= base) return null;
    return {
      success: false,
      message: `Cash Pacing allows ${amounts.amount(share)} of the ${amounts.amount(remaining)} left at ${levelLabel(cashPacing.getLevel())}, below the ${amounts.limit(base)} base size. Raise the level or turn off Cash Pacing to build a ladder.`,
    };
  };

  /**
   * Preview what a ladder rebuild would place (dry calculation, no orders)
   * @param {Record<string, unknown>} [settings]
   * @param {{floorPrice?: number}} [options] - one-off floor for this ladder only (never saved)
   * @returns {Promise<{success: boolean, message?: string, preview?: Object}>}
   */
  const previewLadder = async (settings, { floorPrice } = {}) => {
    if (!ctx.isRunning) {
      return { success: false, message: 'Engine not running' };
    }
    const targetRefusal = refuseTargetFloor(floorPrice) ?? refuseUnknownAth(floorPrice);
    if (targetRefusal) return targetRefusal;

    const allocatedCapital = getAllocatedCapital();
    let remainingBudget = config.maxUsdcDeployed - allocatedCapital;

    // Cap the budget at the quote balance (the paper balance in dry-run)
    const quoteCurrency = getQuoteCurrency(productId);
    const quoteBalance = await readQuoteBalance(quoteCurrency);
    const exchangeBalance = quoteBalance ? (parseFloat(String(quoteBalance.available)) || 0) : null;
    // A rebuild cancels this fund's resting buys before it sizes the new ladder,
    // so the quote they hold counts too, never above a reported wallet total.
    let releasable = 0;
    if (exchangeBalance !== null) {
      cashPacing.noteSpendable(spendableQuote(exchangeBalance));
      const total = parseFloat(String(quoteBalance.total));
      const held = sumRestingBuyHolds(getOrderExecutor());
      releasable = Number.isFinite(total) ? Math.max(0, Math.min(held, total - exchangeBalance)) : held;
      remainingBudget = Math.min(remainingBudget, spendableQuote(exchangeBalance + releasable));
    }

    const baseSize = config.baseSizeUsdc || 50;
    const capLeft = config.maxUsdcDeployed - allocatedCapital;
    if (capLeft < baseSize) {
      return { success: false, message: `Only ${amounts.amount(Math.max(0, capLeft))} is left under Max Deployed (${amounts.limit(config.maxUsdcDeployed)}), below Base Size (${amounts.limit(baseSize)}). Raise Max Deployed or wait for a take-profit.` };
    }

    if (remainingBudget < baseSize) {
      const budgetRemaining = amounts.amount(config.maxUsdcDeployed - allocatedCapital);
      const balanceStr = exchangeBalance !== null ? amounts.amount(exchangeBalance) : 'unknown';
      return { success: false, message: `Exchange ${quoteCurrency} balance (${balanceStr}) below min order (${amounts.limit(config.baseSizeUsdc || 50)}) after fee headroom. Budget shows ${budgetRemaining} remaining but exchange only has ${balanceStr}${amounts.code}.` };
    }

    const pacingRefusal = refuseSmallPacedLadder(remainingBudget);
    if (pacingRefusal) return pacingRefusal;

    const built = buildLadderFromMarket(ctx.marketState, remainingBudget, getPriceIncrement(), settings, floorPrice);
    // The same caps placement trims by (planAdmittedLadder), so the preview never
    // offers rungs that would be dropped: Max Cycle Buys (a draft value counts)
    // and Max Asset Exposure.
    const maxCycleBuys = Number(settings?.maxCycleBuys ?? config.maxCycleBuys);
    const cycleBuys = positionState.cycleBuys || 0;
    const rungsLeft = Number.isFinite(maxCycleBuys) ? Math.max(0, maxCycleBuys - cycleBuys) : Infinity;
    const ladder = trimLadderToLimits(built, {
      maxRungs: rungsLeft,
      fitsAssetCap: (cumulativeAsset) => riskManager.checkAssetCap(positionState.totalAsset || 0, cumulativeAsset).allowed,
    });
    const trim = ladder === built ? null : {
      builtCount: built.levels.length,
      reason: ladder.levels.length >= rungsLeft ? 'cycle_buys' : 'asset_cap',
      cycleBuys,
      maxCycleBuys,
    };

    return {
      success: true,
      preview: {
        levelCount: ladder.levels.length,
        levels: ladder.levels.map(l => ({
          price: l.price,
          sizeUsdc: l.sizeUsdc,
          assetQty: l.assetQty,
          distancePct: l.distancePct,
        })),
        lowerBound: ladder.lowerBound,
        lowerBoundPct: ladder.lowerBoundPct,
        totalBudget: ladder.totalBudget,
        allocatedCapital,
        exchangeBalance,
        releasable,
        maxUsdcDeployed: config.maxUsdcDeployed,
        currentPrice: ctx.marketState.lastPrice,
        // The ATH the floor is measured from, so an empty preview can say which
        // ATH Drop % would reach the current price.
        ath: ctx.marketState.ath > 0 ? ctx.marketState.ath : null,
        floorPrice: floorPrice ?? null,
        floorSource: floorPrice != null ? 'target' : 'ath',
        trim,
      },
    };
  };

  /**
   * Cancel existing ladder orders and rebuild from scratch
   * @param {Record<string, unknown>} [settings] - Settings shown in the operator's preview
   * Bypasses health/regime guards (user-initiated)
   *
   * Holds the ladder lock from the first check to the last placement (#766),
   * so a TP close's resetCycle that lands mid-rebuild queues behind it and
   * then sweeps the fresh ladder, and a rebuild requested mid-reset runs
   * after the reset. Gives up with a busy message if another sweep is stuck.
   * @returns {Promise<{success: boolean, message: string}>}
   */
  const rebuildLadder = (settings, options = {}) => engineLocks.withLadderLock(() => rebuildLadderLocked(settings, options), {
    onTimeout: 'refuse',
    label: 'Ladder rebuild',
    exchange,
  });

  /**
   * @param {Record<string, unknown>} [settings]
   * @param {{floorPrice?: number}} [options] - one-off floor for this ladder only (never saved)
   * @returns {Promise<{success: boolean, message: string}>}
   */
  const rebuildLadderLocked = async (settings, { floorPrice } = {}) => {
    const settingsChanged = () => settings && Object.entries(settings).some(([key, value]) => config[key] !== value);
    const changedMessage = 'Live ladder settings changed. Refresh the preview before placing orders.';
    if (settingsChanged()) return { success: false, message: changedMessage };
    if (!ctx.isRunning) {
      return { success: false, message: 'Engine not running' };
    }
    const targetRefusal = refuseTargetFloor(floorPrice) ?? refuseUnknownAth(floorPrice);
    if (targetRefusal) return targetRefusal;
    // A draining/closed fund places no new buys — rebuild included (#1009).
    if (positionState.lifecycle && positionState.lifecycle !== LIFECYCLE.ACTIVE) {
      return { success: false, message: `Fund is ${positionState.lifecycle} — new entries are blocked` };
    }
    const allowsMacroEntries = () => allowsMacroLadderEntries(() => ctx.macroRegime ?? null);
    const isFundAdmitted = captureEntryAdmission();
    const isAdmitted = () => isFundAdmitted() && allowsMacroEntries();
    // Enforce macro regime entry pause identically to evaluateLadderEntry (#2812).
    if (!allowsMacroEntries()) {
      return { success: false, message: 'Macro regime has paused new entries (size multiplier is 0)' };
    }
    // A manual rebuild places fresh buy rungs — the drawdown pause (#693)
    // applies; the operator clears it explicitly via Resume first.
    if (riskManager.getState().isDrawdownPaused) {
      return { success: false, message: 'Drawdown pause active — resume from the drawdown pause before rebuilding the ladder' };
    }
    // Don't start a ladder sweep mid-fill/merge/reconcile (same gate as
    // resetCycleBuys): a TP close's resetCycle runs inside a fill and sweeps
    // the ladder itself, and a sweep started underneath it can book a
    // mid-cancel rung while the cycle turns over (issue #711).
    if (engineLocks.isMutatingPosition()) {
      return { success: false, message: engineLocks.describeBusy('position') };
    }

    // A single bid and a ladder draw on the same remaining budget. The ladder
    // lock keeps new reactive ticks out, but a bid may already be in flight.
    if (engineLocks.isEntryInProgress()) {
      return { success: false, message: 'Entry in progress — try again once it settles' };
    }
    // Switching to a ladder is an explicit operator choice: cancel the resting
    // single bid rather than make the operator wait on it, since the engine
    // would just place a fresh one when it timed out. A bid that fills during
    // the cancel books through onFillDetected like any other fill.
    if (positionState.pendingEntryOrders?.length || getOrderExecutor().getPendingCounts().entries > 0) {
      const cancelled = await getOrderExecutor().cancelAllEntries();
      if (cancelled > 0) logger.info(`🧹 [${exchange}] Cancelled ${cancelled} single entry order(s) to build a ladder`);
      if (getOrderExecutor().getPendingCounts().entries > 0) {
        saveLiveState();
        return { success: false, message: 'Could not cancel the pending single order — try again once the exchange clears it' };
      }
      // The dry-run executor keeps no exchange order to confirm against, so its persisted bids go once it reports none.
      if (ctx.isDryRun) positionState.pendingEntryOrders = [];
      if (!isAdmitted()) {
        saveLiveState();
        return { success: false, message: 'Entry admission closed (engine stopped, fund draining, or macro regime paused) while cancelling the single order' };
      }
      if (engineLocks.isMutatingPosition()) {
        saveLiveState();
        return { success: false, message: engineLocks.describeBusy('position') };
      }
      saveLiveState();
    }

    const minOrderSize = config.baseSizeUsdc || 50;
    const allocatedCapital = getAllocatedCapital();
    const capRemaining = config.maxUsdcDeployed - allocatedCapital;
    if (capRemaining < minOrderSize) {
      return {
        success: false,
        message: `Remaining budget (${amounts.amount(Math.max(0, capRemaining))}) below min order size (${amounts.limit(minOrderSize)}). Allocated ${amounts.amount(allocatedCapital)} of ${amounts.limit(config.maxUsdcDeployed)} Max Deployed.`,
      };
    }
    // The paced share of the cap headroom bounds any ladder the wallet allows.
    const capPacingRefusal = refuseSmallPacedLadder(capRemaining);
    if (capPacingRefusal) return capPacingRefusal;
    if (config.maxAssetExposure > 0 && (positionState.totalAsset || 0) >= config.maxAssetExposure) {
      return {
        success: false,
        message: `Asset exposure cap reached (${positionState.totalAsset}/${config.maxAssetExposure}) — cannot rebuild ladder`,
      };
    }
    if (Number.isFinite(config.maxOpenOrders)) {
      const pendingCounts = getOrderExecutor().getPendingCounts();
      const nonLadderOpen = Math.max(0, (pendingCounts.total || 0) - (pendingCounts.ladderEntries || 0));
      if (nonLadderOpen + 2 > config.maxOpenOrders) {
        return {
          success: false,
          message: `Insufficient order slots for ladder: need at least 2, max=${config.maxOpenOrders}, current=${nonLadderOpen}`,
        };
      }
    }

    // Refuse before cancelling any active ladder when maxCycleBuys is already exhausted.
    const preCancelGate = checkLadderCycleAndMacro({
      exchange, config, positionState, riskManager, fillLedger, logger, allowsMacroEntries,
    });
    if (!preCancelGate.allowed) {
      return { success: false, message: preCancelGate.message };
    }

    const executorLadderOrders = getOrderExecutor().getPendingLadderOrders();
    const hasExistingLadder = Boolean(
      positionState.ladderActive
      || (positionState.pendingLadderOrders && positionState.pendingLadderOrders.length > 0)
      || executorLadderOrders.length > 0
    );

    const quoteCurrency = getQuoteCurrency(productId);
    const preCancelBalance = await readQuoteBalance(quoteCurrency);
    if (!preCancelBalance) {
      return { success: false, message: 'Could not fetch account balance — skipping ladder' };
    }
    const preCancelAvailableQuote = parseFloat(String(preCancelBalance.available)) || 0;
    cashPacing.noteSpendable(spendableQuote(preCancelAvailableQuote));
    let maxPreCancelQuote = null;
    if (!hasExistingLadder) {
      const preCancelBudget = Math.min(capRemaining, spendableQuote(preCancelAvailableQuote));
      if (preCancelBudget < minOrderSize) {
        const budgetRemaining = amounts.amount(capRemaining);
        const balance = amounts.amount(preCancelAvailableQuote);
        return { success: false, message: `Exchange ${quoteCurrency} balance (${balance}) below min order size (${amounts.limit(minOrderSize)}) after fee headroom. Budget says ${budgetRemaining} available but only ${balance}${amounts.code} on exchange. Deposit more ${quoteCurrency} or lower Base Size.` };
      }
      const pacingRefusal = refuseSmallPacedLadder(preCancelBudget);
      if (pacingRefusal) return pacingRefusal;
    } else {
      // Resting ladder limit buys hold quote on Coinbase, Gemini, and Crypto.com,
      // so `available` can legitimately be $0 before cancel (#2812). Only refuse
      // pre-cancel when the exchange explicitly reports total (available + hold)
      // below the minimum order size.
      const parsedTotal = preCancelBalance.total != null ? parseFloat(String(preCancelBalance.total)) : NaN;
      const parsedHold = preCancelBalance.hold != null ? parseFloat(String(preCancelBalance.hold)) : NaN;
      maxPreCancelQuote = Number.isFinite(parsedTotal)
        ? Math.max(preCancelAvailableQuote, parsedTotal, Number.isFinite(parsedHold) ? preCancelAvailableQuote + parsedHold : 0)
        : null;
      if (maxPreCancelQuote !== null && spendableQuote(maxPreCancelQuote) < minOrderSize) {
        return { success: false, message: `Exchange ${quoteCurrency} balance (${amounts.amount(maxPreCancelQuote)} total, ${amounts.amount(preCancelAvailableQuote)} available) below min order size (${amounts.limit(minOrderSize)}) after fee headroom. Deposit more ${quoteCurrency} or lower Base Size.` };
      }
      // Known before cancelling: never cancel a resting ladder for a share too small to rebuild.
      const pacingRefusal = maxPreCancelQuote === null ? null
        : refuseSmallPacedLadder(Math.min(capRemaining, spendableQuote(maxPreCancelQuote)));
      if (pacingRefusal) return pacingRefusal;
    }

    // Re-check admission and position mutation after the balance await above:
    // don't sweep or size a ladder against a fund that closed/paused or a
    // position a fill that started meanwhile is still mutating (issues #711, #1009).
    // A fill that starts AFTER this point and closes the cycle no longer
    // races the sweep: its resetCycle queues on the ladder lock this rebuild
    // holds, then cancels the ladder placed below (#766).
    if (!isAdmitted()) {
      return { success: false, message: 'Entry admission closed (engine stopped, fund draining, or macro regime paused) before ladder rebuild' };
    }
    if (engineLocks.isMutatingPosition()) {
      return { success: false, message: engineLocks.describeBusy('position') };
    }

    if (settingsChanged()) return { success: false, message: changedMessage };

    const liveTargetRefusal = refuseTargetFloor(floorPrice);
    if (liveTargetRefusal) return liveTargetRefusal;

    // Preview asset-cap and open-order-slot admission BEFORE cancelling a live
    // resting ladder when the post-cancel budget upper bound is known (its
    // Cash Pacing share included), so we don't cancel a resting ladder only to
    // reject the replacement for maxAssetExposure or maxOpenOrders (#2812).
    if (hasExistingLadder) {
      const m = ctx.marketState;
      const previewBudget = maxPreCancelQuote !== null ? Math.min(capRemaining, spendableQuote(maxPreCancelQuote)) : null;
      const targetPreview = floorPrice == null ? null
        : buildLadderFromMarket(m, previewBudget ?? capRemaining, getPriceIncrement(), undefined, floorPrice);
      if (targetPreview?.levels.length === 0) {
        return { success: false, message: 'Target price leaves no valid ladder levels at the current market price and budget' };
      }
      if (previewBudget !== null && m?.lastPrice > 0) {
        const previewRaw = targetPreview ?? buildLadderFromMarket(m, previewBudget, getPriceIncrement());
        const previewTrimmed = trimLadderToLimits(previewRaw, {
          maxRungs: preCancelGate.remainingRungs,
          fitsAssetCap: (cumulativeAsset) => riskManager.checkAssetCap(positionState.totalAsset || 0, cumulativeAsset).allowed,
        });
        if (previewRaw.levels.length > 0 && previewTrimmed.levels.length === 0) {
          const assetCheck = riskManager.checkAssetCap(positionState.totalAsset || 0, previewRaw.levels[0].assetQty);
          return {
            success: false,
            message: `Asset exposure cap reached (${assetCheck.reason || `Max ${baseCurrency} Exposure ${config.maxAssetExposure}`}) — cannot rebuild ladder`,
          };
        }
        if (previewTrimmed.levels.length > 0 && Number.isFinite(config.maxOpenOrders)) {
          const pendingCounts = getOrderExecutor().getPendingCounts();
          const nonLadderOpen = Math.max(0, (pendingCounts.total || 0) - (pendingCounts.ladderEntries || 0));
          const requiredSlots = previewTrimmed.levels.length + 1;
          if (nonLadderOpen + requiredSlots > config.maxOpenOrders) {
            return {
              success: false,
              message: `Insufficient order slots for ladder: need ${requiredSlots}, max=${config.maxOpenOrders}, current=${nonLadderOpen}`,
            };
          }
        }
      } else if (config.maxAssetExposure > 0 && m?.lastPrice > 0) {
        const preAssetCheck = riskManager.checkAssetCap(positionState.totalAsset || 0, minOrderSize / m.lastPrice);
        if (!preAssetCheck.allowed) {
          return {
            success: false,
            message: `Asset exposure cap reached (${preAssetCheck.reason || `Max ${baseCurrency} Exposure ${config.maxAssetExposure}`}) — cannot rebuild ladder`,
          };
        }
      }
    }

    logger.info(`🔄 [${exchange}] Manual ladder rebuild requested, capRemaining=$${capRemaining.toFixed(2)} (allocated=$${allocatedCapital.toFixed(2)}, preCancelAvailable=$${preCancelAvailableQuote.toFixed(2)})`);

    // Cancel existing ladder orders
    const hadLadder = positionState.ladderActive;
    let midCancelSpend = 0;
    let partialFillReservations = [];
    let unbookedFills = [];
    let cancelResult = null;
    if (hasExistingLadder) {
      try {
        cancelResult = await getOrderExecutor().cancelAllLadderOrders();
      } catch (err) {
        syncLadderStateAfterCancel(positionState, getOrderExecutor(), null);
        saveLiveState();
        throw err;
      }
      // The cost estimate covers newly recorded partial tranches for the
      // balance fallback. The reservation details let the deployed-cap check
      // below distinguish a booked body from a poll callback still in flight.
      midCancelSpend = Number(cancelResult?.partialFillsCost) || 0;
      partialFillReservations = Array.isArray(cancelResult?.partialFillReservations) ? cancelResult.partialFillReservations : [];
      unbookedFills = Array.isArray(cancelResult?.unbookedFills) ? cancelResult.unbookedFills : [];
      const filledDuringCancel = midCancelSpend + unbookedFills.reduce((sum, u) => sum + (Number(u.cost) || 0), 0);
      const spendNote = filledDuringCancel > 0 ? ` ($${filledDuringCancel.toFixed(2)} filled during the cancel)` : '';
      logger.info(`🧹 [${exchange}] Cancelled ${cancelResult?.cancelled || 0} existing ladder orders${spendNote}`);
    }

    // Sync ladder state from executor tracking instead of unconditionally
    // clearing it (#2812): any rung that failed to cancel stays persisted in
    // pendingLadderOrders and blocks placing a replacement ladder on top.
    const cancelSync = syncLadderStateAfterCancel(positionState, getOrderExecutor(), cancelResult);
    if (cancelSync.uncancelledCount > 0) {
      logger.warn(
        `⚠️ [${exchange}] Ladder rebuild aborted: ${cancelSync.uncancelledCount} existing ladder order(s) failed to cancel and remain tracked — refusing to place a replacement ladder`,
        {
          remainingTracked: cancelSync.remainingTracked,
          uncancelledCount: cancelSync.uncancelledCount,
          orderIds: cancelSync.uncancelledOrders.map((o) => o.orderId),
        }
      );
      saveLiveState();
      return {
        success: false,
        message: `Failed to cancel ${cancelSync.uncancelledCount} existing ladder order(s) — retained in tracking and refused to place a replacement ladder to avoid over-commitment. Press Rebuild Ladder again once the exchange clears them.`,
      };
    }

    // Always re-read available quote after cancelling an existing ladder so
    // quote released from resting-order holds is visible without clamping down
    // to the pre-cancel snapshot (#2812). Fall back conservatively if the
    // post-cancel read fails.
    const cancelTimeSpend = midCancelSpend + unbookedFills.reduce((sum, u) => sum + (Number(u.cost) || 0), 0);
    let postCancelQuote = preCancelAvailableQuote;
    if (hasExistingLadder) {
      const freshBalance = await readQuoteBalance(quoteCurrency);
      if (freshBalance) {
        postCancelQuote = parseFloat(String(freshBalance.available)) || 0;
        cashPacing.noteSpendable(spendableQuote(postCancelQuote));
      } else if (cancelTimeSpend > 0) {
        postCancelQuote = Math.max(0, preCancelAvailableQuote - cancelTimeSpend);
      } else if (preCancelAvailableQuote >= minOrderSize) {
        postCancelQuote = preCancelAvailableQuote;
      } else {
        saveLiveState();
        return {
          success: false,
          message: 'Could not fetch post-cancel account balance — the old ladder was cancelled but not rebuilt; press Rebuild Ladder again.',
        };
      }
    }

    if (!isAdmitted()) {
      if (hasExistingLadder) saveLiveState();
      return { success: false, message: 'Entry admission closed (engine stopped, fund draining, or macro regime paused) before the new ladder was placed — the old ladder was cancelled and no new rungs went out.' };
    }

    // Deployed cap & risk reservations: derived after the post-cancel balance
    // await, so a fill committed during it is counted and the new ladder can't
    // push deployed capital, asset exposure, or cycle buys past their limits.
    // Partial and fully-filled rungs both reserve only the size the persisted
    // ledger still lacks; any recorded tranche is already represented in a
    // body's costBasis or was sold and its capital returned.
    const reservationsByOrderId = new Map();
    for (const entry of [...unbookedFills, ...partialFillReservations]) {
      if (!entry?.orderId) continue;
      const prev = reservationsByOrderId.get(entry.orderId);
      if (!prev || (Number(entry.filledSize) || 0) > (Number(prev.filledSize) || 0)) {
        reservationsByOrderId.set(entry.orderId, entry);
      }
    }
    let unbookedSpend = 0;
    let unbookedAsset = 0;
    let unbookedBuyCount = 0;
    for (const u of reservationsByOrderId.values()) {
      const recordedSize = typeof fillLedger?.getRecordedSizeForOrder === 'function'
        ? fillLedger.getRecordedSizeForOrder(u.orderId)
        : 0;
      const filledSize = Number(u.filledSize) || 0;
      const unbookedSize = Math.max(0, filledSize - recordedSize);
      if (unbookedSize > 0) {
        unbookedSpend += unbookedSize * (Number(u.unitCost) || 0);
        unbookedAsset += unbookedSize;
        if (recordedSize === 0) unbookedBuyCount += 1;
      }
    }
    const postCancelAllocated = getAllocatedCapital() + unbookedSpend;
    const remainingBudget = Math.min(config.maxUsdcDeployed - postCancelAllocated, spendableQuote(postCancelQuote));
    if (remainingBudget < minOrderSize) {
      if (hasExistingLadder) saveLiveState();
      if (cancelTimeSpend > 0) {
        return { success: false, message: `Budget dropped below min order size after a fill landed during ladder cancel (${amounts.amount(remainingBudget)} left — ${amounts.amount(config.maxUsdcDeployed - postCancelAllocated)} under the deployed cap, ${amounts.amount(postCancelQuote)}${amounts.code} available). The old ladder was cancelled but not rebuilt — press Rebuild Ladder again if appropriate.` };
      }
      return { success: false, message: `Exchange ${quoteCurrency} balance (${amounts.amount(postCancelQuote)}) below min order size (${amounts.limit(minOrderSize)}) after fee headroom, after cancelling the old ladder (${amounts.amount(config.maxUsdcDeployed - postCancelAllocated)} under the deployed cap). Deposit more ${quoteCurrency} or lower Base Size.` };
    }
    // Checked before the cancel when the balance was known; an unknown balance
    // or a fill during the cancel can still leave too small a share here.
    const postCancelPacing = refuseSmallPacedLadder(remainingBudget);
    if (postCancelPacing) {
      if (hasExistingLadder) saveLiveState();
      return hasExistingLadder ? { success: false, message: `The old ladder was cancelled. ${postCancelPacing.message}` } : postCancelPacing;
    }
    if (postCancelAllocated !== allocatedCapital || postCancelQuote !== preCancelAvailableQuote) {
      logger.info(`🔄 [${exchange}] Re-derived ladder budget after cancel: $${remainingBudget.toFixed(2)} (allocated=$${postCancelAllocated.toFixed(2)}, was $${allocatedCapital.toFixed(2)}; available ${quoteCurrency}=$${postCancelQuote.toFixed(2)}, was $${preCancelAvailableQuote.toFixed(2)})`);
    }

    if (settingsChanged()) {
      if (hasExistingLadder) saveLiveState();
      return { success: false, message: hadLadder ? `The old ladder was cancelled. ${changedMessage}` : changedMessage };
    }

    // Build and admit new ladder through the exact same risk-cap planner as evaluateLadderEntry (#2812)
    const plan = planAdmittedLadder({
      exchange,
      config,
      positionState,
      marketState: ctx.marketState,
      priceIncrement: getPriceIncrement(),
      remainingBudget,
      unbookedBuyCount,
      unbookedAsset,
      riskManager,
      fillLedger,
      orderExecutor: getOrderExecutor(),
      logger,
      buildLadderFromMarket: floorPrice == null ? buildLadderFromMarket
        : (market, budget, increment) => buildLadderFromMarket(market, budget, increment, undefined, floorPrice),
      allowsMacroEntries,
    });
    if (!plan.admitted) {
      if (hasExistingLadder) saveLiveState();
      return { success: false, message: plan.message };
    }
    const { ladder } = plan;

    const placement = await placeAndCommitLadder({
      exchange, ctx, ladder, ladderCalculator, orderExecutor: getOrderExecutor(),
      cashPacing, logger, tradeEvents, isAdmitted,
      abandonLadderPlacedAcrossReset, abandonLadderPlacedDuringDrain, saveLiveState,
      isDryRun: ctx.isDryRun, saveCancellation: ctx.saveLiveStateGuarded, label: 'Ladder rebuild', logPrefix: 'Rebuilding ladder', placedPrefix: 'Ladder rebuilt',
      retainPendingOrders: true,
      entryModeOverride: config.entryMode === 'ladder' ? null : 'ladder',
      manual: true,
    });
    if (placement.status === 'abandoned_reset') return { success: false, message: 'A cycle reset ran while the new ladder was being placed, so it was cancelled — rebuild again if appropriate.' };
    if (placement.status === 'abandoned_drain') return { success: false, message: 'The fund started draining while the new ladder was being placed — the newly placed rungs were cancelled.' };
    if (placement.status === 'not_admitted') {
      saveLiveState();
      return { success: false, message: 'Entry admission closed (engine stopped, fund draining, or macro regime paused) before the new ladder was placed — the old ladder was cancelled and no new rungs went out.' };
    }
    if (placement.status === 'empty_orders') {
      saveLiveState();
      return { success: false, message: 'No new ladder orders were placed. Check the order log before retrying.' };
    }
    return { success: true, message: placement.message };
  };

  /**
   * Cancel the ladder and switch to single orders without saving it. Serialised with the
   * other ladder sweeps on the ladder lock (#766) — see rebuildLadder.
   * `keepMode` is for the automatic cancel of an unfilled auto-switched ladder:
   * it leaves the entry mode override unset so a later volatility spike can
   * switch again.
   * @param {{keepMode?: boolean}} [opts]
   * @returns {Promise<{success: boolean, message: string}>}
   */
  const cancelLadder = (opts = {}) => engineLocks.withLadderLock(() => cancelLadderLocked(opts), {
    onTimeout: 'refuse',
    label: 'Ladder cancel',
    exchange,
  });

  /** @returns {Promise<{success: boolean, message: string}>} */
  const cancelLadderLocked = async ({ keepMode = false } = {}) => {
    if (!ctx.isRunning) return { success: false, message: 'Engine not running' };
    // Same gate as rebuildLadder (issue #711): don't sweep the ladder
    // underneath an in-flight fill/merge/reconcile.
    if (engineLocks.isMutatingPosition()) {
      return { success: false, message: engineLocks.describeBusy('position') };
    }

    const executorLadderOrders = getOrderExecutor().getPendingLadderOrders();
    const hadLadder = Boolean(
      positionState.ladderActive
      || (positionState.pendingLadderOrders && positionState.pendingLadderOrders.length > 0)
      || executorLadderOrders.length > 0
    );
    let cancelled = 0;
    let cancelResult = null;

    if (hadLadder) {
      try {
        cancelResult = await getOrderExecutor().cancelAllLadderOrders();
      } catch (err) {
        syncLadderStateAfterCancel(positionState, getOrderExecutor(), null);
        saveLiveState();
        throw err;
      }
      cancelled = cancelResult?.cancelled || 0;
      logger.info(`🧹 [${exchange}] Cancelled ${cancelled} ladder orders`);
    }

    const cancelSync = syncLadderStateAfterCancel(positionState, getOrderExecutor(), cancelResult);
    if (cancelSync.uncancelledCount > 0) {
      logger.warn(
        `⚠️ [${exchange}] Ladder cancel left ${cancelSync.uncancelledCount} uncancelled order(s) — retaining in pendingLadderOrders and keeping ${config.entryMode} mode`,
        {
          cancelled,
          remainingTracked: cancelSync.remainingTracked,
          uncancelledCount: cancelSync.uncancelledCount,
          orderIds: cancelSync.uncancelledOrders.map((o) => o.orderId),
        }
      );
      saveLiveState();
      return {
        success: false,
        message: `Cancelled ${cancelled} ladder orders, but ${cancelSync.uncancelledCount} order(s) failed to cancel and remain tracked — cancel the ladder again`,
      };
    }

    // No live resting rungs remain on the exchange — clear ladderActive before
    // switching to single orders while preserving any pendingLadderOrders rows
    // (unbooked cancel-time fills or knownFilledSize partials) for polling and
    // startup catch-up so booking them cannot respawn a ladder (#2812).
    positionState.ladderActive = false;
    positionState.ladderPlacedAt = null;
    positionState.ladderLowerBound = 0;

    // One-off: the saved Entry Mode is never written. When the saved settings
    // would ladder again, single orders hold until the cycle resets.
    positionState.entryModeOverride = !keepMode && (config.entryMode === 'ladder' || config.ladderAutoSwitch) ? 'reactive' : null;
    // Single orders from here: a cycle a Cash Pacing single order opened is no longer a ladder cycle.
    positionState.ladderFallbackOpened = false;

    saveLiveState();

    const unbookedNote = cancelSync.unbookedCount > 0 ? ` (${cancelSync.unbookedCount} filled during cancel — awaiting booking)` : '';
    const scope = positionState.entryModeOverride ? ' for this cycle' : '';
    const msg = hadLadder
      ? `Cancelled ${cancelled} ladder orders${unbookedNote}, switched to single orders${scope}`
      : `No active ladder — switched to single orders${scope}`;
    logger.info(`🔄 [${exchange}] ${msg}`);
    return { success: true, message: msg };
  };

  /**
   * Inject an externally-created celestial body into the running engine.
   * Syncs position aggregates, saves state, places TP, and saves again.
   * @param {Object} body - A body created via celestialHierarchy.createNewBody()
   * @returns {Promise<{success: boolean, bodyId?: string, tpPlaced?: boolean, error?: string}>}
   */
  const injectBody = async (body) => {
    if (!ctx.isRunning) return { success: false, error: 'Engine not running' };
    positionState.celestialBodies = positionState.celestialBodies || [];
    // Defense in depth (issue #691): the caller (manual-trade-import's
    // importBuy) is expected to guard against re-injecting a body for a
    // retried buy, but a duplicate here would place a second live TP sell
    // for the same fill, eating into other bodies' inventory/holdback. Refuse
    // a body whose id already exists, or whose originating buy order is
    // already committed to a live body — checking the FULL sourceOrderIds/
    // buyOrders collections, not just index [0]: mergeIntoBody
    // (celestial-hierarchy.js) concatenates a merged-away body's
    // sourceOrderIds onto the survivor's, so a since-merged buy order can sit
    // anywhere in that array, not only at the front. Same predicate as
    // isBuyAlreadyCommitted (issue #131), inlined here to keep the matching
    // body reference for the error result.
    const injectedOrderId = body.sourceOrderIds?.[0];
    const duplicate = positionState.celestialBodies.find(
      (b) => b.id === body.id
        || (injectedOrderId && (
          (b.sourceOrderIds || []).includes(injectedOrderId)
          || (b.buyOrders || []).some((bo) => bo.orderId === injectedOrderId)
        ))
    );
    if (duplicate) {
      logger.warn(`⚠️ [${exchange}] Injected body ${body.id} refused: duplicate of existing body ${duplicate.id} (source order ${duplicate.sourceOrderIds?.[0]})`);
      return { success: false, error: 'duplicate body', bodyId: duplicate.id, tpPlaced: !!duplicate.tpOrderId };
    }
    positionState.celestialBodies.push(body);
    celestialHierarchy.syncPositionState(positionState, positionState.celestialBodies);
    // Make the accepted body durable BEFORE the first TP-placement await
    // (issue #1022): a live TP must never exist for a body regime-state.json
    // does not hold. If this save throws, take the body back out so nothing
    // (this call or the next safety-net tick) places a TP for it, and let the
    // throw reach the importer, whose pending intent re-publishes it later.
    try {
      saveLiveState();
    } catch (err) {
      const idx = positionState.celestialBodies.indexOf(body);
      if (idx !== -1) positionState.celestialBodies.splice(idx, 1);
      celestialHierarchy.syncPositionState(positionState, positionState.celestialBodies);
      throw err;
    }
    const tpResult = await placeBodyTp(body);
    saveLiveState();
    logger.info(`📦 [${exchange}] Injected body ${body.id} (${body.tier}): ${body.assetQty} BTC @ $${body.avgPrice.toFixed(2)}, TP placed: ${!!tpResult}`);
    return { success: true, bodyId: body.id, tpPlaced: !!tpResult };
  };

  /** Body ids with an extendBody in progress. */
  const extendInFlight = new Set();

  /**
   * Extend an already-live body with fills for its OWN buy order that
   * arrived after the body was first created (issue #726): the buy order
   * was still filling at first import, so the body — and its already-placed
   * TP — were sized only to the fills seen at that time. A later retry with
   * the fuller fill set must not silently drop the difference (the omission
   * this function exists to close).
   *
   * Grows assetQty/costBasis/avgPrice via the same celestialHierarchy.
   * mergeIntoBody a live DCA-buy-fill merge uses, then cancels and
   * re-places the body's TP (mirrors setBodyTpPercent/the startup reprice
   * pass, via cancelBodyTpForReplace — issue #670) so it covers the grown
   * assetQty. Per AGENTS.md, `assetQty - assetOnOrder` IS the designed
   * holdback — but only for the BOUNDED, PLANNED fraction
   * calculateTakeProfitSize computes at TP-placement time. Leaving a stale
   * TP in place after growing assetQty would silently balloon that fraction
   * past what was ever planned: the stale TP would close the body having
   * sold only its old size, so the whole new fill lands in
   * `bodyHoldbackAsset` as reserves while `bodyPnl` is charged its cost —
   * the fill is never offered for sale and realized P&L takes a loss the
   * operator did not plan.
   *
   * Idempotent across a crash between this call succeeding (saveLiveState
   * below) and the caller's own fill-ledger linkage write, AND across
   * compounding retries where more of the order fills again before the
   * ledger link ever lands (the naive "compare a
   * caller-computed delta's total against already-recorded" version of this
   * check still double-counted: if extend #1 applies d1 but crashes before
   * the ledger link, and MORE fills (d2) arrive before the retry, the
   * retry's caller-computed delta covers d1+d2 again, re-adding the
   * already-applied d1). `totals` is therefore the buy order's FULL current
   * totals — every fill known for it, linked or not — not a delta. This
   * function computes the exact shortfall itself: what `totals` says should
   * be recorded, minus what this body's own `buyOrders` bookkeeping already
   * shows recorded for that orderId. That shortfall is merged (never
   * `totals` directly), so however many times this is called for the same
   * buyOrderId, in whatever order relative to crashes or new fills, the
   * body converges to exactly `totals` — never more.
   *
   * A top-level accounting writer like a fill or a merge (#1959): while a
   * backup holds the fence it parks BEFORE cancelling the body's TP, then
   * re-checks the engine and the body once the hold is released.
   *
   * @param {string} bodyId - Body to extend (must still be live in this engine)
   * @param {{assetQty:number, costBasis:number, avgPrice:number}} totals - buyOrderId's FULL current fill totals (not a delta)
   * @param {string} buyOrderId - The buy order `totals` describes
   * @returns {Promise<{success: boolean, error?: string, bodyId?: string, tier?: string, alreadyApplied?: boolean, tpPlaced?: boolean}>}
   */
  const extendBody = (bodyId, totals, buyOrderId) =>
    engineLocks.withBackupFence(() => extendBodyFenced(bodyId, totals, buyOrderId));

  /**
   * extendBody past the backup fence.
   * @param {string} bodyId
   * @param {{assetQty:number, costBasis:number, avgPrice:number}} totals
   * @param {string} buyOrderId
   * @returns {Promise<{success: boolean, error?: string, bodyId?: string, tier?: string, alreadyApplied?: boolean, tpPlaced?: boolean}>}
   */
  const extendBodyFenced = async (bodyId, totals, buyOrderId) => {
    if (!ctx.isRunning) return { success: false, error: 'Engine not running' };
    const body = (positionState.celestialBodies || []).find((b) => b.id === bodyId);
    if (!body) return { success: false, error: 'Body not found' };
    // One extend per body at a time (#752): a second caller (a recalc's
    // recovered-row growth, a manual import) would compute the same shortfall
    // before the first merged it, then merge it again after its own cancel —
    // and its cancel could null a TP the first had just re-placed.
    if (extendInFlight.has(body.id)) {
      return { success: false, error: 'Extend already in progress for this body — retry once it settles' };
    }
    extendInFlight.add(body.id);
    try {
      return await extendBodyLocked(body, totals, buyOrderId);
    } finally {
      extendInFlight.delete(body.id);
    }
  };

  /**
   * extendBody's work, run while the body holds its extendInFlight slot.
   * @param {Object} body
   * @param {{assetQty:number, costBasis:number, avgPrice:number}} totals
   * @param {string} buyOrderId
   * @returns {Promise<{success: boolean, error?: string, bodyId?: string, tier?: string, alreadyApplied?: boolean, tpPlaced?: boolean}>}
   */
  const extendBodyLocked = async (body, totals, buyOrderId) => {
    const { recordedQty, shortfall } = celestialHierarchy.computeBuyOrderShortfall(body, totals, buyOrderId);
    if (!shortfall) {
      logger.info(`📦 [${exchange}] Extend for body ${body.id} / buy ${buyOrderId} already applied (${recordedQty} >= ${totals.assetQty}) — no-op retry`);
      return { success: true, bodyId: body.id, tier: body.tier, alreadyApplied: true };
    }
    // Refused before the cancel: a candidate's TP could not be re-placed.
    if (orphanGate?.blocks(body.id)) return { success: false, error: gatedMessage('Extend refused', body) };

    // Cancel the existing TP BEFORE growing the body, so the re-place below
    // sizes against the grown assetQty, not the stale one.
    if (body.tpOrderId) {
      const cancelOutcome = await cancelBodyTpForReplace(body, 'Manual buy extend');
      if (cancelOutcome !== 'cancelled') {
        // 'booked' / 'booking_failed': a tranche sold during the cancel —
        // cancelBodyTpForReplace already booked that sale (or deferred it
        // to reconciliation) and re-placed a right-sized TP for the body's
        // NEW (reduced) shape itself, through the normal sell path. Merging
        // this extend on top now would race whatever that path just did.
        // 'filled' / 'unresolved': nothing was touched. Either way, fail
        // this attempt so the caller's ledger rows stay unlinked and
        // retryable (its contract) rather than silently dropping the fill
        // or double-booking against a body that just changed underneath us.
        saveLiveState();
        return { success: false, error: `Existing TP ${cancelOutcome} — retry the extend once reconciled` };
      }
      if (!isHeld(body)) {
        saveLiveState();
        return { success: false, error: 'The body sold out during the cancel — retry the extend' };
      }
    }

    celestialHierarchy.mergeIntoBody(body, shortfall, config.maxUsdcDeployed, buyOrderId, logger);
    markReshaped(body, Date.now());
    celestialHierarchy.syncPositionState(positionState, positionState.celestialBodies);
    const tpResult = await placeBodyTpWithRetry(body, 'ManualExtend');
    saveLiveState();
    logger.info(`📦 [${exchange}] Extended body ${body.id} (${body.tier}) with ${shortfall.assetQty} additional ${baseCurrency} from buy ${buyOrderId} (now ${body.assetQty} ${baseCurrency} total, TP re-placed: ${!!tpResult})`);
    return { success: true, bodyId: body.id, tier: body.tier, tpPlaced: !!tpResult };
  };

  return {
    extendBodiesFromRecoveredBuyRows,
    recalculateAndRefresh,
    _mergeBodyImpl,
    manualMergeBody,
    batchRollupBodies,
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
    isExtendInFlight: () => extendInFlight.size > 0,
  };
};

module.exports = { createOperatorActions };
