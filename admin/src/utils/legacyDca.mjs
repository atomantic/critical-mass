import { plural } from './plural.mjs'

/** Window event fired after a Convert DCA import, so the app banner re-reads the inventory. */
export const LEGACY_DCA_CHANGED_EVENT = 'legacy-dca:changed'

/**
 * The non-zero Simple DCA counts as one phrase, e.g.
 * "4 order records, 1 open sell, 1 buy awaiting fill recovery, 2 unresolved placements".
 * @param {{orders?: number, sells?: number, pendingBuy?: number, placements?: number}} counts
 * @returns {string}
 */
export const describeLegacyDcaCounts = ({ orders = 0, sells = 0, pendingBuy = 0, placements = 0 } = {}) => [
  orders > 0 && plural(orders, 'order record'),
  sells > 0 && plural(sells, 'open sell'),
  pendingBuy > 0 && plural(pendingBuy, 'buy awaiting fill recovery', 'buys awaiting fill recovery'),
  placements > 0 && plural(placements, 'unresolved placement'),
].filter(Boolean).join(', ')
