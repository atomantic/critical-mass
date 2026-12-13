import { compareCycleIds, pairCycleFills, buyPairKey, sellPairKey, baseFeeCashflow } from '../../../shared/cycle-pairing.mjs'

export function compareCycleGroupsByRecency(a, b) {
  const maxTsA = Number.isFinite(a.maxTs) ? a.maxTs : 0
  const maxTsB = Number.isFinite(b.maxTs) ? b.maxTs : 0
  return (maxTsB - maxTsA) || compareCycleIds(a.cycleId, b.cycleId)
}

// Historical cycle accounting only. Callers own snapshot memoization; prices and
// pending orders must not invalidate this derivation. Input fills are never mutated.
//
// Pairing and per-sell pnl/holdback come from shared/cycle-pairing.mjs — the
// SAME rule set the server's computeRealizedFromCyclePairs uses — so the grand
// total here always equals the Position card's realized P&L for the same fills
// (issue #697). Only the row decoration (aggregated buy/sell rows, the bodyId
// display fallback for sells with no linked buys, orphan list) lives here.
export function deriveRegimeFillGroups(filteredFills, baseCurrency = '') {
  const pairing = pairCycleFills(filteredFills, baseCurrency)

  // Aggregate partial fills into display rows. Buys use the pairing key so
  // no-orderId rows stay distinct (#108) instead of collapsing under undefined.
  const aggregate = (fills, keyOf) => {
    const m = new Map()
    fills.forEach(f => {
      const key = keyOf(f)
      const ex = m.get(key)
      if (ex) {
        ex.size += f.size; ex.quoteAmount = (ex.quoteAmount || 0) + (f.quoteAmount || 0)
        ex.netFee = (ex.netFee || 0) + (f.netFee || 0); ex.partialCount = (ex.partialCount || 1) + 1
        // Preserve linkage from any partial fill that has it
        if (f.sellOrderId && !ex.sellOrderId) ex.sellOrderId = f.sellOrderId
        if (f.bodyId && !ex.bodyId) ex.bodyId = f.bodyId
        if (f.buyKeys && !ex.buyKeys) ex.buyKeys = f.buyKeys
      } else m.set(key, { ...f, pairKey: key, partialCount: 1 })
    })
    return m
  }
  const aggBuys = aggregate(filteredFills.filter(f => f.side === 'buy'), buyPairKey)
  const aggSellsAll = Array.from(aggregate(filteredFills.filter(f => f.side === 'sell'), sellPairKey).values())

  // Display-only fallback: a sell no buy pairs with still shows its body's
  // buys. It never prices the sell — those buys are held open server-side.
  const buysByBodyId = new Map()
  aggBuys.forEach(buy => {
    if (!buy.bodyId) return
    if (!buysByBodyId.has(buy.bodyId)) buysByBodyId.set(buy.bodyId, [])
    buysByBodyId.get(buy.bodyId).push(buy)
  })

  const sellGroups = []
  aggSellsAll.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
  aggSellsAll.forEach(order => {
    const priced = pairing.sells.get(sellPairKey(order))
    // Server detail rows name their buys (their consumedBy is projected away);
    // raw ledger rows do not, so pairing links those here.
    const linkedBuys = (order.buyKeys ?? priced?.buyKeys ?? []).map(key => aggBuys.get(key)).filter(Boolean)
    const buys = linkedBuys.length > 0
      ? linkedBuys
      : (order.bodyId ? buysByBodyId.get(order.bodyId) || [] : [])
    const sell = { ...order, pnl: priced?.pnl ?? null, pnlProceeds: priced?.pnlProceeds, holdback: priced?.holdback ?? 0, reservesSold: priced?.reservesSold ?? 0 }
    sellGroups.push({ sell, buys, key: `fill-${order.pairKey ?? order.orderId}` })
  })
  sellGroups.reverse()

  // Find unclaimed buys: not linked to any filled sell
  // Include body-owned buys whose TP isn't in the Open Orders section
  const claimedBuyKeys = new Set()
  sellGroups.forEach(g => g.buys.forEach(b => claimedBuyKeys.add(b.pairKey)))
  const orphanCandidates = Array.from(aggBuys.values())
    .filter(b => !claimedBuyKeys.has(b.pairKey))
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
  const baseFeeFills = filteredFills.flatMap(fill => {
    const cashflow = baseFeeCashflow(fill, baseCurrency)
    return cashflow === 0 ? [] : [{ fill, cashflow }]
  })
  return { sellGroups, orphanCandidates, baseFeeFills, ...applyBaseFees(summarizeRegimeFillGroups(sellGroups), baseFeeFills) }
}

