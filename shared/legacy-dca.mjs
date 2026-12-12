// @ts-check
/**
 * What counts as an unconverted Simple DCA record. Shared by the gateway's
 * startup inventory (src/dca-legacy/dca-deprecation.js, GET /api/legacy-dca) and the fund
 * dashboard's Convert DCA panel, so both report the same counts.
 * Pure counting: nothing here reads or writes files.
 */

/** Every order status a Simple DCA state.json may hold. */
export const LEGACY_DCA_ORDER_STATUSES = Object.freeze(['pending', 'awaiting_sell', 'sell_failed', 'filled', 'consolidated', 'migrated_to_regime'])

/** Statuses Convert DCA still imports: a held buy, open or not, or a completed cycle. */
const UNCONVERTED_STATUSES = new Set(['pending', 'awaiting_sell', 'sell_failed', 'filled'])

/** Placement-intent actions written by the Simple DCA engine. */
export const DCA_PLACEMENT_ACTIONS = Object.freeze(['dca_buy', 'dca_sell_retry', 'dca_consolidate', 'fibonacci_sell'])

/**
 * Count a Simple DCA state's unconverted records.
 * - `orders`: non-consolidated orders Convert DCA would import;
 * - `sells`: distinct locally tracked open sells (pending orders plus the Fibonacci sell);
 * - `pendingBuy`: 1 while a buy awaits fill recovery.
 * A state without an `orders` array counts as no orders.
 * @param {any} state - Parsed state.json
 * @returns {{orders: number, sells: number, pendingBuy: number}}
 */
export const countLegacyDcaRecords = (state) => {
  const orders = Array.isArray(state?.orders) ? state.orders : []
  const live = orders.filter((order) => order && !order.consolidatedInto)
  const sells = new Set(live
    .filter((order) => order.status === 'pending' && order.orderId)
    .map((order) => order.orderId))
  if (state?.fibActiveSellOrderId) sells.add(state.fibActiveSellOrderId)
  return {
    orders: live.filter((order) => UNCONVERTED_STATUSES.has(order.status)).length,
    sells: sells.size,
    pendingBuy: state?.pendingDcaBuy == null ? 0 : 1,
  }
}

/**
 * Whether a placement intent was written by the Simple DCA engine.
 * @param {any} intent
 * @returns {boolean}
 */
export const isDcaPlacementIntent = (intent) => Boolean(intent)
  && (DCA_PLACEMENT_ACTIONS.includes(intent.action) || intent.dcaSellCoverage != null)

/**
 * Whether any count is non-zero.
 * @param {{orders?: number, sells?: number, pendingBuy?: number, placements?: number}} [counts]
 * @returns {boolean}
 */
export const hasLegacyDcaRecords = (counts) => Boolean(counts
  && ((counts.orders ?? 0) > 0 || (counts.sells ?? 0) > 0 || (counts.pendingBuy ?? 0) > 0 || (counts.placements ?? 0) > 0))
