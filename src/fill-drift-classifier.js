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
 * order id never changes, so a classified order is never fetched again. At most
 * `maxLookupsPerSweep` uncached orders are fetched per sweep (newest first), to
 * bound the exchange calls.
 */

const { isEngineClientOrderId } = require('./engine-client-order-id');

const MAX_LOOKUPS_PER_SWEEP = 20;

/**
 * @typedef {Object} DriftOrder
 * @property {string} orderId
 */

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
 * @param {(orderId: string) => boolean} deps.isKnownToFund - Whether the ledger or fund state already holds the order
 * @param {{warn: Function}} deps.logger
 * @param {number} [deps.maxLookupsPerSweep]
 */
const createFillDriftClassifier = ({ exchange, pair, getOrder, isKnownToFund, logger, maxLookupsPerSweep = MAX_LOOKUPS_PER_SWEEP }) => {
  /** @type {Map<string, 'own'|'foreign'>} */
  const verdicts = new Map();

  /**
   * @param {any[]} orders - Unaccounted orders (`orderId` each), newest first
   * @param {AbortSignal} [signal]
   * @returns {Promise<ClassifiedOrders>}
   */
  const classify = async (orders, signal) => {
    /** @type {ClassifiedOrders} */
    const result = { own: [], foreign: [], unknown: [] };
    let lookups = 0;
    for (const order of orders) {
      let verdict = verdicts.get(order.orderId);
      if (!verdict && isKnownToFund(order.orderId)) {
        verdict = 'own';
        verdicts.set(order.orderId, verdict);
      }
      if (!verdict && lookups < maxLookupsPerSweep && !signal?.aborted) {
        lookups++;
        try {
          const detail = await getOrder(order.orderId);
          if (detail && typeof detail === 'object') {
            verdict = isEngineClientOrderId(detail.clientOrderId, exchange, pair) ? 'own' : 'foreign';
            verdicts.set(order.orderId, verdict);
          }
        } catch (err) {
          // One failed lookup must not fail the sweep; the order stays unknown
          // and is looked up again next sweep.
          logger.warn(`⚠️ [${exchange}] Ledger drift: could not classify order ${order.orderId}: ${err?.message ?? err}`, { orderId: order.orderId, error: err?.message ?? String(err) });
        }
      }
      result[verdict ?? 'unknown'].push(order);
    }
    return result;
  };

  return { classify };
};

module.exports = { createFillDriftClassifier, MAX_LOOKUPS_PER_SWEEP };