// Base-asset fees are not holdback. They still reduce the reserves the
// Position card shows. A fee comes off the cycle that paid it when that
// cycle is on screen; a fee whose cycle has no sell group stays in the
// grand total so it still matches the position.
function applyBaseFees(summary, baseFeeFills) {
  const extra = new Map()
  for (const { fill, cashflow } of baseFeeFills) {
    const cycleId = fill.cycleId || 'unknown'
    extra.set(cycleId, (extra.get(cycleId) || 0) + cashflow)
  }
  if (extra.size === 0) return summary
  for (const entry of summary.cycleGroups) {
    const fee = extra.get(entry.cycleId)
    if (!fee) continue
    entry.totalHoldback += fee
    extra.delete(entry.cycleId)
  }
  let totalHoldback = 0
  for (const entry of summary.cycleGroups) totalHoldback += entry.totalHoldback
  for (const fee of extra.values()) totalHoldback += fee
  return { ...summary, totalHoldback }
}

function summarizeRegimeFillGroups(sellGroups) {
  const cycleMap = new Map()
  const seenBuyKeysByCycle = new Map()
  sellGroups.forEach(group => {
    const cid = group.sell.cycleId || 'unknown'
    if (!cycleMap.has(cid)) {
      cycleMap.set(cid, { cycleId: cid, sells: [], totalSize: 0, totalPnl: 0, totalHoldback: 0, buyCount: 0, minTs: Infinity, maxTs: 0 })
      seenBuyKeysByCycle.set(cid, new Set())
    }
    const entry = cycleMap.get(cid)
    const seenBuyKeys = seenBuyKeysByCycle.get(cid)
    entry.sells.push(group)
    entry.totalSize += group.sell.size || 0
    entry.totalPnl += group.sell.pnl || 0
    // Sum live per-sell realized holdback, net of reserves a stale TP sold
    // beyond its body (#770) — the same net the server's realizedAssetPnL uses.
    entry.totalHoldback += (group.sell.holdback || 0) - (group.sell.reservesSold || 0)
    group.buys.forEach(b => seenBuyKeys.add(b.pairKey ?? buyPairKey(b)))
    entry.buyCount = seenBuyKeys.size
    const sellTs = group.sell.timestamp || group.sell.filledAt || 0
    if (sellTs > 0) { entry.minTs = Math.min(entry.minTs, sellTs); entry.maxTs = Math.max(entry.maxTs, sellTs) }
    group.buys.forEach(b => {
      const buyTs = b.timestamp || b.filledAt || 0
      if (buyTs > 0) { entry.minTs = Math.min(entry.minTs, buyTs); entry.maxTs = Math.max(entry.maxTs, buyTs) }
    })
  })
  // Reserves = sum of per-cycle holdback (asset bought but not included in
  // the paired sell). Derived from cycle pairs, same source as totalPnl.
  let totalHoldback = 0
  cycleMap.forEach(entry => { totalHoldback += entry.totalHoldback })
  const cycleGroups = Array.from(cycleMap.values()).sort(compareCycleGroupsByRecency)
  const totalPnl = sellGroups.reduce((sum, group) => sum + (group.sell.pnl || 0), 0)
  return { cycleGroups, totalHoldback, totalPnl }
}

export function visibleOrphanBuys(orphanCandidates, pendingOrders) {
  const bodiesWithActiveTp = new Set(pendingOrders
    .filter(order => order.status === 'open' && order.bodyId)
    .map(order => order.bodyId))
  return orphanCandidates.filter(buy => !(buy.bodyId && bodiesWithActiveTp.has(buy.bodyId)))
}

export function searchRegimeFillGroups(history, search) {
  if (!search) return history
  const query = search.toLowerCase()
  const sellGroups = history.sellGroups.filter(group =>
    group.sell.orderId?.toLowerCase().includes(query) ||
    group.buys.some(buy => buy.orderId?.toLowerCase().includes(query)))
  const orphanCandidates = history.orphanCandidates.filter(buy =>
    buy.orderId?.toLowerCase().includes(query))
  const visibleBuys = new Set([...orphanCandidates, ...sellGroups.flatMap(group => group.buys)].map(buyPairKey))
  const visibleSells = new Set(sellGroups.map(group => sellPairKey(group.sell)))
  const baseFeeFills = history.baseFeeFills?.filter(({ fill }) => fill.side === 'buy'
    ? visibleBuys.has(buyPairKey(fill))
    : visibleSells.has(sellPairKey(fill))) || []
  return { sellGroups, orphanCandidates, ...applyBaseFees(summarizeRegimeFillGroups(sellGroups), baseFeeFills) }
}

