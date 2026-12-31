// @ts-check
/**
 * Sync Fills — Exchange → Local Ledger Reconciliation
 *
 * Fetches trades from an exchange and reports the ones missing from the local
 * fill-ledger. Works for any supported exchange. Ingestion of the reported
 * fills goes through manual-trade import, not this module.
 */

const { getAdapter } = require('../adapters');
const { isIncomplete } = require('../adapters/base-adapter');
const { isDcaConversionFill } = require('../dca-legacy/dca-converter');
const { roundAsset, roundUSDC } = require('../regime/volatility-utils');

/**
 * Ledger base size already accounts for this order when it covers the exchange
 * size at asset precision. Synthetic coverage rows and a ledger that recorded
 * the same order twice then stop looking like missing fills. A real shortfall
 * (exchange size still larger) stays unaccounted. Compared after rounding so
 * float dust below one satoshi is not a gap.
 * @param {number} ledgerSize
 * @param {number} exchangeSize
 * @returns {boolean}
 */
const ledgerCoversExchangeSize = (ledgerSize, exchangeSize) =>
  Number.isFinite(ledgerSize) && Number.isFinite(exchangeSize)
  && ledgerSize > 0 && exchangeSize > 0
  && roundAsset(ledgerSize) >= roundAsset(exchangeSize);

/** Group an array of fill objects by orderId into a Map */
const groupFillsByOrder = (fills) => {
  const map = new Map();
  for (const f of fills) {
    if (!map.has(f.orderId)) map.set(f.orderId, []);
    map.get(f.orderId).push(f);
  }
  return map;
};

const indexFillsByTradeId = (fills) => new Map(fills.map(fill => [fill.tradeId, fill]));

/**
 * Get unaccounted fills from exchange (fills not in the local ledger)
 * @param {string} exchange - Exchange name
 * @param {Object} fillLedger - Fill ledger instance
 * @param {Object} manualTradeStore - Manual trade store instance
 * @param {Object} options
 * @param {string} [options.startDate] - Required ISO date string
 * @param {string} [options.pair] - Fund pair/productId (e.g. 'ETH-USDC', 'ETHUSD'). Defaults to the legacy BTC pair for backward compatibility.
 * @param {AbortSignal} [options.signal] - Cancels the exchange history read
 * @param {(progress: import('../types').ReconciliationScanProgress) => void} [options.onProgress] - History-read progress
 * @returns {Promise<Object>} Unaccounted fills grouped by orderId
 */
