// @ts-check
'use strict';

/**
 * The detect-only ledger drift sweep and the position-coverage check it runs
 * afterwards. Extracted verbatim from regime-engine (issue #3015); the engine
 * keeps the sweep's cadence (`scheduleFillDriftSweep`, its interval, in-flight
 * guard and abort controller) and calls `sweepLedgerDrift(signal)` from it.
 *
 * This module owns the two published verdicts, `fillDrift` and
 * `positionCoverage` (both null until the first sweep completes), which the
 * engine reads through `getFillDrift` / `getPositionCoverage` for getState()
 * and its `_test` hooks.
 *
 * Nothing here repairs or books anything: it only reads the exchange and the
 * fill ledger and reports what the position model does not cover.
 *
 * `getAdapter` and `productDetails` are read through the context on demand
 * because the engine reassigns those bindings (start, tests swapping deps).
 */

const { getUnaccountedFills, ledgerCoversExchangeSize } = require('../ledger/sync-fills');
const { isDcaConversionFill } = require('../dca-legacy/dca-converter');
const { createFillDriftClassifier } = require('../ledger/fill-drift-classifier');
const { getBaseCurrency, getConfiguredFunds } = require('../config/config-utils');
const { roundAsset, roundUSDC } = require('./volatility-utils');
const { tradeEvents } = require('../trade-events');

// 5-minute overlap on incremental sweeps to absorb exchange indexing lag,
// clock skew, and Gemini's 1-second /v1/mytrades timestamp truncation.
const DRIFT_SWEEP_OVERLAP_MS = 5 * 60 * 1000;
// Periodic full-history backstop from engineStartTime.
const DRIFT_FULL_SWEEP_BACKSTOP_MS = 24 * 60 * 60 * 1000;

/**
 * Rebuild an unaccounted-order summary from a filtered/merged fill list while
 * preserving its total exchange size as a non-enumerable property.
 * @param {string} orderId
 * @param {string} side
 * @param {Array<any>} fills
 * @param {number} [exchangeSize]
 */
const buildOrderSummary = (orderId, side, fills, exchangeSize) => {
  const totalBtc = fills.reduce((s, f) => s + f.size, 0);
  const totalUsdc = fills.reduce((s, f) => s + f.quoteAmount, 0);
  const firstTs = fills[0]?.timestamp;
  const order = {
    orderId,
    side,
    totalBtc: roundAsset(totalBtc),
    totalUsdc: roundUSDC(totalUsdc),
    avgPrice: totalBtc > 0 ? totalUsdc / totalBtc : 0,
    fillCount: fills.length,
    time: Number.isFinite(firstTs) ? new Date(firstTs).toISOString() : new Date(0).toISOString(),
    fills,
  };
  const effectiveExchangeSize = Number.isFinite(exchangeSize) && /** @type {number} */ (exchangeSize) > 0
    ? Math.max(/** @type {number} */ (exchangeSize), totalBtc)
    : totalBtc;
  Object.defineProperty(order, 'exchangeSize', { value: effectiveExchangeSize });
  return order;
};

/**
 * Earliest fill timestamp (ms) for an unaccounted order, or null if unavailable.
 * @param {any} order
 * @returns {number|null}
 */
const earliestOrderTimestampMs = (order) => {
  let minTs = Infinity;
  for (const fill of order?.fills || []) {
    if (Number.isFinite(fill?.timestamp) && fill.timestamp < minTs) {
      minTs = fill.timestamp;
    }
  }
  if (Number.isFinite(minTs)) return minTs;
  const parsed = Date.parse(order?.time);
  return Number.isFinite(parsed) ? parsed : null;
};

/** @typedef {import('./regime-engine-context').FundContext} FundContext */

/**
 * @typedef {object} DriftMonitorDeps
 * @property {FundContext} ctx
 * @property {() => any} getManualTradeStore - Manual Trades store, read on each sweep (dismissed orders are not drift)
 */

/**
 * @param {DriftMonitorDeps} deps
 */
