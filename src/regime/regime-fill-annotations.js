/**
 * Fill-ledger annotation repair for the regime engine.
 *
 * Extracted verbatim from regime-engine.js (issue #1596): the startup
 * self-healing passes that annotate historical buy/sell rows, recover orphan
 * buys into bodies, re-home recovered-cycle fills and plan body growth from
 * recovered partial rows. They operate on the fill ledger and position state
 * passed in and keep no state of their own. No accounting changes — code move
 * only; per-sell bodyPnl/bodyHoldbackAsset annotations are written exactly as
 * before (see the P&L model in AGENTS.md).
 */

const { createPositionSizer } = require('./position-sizer');
const { quoteFeeOf } = require('../../shared/cycle-pairing.mjs');
const celestialHierarchy = require('./celestial-hierarchy');
const { markReshaped } = require('./recovery-targets');
const { recordFilledBuy } = require('./minimum-buy-rules');
const { roundAsset, roundUSDC } = require('./volatility-utils');

/**
 * Restore the operator-selected cycle boundary before recovery rebuilds the
 * position from fills. Older state files omit this marker and deliberately
 * fall back to the fill-ledger heuristic.
 * @param {Object} fillLedger
 * @param {import('../types').RegimePositionState} positionState
 * @param {Object} logger
 * @param {string} exchange
 * @returns {boolean} Whether a valid persisted cycle ID was applied
 */
const restorePersistedCycleId = (fillLedger, positionState, logger, exchange) => {
  const persistedCycleId = positionState?.activeCycleId;
  if (typeof persistedCycleId !== 'string' || !/^cycle-\d+$/.test(persistedCycleId)) {
    return false;
  }

  const previousCycleId = fillLedger.getCurrentCycleId();
  if (previousCycleId !== persistedCycleId) {
    logger.info(`🔄 [${exchange}] Restoring persisted active cycle: ${persistedCycleId}`, {
      previousCycleId,
      cycleId: persistedCycleId,
    });
  }
  // Carry the persisted start time (#705) so recalculateCycles has a live-
  // cycle boundary even while the post-reset cycle holds no fills yet.
  fillLedger.setCurrentCycleId(persistedCycleId, positionState.activeCycleStartedAt ?? null);
  return true;
};

/**
 * Step 0: recover orphan buys — ledger fills from the current cycle that have
 * no bodyId AND aren't referenced by any body. These come from
 * handleOrderFill being interrupted (e.g. SIGINT during pm2 restart)
 * between fillLedger.ingestFill and the body-merge/annotation step.
 * Merge each orphan order into the historically-eligible body whose TP
 * is closest to where the orphan's TP would have landed. The body's
 * reconcile loop will then detect the assetQty/assetOnOrder mismatch
 * on the next tick and cancel-replace the TP at the new size.
 * @returns {number} orphan orders merged into a body
 */
