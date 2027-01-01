// @ts-check
/**
 * Fill-drift ownership classifier.
 *
 * The ledger drift sweep lists every exchange order whose fills the ledger
 * never recorded. The exchange history is account-wide, so some of those are
 * manual trades or other bots' — and some are THIS fund's own lost fills. This
 * module tells them apart, read-only.
 *
 * An unaccounted order is `own` when the fund already knows it (the ledger holds
 * rows for it, or fund state references it) or when the exchange reports a
 * client order id carrying this fund's engine tag (`isEngineClientOrderId`, the
 * same ownership proof startup recovery uses). It is `foreign` when the exchange
 * answers and the id is absent or tagged for another fund. When the lookup
 * fails, the order is `unknown` for this sweep and retried on the next one.
 *
 * Verdicts are cached per orderId for the life of the classifier: a client
 * order id never changes, so an order the exchange classified is never fetched
 * again (fund-state references are re-read each sweep). At most
 * `maxLookupsPerSweep` uncached orders are fetched per sweep, newest first, with
 * orders whose lookup failed before queued behind untried ones, so a run of
 * failing lookups cannot starve the rest.
 */

const { isEngineClientOrderId } = require('../engine/engine-client-order-id');
const { fetchOrdersByIds } = require('../adapters/base-adapter');

const MAX_LOOKUPS_PER_SWEEP = 20;
const DEFAULT_LOOKUP_CONCURRENCY = 8;

/**
 * @typedef {Object} ClassifiedOrders
 * @property {any[]} own - Orders the fund placed (or already tracks)
 * @property {any[]} foreign - Orders from manual trades or other bots
 * @property {any[]} unknown - Orders that could not be classified this sweep
 */

/**
 * @param {Object} deps
 * @param {string} deps.exchange
 * @param {string} deps.pair - Fund pair name used to derive the engine tag
 * @param {(orderId: string) => Promise<{clientOrderId?: string|null}>} deps.getOrder - Exchange point lookup
 * @param {((orderIds: string[]) => Promise<Array<{orderId?: string, clientOrderId?: string|null}> & {incomplete?: boolean}>)|undefined} [deps.getOrders] - Optional batch order lookup
 * @param {(orderId: string) => boolean} deps.isKnownToFund - Whether the ledger or fund state already holds the order
 * @param {{warn: Function}} deps.logger
 * @param {number} [deps.maxLookupsPerSweep]
 * @param {number} [deps.concurrency]
 */
const createFillDriftClassifier = (deps) => {
  const {
    exchange,
    pair,
    getOrder,
    isKnownToFund,
    logger,
    maxLookupsPerSweep = MAX_LOOKUPS_PER_SWEEP,
    concurrency = DEFAULT_LOOKUP_CONCURRENCY,
  } = deps;
  const lookupConcurrency = Number.isFinite(concurrency) ? Math.max(1, Math.floor(concurrency)) : 1;
  // Exchange-derived verdicts only: fund-state references are re-read every
  // sweep, so an order the fund starts tracking later flips to `own`.
  /** @type {Map<string, 'own'|'foreign'>} */
  const verdicts = new Map();
  /** @type {Map<string, number>} Failed lookups per order, so a persistently failing order yields its budget slot to untried ones. */
  const failedLookups = new Map();

  /**
   * @param {any[]} orders - Unaccounted orders (`orderId` each), newest first
   * @param {AbortSignal} [signal]
   * @returns {Promise<ClassifiedOrders>}
   */
  const classify = async (orders, signal) => {
    /** @type {Map<string, 'own'|'foreign'>} */
    const sweepVerdicts = new Map();
    const pending = [];
    /** @type {Set<string>} */
    const seenPending = new Set();
    for (const order of orders) {
      const verdict = isKnownToFund(order.orderId) ? 'own' : verdicts.get(order.orderId);
      if (verdict) sweepVerdicts.set(order.orderId, verdict);
      else if (!seenPending.has(order.orderId)) {
        seenPending.add(order.orderId);
        pending.push(order);
      }
    }

    // Fewest failures first; the sort is stable, so ties stay newest first.
    pending.sort((a, b) => (failedLookups.get(a.orderId) ?? 0) - (failedLookups.get(b.orderId) ?? 0));
    const toLookup = pending.slice(0, maxLookupsPerSweep);
    if (toLookup.length > 0 && !signal?.aborted) {
      const getOrders = typeof deps.getOrders === 'function' ? deps.getOrders : undefined;
      const lookupAdapter = getOrders ? { getOrder, getOrders } : { getOrder };
      const outcomes = await fetchOrdersByIds(
        lookupAdapter,
        toLookup.map((order) => order.orderId),
        {
          concurrency: lookupConcurrency,
          signal,
          context: 'ledger drift classify',
          // Only accept batch rows with definitive attribution; omitted/null/empty
          // clientOrderId on batch endpoints must fall back to point getOrder before
          // permanently caching a foreign verdict.
          acceptBatchOrder: (order) => typeof order?.clientOrderId === 'string' && order.clientOrderId.trim().length > 0,
          onWarn: (msg, meta) => logger.warn(`⚠️ [${exchange}] Ledger drift: ${msg}`, meta),
        },
      );
      for (const order of toLookup) {
        const outcome = outcomes.get(order.orderId);
        if (!outcome) continue;
        if (outcome.status === 'fulfilled') {
          const detail = outcome.value;
          if (detail && typeof detail === 'object') {
            const verdict = isEngineClientOrderId(detail.clientOrderId, exchange, pair) ? 'own' : 'foreign';
            verdicts.set(order.orderId, verdict);
            sweepVerdicts.set(order.orderId, verdict);
            failedLookups.delete(order.orderId);
            continue;
          }
          failedLookups.set(order.orderId, (failedLookups.get(order.orderId) ?? 0) + 1);
        } else {
          // One failed lookup must not fail the sweep; the order stays unknown
          // and is looked up again on a later sweep.
          const err = outcome.reason;
          failedLookups.set(order.orderId, (failedLookups.get(order.orderId) ?? 0) + 1);
          logger.warn(`⚠️ [${exchange}] Ledger drift: could not classify order ${order.orderId}: ${err?.message ?? err}`, { orderId: order.orderId, error: err?.message ?? String(err) });
        }
      }
    }

    /** @type {ClassifiedOrders} */
    const result = { own: [], foreign: [], unknown: [] };
    for (const order of orders) result[sweepVerdicts.get(order.orderId) ?? 'unknown'].push(order);
    return result;
  };

  return { classify };
};

module.exports = { createFillDriftClassifier };