const createDriftMonitor = ({ ctx, getManualTradeStore }) => {
  const { exchange, pair, productId, baseCurrency, config, logger, positionState, fillLedger } = ctx;

  // Most recent drift verdict, surfaced on getState() so the UI/operator sees a
  // leak without reading logs. null until the first sweep completes.
  /** @type {import('../types').FillDrift|null} */
  let fillDrift = null;
  // Most recent "does the model cover what we actually hold" verdict, surfaced
  // on getState() alongside fillDrift. null until the first sweep completes.
  /** @type {any} */
  let positionCoverage = null;
  // Tracks whether this monitor instance has completed at least one sweep since
  // construction/restart, so the first sweep after a restart rewinds if
  // persisted `oldestUnresolvedOwnMs` is set.
  let hasCompletedSweep = false;
  // In-memory cache of unresolved unaccounted orders across incremental sweeps,
  // keyed by orderId with continuous per-order exchange fill coverage over
  // [observedSinceMs, observedThroughMs], re-filtered locally against
  // fillLedger and manualTradeStore.
  /** @type {Map<string, { order: any, observedSinceMs: number, observedThroughMs: number, knownExchangeFills: Map<string, number> }>} */
  let cachedUnresolvedOrders = new Map();

  /**
   * Ledger-only position coverage (issue #607). `net` is Σ buys − Σ sells over
   * the fill ledger; `heldOpen` is the quantity the per-buy consumption model
   * still holds open. Two readings:
   *   unmodelled    = net − inBodies − reserves — the exchange-balance
   *                   identity with the ledger standing in for the balance
   *   untrackedOpen = heldOpen − inBodies — open buy inventory no body tracks
   *                   (exact for sells booked with consumption records;
   *                   pre-#607 history still closes on sellOrderId)
   * plus `untrackedSold`: Σ size of foreign (`untrackedSell`) sells (issue
   * #750). They are already inside `net`, so they push `unmodelled` negative
   * by their size; the field says how much of that gap they explain, since
   * the engine does not guess whether they drew down reserves or position.
   * @param {number} inBodies - Σ body.assetQty
   * @returns {{net: number, heldOpen: number, inBodies: number, reserves: number, unmodelled: number, untrackedOpen: number, untrackedSold: number}}
   */
  const computeLedgerCoverage = (inBodies) => {
    const derived = fillLedger.getDerivedRealizedPnL();
    const net = derived.ledgerNetAsset || 0;
    const heldOpen = derived.heldOpenAssetQty || 0;
    const reserves = derived.realizedAssetPnL || 0;
    return {
      net: roundAsset(net),
      heldOpen: roundAsset(heldOpen),
      inBodies: roundAsset(inBodies),
      reserves: roundAsset(reserves),
      unmodelled: roundAsset(net - inBodies - reserves),
      untrackedOpen: roundAsset(heldOpen - inBodies),
      untrackedSold: roundAsset(derived.untrackedSellQty || 0),
    };
  };

  /**
   * Assert the position model covers every unit of base currency the account
   * actually holds: `balance == Σ body.assetQty + realizedAssetPnL (reserves)`.
   * Anything left over is asset the engine bought and never sold but no longer
   * tracks — it will never get a take-profit and shows up nowhere in the UI.
   * The ledger-only reading of the same identity (computeLedgerCoverage) is
   * always surfaced as `positionCoverage.ledger`, and warned on when the
   * exchange balance cannot be used.
   * Detect-only, like the rest of this sweep.
   * @returns {Promise<void>}
   */
  const checkPositionCoverage = async () => {
    const inBodies = (positionState.celestialBodies || []).reduce((sum, b) => sum + (b.assetQty || 0), 0);
    // A resting TP holds asset the body still owns, so tiny rounding is normal;
    // anything the exchange min-size could trade is not.
    const tolerance = Number(ctx.productDetails?.baseMinSize) || 0;

    // The same identity from the fill ledger alone (issue #607): the ledger's
    // net position stands in for the exchange balance, and the per-buy
    // consumption model says which of it is still open. Needs no exchange
    // call, so it also covers funds the balance check below cannot.
    const ledger = computeLedgerCoverage(inBodies);
    // Flagged foreign (`untrackedSell`) sells pull `unmodelled` negative by up
    // to their size; whether the operator has since absorbed them into bodies
    // or reserves is unknown, so a negative gap no larger than their total is
    // explained and does not warn. Anything beyond that, or positive, does.
    const hasLedgerGap = ledger.unmodelled > tolerance || ledger.unmodelled < -(ledger.untrackedSold + tolerance);
    const ledgerCoverage = { ledger, tolerance, hasLedgerGap };
    const reportLedgerGap = () => {
      if (!hasLedgerGap) return;
      logger.warn(
        `⚖️ [${exchange}] Ledger coverage gap: ledger nets ${ledger.net} ${baseCurrency}, model accounts for ${roundAsset(ledger.inBodies + ledger.reserves)} `
        + `(${ledger.inBodies} in bodies + ${ledger.reserves} reserves) — ${ledger.unmodelled} ${baseCurrency} untracked; ledger holds ${ledger.heldOpen} ${baseCurrency} of buys open`
        + (ledger.untrackedSold > 0 ? `; ${ledger.untrackedSold} ${baseCurrency} left via untracked (foreign) sells` : ''),
        { pair: productId, ...ledger }
      );
    };

    // getAccountBalance is ACCOUNT-wide, not fund-scoped. When the operator
    // declared that the account trades or holds this asset outside the fund,
    // or two funds on one exchange share a base currency (the sibling's
    // holdings read as this fund's gap), the invariant is unsound and the check
    // is skipped rather than allowed to cry wolf every sweep.
    const sharingBase = getConfiguredFunds()
      .filter(f => f.exchange === exchange && getBaseCurrency(f.pair) === baseCurrency);
    const skipped = config.outsideAccountActivity ? 'outside account activity'
      : sharingBase.length > 1 ? `${sharingBase.length} funds on ${exchange} share ${baseCurrency}`
        : null;
    if (skipped) {
      positionCoverage = { checkedAt: Date.now(), skipped, ...ledgerCoverage };
      reportLedgerGap();
      return;
    }
    const balance = await ctx.getAdapter().getAccountBalance(baseCurrency);
    const onExchange = Number(balance?.total);
    if (!Number.isFinite(onExchange)) {
      positionCoverage = { checkedAt: Date.now(), skipped: 'account balance unavailable', ...ledgerCoverage };
      reportLedgerGap();
      return;
    }

    const reserves = positionState.realizedAssetPnL || 0;
    const unmodelled = roundAsset(onExchange - inBodies - reserves);
    positionCoverage = {
      checkedAt: Date.now(),
      onExchange: roundAsset(onExchange),
      inBodies: roundAsset(inBodies),
      reserves: roundAsset(reserves),
      unmodelled,
      ...ledgerCoverage,
    };

    if (Math.abs(unmodelled) <= tolerance) return;

    // Account-wide balance includes holdings the engine never managed, so this
    // is informational; the ledger-only gap above is the actionable warning.
    logger.info(
      `⚖️ [${exchange}] Position coverage gap: exchange holds ${roundAsset(onExchange)} ${baseCurrency}, model accounts for ${roundAsset(inBodies + reserves)} `
      + `(${roundAsset(inBodies)} in ${(positionState.celestialBodies || []).length} bodies + ${roundAsset(reserves)} reserves) — ${unmodelled} ${baseCurrency} untracked`
      + (ledger.untrackedSold > 0 ? `; ${ledger.untrackedSold} ${baseCurrency} left via untracked (foreign) sells` : ''),
      { pair: productId, ...positionCoverage, bodies: (positionState.celestialBodies || []).length }
    );
  };

  /**
   * Whether the ledger or fund state already holds this order: ledger rows,
   * a body's buy order or TP, or a pending entry/ladder order.
   * @param {string} orderId
   * @returns {boolean}
   */
  const fundKnowsOrder = (orderId) =>
    fillLedger.getFillsForOrder(orderId).length > 0
    || (positionState.celestialBodies || []).some(b => b.tpOrderId === orderId || (b.buyOrders || []).some(o => o.orderId === orderId))
    || [...(positionState.pendingEntryOrders || []), ...(positionState.pendingLadderOrders || [])].some(o => o.orderId === orderId);

  // Verdicts live as long as the engine: an order's client order id never changes.
  const fillDriftClassifier = createFillDriftClassifier({
    exchange, pair, logger,
    getOrder: (orderId) => ctx.getAdapter().getOrder(orderId),
    get getOrders() {
      const adapter = ctx.getAdapter();
      return typeof adapter?.getOrders === 'function'
        ? (orderIds) => adapter.getOrders(orderIds)
        : undefined;
    },
    isKnownToFund: fundKnowsOrder,
  });

  /**
   * Net asset / USD of a set of unaccounted orders (a buy adds, a sell subtracts).
   * @param {Array<{side: string, totalBtc: number, totalUsdc: number}>} orders
   */
  const netDrift = (orders) => ({
    netAsset: roundAsset(orders.reduce((sum, o) => sum + (o.side === 'buy' ? o.totalBtc : -o.totalBtc), 0)),
    // Netted like `netAsset` — a gross sum would report a matched missing
    // buy+sell as ~0 net asset but double the dollars.
    usd: roundUSDC(orders.reduce((sum, o) => sum + (o.side === 'buy' ? o.totalUsdc : -o.totalUsdc), 0)),
  });

  /**
   * Notify once when the fund's own fills first go missing and once when they
   * are all back. The flag lives on positionState so a restart does not repeat
   * the alert. An unclassified order may still be the fund's, so it holds off
   * the all-clear.
   */
  const alertOnDriftChange = () => {
    const drifting = fillDrift.own.orders > 0;
    if (drifting === Boolean(positionState.ledgerDriftAlerted)) return;
    if (!drifting && fillDrift.unknownOrders > 0) return;
    positionState.ledgerDriftAlerted = drifting;
    tradeEvents.emitTradeEvent('ledger_drift', exchange,
      drifting
        ? `Ledger drift: ${fillDrift.own.fills} fill(s) across ${fillDrift.own.orders} of this fund's order(s) are missing from the ledger (net ${fillDrift.own.netAsset} ${baseCurrency}). Import them from Manual Trades.`
        : 'Ledger drift cleared: no missing fills for this fund.',
      { pair: productId, ownOrders: fillDrift.own.orders, netAsset: fillDrift.own.netAsset });
  };

  /**
   * Build the initial per-order exchange fill map for a newly observed order.
   * Prefers the complete per-order map from `getUnaccountedFills` (which
   * includes accounted exchange fills in the window) and falls back to the
   * order's unaccounted fills if unavailable.
   * @param {any} order
   * @param {Map<string, Map<string, number>>|undefined} freshExchangeFillsByOrder
   * @returns {Map<string, number>}
   */
  const initialExchangeFillsForOrder = (order, freshExchangeFillsByOrder) => {
    /** @type {Map<string, number>} */
    const map = new Map();
    const fromWindow = freshExchangeFillsByOrder?.get(order.orderId);
    if (fromWindow) {
      for (const [tid, size] of fromWindow) {
        if (Number.isFinite(size)) map.set(tid, size);
      }
    }
    for (const f of order.fills || []) {
      if (f?.tradeId && Number.isFinite(f.size) && !map.has(f.tradeId)) {
        map.set(f.tradeId, f.size);
      }
    }
    return map;
  };

  /**
   * Merge cached older unaccounted orders (outside `[scanStartMs, scanObservedThroughMs]`)
   * with the freshly scanned window orders, re-filtering cached orders locally
   * against `fillLedger` and `manualTradeStore` so resolved orders clear
   * without a full exchange rescan while preserving older unresolved fills
   * until complete per-order coverage over the observed interval proves
   * reconciliation.
   * @param {any[]} freshOrders
   * @param {Map<string, Map<string, number>>|undefined} freshExchangeFillsByOrder
   * @param {number} scanStartMs
   * @param {number} scanObservedThroughMs
   * @param {number} engineStartMs
   * @param {boolean} isFullSweep
   * @param {any} manualTradeStore
   * @returns {{ orders: any[], nextCache: Map<string, { order: any, observedSinceMs: number, observedThroughMs: number, knownExchangeFills: Map<string, number> }> }}
   */
  const mergeUnaccountedOrders = (
    freshOrders,
    freshExchangeFillsByOrder,
    scanStartMs,
    scanObservedThroughMs,
    engineStartMs,
    isFullSweep,
    manualTradeStore
  ) => {
    /** @type {Map<string, { order: any, observedSinceMs: number, observedThroughMs: number, knownExchangeFills: Map<string, number> }>} */
    const nextCache = new Map();

    if (isFullSweep || cachedUnresolvedOrders.size === 0) {
      for (const order of freshOrders) {
        nextCache.set(order.orderId, {
          order,
          observedSinceMs: scanStartMs,
          observedThroughMs: scanObservedThroughMs,
          knownExchangeFills: initialExchangeFillsForOrder(order, freshExchangeFillsByOrder),
        });
      }
      return { orders: freshOrders, nextCache };
    }

    /** @type {Map<string, any>} */
    const freshByOrderId = new Map(freshOrders.map(o => [o.orderId, o]));

    const convertedOrderIds = new Set();
    /** @type {Map<string, Array<any>>} */
    const ledgerFillsByOrder = new Map();
    for (const fill of fillLedger.getAllFills()) {
      if (isDcaConversionFill(fill)) convertedOrderIds.add(fill.orderId);
      if (fill?.orderId && Number.isFinite(fill.size) && cachedUnresolvedOrders.has(fill.orderId)) {
        let list = ledgerFillsByOrder.get(fill.orderId);
        if (!list) {
          list = [];
          ledgerFillsByOrder.set(fill.orderId, list);
        }
        list.push(fill);
      }
    }

    const isExternalOrder = (/** @type {string} */ orderId) => !!(
      manualTradeStore
      && typeof manualTradeStore.isExternalOrder === 'function'
      && manualTradeStore.isExternalOrder(orderId)
    );

    /** @type {any[]} */
    const merged = [];
    /** @type {Set<string>} */
    const handledOrderIds = new Set();

    for (const [orderId, entry] of cachedUnresolvedOrders) {
      if (convertedOrderIds.has(orderId)) {
        handledOrderIds.add(orderId);
        continue;
      }
      if (manualTradeStore && manualTradeStore.isFillDismissed(orderId)) {
        handledOrderIds.add(orderId);
        continue;
      }
      if (isExternalOrder(orderId)) {
        handledOrderIds.add(orderId);
        continue;
      }

      const cachedOrder = entry.order;
      const freshOrder = freshByOrderId.get(orderId);

      // Accumulate all exchange fills observed for this order across
      // [observedSinceMs, now] (both accounted and unaccounted), deduplicated
      // by tradeId so overlap-window fills are never double-counted.
      /** @type {Map<string, number>} */
      const combinedExchangeFills = new Map(entry.knownExchangeFills);
      const freshExFills = freshExchangeFillsByOrder?.get(orderId);
      if (freshExFills) {
        for (const [tid, size] of freshExFills) {
          if (Number.isFinite(size)) combinedExchangeFills.set(tid, size);
        }
      }
      if (freshOrder) {
        for (const f of freshOrder.fills || []) {
          if (f?.tradeId && Number.isFinite(f.size) && !combinedExchangeFills.has(f.tradeId)) {
            combinedExchangeFills.set(f.tradeId, f.size);
          }
        }
      }

      const observedSinceMs = Math.min(entry.observedSinceMs, scanStartMs);
      const observedThroughMs = Math.max(entry.observedThroughMs, scanObservedThroughMs);
      let totalKnownExchangeSize = 0;
      for (const size of combinedExchangeFills.values()) totalKnownExchangeSize += size;

      // Only sum ledger fills within [observedSinceMs, observedThroughMs]
      // (matching the exact interval over which `combinedExchangeFills` has
      // complete exchange coverage) plus direct tradeId matches. Ledger rows
      // booked after `observedThroughMs` (e.g. a concurrent fill executing
      // after a fixed snapshot cutoff `coveredThrough`) cannot cover older
      // unobserved exchange gaps. Undated fills are only counted when we have
      // full coverage from `engineStartMs`.
      let ledgerSize = 0;
      for (const fill of ledgerFillsByOrder.get(orderId) || []) {
        const inCoverageWindow = combinedExchangeFills.has(fill.tradeId)
          || (Number.isFinite(fill.timestamp) && fill.timestamp >= observedSinceMs && fill.timestamp <= observedThroughMs)
          || (!Number.isFinite(fill.timestamp) && observedSinceMs <= engineStartMs);
        if (inCoverageWindow) {
          ledgerSize += fill.size;
        }
      }

      if (ledgerCoversExchangeSize(ledgerSize, totalKnownExchangeSize)) {
        handledOrderIds.add(orderId);
        continue;
      }

      // Fills within [scanStartMs, scanObservedThroughMs] are covered by the
      // fresh window scan; retain cached fills outside that range that are
      // still missing from the ledger.
      const preservedFills = (cachedOrder.fills || []).filter(
        (/** @type {any} */ f) => Number.isFinite(f?.timestamp)
          && (f.timestamp < scanStartMs || f.timestamp > scanObservedThroughMs)
          && !fillLedger.hasProcessedTrade(f.tradeId)
      );

      if (freshOrder) {
        handledOrderIds.add(orderId);
        let summary;
        if (preservedFills.length === 0) {
          summary = freshOrder;
        } else {
          /** @type {Map<string, any>} */
          const byTradeId = new Map();
          for (const f of preservedFills) byTradeId.set(f.tradeId, f);
          for (const f of freshOrder.fills || []) byTradeId.set(f.tradeId, f);
          const combinedFills = [...byTradeId.values()];
          summary = buildOrderSummary(
            orderId,
            freshOrder.side || cachedOrder.side,
            combinedFills,
            totalKnownExchangeSize
          );
        }
        merged.push(summary);
        nextCache.set(orderId, {
          order: summary,
          observedSinceMs,
          observedThroughMs,
          knownExchangeFills: combinedExchangeFills,
        });
      } else if (preservedFills.length > 0) {
        const summary = buildOrderSummary(orderId, cachedOrder.side, preservedFills, totalKnownExchangeSize);
        merged.push(summary);
        nextCache.set(orderId, {
          order: summary,
          observedSinceMs,
          observedThroughMs,
          knownExchangeFills: combinedExchangeFills,
        });
      }
    }

    for (const freshOrder of freshOrders) {
      if (!handledOrderIds.has(freshOrder.orderId)) {
        merged.push(freshOrder);
        nextCache.set(freshOrder.orderId, {
          order: freshOrder,
          observedSinceMs: scanStartMs,
          observedThroughMs: scanObservedThroughMs,
          knownExchangeFills: initialExchangeFillsForOrder(freshOrder, freshExchangeFillsByOrder),
        });
      }
    }

    merged.sort((a, b) => (b.time < a.time ? -1 : b.time > a.time ? 1 : 0));
    return { orders: merged, nextCache };
  };

  /**
   * Detect-only sweep: ask the exchange for fills since the persisted
   * incremental watermark (with a 5-minute safety overlap) or from
   * `engineStartTime` on the daily 24-hour full backstop, and report the ones
   * the local ledger never recorded. Runs on its own timer
   * (`fillDriftSweepMs`), never under the reconcile lock.
   *
   * This exists because nothing else notices. Gemini has no order-events WS, so
   * a fill is only ever recorded if the order was still in the executor's
   * in-memory pendingOrders map when the poll ran; lose that entry and the fill
   * is gone silently and permanently. Detection is deliberately NOT repair —
   * auto-ingesting historical fills into a live engine would re-open cycle and
   * cost-basis accounting mid-flight. Repair stays an operator action, one order
   * at a time: the dashboard banner links to Manual Trades, whose "Import buy"
   * (importBuy in manual-trade-import.js) re-reads that order's fills from the
   * exchange and books them into a body at their real cost.
   *
   * Each unaccounted order is classified own / foreign / unknown (see
   * fill-drift-classifier.js): the fund's own missed fills are published under
   * `fillDrift.own` and logged at warn; foreign activity stays at info, and is
   * not logged at all when the fund sets `outsideAccountActivity`.
   * Dismissed Manual Trades orders, orders recorded as outside this fund, and
   * orders whose ledger size already covers the exchange size are excluded.
   * Still read-only.
   *
   * It also checks the second, independent way asset can go missing: the ledger
   * can be complete while the POSITION MODEL still fails to represent what the
   * account holds. Before issue #607, `heldOpenAssetQty` decided a buy was
   * closed on a boolean — `sellOrderId` set and that sell has fills — with no
   * quantity check, and `sellOrderId` is re-stamped across merges and TP
   * replacements. So a buy order only partly sold counted as fully closed and
   * its unsold remainder disappeared from the model: bought, never sold, in no
   * body, no TP, invisible. gemini/ETHUSD was carrying 1.14 ETH in that state.
   * Sells now record per-buy consumption, but pre-#607 history still closes on
   * the boolean, so this asserts `balance == Σ body.assetQty + reserves`.
   *
   * The verdict and watermark are updated only from a COMPLETE history read:
   * getUnaccountedFills resolves after the adapter has walked the whole
   * requested range (resumably, in bounded steps — issue #966) and reports
   * failure otherwise, so a partial or aborted traversal never updates
   * `fillDrift` or advances `watermarkMs`.
   * @param {AbortSignal} [signal] - Cancels the history read when the engine stops
   * @returns {Promise<void>}
   */
  const sweepLedgerDrift = async (signal) => {
    const sweepStartedAt = Date.now();
    const rawEngineStart = positionState.engineStartTime == null ? 0 : Number(positionState.engineStartTime);
    const engineStartMs = Number.isFinite(rawEngineStart)
      ? rawEngineStart
      : new Date(/** @type {any} */ (positionState.engineStartTime)).getTime();
    const engineStartDate = new Date(engineStartMs).toISOString();

    const savedSweep = positionState.fillDriftSweep && typeof positionState.fillDriftSweep === 'object'
      ? positionState.fillDriftSweep
      : null;
    const savedEngineStartMs = Number.isFinite(savedSweep?.engineStartMs)
      ? /** @type {number} */ (savedSweep?.engineStartMs)
      : null;
    const watermarkMs = Number.isFinite(savedSweep?.watermarkMs) ? /** @type {number} */ (savedSweep?.watermarkMs) : null;
    const lastFullSweepAt = Number.isFinite(savedSweep?.lastFullSweepAt) ? /** @type {number} */ (savedSweep?.lastFullSweepAt) : null;
    const oldestUnresolvedOwnMs = Number.isFinite(savedSweep?.oldestUnresolvedOwnMs)
      ? /** @type {number} */ (savedSweep?.oldestUnresolvedOwnMs)
      : null;

    const isFullSweep = savedEngineStartMs === null
      || savedEngineStartMs !== engineStartMs
      || watermarkMs === null
      || watermarkMs < engineStartMs
      || lastFullSweepAt === null
      || (sweepStartedAt - lastFullSweepAt) >= DRIFT_FULL_SWEEP_BACKSTOP_MS;

    let scanStartMs;
    if (isFullSweep) {
      scanStartMs = engineStartMs;
    } else {
      const effectiveWatermarkMs = Math.min(/** @type {number} */ (watermarkMs), sweepStartedAt);
      if (!hasCompletedSweep && oldestUnresolvedOwnMs !== null) {
        scanStartMs = Math.max(engineStartMs, Math.min(effectiveWatermarkMs, oldestUnresolvedOwnMs) - DRIFT_SWEEP_OVERLAP_MS);
      } else {
        scanStartMs = Math.max(engineStartMs, effectiveWatermarkMs - DRIFT_SWEEP_OVERLAP_MS);
      }
    }
    const startDate = new Date(scanStartMs).toISOString();

    // Orders the operator dismissed in Manual Trades are not drift.
    const manualTradeStore = getManualTradeStore() ?? null;
    const result = await getUnaccountedFills(exchange, fillLedger, manualTradeStore, { startDate, pair: productId, signal });
    if (signal?.aborted) return;
    if (!result.success) {
      logger.warn(`⚠️ [${exchange}] Ledger drift sweep failed: ${result.error}`, { error: result.error });
      return;
    }

    const freshOrders = result.unaccountedOrders || [];
    const freshExchangeFillsByOrder = /** @type {Map<string, Map<string, number>>|undefined} */ (
      /** @type {any} */ (result).exchangeFillsByOrder
    );
    const hasExplicitCoveredThrough = Number.isFinite(result.coveredThrough);
    // Explicit `coveredThrough` is inclusive; when an adapter omits it
    // (plain-array Coinbase/Gemini reads), use `sweepStartedAt - 1` (exclusive
    // of the request-start millisecond) for cache/observation coverage so a
    // concurrent same-order fill booked at `sweepStartedAt` while the scan is
    // pending cannot falsely clear cached historical drift by size matching.
    const scanObservedThroughMs = hasExplicitCoveredThrough
      ? /** @type {number} */ (result.coveredThrough)
      : sweepStartedAt - 1;
    const { orders, nextCache } = mergeUnaccountedOrders(
      freshOrders,
      freshExchangeFillsByOrder,
      scanStartMs,
      scanObservedThroughMs,
      engineStartMs,
      isFullSweep,
      manualTradeStore
    );
    const classified = await fillDriftClassifier.classify(orders, signal);
    if (signal?.aborted) return;

    cachedUnresolvedOrders = nextCache;
    hasCompletedSweep = true;

    const candidateWatermarkMs = hasExplicitCoveredThrough
      ? /** @type {number} */ (result.coveredThrough)
      : sweepStartedAt;
    const canCarryWatermark = savedEngineStartMs === engineStartMs
      && watermarkMs !== null
      && watermarkMs >= engineStartMs;
    const nextWatermarkMs = canCarryWatermark
      ? Math.max(watermarkMs, candidateWatermarkMs)
      : candidateWatermarkMs;

    let nextOldestUnresolvedOwnMs = null;
    for (const order of [...classified.own, ...classified.unknown]) {
      const ts = earliestOrderTimestampMs(order);
      if (ts !== null && (nextOldestUnresolvedOwnMs === null || ts < nextOldestUnresolvedOwnMs)) {
        nextOldestUnresolvedOwnMs = ts;
      }
    }

    positionState.fillDriftSweep = {
      engineStartMs,
      watermarkMs: nextWatermarkMs,
      lastFullSweepAt: isFullSweep ? sweepStartedAt : lastFullSweepAt,
      oldestUnresolvedOwnMs: nextOldestUnresolvedOwnMs,
    };

    const { netAsset: asset, usd } = netDrift(orders);
    const own = netDrift(classified.own);
    const totalFills = orders.reduce((sum, o) => sum + o.fillCount, 0);
    fillDrift = {
      checkedAt: Date.now(),
      since: engineStartDate,
      fills: totalFills,
      orders: orders.length,
      netAsset: asset,
      usd,
      orderIds: orders.slice(0, 20).map(o => o.orderId),
      own: {
        fills: classified.own.reduce((sum, o) => sum + o.fillCount, 0),
        orders: classified.own.length,
        netAsset: own.netAsset,
        usd: own.usd,
        orderIds: classified.own.slice(0, 20).map(o => o.orderId),
      },
      unknownOrders: classified.unknown.length,
    };
    alertOnDriftChange();

    if (fillDrift.own.orders > 0) {
      logger.warn(
        `🩸 [${exchange}] Ledger drift: ${fillDrift.own.fills} fill(s) across ${fillDrift.own.orders} of this fund's own order(s) are missing from the ledger — net ${own.netAsset} ${baseCurrency} / $${own.usd} since ${engineStartDate}; orders ${fillDrift.own.orderIds.join(', ')}`,
        { pair: productId, ownFills: fillDrift.own.fills, ownOrders: fillDrift.own.orders, netAsset: own.netAsset, usd: own.usd, since: engineStartDate, orderIds: fillDrift.own.orderIds }
      );
    }

    const otherOrders = [...classified.foreign, ...classified.unknown];
    if (otherOrders.length > 0 && !config.outsideAccountActivity) {
      // The exchange history is account-wide, so manual trades and other bots
      // on this product land here too — expected, hence info rather than warn.
      const other = netDrift(otherOrders);
      const otherFills = otherOrders.reduce((sum, o) => sum + o.fillCount, 0);
      const unclassified = classified.unknown.length > 0 ? `; ${classified.unknown.length} not yet classified` : '';
      logger.info(
        `🩸 [${exchange}] Ledger drift: ${otherFills} exchange fill(s) across ${otherOrders.length} order(s) not in the ledger (foreign activity expected${unclassified}) — net ${other.netAsset} ${baseCurrency} / $${other.usd} unaccounted since ${engineStartDate}`,
        {
          pair: productId,
          unaccountedFills: otherFills,
          unaccountedOrders: otherOrders.length,
          unknownOrders: classified.unknown.length,
          netAsset: other.netAsset,
          usd: other.usd,
          since: engineStartDate,
          orderIds: otherOrders.slice(0, 20).map(o => o.orderId),
        }
      );
    }

    // After the drift verdict is logged, never before: this needs a second
    // network call (the account balance), and a routine rejection there must not
    // throw past the finding this sweep exists to report.
    await checkPositionCoverage().catch(err => {
      logger.warn(`⚠️ [${exchange}] Position coverage check failed: ${err.message}`, { error: err.message });
    });
  };

  return {
    checkPositionCoverage,
    sweepLedgerDrift,
    getFillDrift: () => fillDrift,
    getPositionCoverage: () => positionCoverage,
  };
};

module.exports = {
  createDriftMonitor,
  DRIFT_SWEEP_OVERLAP_MS,
  DRIFT_FULL_SWEEP_BACKSTOP_MS,
};