const recoverOrphanBuys = (deps, cycleFills, onMutate) => {
  const { fillLedger, positionState, config, logger, baseCurrency, priceIncrement, exchange,
    celestialHierarchy, calculateDynamicTpPercent, roundPrice, fmtPrice, orphanGate } = deps;
  const knownBuyOrderIds = new Set();
  for (const body of (positionState.celestialBodies || [])) {
    for (const oid of (body.sourceOrderIds || [])) knownBuyOrderIds.add(oid);
    for (const buy of (body.buyOrders || [])) if (buy.orderId) knownBuyOrderIds.add(buy.orderId);
  }
  // Fills recalculateCycles folded into this cycle purely by timestamp
  // (#705) are excluded: nothing links them to an engine order (sync-fills
  // re-imports manual trades too), so adopting one into a body would place
  // an automatic sell for it — manual review only (R2, pnl-architecture.md).
  const orphanBuyFills = cycleFills.filter(f =>
    f.side === 'buy' && !f.bodyId
    && f.cycleAttribution !== 'timeframe'
    && !String(f.tradeId).startsWith('dca-convert')
    && !knownBuyOrderIds.has(f.orderId)
  );
  const orphansByOrderId = new Map();
  for (const f of orphanBuyFills) {
    if (!orphansByOrderId.has(f.orderId)) orphansByOrderId.set(f.orderId, []);
    orphansByOrderId.get(f.orderId).push(f);
  }

  let recoveredCount = 0;
  for (const [orderId, fills] of orphansByOrderId) {
    const summary = fillLedger.aggregateFills(fills);
    const fillTime = Math.max(...fills.map(f => f.timestamp));
    const newBuy = {
      assetQty: summary.totalSize,
      costBasis: summary.totalValue + (summary.totalFees || 0),
      avgPrice: summary.avgPrice,
      buyOrderId: orderId,
      filledAt: fillTime,
    };
    const candidateTpPrice = roundPrice(summary.avgPrice * (1 + calculateDynamicTpPercent() / 100), priceIncrement);

    // A gated body cannot resize its TP to cover a recovered buy.
    const eligibleBodies = (positionState.celestialBodies || []).filter(b =>
      (!b.createdAt || b.createdAt <= fillTime) && !orphanGate?.blocks(b.id)
    );
    const target = pickOrphanMergeTarget(eligibleBodies, newBuy, candidateTpPrice, deps);
    if (!target) {
      logger.warn(`⚠️ [${exchange}] Orphan buy ${orderId.slice(0, 8)} (${summary.totalSize.toFixed(8)} ${baseCurrency}): no eligible body to merge into, leaving unattributed`);
      continue;
    }

    const merged = celestialHierarchy.mergeIntoBody(target, newBuy, config.maxUsdcDeployed, orderId, logger);
    markReshaped(merged, Date.now());
    // Overwrite mergeIntoBody's Date.now() with the orphan's actual fill time.
    merged.lastMergedAt = fillTime;
    // The booking that never finished did not record this purchase either.
    recordFilledBuy(positionState, { usdc: newBuy.costBasis, at: fillTime });

    const annotation = { isBodyOwned: true, bodyId: merged.id, bodyTier: merged.tier };
    if (merged.tpOrderId) annotation.sellOrderId = merged.tpOrderId;
    fillLedger.annotateFillsByOrderId(orderId, annotation, { skipPersist: true });
    onMutate?.();

    // A still-tracked entry (or ladder rung) shrinks by what was just booked
    // from it, as the live fill path does — its remainder is the evidence startup uses to
    // prove a later tranche unbooked (issue #756).
    for (const list of ['pendingEntryOrders', 'pendingLadderOrders']) {
      if (!positionState[list]?.some(e => e.orderId === orderId)) continue;
      positionState[list] = positionState[list].map(e => (e.orderId !== orderId ? e : {
        ...e,
        assetQty: Math.max(0, (Number(e.assetQty) || 0) - newBuy.assetQty),
        sizeUsdc: Math.max(0, (Number(e.sizeUsdc) || 0) - newBuy.costBasis),
      }));
    }

    const tierCfg = celestialHierarchy.getTierConfig(merged.tier);
    logger.info(`🔧 [${exchange}] Recovered orphan buy ${orderId.slice(0, 8)} (${summary.totalSize} ${baseCurrency} @ ${fmtPrice(summary.avgPrice)}) → body ${merged.id.slice(-8)} ${tierCfg.emoji} ${merged.tier}`);
    recoveredCount++;
  }

  if (recoveredCount > 0) {
    celestialHierarchy.checkPromotions(positionState.celestialBodies, config.maxUsdcDeployed, logger);
    celestialHierarchy.syncPositionState(positionState, positionState.celestialBodies);
    logger.info(`🔧 [${exchange}] Recovered ${recoveredCount} orphan buy order(s) into bodies; reconcile loop will re-place affected TPs`);
  }
  return recoveredCount;
};