// Chronological order for dry-run simulated orders (fill time, else placement time).
const dryRunTime = (order) => order.filledAt || order.placedAt || 0

// A dry-run sell that belongs to a celestial body (its own TP) rather than the core position.
const isDryRunBodySell = (order) =>
  Boolean(order.isBodyOwned ?? order.isSatellite) || order.type === 'satellite_tp' || order.type === 'body_tp'

function summarizeDryRunSellGroups(sellGroups) {
  const totalPnl = sellGroups.reduce((sum, group) => sum + (group.sell.pnl || 0), 0)
  const totalHoldback = sellGroups.reduce((sum, group) => sum + (group.sell.holdbackAsset || 0), 0)
  return { totalPnl, totalHoldback }
}

// Dry-run Filled Orders. The simulator's filledOrders carry no fill-ledger
// linkage (no sellOrderId/bodyId on buys), so pairing is a chronological walk:
// buys accumulate until a CORE sell consumes them; a body sell (body_tp /
// satellite_tp / body-owned) consumes nothing and is shown with no buys. The
// simulator already priced every sell (pnl / holdbackAsset), so this only
// groups rows. `pendingBuys` are the buys no core sell has consumed yet — the
// buys an open core TP is resting against. Input is never mutated.
export function deriveDryRunFillGroups(filledOrders) {
  const sorted = [...(filledOrders || [])].sort((a, b) => dryRunTime(a) - dryRunTime(b))
  const sellGroups = []
  let pendingBuys = []
  sorted.forEach(order => {
    if (order.side === 'buy') {
      pendingBuys.push(order)
    } else if (isDryRunBodySell(order)) {
      sellGroups.push({ sell: order, buys: [], key: `fill-${order.pairKey ?? order.orderId}` })
    } else {
      sellGroups.push({ sell: order, buys: pendingBuys, key: `fill-${order.pairKey ?? order.orderId}` })
      pendingBuys = []
    }
  })
  sellGroups.reverse()
  return { sellGroups, pendingBuys, ...summarizeDryRunSellGroups(sellGroups) }
}

export function searchDryRunFillGroups(history, search) {
  if (!search) return history
  const query = search.toLowerCase()
  const sellGroups = history.sellGroups.filter(group =>
    group.sell.orderId?.toLowerCase().includes(query) ||
    group.buys.some(buy => buy.orderId?.toLowerCase().includes(query)))
  return { ...history, sellGroups, ...summarizeDryRunSellGroups(sellGroups) }
}

const toEpochMs = (val) => {
  if (typeof val === 'number') return val
  if (typeof val === 'string') {
    const parsed = new Date(val).getTime()
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

/**
 * Derives chronological cumulative P&L points for the dry-run chart.
 * Live mode reads the server's pnlPoints (fill aggregates) instead.
 *
 * @param {object} [params]
 * @param {object[]} [params.dryRunFilled] - simulated filledOrders from status.dryRun.filledOrders
 * @returns {Array<{ date: Date, pnl: number, cumulative: number }>}
 */
export function deriveRegimeCumulativePnl({ dryRunFilled = [] } = {}) {
  const groups = deriveDryRunFillGroups(dryRunFilled)

  const sellGroups = groups?.sellGroups || []
  const sorted = [...sellGroups].sort((a, b) => {
    const tA = toEpochMs(a.sell?.timestamp || a.sell?.filledAt || a.sell?.placedAt)
    const tB = toEpochMs(b.sell?.timestamp || b.sell?.filledAt || b.sell?.placedAt)
    return tA - tB
  })

  let cumulativePnL = 0
  const points = []

  for (const group of sorted) {
    const sell = group.sell
    if (!sell) continue
    const pnl = typeof sell.pnl === 'number' ? sell.pnl : (sell.pnl != null ? Number(sell.pnl) : null)
    if (pnl === null || !Number.isFinite(pnl)) continue

    cumulativePnL += pnl
    const ts = toEpochMs(sell.timestamp || sell.filledAt || sell.placedAt)

    points.push({
      date: new Date(ts),
      pnl,
      cumulative: cumulativePnL,
    })
  }

  return points
}
