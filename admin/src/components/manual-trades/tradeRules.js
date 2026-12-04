// A sell-first recovery the operator still has to see through (issue #1034):
// its buy is live, or it left the book before covering the whole sell.
export const isOutstandingRecovery = (trade) => trade.status === 'buy_pending' || trade.status === 'buy_cancelled'
export const isPendingBodyImport = (trade) => trade.tradeType === 'buy_first' && trade.bodyIntent?.phase === 'pending'
export const needsAttention = (trade) => isOutstandingRecovery(trade) || isPendingBodyImport(trade)
export const canContinueRecovery = (trade) =>
  trade.tradeType === 'sell_first' && (trade.status === 'buy_cancelled' || trade.status === 'sell_recorded')

/** Quantity recovered by a sell-first trade's settled attempts. */
export const recoveredSize = (trade) =>
  (trade.recoveryAttempts || []).filter(a => a.outcome).reduce((sum, a) => sum + (a.filledSize || 0), 0)

export const truncId = (id) => id ? id.slice(0, 8) + '...' : '-'

/**
 * Compute match suggestions for an order from the unaccounted list.
 * Returns opposite-side orders scored by match quality.
 */
export const computeMatchSuggestions = (order, allOrders) => {
  const oppositeSide = order.side === 'buy' ? 'sell' : 'buy'
  const candidates = allOrders.filter(o => o.side === oppositeSide && o.orderId !== order.orderId)

  if (candidates.length === 0) return []

  const scored = candidates.map(c => {
    // Size similarity (40% weight)
    const maxSize = Math.max(order.totalBtc, c.totalBtc)
    const sizeSim = maxSize > 0 ? 1 - Math.abs(order.totalBtc - c.totalBtc) / maxSize : 0

    // Temporal proximity (30% weight) — closer in time is better
    const hoursDiff = Math.abs(new Date(order.time).getTime() - new Date(c.time).getTime()) / 3600000
    const timeSim = 1 / (1 + hoursDiff / 24)

    // Price relationship (20% weight) — buy < sell is preferred
    const buyPrice = order.side === 'buy' ? order.avgPrice : c.avgPrice
    const sellPrice = order.side === 'sell' ? order.avgPrice : c.avgPrice
    const priceScore = sellPrice > buyPrice ? 1 : 0.3

    // Spread (10% weight) — higher profit margin is better
    const spreadPct = buyPrice > 0 ? ((sellPrice - buyPrice) / buyPrice) * 100 : 0
    const spreadScore = Math.min(Math.max(spreadPct / 5, 0), 1) // 0-5% → 0-1

    const score = sizeSim * 0.4 + timeSim * 0.3 + priceScore * 0.2 + spreadScore * 0.1

    return { ...c, score, sizeSim, timeSim, spreadPct }
  })

  return scored.sort((a, b) => b.score - a.score).slice(0, 8)
}