/**
 * Merge target for an orphan buy: the hierarchy's proximity match, else the
 * eligible body whose tpPrice is closest to where the orphan's TP would land.
 */
const pickOrphanMergeTarget = (eligibleBodies, newBuy, candidateTpPrice, { config, celestialHierarchy }) => {
  const target = celestialHierarchy.findMergeTarget(
    eligibleBodies, newBuy, {
      maxUsdcDeployed: config.maxUsdcDeployed,
      candidateTpPrice,
      maxBodies: config.maxCelestialBodies || 10,
      pendingOrderCount: 0,
      maxOpenOrders: config.maxOpenOrders,
      proximityScale: config.mergeProximityScale ?? 1.0
    }
  );
  if (target) return target;
  let closest = null;
  let bestDist = Infinity;
  for (const b of eligibleBodies) {
    if (!b.tpPrice || b.tpPrice <= 0) continue;
    const d = Math.abs(b.tpPrice - candidateTpPrice);
    if (d < bestDist) { bestDist = d; closest = b; }
  }
  return closest;
};

/**
 * Step 1: annotate buy fills for active celestial bodies (sourceOrderIds and
 * buyOrders). Also fixes fills that have isBodyOwned but are missing bodyId
 * (e.g. from the DCA merge converter).
 * @returns {number} buy fill rows annotated
 */
const annotateBodyBuyFills = (positionState, fillLedger, cycleFills, onMutate) => {
  const bodies = positionState.celestialBodies || [];
  if (bodies.length === 0) return 0;

  /** @type {Map<string, Object[]>} */
  const unannotatedByOrderId = new Map();
  for (const f of cycleFills) {
    if (!f.isSatellite && (!f.isBodyOwned || !f.bodyId)) {
      const list = unannotatedByOrderId.get(f.orderId);
      if (list) list.push(f);
      else unannotatedByOrderId.set(f.orderId, [f]);
    }
  }
  if (unannotatedByOrderId.size === 0) return 0;

  let annotatedCount = 0;
  for (const body of bodies) {
    const annotation = { isBodyOwned: true, bodyId: body.id, bodyTier: body.tier };
    if (body.tpOrderId) annotation.sellOrderId = body.tpOrderId;
    const orderIds = new Set([
      ...(body.sourceOrderIds || []),
      ...(body.buyOrders || []).map(b => b.orderId).filter(oid => oid !== 'core-migration'),
    ]);
    for (const orderId of orderIds) {
      const buyFills = unannotatedByOrderId.get(orderId);
      if (buyFills && buyFills.length > 0) {
        fillLedger.annotateFillsByOrderId(orderId, annotation, { skipPersist: true });
        onMutate?.();
        annotatedCount += buyFills.length;
        unannotatedByOrderId.delete(orderId);
      }
    }
  }
  return annotatedCount;
};

/**
 * Collapse execution rows into one record per orderId (size/quote/fee summed,
 * timestamp = last row) so a multi-row order is matched and annotated once.
 */
const groupFillsByOrder = (fills, baseCurrency) => {
  const byOrder = new Map();
  for (const f of fills) {
    const fee = quoteFeeOf(f, baseCurrency);
    const agg = byOrder.get(f.orderId);
    if (!agg) {
      byOrder.set(f.orderId, { orderId: f.orderId, size: f.size, quoteAmount: f.quoteAmount, fee, timestamp: f.timestamp, price: f.price, bodyTier: f.bodyTier, sellOrderId: f.sellOrderId, rows: 1 });
      continue;
    }
    agg.sellOrderId ||= f.sellOrderId;
    agg.bodyTier ||= f.bodyTier;
    agg.size += f.size;
    agg.quoteAmount += f.quoteAmount;
    agg.fee += fee;
    agg.timestamp = Math.max(agg.timestamp, f.timestamp);
    agg.rows++;
  }
  return [...byOrder.values()].map(o => (o.rows > 1 && o.size > 0 ? { ...o, price: o.quoteAmount / o.size } : o));
};

