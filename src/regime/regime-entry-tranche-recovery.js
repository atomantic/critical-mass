// @ts-check

const { roundAsset, roundUSDC } = require('./volatility-utils');
const { fmtCurrency: fmtPrice, isFilledStatus } = require('../shared-utils');
const { fetchOrdersByIds, DEFAULT_BATCH_ORDER_LOOKUP_CONCURRENCY } = require('../adapters/base-adapter');
const { isBuyAlreadyCommitted, isUnsettledBuyRow, measureUnbookedOrderQty } = require('./regime-pure-helpers');
const { recordFilledBuy } = require('./minimum-buy-rules');
const celestialHierarchy = require('./celestial-hierarchy');
const { quoteFeeOf } = require('../../shared/cycle-pairing.mjs');

/**
 * @typedef {object} EntryTrancheRecoveryDeps
 * @property {import('./regime-engine-context').FundContext} ctx
 */

/**
 * Repair owned entry tranches at startup. Recovery runs before sealing legacy
 * consumption, so a proven open tranche is counted in its original cycle.
 * @param {EntryTrancheRecoveryDeps} deps
 */
const createEntryTrancheRecovery = ({
  ctx: {
    exchange, productId, baseCurrency, config, logger, positionState, fillLedger, getAdapter,
    lookupOrNull, saveLiveState,
  },
}) => {
  /**
   * Seal the legacy boolean closure into consumption records (issue #607),
   * crediting each order with what live body tranches still hold open.
   * @returns {number} buy orders sealed
   */
  const sealLegacyClosure = () => {
    const openQtyByOrder = new Map();
    // Orders a live body references through something it cannot measure — a
    // tranche with no positive assetQty (bodies from before buyOrders tracked
    // quantities) or a sourceOrderId with no tranche at all. Their open qty is
    // unknown, so they are left unsealed rather than marked fully closed.
    const unmeasured = new Set();
    const seen = new Set();
    for (const body of (positionState.celestialBodies || [])) {
      const measured = new Set();
      for (const entry of (body.buyOrders || [])) {
        if (!entry || !entry.orderId || entry.orderId === 'core-migration' || seen.has(entry)) continue;
        seen.add(entry);
        const size = Number(entry.assetQty) || 0;
        if (!(size > 0)) { unmeasured.add(entry.orderId); continue; }
        measured.add(entry.orderId);
        const prior = Number.isFinite(entry.consumedQty)
          ? /** @type {number} */ (entry.consumedQty)
          : size * Math.min(Math.max(fillLedger.getBuyOrderConsumption(entry.orderId)?.consumedCostFraction ?? 0, 0), 1);
        openQtyByOrder.set(entry.orderId, (openQtyByOrder.get(entry.orderId) || 0) + Math.max(0, size - prior));
      }
      for (const id of (body.sourceOrderIds || [])) {
        if (id && id !== 'core-migration' && !measured.has(id)) unmeasured.add(id);
      }
    }
    // A still-tracked entry or ladder rung no live body owns can hold rows
    // ingested without booking (the stopped-fund order tracker, or an older
    // release's startup ingest; issue #756). They are unsold — this boot books them
    // into a body (bookStartupOpenEntryPartial, or the orphan-buy recovery)
    // — so they are open, not part of what an earlier tranche's sale closed.
    const trackedOrderIds = [...(positionState.pendingEntryOrders || []), ...(positionState.pendingLadderOrders || [])]
      .map(e => e?.orderId).filter(Boolean);
    for (const orderId of new Set(trackedOrderIds)) {
      if (isBuyAlreadyCommitted(/** @type {import('./celestial-hierarchy').CelestialBody[]} */ (positionState.celestialBodies), orderId)) continue;
      const unbooked = fillLedger.getFillsForOrder(orderId)
        .filter(isUnsettledBuyRow)
        .reduce((sum, f) => sum + (Number(f.size) || 0), 0);
      if (unbooked > 0) openQtyByOrder.set(orderId, (openQtyByOrder.get(orderId) || 0) + unbooked);
    }
    return fillLedger.sealLegacyClosedBuys(openQtyByOrder, unmeasured);
  };

  /**
   * Book ledger quantity of a still-tracked entry order that no body
   * represents although a live body owns the order (issue #756).
   *
   * The pre-#671 startup path ingested an open entry's offline tranche
   * straight into the fill ledger. When a body already owned the order (the
   * live run booked an earlier tranche), annotation repair and every later TP
   * placement stamp that body onto ALL of the order's rows, so the tranche
   * looks booked, and handleOrderFill — seeing only duplicate rows of an
   * owned order — skips it. No per-row flag can tell it apart, so this
   * compares quantities, and books only what two independent measures agree
   * is missing:
   *   - bodies: the order's ledger size minus what live tranches hold and
   *     what #607 records say closed bodies consumed (measureUnbookedOrderQty).
   *     Blind to a pre-#607 sale of a tranche in a body that is gone.
   *   - the entry: every tranche the live path booked shrank the persisted
   *     entry (handleOrderFill's shrinkTracked); the pre-#671 startup ingest
   *     did not. So the exchange's placed size minus the entry's remaining
   *     size is what was ever booked, and the ledger's excess over it is not.
   *     Blind to a body committed without the entry shrinking — rejected
   *     below when it books less than live tranches hold.
   * Both are blind to a pre-#607 sale by a body that is gone AND held a
   * tranche the entry never shrank for, so an order with no #607 consumption
   * record is also skipped when any sale since it started filling is not a
   * live body's (issue #2777: the closed-trade records that used to prove
   * such a sale excluded the order are retired).
   * The missing quantity becomes a body of its own at the cost the ledger
   * shows beyond the tranches bodies hold, and the entry shrinks by it (both saved together, so a
   * restart finds nothing missing). A new body, not a merge: this runs before
   * offline TP fills are booked, and a body whose TP sold offline would
   * report the unsold tranche folded into it as holdback profit. Its TP is
   * placed with every other TP-less body at the end of startup.
   *
   * An order NO live body owns, whose every row a gone body stamped (issue
   * #772), has no live tranche to measure against, and nothing on the ledger
   * says how much of it the gone bodies held. It is only reported for manual
   * review; it used to be
   * booked when closed-trade records proved that figure (retired in #2777).
   *
   * Runs BEFORE sealLegacyClosure so the seal counts the tranche as open
   * rather than as closed by an earlier sale, and before anything that
   * books fills or places TPs. Orders it cannot prove are logged and left
   * as they are.
   * @returns {Promise<number>} orders whose missing tranche was booked
   */
  const recoverUnbookedOwnedEntryTranches = async () => {
    const EPS = 1e-8;
    const candidates = [];
    const seenOrders = new Set();
    // Ladder rungs are tracked and shrunk exactly like entries.
    const tracked = [
      ...(positionState.pendingEntryOrders || []).map(entry => ({ entry, list: 'pendingEntryOrders' })),
      ...(positionState.pendingLadderOrders || []).map(entry => ({ entry, list: 'pendingLadderOrders' })),
    ];
    for (const { entry, list } of tracked) {
      const orderId = entry?.orderId;
      if (!orderId || seenOrders.has(orderId)) continue;
      seenOrders.add(orderId);
      const ledger = fillLedger.getBuyOrderConsumption(orderId);
      if (!ledger || !(ledger.size > 0)) continue;
      const measure = measureUnbookedOrderQty(/** @type {import('./celestial-hierarchy').CelestialBody[]} */ (positionState.celestialBodies), orderId, ledger);
      if (!measure.owned) {
        // A body that owned the order and stamped every row of it may be gone
        // (its TP sold) while a tranche it never held is still in the ledger.
        // Nothing live bounds how much the gone bodies held, so this is only
        // reported for manual review (issues #772, #2777). Rows no body
        // stamped are booked this boot by bookStartupOpenEntryPartial / the
        // orphan-buy recovery instead.
        if (!fillLedger.getFillsForOrder(orderId).some(isUnsettledBuyRow)) {
          candidates.push({ entry, list, orderId, ledger, measure, reportOnly: true });
        }
        continue;
      }
      if (!(measure.shortfall > EPS)) continue;
      if (!measure.measurable) {
        logger.warn(`⚠️ [${exchange}] Entry ${orderId.slice(0, 8)}: ledger holds ${roundAsset(measure.shortfall)} ${baseCurrency} more than its bodies record, but a body references it without a tranche quantity — manual review required`, { orderId });
        continue;
      }
      candidates.push({ entry, list, orderId, ledger, measure });
    }
    if (candidates.length === 0) return 0;

    let openOrders;
    try {
      openOrders = await getAdapter().getOpenOrders(productId);
    } catch (err) {
      logger.warn(`⚠️ [${exchange}] Could not check ${candidates.length} entry order(s) for unbooked tranches: ${err.message} — retrying on next start`, { error: err.message });
      return 0;
    }

    // A body sale that predates #607 left no consumption record, so neither
    // measure sees a closed body's share of an order — and a body committed
    // without the entry shrinking (a post-commit throw, or the pre-#756
    // orphan recovery) inflates the entry's measure by that same share. Only
    // book an order no gone body's sale could have held part of: with no
    // consumption record, every sale since the order started filling must be
    // a live body's (stamped with a live body's id, or the resting TP of a
    // live body: an offline fill annotation repair has not stamped yet) or a
    // known foreign sale (untrackedSell). Any other sale, stamped or not,
    // could be a gone body's and blocks booking.
    const liveBodies = positionState.celestialBodies || [];
    const liveBodyIds = new Set(liveBodies.map(b => b.id));
    const liveTpOrderIds = new Set(liveBodies.map(b => b.tpOrderId).filter(Boolean));
    /** @type {number | null} */
    let latestNonLiveSellTs = null;
    const getLatestNonLiveSellTs = () => {
      if (latestNonLiveSellTs !== null) return latestNonLiveSellTs;
      let latest = -Infinity;
      for (const f of fillLedger.getAllFills()) {
        if (f.side === 'sell' && f.orderId
          && f.untrackedSell !== true
          && !(f.bodyId ? liveBodyIds.has(f.bodyId) : liveTpOrderIds.has(f.orderId))) {
          const ts = f.timestamp || 0;
          if (ts > latest) latest = ts;
        }
      }
      latestNonLiveSellTs = latest;
      return latestNonLiveSellTs;
    };
    const goneBodySaleMayHold = (buyFills, ledger) => {
      if (ledger.consumedBy) return false;
      let firstFillAt = Infinity;
      for (const f of buyFills) {
        const ts = f.timestamp || 0;
        if (ts < firstFillAt) firstFillAt = ts;
      }
      return getLatestNonLiveSellTs() >= firstFillAt;
    };

    /**
     * Book `qty` of the order into a body of its own and shrink the tracked
     * entry by it (saved by the caller together with the body).
     */
    const bookMissedTranche = ({ list, orderId, qty, unitCost, buyRows }) => {
      const costBasis = roundUSDC(unitCost * qty);
      // Date the tranche by the order's latest fill (the missed tranche is
      // not identifiable row by row), not by this startup.
      const lastFillAt = Math.max(...buyRows.map(f => f.timestamp || 0));
      const body = celestialHierarchy.createNewBody({ assetQty: qty, costBasis, avgPrice: costBasis / qty, filledAt: lastFillAt }, orderId);
      if (lastFillAt > 0) body.lastMergedAt = lastFillAt;
      positionState.celestialBodies = positionState.celestialBodies || [];
      positionState.celestialBodies.push(body);
      recordFilledBuy(positionState, { usdc: costBasis, at: lastFillAt || Date.now() });
      positionState[list] = positionState[list].map(e => (e.orderId !== orderId ? e : {
        ...e,
        assetQty: Math.max(0, (Number(e.assetQty) || 0) - qty),
        sizeUsdc: Math.max(0, (Number(e.sizeUsdc) || 0) - costBasis),
      }));
      return body;
    };

    /** @type {Map<string, import('../types').OpenOrder>} */
    const openOrdersById = new Map();
    for (const order of (openOrders || [])) {
      if (order?.orderId && !openOrdersById.has(order.orderId)) {
        openOrdersById.set(order.orderId, order);
      }
    }
    const missingOrderIds = candidates
      .map(c => c.orderId)
      .filter(id => !openOrdersById.has(id));
    /** @type {Map<string, import('../types').OrderDetails|null>} */
    const fetchedOrdersById = new Map();
    if (missingOrderIds.length > 0) {
      const outcomes = await fetchOrdersByIds(getAdapter(), missingOrderIds, {
        concurrency: DEFAULT_BATCH_ORDER_LOOKUP_CONCURRENCY,
        context: 'startup entry tranche recovery',
        onWarn: (msg, meta) => logger.warn(`⚠️ [${exchange}] ${msg}`, meta),
      });
      for (const [orderId, outcome] of outcomes) {
        fetchedOrdersById.set(
          orderId,
          await lookupOrNull(
            'getOrder',
            orderId,
            outcome.status === 'rejected'
              ? Promise.reject(outcome.reason)
              : Promise.resolve(outcome.value ?? null),
          ),
        );
      }
    }

    let recovered = 0;
    for (const { entry, list, orderId, ledger, measure, reportOnly } of candidates) {
      let placedQty = 0;
      const open = openOrdersById.get(orderId);
      if (open) {
        placedQty = Number(open.originalSize) || ((Number(open.filledSize) || 0) + (Number(open.size) || 0));
      } else {
        // A terminal order reports no placed size; a full fill's filled size is it.
        const status = fetchedOrdersById.get(orderId) ?? null;
        if (status && isFilledStatus(status)) placedQty = Number(status.filledSize) || 0;
      }
      if (!(placedQty > 0)) {
        if (!reportOnly) {
          logger.warn(`⚠️ [${exchange}] Entry ${orderId.slice(0, 8)}: ledger holds ${roundAsset(measure.shortfall)} ${baseCurrency} its bodies do not record, but the order's placed size is unknown — left for manual review`, { orderId });
        }
        continue;
      }
      const everBooked = placedQty - (Number(entry.assetQty) || 0);
      const orderBuyFills = fillLedger.getFillsForOrder(orderId).filter(f => f.side === 'buy');
      const buyRows = orderBuyFills.filter(f => f.size > 0);
      if (reportOnly) {
        // No live body owns the order and gone bodies stamped every row of it
        // (issue #772). Nothing proves how much those bodies held, so the gap
        // is reported for manual review and never booked (issue #2777).
        const gap = roundAsset(ledger.size - everBooked);
        if (!(gap > EPS)) continue;
        logger.warn(`⚠️ [${exchange}] Entry ${orderId.slice(0, 8)}: ledger holds ${gap} ${baseCurrency} more than its tracked remainder says was ever booked, and no live body owns the order — possibly a tranche a closed body never held; manual review required`, { orderId, placedQty, entryQty: entry.assetQty, ledgerQty: ledger.size });
        continue;
      }
      if (everBooked < measure.trancheQty - EPS) {
        logger.warn(`⚠️ [${exchange}] Entry ${orderId.slice(0, 8)}: its tracked remainder says ${roundAsset(Math.max(0, everBooked))} ${baseCurrency} was booked, less than its bodies hold (${roundAsset(measure.trancheQty)}) — cannot prove the ${roundAsset(measure.shortfall)} ${baseCurrency} gap unbooked, left for manual review`, { orderId, placedQty, entryQty: entry.assetQty, trancheQty: measure.trancheQty });
        continue;
      }
      const qty = roundAsset(Math.min(measure.shortfall, ledger.size - everBooked));
      if (!(qty > EPS)) {
        // Bodies miss part of the ledger but the entry says it was all booked:
        // most likely a pre-#607 sale by a body that is gone.
        logger.info(`ℹ️ [${exchange}] Entry ${orderId.slice(0, 8)}: bodies hold ${roundAsset(measure.shortfall)} ${baseCurrency} less than its ledger, but its tracked remainder shows nothing unbooked — nothing booked (review manually if it persists)`, { orderId, placedQty, entryQty: entry.assetQty, ledgerQty: ledger.size });
        continue;
      }
      if (goneBodySaleMayHold(orderBuyFills, ledger)) {
        logger.warn(`⚠️ [${exchange}] Entry ${orderId.slice(0, 8)}: bodies hold ${roundAsset(measure.shortfall)} ${baseCurrency} less than its ledger, but a closed body may have sold part of it before consumption records existed — cannot prove the gap unbooked, manual review required`, { orderId, placedQty, entryQty: entry.assetQty, ledgerQty: ledger.size });
        continue;
      }

      // The missed tranche's cost is what the order cost beyond the tranches
      // bodies hold, when that residual is exactly the missed tranche (no
      // gone body's share mixed in) and its tranche records are sane (a
      // fill-price spread bounds the residual). Otherwise the order's average
      // stands in.
      const rowUnitCosts = buyRows.map(f => ((f.quoteAmount || 0) + quoteFeeOf(f, baseCurrency)) / f.size);
      const residualQty = ledger.size - measure.trancheQty;
      const residualUnit = Math.abs(residualQty - qty) <= EPS ? (ledger.cost - measure.trancheCost) / residualQty : NaN;
      const unitCost = residualUnit >= Math.min(...rowUnitCosts) * (1 - 1e-6) && residualUnit <= Math.max(...rowUnitCosts) * (1 + 1e-6)
        ? residualUnit
        : ledger.cost / ledger.size;
      const body = bookMissedTranche({ list, orderId, qty, unitCost, buyRows });
      recovered++;
      logger.warn(`🔧 [${exchange}] Entry ${orderId.slice(0, 8)}: booked ${qty} ${baseCurrency} the ledger held but no body recorded (pre-#671 startup ingest) → body ${body.id.slice(-8)} @ ${fmtPrice(body.avgPrice)}`, {
        orderId, bodyId: body.id, qty, costBasis: body.costBasis, placedQty, trancheQty: measure.trancheQty, ledgerQty: ledger.size,
      });
    }
    if (recovered > 0) {
      const bodies = /** @type {import('./celestial-hierarchy').CelestialBody[]} */ (positionState.celestialBodies);
      celestialHierarchy.checkPromotions(bodies, config.maxUsdcDeployed, logger);
      celestialHierarchy.syncPositionState(positionState, bodies);
      saveLiveState();
    }
    return recovered;
  };

  return { recoverUnbookedOwnedEntryTranches, sealLegacyClosure };
};

module.exports = { createEntryTrancheRecovery };
