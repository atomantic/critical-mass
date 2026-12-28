/**
 * Which buys an open take-profit order is resting against — the expandable
 * "N buys" sub-rows of the RegimeDashboard "Open Orders" table (issue #700).
 *
 * Linkage, first match wins:
 *   1. Body TP: the body's own buy rows, read on demand as `bodyBuys`
 *      (migration artifacts — zero-qty rows, rows with no orderId,
 *      'core-migration' — are skipped). A body whose rows have not been read
 *      yet relates to nothing: the fallbacks below would name other buys.
 *   2. Live: fill-ledger buys whose `sellOrderId` stamp names this TP. The stamp
 *      and the partial-fill aggregation come from shared/cycle-pairing.mjs — the
 *      same rules the server and the Filled Orders section use — so a buy with
 *      no orderId stays a distinct row (#108) and a stamp on any partial row
 *      links the whole order.
 *   3. Fallback (legacy/core TPs with no stamp):
 *        - dry-run: the simulated buys no core sell has consumed yet
 *          (deriveDryRunFillGroups' `pendingBuys`);
 *        - live: core (non-body) buys since the last core sell, walked
 *          chronologically. Cycles are atomic (AGENTS.md "P&L model"), so only
 *          the live (highest-numbered) cycle's fills are walked: a core TP
 *          never rests on a previous cycle's buys.
 *
 * Callers pass the UNFILTERED fill ledger: which buys a resting TP covers must
 * not depend on the Filled Orders "current cycle only" display toggle.
 *
 * Everything that scans fills is done once in buildOpenOrderRelationIndex, so a
 * parent can memoize it on the fill snapshot and the ~1s status tick only pays
 * for map lookups. Pure: inputs are never mutated.
 */
import { pairCycleFills, buyPairKey, isBodyOwnedFill } from '../../../shared/cycle-pairing.mjs'
import { deriveDryRunFillGroups } from './regimeFillGroups.mjs'
export const isTpOrderType = (type) =>
  type === 'take_profit' || type === 'satellite_tp' || type === 'body_tp'

export const isEntryOrderType = (type) =>
  type === 'entry' || type === 'ladder_entry'

export const isUncoveredBodyRow = (order) =>
  order?.type === 'body_no_tp'

/**
 * Summarize resting open orders and uncovered celestial bodies using the exact
 * status/type semantics of deriveOpenOrderRows and OpenOrdersTable:
 * - Only orders with `status === 'open'` (excluding synthetic `body_no_tp` rows)
 *   count as actively resting open orders.
 * - Entry orders (`entry` / `ladder_entry`) count as entries; all other open
 *   orders count as sell orders.
 * - Celestial bodies without a `tpOrderId` are counted separately as
 *   `uncoveredCount` and never counted as open orders, entries, or sells/TPs.
 */
export function summarizeOpenOrders(pendingOrders = [], bodies = []) {
  const openOrders = pendingOrders.filter(o => o?.status === 'open' && !isUncoveredBodyRow(o))
  let entryCount = 0
  let sellCount = 0
  for (const order of openOrders) {
    if (isEntryOrderType(order.type)) entryCount += 1
    else sellCount += 1
  }
  const uncoveredCount = bodies.filter(body => !body?.tpOrderId).length
  return {
    openCount: openOrders.length,
    sellCount,
    entryCount,
    uncoveredCount,
  }
}

const fillQuote = (fill) => fill.quoteAmount || fill.size * fill.price

/**
 * Aggregate buy fill rows (partials of one order) into one display row:
 * { orderId, price, assetQty, sizeUsdc, filledAt } — the shape body.buyOrders
 * already has. Price/filledAt come from the first row, sizes are summed.
 */
function aggregateBuyRows(fills) {
  const rows = new Map()
  fills.forEach(f => {
    const key = buyPairKey(f)
    const ex = rows.get(key)
    if (ex) {
      ex.assetQty += f.size
      ex.sizeUsdc += fillQuote(f)
    } else {
      rows.set(key, { orderId: f.orderId, price: f.price, assetQty: f.size, sizeUsdc: fillQuote(f), filledAt: f.timestamp })
    }
  })
  return rows
}

// Sequence number of a live cycle id ('cycle-12' → 12). Recovered/imported ids
// ('cycle-<ts>-recovered-N') are historical and never the live cycle → null.
const liveCycleNumber = (cycleId) => {
  const m = /^cycle-(\d+)$/.exec(cycleId || '')
  return m ? Number(m[1]) : null
}

/**
 * Live fallback: core buys since the last core sell, within the live cycle.
 * Cycles are atomic, so only the highest-numbered cycle's fills (plus fills
 * with no cycleId) are walked — an out-of-order fill attributed to an older or
 * recovered cycle neither joins nor resets the walk. With no numbered cycle at
 * all, every core fill is walked.
 */
function unconsumedCoreBuys(fills) {
  const core = fills.filter(f => (f.side === 'buy' || f.side === 'sell') && !isBodyOwnedFill(f))
  let liveCycleId = null
  let liveNumber = -1
  core.forEach(f => {
    const n = liveCycleNumber(f.cycleId)
    if (n != null && n > liveNumber) { liveNumber = n; liveCycleId = f.cycleId }
  })
  const sorted = core
    .filter(f => !liveCycleId || !f.cycleId || f.cycleId === liveCycleId)
    .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
  let pending = []
  sorted.forEach(f => {
    if (f.side === 'buy') pending.push(f)
    else pending = []
  })
  return Array.from(aggregateBuyRows(pending).values())
}

const dryRunBuyRow = (o) => ({
  orderId: o.orderId,
  price: o.fillPrice || o.price,
  assetQty: o.size,
  sizeUsdc: (o.size || 0) * (o.fillPrice || o.price || 0),
  filledAt: o.filledAt,
})

