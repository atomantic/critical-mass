// @ts-check
/**
 * Canonical implementation of UpDown signal action resolution for both Node.js and Vite.
 * Used by both server (src/updown/) and client (admin/src/).
 *
 * Operator-facing actions for the UP-only single-lot perp-long predictor.
 * Internal engine types stay BUY / NEUTRAL / SELL / NO_TRADE_ZONE (hysteresis, gates, journals).
 * The dashboard prints Open / Hold / Close:
 *   NO_TRADE_ZONE               → HOLD   (do not open; keep an open long until SELL or expiry)
 *   BUY while flat              → OPEN
 *   BUY while long              → HOLD   (single-lot: already long, do not pyramid)
 *   other non-BUY while long    → CLOSE  (lost the long thesis, including NEUTRAL)
 *   anything else               → HOLD   (flat + SELL is stand-aside, not a short)
 */

export const BUY_SIDE = new Set(['BUY', 'STRONG_BUY'])
export const SELL_SIDE = new Set(['SELL', 'STRONG_SELL'])

/** @param {string|null|undefined} type */
export const isBuyType = (type) => type != null && BUY_SIDE.has(type)

/** @param {string|null|undefined} type */
export const isSellType = (type) => type != null && SELL_SIDE.has(type)

/**
 * Coarse side for fill idempotency. BUY and STRONG_BUY are the same side so a
 * strength upgrade does not buy a second contract.
 * @param {string|null|undefined} type
 * @returns {'BUY' | 'SELL' | 'HOLD'}
 */
export const signalSide = (type) => {
  if (isBuyType(type)) return 'BUY'
  if (isSellType(type)) return 'SELL'
  return 'HOLD'
}

/**
 * @param {boolean|{direction?: string, contracts?: number}|null|undefined} held
 * @returns {boolean}
 */
export const isHeldLong = (held) => {
  if (!held) return false
  if (held === true) return true
  if (typeof held.contracts === 'number') {
    return held.contracts > 0 && held.direction !== 'down'
  }
  return held.direction === 'up'
}

/**
 * @param {string|null|undefined} type
 * @param {boolean|{direction?: string, contracts?: number}|null|undefined} [held]
 * @returns {'OPEN' | 'HOLD' | 'CLOSE'}
 */
export const resolveAction = (type, held = null) => {
  const long = isHeldLong(held)
  if (type === 'NO_TRADE_ZONE') return 'HOLD'
  if (isBuyType(type)) return long ? 'HOLD' : 'OPEN'
  if (long) return 'CLOSE'
  return 'HOLD'
}

/**
 * Operator-facing label for UI display. Reconciles diverged contracts:
 * - null/undefined type yields 'CALCULATING...'
 * - already-resolved action string ('OPEN'|'HOLD'|'CLOSE') passes through unchanged
 * - otherwise resolves via resolveAction
 * NO_TRADE_ZONE is HOLD (do not open; keep an existing long open); a SELL that
 * survived the no-trade-zone filter is already type=SELL and maps to CLOSE when long.
 * @param {string|null|undefined} type
 * @param {boolean|{direction?: string, contracts?: number}|null|undefined} [held]
 * @returns {string}
 */
export const resolveActionLabel = (type, held = null) => {
  if (!type) return 'CALCULATING...'
  if (type === 'OPEN' || type === 'HOLD' || type === 'CLOSE') return type
  return resolveAction(type, held)
}

/**
 * Relabel a chronological-or-not history of engine types as Open/Hold/Close
 * using a virtual single-lot long/flat book. A BUY after OPEN (no CLOSE yet)
 * or a NO_TRADE_ZONE while long is HOLD: the book does not pyramid and stays
 * open through the no-trade zone.
 * @template {{type?: string, action?: string, timestamp?: number, filled?: boolean}} Entry
 * @param {Entry[]|null} entries
 * @returns {Array<Omit<Entry, 'action'> & {action: string|undefined}>} new array, original objects not mutated
 */
export const labelHistoryActions = (entries) => {
  if (!Array.isArray(entries) || entries.length === 0) return []
  const sorted = entries
    .map((e, i) => ({ e, i, ts: Number(e?.timestamp) || 0 }))
    .sort((a, b) => a.ts - b.ts || a.i - b.i)
  let long = false
  const byIndex = new Array(entries.length)
  for (const { e, i } of sorted) {
    const type = e?.type
      || (e?.action === 'CLOSE' ? 'SELL' : e?.action === 'HOLD' ? 'NEUTRAL' : (e?.action === 'OPEN' || e?.action === 'ADD') ? 'BUY' : 'NEUTRAL')
    const resolved = resolveAction(type, long)
    const action = typeof e?.filled === 'boolean' ? e.action : resolved
    if (e?.filled !== false) {
      if (action === 'OPEN' || action === 'ADD') long = true
      else if (action === 'CLOSE') long = false
    }
    byIndex[i] = { ...e, action }
  }
  return byIndex
}

/**
 * Label history entries with operator-facing actions (Open / Hold / Close) and
 * keep only action changes (plus explicit fills), dropping consecutive repeats
 * of the same action (such as repeated HOLD rows) while retaining the first
 * timestamp when the signal changed.
 * Returns entries in chronological order (oldest first).
 * @template {{type?: string, action?: string, timestamp?: number, filled?: boolean}} Entry
 * @param {Entry[]|null} entries
 * @returns {Array<Omit<Entry, 'action'> & {action: string|undefined}>}
 */
export const compactHistoryActions = (entries) => {
  if (!Array.isArray(entries) || entries.length === 0) return []
  const labeled = labelHistoryActions(entries)
  const chronological = labeled
    .map((e, i) => ({ e, i, ts: Number(e?.timestamp) || 0 }))
    .sort((a, b) => a.ts - b.ts || a.i - b.i)
  /** @type {Array<Omit<Entry, 'action'> & {action: string|undefined}>} */
  const compacted = []
  for (const { e } of chronological) {
    const prev = compacted.length > 0 ? compacted[compacted.length - 1] : null
    const action = e.action || 'HOLD'
    if (e.filled === true || !prev || (prev.action || 'HOLD') !== action) {
      compacted.push(e)
    }
  }
  return compacted
}