/**
 * Pre-filter and sort available unlinked buys by timestamp ascending.
 * Ties on timestamp are ordered by descending original index so walking
 * backward in matchBuyForSell visits the first-encountered buy first,
 * preserving the exact tie-breaking of a forward linear scan.
 */
const buildCandidateBuys = (buyFills, unavailable) => {
  /** @type {Array<{buy: typeof buyFills[number], index: number}>} */
  const indexed = [];
  for (let i = 0; i < buyFills.length; i++) {
    const buy = buyFills[i];
    if (!unavailable.has(buy.orderId) && !buy.sellOrderId && buy.size > 0 && Number.isFinite(buy.timestamp)) {
      indexed.push({ buy, index: i });
    }
  }
  indexed.sort((a, b) => (a.buy.timestamp - b.buy.timestamp) || (b.index - a.index));
  return indexed.map(entry => entry.buy);
};

/**
 * Buy matching an unstamped sell: similar size or exact planned TP size, earlier than the sell, not
 * unavailable (already paired this pass, consumed, or owned by a live body),
 * and closest in time (a body TP is placed right after its buy).
 * Expects `candidateBuys` pre-filtered and sorted by timestamp ascending
 * (with equal-timestamp ties ordered by descending original index).
 */
const matchBuyForSell = (sellFill, candidateBuys, unavailable, sizer) => {
  if (!(sellFill.size > 0) || candidateBuys.length === 0) return null;
  let lo = 0;
  let hi = candidateBuys.length - 1;
  let start = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (candidateBuys[mid].timestamp < sellFill.timestamp) {
      start = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  for (let i = start; i >= 0; i--) {
    const buy = candidateBuys[i];
    if (unavailable.has(buy.orderId)) continue;
    const sizeRatio = buy.size / sellFill.size;
    if (!(sizeRatio > 0.99 && sizeRatio < 1.01)) {
      // calculateTakeProfitSize always yields sellQty <= totalAsset, so a
      // buy smaller than the sell outside the 1% band can never match.
      if (buy.size < sellFill.size) continue;
      // For a larger designed holdback, require the engine's actual TP sizing
      // rule to reproduce the execution. A merely larger buy is insufficient.
      const tier = buy.bodyTier || sellFill.bodyTier;
      const scale = tier ? celestialHierarchy.getTierConfig(tier).holdbackScale : 1;
      const { sellQty } = sizer.calculateTakeProfitSize(buy.size, buy.price, sellFill.price, scale);
      if (Math.abs(sellQty - sellFill.size) > 1e-8) continue;
    }
    return buy;
  }
  return null;
};

/**
 * Step 2: re-derive PnL/holdback for unannotated or badly-annotated body sells
 * (sells missing isBodyOwned, or with negative PnL/holdback).
 * @param {Parameters<typeof repairHistoricalFillAnnotations>[0]} deps - Startup repair dependencies
 * @param {Object[]} cycleFills - Current-cycle ledger rows
 * @param {() => void} [onMutate] - Callback invoked whenever the ledger is mutated
 * @returns {number} annotation operations applied
 */
const annotateBodySells = ({ fillLedger, positionState, config, logger, baseCurrency, exchange, roundAsset, mergeSnapshotTpOrderIds }, cycleFills, onMutate) => {
  const liveBodies = positionState.celestialBodies || [];
  // Ownership is decided per ORDER, not per row: annotateFillsByOrderId writes
  // every row of an order, but a row ingested after an annotation carries none
  // of it. Foreign sells (`untrackedSell`, #750) and timestamp-folded rows
  // (`cycleAttribution: 'timeframe'`, #705) were deliberately left unattributed,
  // and an order with a valid annotation is already booked; re-booking either
  // would turn it into realized P&L or overwrite the correct per-order bodyPnl.
  // A live body's TP (or a merge snapshot's) is still owed its real booking:
  // rows recovered while the engine was down (a partial of a still-resting
  // TP) are booked by the fill path, which a guessed annotation here would
  // corrupt (issue #1398).
  // Gated orphan sells remain unbooked for orphan rectification or operator review.
  const skippedOrderIds = new Set([
    ...liveBodies.map(b => b.tpOrderId),
    ...(mergeSnapshotTpOrderIds || []),
    ...Object.keys(positionState.orphanGate?.orders || {}),
  ].filter(Boolean));
  // A buy a live body owns is still held; one with a consumption record was
  // already closed by the sell(s) it names. Neither may be paired again.
  const liveBodyIds = new Set(liveBodies.map(b => b.id));
  const unavailableBuyOrderIds = new Set(liveBodies.flatMap(b => [
    ...(b.sourceOrderIds || []),
    ...(b.buyOrders || []).map(e => e && e.orderId),
  ]).filter(Boolean));
  for (const f of cycleFills) {
    if (f.side !== 'buy') continue;
    if ((f.bodyId && liveBodyIds.has(f.bodyId)) || (f.consumedBy && typeof f.consumedBy === 'object')) {
      unavailableBuyOrderIds.add(f.orderId);
    }
  }
  const sellRowsByOrder = new Map();
  const ownedSellOrderIds = new Set();
  for (const f of cycleFills) {
    if (f.side !== 'sell') continue;
    if (!sellRowsByOrder.has(f.orderId)) sellRowsByOrder.set(f.orderId, []);
    sellRowsByOrder.get(f.orderId).push(f);
    if (f.isBodyOwned || f.isSatellite) ownedSellOrderIds.add(f.orderId);
    const isBooked = f.bodyBookedSize != null || f.bodyBooked;
    const hasPnl = (f.bodyPnl ?? f.satellitePnl) != null;
    if (f.untrackedSell || f.cycleAttribution === 'timeframe'
      || isBooked || hasPnl) skippedOrderIds.add(f.orderId);
  }
  // Chronological by aggregate (last-row) timestamp: grouping keeps each order at
  // its first row's position, so interleaved partial fills of two orders would
  // otherwise let the later-completing order claim the nearer buy first.
  const sellsToAnnotate = groupFillsByOrder([...sellRowsByOrder]
    .filter(([orderId]) => !skippedOrderIds.has(orderId))
    .flatMap(([, rows]) => rows), baseCurrency)
    .sort((a, b) => a.timestamp - b.timestamp);
  if (sellsToAnnotate.length === 0) return 0;
  const buyFills = groupFillsByOrder(cycleFills.filter(f => f.side === 'buy'), baseCurrency);
  const sizer = createPositionSizer(exchange, config);
  const buysBySellId = new Map();
  for (const buy of buyFills) {
    if (!buy.sellOrderId) continue;
    if (!buysBySellId.has(buy.sellOrderId)) buysBySellId.set(buy.sellOrderId, []);
    buysBySellId.get(buy.sellOrderId).push(buy);
  }
  /** @type {typeof buyFills|null} */
  let candidateBuys = null;
  const rejectedSellOrderIds = [];
  let annotatedCount = 0;

  for (const sellFill of sellsToAnnotate) {
    // Prefer the TP stamps written on its buys. Their combined size can
    // exceed the sell by any planned holdback. Never steal another TP's buys
    // or fall through to a guess when a linked order is still owned.
    let matchingBuys = buysBySellId.get(sellFill.orderId);
    if (matchingBuys) {
      if (matchingBuys.some(b => unavailableBuyOrderIds.has(b.orderId) || b.timestamp >= sellFill.timestamp)) continue;
    } else {
      if (!candidateBuys) candidateBuys = buildCandidateBuys(buyFills, unavailableBuyOrderIds);
      const buy = matchBuyForSell(sellFill, candidateBuys, unavailableBuyOrderIds, sizer);
      if (!buy) continue;
      matchingBuys = [buy];
    }
    const quantity = matchingBuys.reduce((sum, buy) => sum + buy.size, 0);
    if (!(quantity > 0)) continue;
    const quote = matchingBuys.reduce((sum, buy) => sum + buy.quoteAmount, 0);
    const fees = matchingBuys.reduce((sum, buy) => sum + buy.fee, 0);
    // The sale pays back the whole cost of the buys it closed; the quantity
    // beyond the sold size is booked below as zero-cost holdback.
    const costBasis = quote + fees;
    const proceeds = sellFill.quoteAmount - sellFill.fee;
    const pnl = proceeds - costBasis;
    const holdbackAsset = roundAsset(quantity - sellFill.size);

    // A loss can be reconstructed for a known body sell. A size match
    // alone cannot establish ownership of an unattributed losing sell (#1398).
    const knownBodySell = ownedSellOrderIds.has(sellFill.orderId) || buysBySellId.has(sellFill.orderId);
    if (Number.isFinite(pnl) && (pnl >= 0 || knownBodySell) && holdbackAsset >= 0) {
      fillLedger.annotateFillsByOrderId(sellFill.orderId, {
        isBodyOwned: true,
        bodyCostBasis: costBasis,
        bodyAvgPrice: quote / quantity,
        bodyBtcQty: quantity,
        bodyHoldbackAsset: holdbackAsset,
        bodyPnl: pnl,
        holdbackCostCharged: true,
      }, { skipPersist: true });
      onMutate?.();
      for (const buy of matchingBuys) {
        unavailableBuyOrderIds.add(buy.orderId);
        fillLedger.annotateFillsByOrderId(buy.orderId, { isBodyOwned: true, sellOrderId: sellFill.orderId }, { skipPersist: true });
        onMutate?.();
      }
      annotatedCount += 1 + matchingBuys.length;
      logger.info(`🔧 [${exchange}] Annotated body sell: ${sellFill.orderId.slice(0, 8)} PnL=$${pnl.toFixed(4)}, holdback=${holdbackAsset.toFixed(8)} ${baseCurrency}`);
    } else {
      // Leave rejected sells unannotated and their buys available.
      // Such a sell is re-examined every boot, so it is logged once in total.
      rejectedSellOrderIds.push(sellFill.orderId);
    }
  }
  if (rejectedSellOrderIds.length > 0) {
    logger.warn(`⚠️ [${exchange}] Left ${rejectedSellOrderIds.length} sell(s) unannotated — insufficient ownership evidence or invalid fill amounts: ${rejectedSellOrderIds.map(id => id.slice(0, 8)).join(', ')}`);
  }
  return annotatedCount;
};

/**
 * Step 3: fix fills with wrong cycle IDs (recovered-* cycles that belong in the
 * current one). Only fills within the current cycle's timeframe move.
 * @returns {number} fills moved
 */
const moveRecoveredCycleFills = ({ fillLedger, logger, exchange }, currentCycleId, onMutate) => {
  const currentCycleFills = fillLedger.getCurrentCycleFills();
  const cycleStartTs = currentCycleFills.length > 0
    ? Math.min(...currentCycleFills.map(f => f.timestamp))
    : Date.now();
  let movedCount = 0;
  for (const fill of fillLedger.getAllFills()) {
    if (fill.cycleId && fill.cycleId.includes('-recovered-')
      && fill.cycleId !== currentCycleId && fill.timestamp >= cycleStartTs) {
      const oldCycleId = fill.cycleId;
      fillLedger.updateFillCycleId(fill.tradeId, currentCycleId);
      onMutate?.();
      movedCount++;
      logger.info(`🔧 [${exchange}] Moved fill ${fill.tradeId.slice(0, 8)} from ${oldCycleId} to ${currentCycleId}`);
    }
  }
  return movedCount;
};

/**
 * @typedef {Pick<import('./regime-engine-context').FundContext, 'fillLedger' | 'positionState' | 'config' | 'logger' | 'baseCurrency' | 'exchange'> & {
 *   priceIncrement: number,
 *   celestialHierarchy: typeof import('./celestial-hierarchy'),
 *   calculateDynamicTpPercent: () => number,
 *   roundPrice: typeof import('./volatility-utils').roundPrice,
 *   roundAsset: typeof import('./volatility-utils').roundAsset,
 *   fmtPrice: typeof import('../shared-utils').fmtCurrency,
 *   orphanGate?: Pick<ReturnType<typeof import('../storage/orphan-gate').createOrphanGate>, 'blocks'>,
 *   mergeSnapshotTpOrderIds?: Iterable<string>,
 * }} FillAnnotationDeps
 */

/**
 * Repair historical fill annotations from ledger.
 * Performs four steps of self-healing for fills that predate annotation code:
 * 0. recoverOrphanBuys — merge orphan buys into historical bodies
 * 1. annotateBodyBuyFills — stamp buy fills of active celestial bodies
 * 2. annotateBodySells — match unannotated body sells to buys (TP linkage or legacy size matching)
 * 3. moveRecoveredCycleFills — rewrite -recovered- cycle IDs to current cycle
 * @param {FillAnnotationDeps} deps - Helper dependencies
 */
const repairHistoricalFillAnnotations = (deps) => {
  const { fillLedger, positionState, logger, exchange } = deps;
  // Retroactively annotate body fills that are missing isBodyOwned flag
  // This fixes historical fills that were processed before annotation code was deployed
  const currentCycleId = fillLedger.getCurrentCycleId();
  if (!currentCycleId) return;
  const cycleFills = fillLedger.getCurrentCycleFills();

  let orphanRecovered = 0;
  let annotatedCount = 0;
  let mutated = false;
  const markMutated = () => { mutated = true; };
  try {
    // Orphan recovery is counted separately in its own log line, not in the annotated total.
    orphanRecovered = recoverOrphanBuys(deps, cycleFills, markMutated);
    annotatedCount = annotateBodyBuyFills(positionState, fillLedger, cycleFills, markMutated)
      + annotateBodySells(deps, cycleFills, markMutated)
      + moveRecoveredCycleFills(deps, currentCycleId, markMutated);
  } finally {
    if (mutated || orphanRecovered > 0 || annotatedCount > 0) fillLedger.persist();
  }
  if (annotatedCount > 0) {
    logger.info(`🔧 [${exchange}] Annotated ${annotatedCount} satellite fills for correct tracking`);
  }
};

/** Ledger rows the engine synthesized in place of real exchange fills. */
const PSEUDO_FILL_TRADE_ID = /^(synthetic-|consolidated-sell-)/;

/**
 * Plan how live bodies must grow to cover recovered partial rows of their own
 * buy orders (issue #752). recalculateCycles places a null-cycle buy row
 * that shares its orderId with a body-owned order into that order's cycle
 * and copies its ownership (`cycleAttribution: 'order'`, #705) — but the
 * body's assetQty/costBasis were sized from the rows known when the fill was
 * handled, so its TP stays sized for less than the position actually held.
 *
 * Guards — this is the engine's OWN linked order, never an unlinked import
 * (R2 in docs/pnl-architecture.md):
 *   - only orders with at least one `'order'`-attributed buy row are
 *     considered ('link' / 'timeframe' rows never grow a body);
 *   - the order has no synthetic gap row (which recovered rows may duplicate);
 *   - every owned row of the order names ONE bodyId, and exactly one live
 *     body — that one — records the order in its `buyOrders`;
 *   - growth is the exact shortfall of the order's full ledger totals over
 *     the body's recorded share (computeBuyOrderShortfall), so repeated
 *     calls converge, and it may not exceed the attributed rows' own size —
 *     a larger gap is some other discrepancy and is left for manual review.
 * Pure: never mutates the ledger or a body.
 * @param {Object} params
 * @param {Object} params.fillLedger - Fill ledger instance
 * @param {Object[]} params.celestialBodies - Live bodies
 * @param {string} [params.baseCurrency] - Fund base asset; a fee charged in it is not quote dollars
 * @returns {{ plans: Array<{body: Object, buyOrderId: string, totals: {assetQty: number, costBasis: number, avgPrice: number}, shortfall: {assetQty: number, costBasis: number, avgPrice: number, filledAt?: number}}>, skipped: Array<{buyOrderId: string, reason: string}> }}
 */
const planBodyGrowthFromRecoveredBuyRows = ({ fillLedger, celestialBodies, baseCurrency }) => {
  const plans = [];
  const skipped = [];
  const bodies = celestialBodies || [];
  const candidateOrderIds = new Set();
  for (const f of fillLedger.getAllFills()) {
    if (f.side === 'buy' && f.cycleAttribution === 'order' && f.bodyId && f.orderId
      && !String(f.tradeId).startsWith('dca-convert')) {
      candidateOrderIds.add(f.orderId);
    }
  }
  for (const buyOrderId of candidateOrderIds) {
    const rows = fillLedger.getFillsForOrder(buyOrderId).filter(r => r.side === 'buy');
    // A pseudo row (`synthetic-<orderId>-<size>`, handleOrderFill's gap fill
    // when the exchange returned no fills) stands in for real executions that
    // sync-fills may since have re-imported under their real tradeIds — the
    // very rows attributed here. Summing both would grow the body by asset it
    // never bought, so leave such an order for manual review.
    if (rows.some(r => PSEUDO_FILL_TRADE_ID.test(String(r.tradeId)))) {
      skipped.push({ buyOrderId, reason: 'order has a synthetic gap row that recovered rows may duplicate' });
      continue;
    }
    const bodyIds = new Set(rows.map(r => r.bodyId).filter(Boolean));
    if (bodyIds.size !== 1) {
      skipped.push({ buyOrderId, reason: `rows name ${bodyIds.size} bodies` });
      continue;
    }
    const [bodyId] = bodyIds;
    const owners = bodies.filter(b => (b.buyOrders || []).some(bo => bo.orderId === buyOrderId));
    // No owner: the body already closed (its TP sold) — nothing live to grow.
    if (owners.length === 0) continue;
    if (owners.length !== 1 || owners[0].id !== bodyId) {
      skipped.push({ buyOrderId, reason: `order recorded by ${owners.length} live bodies, not only ${bodyId}` });
      continue;
    }
    const body = owners[0];
    const qty = rows.reduce((sum, r) => sum + (r.size || 0), 0);
    const quote = rows.reduce((sum, r) => sum + (r.quoteAmount || 0), 0);
    const totals = {
      assetQty: roundAsset(qty),
      costBasis: roundUSDC(rows.reduce((sum, r) => sum + (r.quoteAmount || 0) + quoteFeeOf(r, baseCurrency), 0)),
      avgPrice: qty > 0 ? quote / qty : 0,
      filledAt: Math.max(...rows.map(r => r.timestamp || 0)),
    };
    const { shortfall } = celestialHierarchy.computeBuyOrderShortfall(body, totals, buyOrderId);
    if (!shortfall) continue;
    const attributedQty = rows
      .filter(r => r.cycleAttribution === 'order')
      .reduce((sum, r) => sum + (r.size || 0), 0);
    if (shortfall.assetQty > attributedQty + 0.00000001) {
      skipped.push({ buyOrderId, reason: `shortfall ${shortfall.assetQty} exceeds recovered rows ${roundAsset(attributedQty)}` });
      continue;
    }
    plans.push({ body, buyOrderId, totals, shortfall });
  }
  return { plans, skipped };
};

module.exports = {
  restorePersistedCycleId,
  repairHistoricalFillAnnotations,
  planBodyGrowthFromRecoveredBuyRows,
};