/**
 * Build the fill-derived half of the relations once per fill snapshot.
 * @param {object} [opts]
 * @param {object[]} [opts.fills] - unfiltered fill-ledger rows (live mode)
 * @param {object[]} [opts.dryRunFilled] - simulator filledOrders (dry-run mode)
 * @param {boolean} [opts.isDryRun]
 * @returns {{ isDryRun: boolean, buysBySellOrderId: Map<string, object[]>, fallbackBuys: object[] }}
 */
export function buildOpenOrderRelationIndex({ fills, dryRunFilled, isDryRun = false } = {}) {
  if (isDryRun) {
    // The simulator stamps no sellOrderId, so only the chronological fallback applies.
    return {
      isDryRun: true,
      buysBySellOrderId: new Map(),
      fallbackBuys: deriveDryRunFillGroups(dryRunFilled || []).pendingBuys.map(dryRunBuyRow),
    }
  }

  const ledger = fills || []
  const buyFills = ledger.filter(f => f.side === 'buy')
  const rows = aggregateBuyRows(buyFills)
  const buysBySellOrderId = new Map()
  for (const buy of pairCycleFills(buyFills).buys.values()) {
    if (!buy.sellOrderId) continue
    const row = rows.get(buy.key)
    if (!row) continue
    if (!buysBySellOrderId.has(buy.sellOrderId)) buysBySellOrderId.set(buy.sellOrderId, [])
    buysBySellOrderId.get(buy.sellOrderId).push(row)
  }
  return { isDryRun: false, buysBySellOrderId, fallbackBuys: unconsumedCoreBuys(ledger) }
}

// The TP's body when it has buys whose rows have not been read yet, else null.
function unreadBody(order, bodyLookup, bodyBuys) {
  if (!isTpOrderType(order.type)) return null
  const body = bodyLookup?.get(order.orderId)
  return body?.buyOrderCount > 0 && !bodyBuys?.[body.id] ? body : null
}

/**
 * The buys an open order is resting against (empty for non-TP orders).
 * @param {object} order - open order row ({ orderId, type, ... })
 * @param {object} ctx
 * @param {Map<string, object>} [ctx.bodyLookup] - celestial bodies by tpOrderId
 * @param {ReturnType<typeof buildOpenOrderRelationIndex>} [ctx.index] - prebuilt index;
 *   when omitted one is built from ctx.fills / ctx.dryRunFilled / ctx.isDryRun
 * @param {object[]} [ctx.fills]
 * @param {object[]} [ctx.dryRunFilled]
 * @param {boolean} [ctx.isDryRun]
 * @param {Record<string, object[]>|null} [ctx.bodyBuys] - buy rows by body id
 * @returns {object[]} rows shaped { orderId, price, assetQty, sizeUsdc, filledAt }
 */
export function relatedBuysForOrder(order, { bodyLookup, bodyBuys, index, fills, dryRunFilled, isDryRun } = {}) {
  if (!isTpOrderType(order.type)) return []

  if (unreadBody(order, bodyLookup, bodyBuys)) return []
  const bodyData = bodyLookup?.get(order.orderId)
  if (bodyData?.buyOrderCount > 0) {
    const rows = bodyBuys[bodyData.id]
    const ownBuys = rows.filter(bo => bo.assetQty > 0 && bo.orderId && bo.orderId !== 'core-migration')
    if (ownBuys.length > 0) return ownBuys
  }

  const idx = index || buildOpenOrderRelationIndex({ fills, dryRunFilled, isDryRun })
  const linked = idx.buysBySellOrderId.get(order.orderId)
  if (linked?.length > 0) return linked
  return idx.fallbackBuys
}

/**
 * The Open Orders table rows: preserve the server estimates and attach related
 * buys, sorted by price descending. Age is not derived here: the table renders it
 * from `placedAt` with its own clock so it keeps counting between status pushes.
 * After them comes one `body_no_tp` row per body with no `tpOrderId`: asset held
 * with no sell order resting. It has no price, estimates or placement time.
 * @param {object[]} pendingOrders - status pending orders (any status)
 * @param {object} ctx
 * @param {Map<string, object>} ctx.bodyLookup - celestial bodies by tpOrderId
 * @param {ReturnType<typeof buildOpenOrderRelationIndex>} ctx.index
 * @param {object[]} [ctx.bodies] - celestial bodies from the fund status
 * @param {Record<string, object[]>|null} [ctx.bodyBuys] - buy rows by body id
 *
 * `buyCount` is the number of buy rows; while a body's rows are unread
 * (`buysUnread`) it comes from the status count.
 */
export function deriveOpenOrderRows(pendingOrders, { bodyLookup, index, bodies = [], bodyBuys }) {
  const orderRows = pendingOrders
    .filter(o => o.status === 'open')
    .map(order => {
      const relatedBuys = relatedBuysForOrder(order, { bodyLookup, bodyBuys, index })
      const unread = unreadBody(order, bodyLookup, bodyBuys)
      return { ...order, relatedBuys, buysUnread: Boolean(unread), buyCount: unread ? unread.buyOrderCount : relatedBuys.length }
    })
    .sort((a, b) => (b.price || 0) - (a.price || 0))
  const uncoveredRows = bodies
    .filter(body => !body.tpOrderId)
    .map(body => ({
      orderId: body.id,
      type: 'body_no_tp',
      bodyTier: body.tier,
      tierEmoji: body.emoji,
      size: body.assetQty,
      estCostBasis: body.costBasis,
      relatedBuys: [],
      buyCount: 0,
    }))
  return [...orderRows, ...uncoveredRows]
}