const getUnaccountedFills = async (exchange, fillLedger, manualTradeStore, options = {}) => {
  const { startDate, pair, signal, onProgress } = options;
  if (!startDate) {
    return { success: false, error: 'startDate is required' };
  }

  const startTimestampMs = new Date(startDate).getTime();
  if (Number.isNaN(startTimestampMs)) {
    return { success: false, error: 'Invalid startDate format' };
  }

  const adapter = getAdapter(exchange);
  const requestStartedAt = Date.now();

  let normalizedFills;
  try {
    normalizedFills = await adapter.getReconciliationFills(pair, startTimestampMs, { signal, onProgress });
  } catch (err) {
    return { success: false, error: `Failed to fetch trades: ${err.message}` };
  }

  // A cut-short history cannot prove a fill is missing, and cannot prove none
  // is. Report failure so no caller reads the partial list as a complete one.
  if (isIncomplete(normalizedFills)) {
    const reason = /** @type {any} */ (normalizedFills).incompleteReason || 'unknown';
    return {
      success: false,
      error: `The exchange returned only part of its trade history (${reason}). Try the scan again.`,
    };
  }

  const exchangeFills = indexFillsByTradeId(normalizedFills);
  const rawCoveredThrough = /** @type {any} */ (normalizedFills).coveredThrough;
  const coveredThrough = Number.isFinite(rawCoveredThrough) ? rawCoveredThrough : undefined;
  // When an adapter supplies an explicit `coveredThrough` cutoff, retain it
  // inclusively; for plain-array adapters (Coinbase/Gemini) that omit
  // `coveredThrough`, fall back conservatively to `requestStartedAt - 1`
  // (exclusive of the request-start millisecond) so a concurrent same-order
  // fill booked at or after `requestStartedAt` while the history read is
  // pending cannot falsely clear older missing drift by size matching (exact
  // `tradeId` matches still count unconditionally).
  const sizeCoverageUpperBound = coveredThrough !== undefined ? coveredThrough : requestStartedAt - 1;

  // Convert DCA books whole orders under stand-in trade IDs. Ledger and
  // exchange sizes are summed per order within the observed scan window
  // [startTimestampMs, sizeCoverageUpperBound] so a later check can drop an
  // order whose recorded base size already covers the exchange, even when the
  // trade ids differ (synthetic coverage, fill-prefix rows, a doubled book),
  // without letting an earlier pre-startDate or post-cutoff ledger fill mask a
  // missing fill inside the observed window.
  const convertedOrderIds = new Set();
  /** @type {Map<string, number>} */
  const ledgerSizeByOrder = new Map();
  for (const fill of fillLedger.getAllFills()) {
    if (isDcaConversionFill(fill)) convertedOrderIds.add(fill.orderId);
    if (
      fill?.orderId
      && Number.isFinite(fill.size)
      && (
        exchangeFills.has(fill.tradeId)
        || !Number.isFinite(fill.timestamp)
        || (
          fill.timestamp >= startTimestampMs
          && fill.timestamp <= sizeCoverageUpperBound
        )
      )
    ) {
      ledgerSizeByOrder.set(fill.orderId, (ledgerSizeByOrder.get(fill.orderId) || 0) + fill.size);
    }
  }
  /** @type {Map<string, number>} */
  const exchangeSizeByOrder = new Map();
  /** @type {Map<string, Map<string, number>>} */
  const exchangeFillsByOrder = new Map();
  for (const exFill of exchangeFills.values()) {
    if (exFill?.orderId && Number.isFinite(exFill.size)) {
      exchangeSizeByOrder.set(exFill.orderId, (exchangeSizeByOrder.get(exFill.orderId) || 0) + exFill.size);
      if (exFill.tradeId) {
        let orderFills = exchangeFillsByOrder.get(exFill.orderId);
        if (!orderFills) {
          orderFills = new Map();
          exchangeFillsByOrder.set(exFill.orderId, orderFills);
        }
        orderFills.set(exFill.tradeId, exFill.size);
      }
    }
  }

  // A store from an older build, or a test fake, may not know about external
  // orders. Missing the method is "none recorded", not a crash.
  const isExternalOrder = (orderId) => !!(
    manualTradeStore
    && typeof manualTradeStore.isExternalOrder === 'function'
    && manualTradeStore.isExternalOrder(orderId)
  );

  // Filter out fills already in the ledger, dismissed fills, orders the
  // operator recorded as outside this fund, and orders the ledger already
  // covers by size.
  const unaccounted = [];
  for (const [tid, exFill] of exchangeFills) {
    if (convertedOrderIds.has(exFill.orderId) || fillLedger.hasProcessedTrade(tid)) continue;
    if (manualTradeStore && manualTradeStore.isFillDismissed(exFill.orderId)) continue;
    if (isExternalOrder(exFill.orderId)) continue;
    const ledgerSize = ledgerSizeByOrder.get(exFill.orderId) || 0;
    const exchangeSize = exchangeSizeByOrder.get(exFill.orderId) || 0;
    if (ledgerCoversExchangeSize(ledgerSize, exchangeSize)) continue;
    unaccounted.push(exFill);
  }

  const byOrderId = groupFillsByOrder(unaccounted);

  const orders = [...byOrderId.entries()].map(([orderId, fills]) => {
    const totalBtc = fills.reduce((s, f) => s + f.size, 0);
    const totalUsdc = fills.reduce((s, f) => s + f.quoteAmount, 0);
    const order = {
      orderId,
      side: fills[0].side,
      totalBtc: roundAsset(totalBtc),
      totalUsdc: roundUSDC(totalUsdc),
      // Unrounded: a cents-rounded average destroys sub-dollar prices (CRO at
      // $0.0951 became $0.10), and the admin derives recovery-buy prices from it.
      avgPrice: totalBtc > 0 ? totalUsdc / totalBtc : 0,
      fillCount: fills.length,
      time: new Date(fills[0].timestamp).toISOString(),
      fills: fills.map(f => ({
        tradeId: f.tradeId,
        price: f.price,
        size: f.size,
        quoteAmount: roundUSDC(f.quoteAmount),
        fee: f.fee,
        timestamp: f.timestamp,
      })),
    };
    const exchangeSize = exchangeSizeByOrder.get(orderId);
    if (Number.isFinite(exchangeSize)) {
      // Non-enumerable so IPC JSON and existing contract consumers stay unchanged,
      // while incremental drift sweeps can re-check ledgerCoversExchangeSize accurately.
      Object.defineProperty(order, 'exchangeSize', { value: exchangeSize });
    }
    return order;
  }).sort((a, b) => b.time < a.time ? -1 : b.time > a.time ? 1 : 0);

  const result = {
    success: true,
    exchange,
    startDate,
    exchangeTotal: exchangeFills.size,
    ledgerTotal: fillLedger.getFillCount(),
    unaccountedCount: unaccounted.length,
    unaccountedOrders: orders,
    ...(coveredThrough !== undefined ? { coveredThrough } : {}),
  };
  // Non-enumerable so IPC JSON and existing contract consumers stay unchanged,
  // while incremental drift sweeps can maintain complete per-order exchange
  // fill coverage (including accounted fills) across overlapping scan windows.
  Object.defineProperty(result, 'exchangeFillsByOrder', { value: exchangeFillsByOrder });
  return result;
};

module.exports = { getUnaccountedFills, ledgerCoversExchangeSize };
