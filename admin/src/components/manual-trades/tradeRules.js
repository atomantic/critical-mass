import { SIZE_EPSILON } from '../../../../shared/cycle-pairing.mjs'

// A sell-first recovery the operator still has to see through (issue #1034):
// its buy is unconfirmed, live, or left the book before covering the whole sell.
export const isPendingRecoveryIntent = (trade) =>
  trade.tradeType === 'sell_first' && trade.status !== 'dismissed' && Boolean(trade.recoveryIntent)
export const isOutstandingRecovery = (trade) =>
  trade.status === 'buy_pending' || trade.status === 'buy_cancelled' || isPendingRecoveryIntent(trade)
export const isPendingBodyImport = (trade) => trade.tradeType === 'buy_first' && trade.bodyIntent?.phase === 'pending'
export const needsAttention = (trade) => isOutstandingRecovery(trade) || isPendingBodyImport(trade)
export const canContinueRecovery = (trade) =>
  trade.tradeType === 'sell_first' && !trade.recoveryIntent && (trade.status === 'buy_cancelled' || trade.status === 'sell_recorded')

// The records the server lets the operator delete (issue #3089): a pair, a
// recorded sell or a dismissed trade, never one whose buy may be live.
export const canDeleteTrade = (trade) =>
  trade.status !== 'buy_pending' && !trade.recoveryIntent &&
  (trade.tradeType === 'paired' || trade.status === 'sell_recorded' || trade.status === 'dismissed')

/** Quantity recovered by a sell-first trade's settled attempts. */
export const recoveredSize = (trade) =>
  (trade.recoveryAttempts || []).filter(a => a.outcome).reduce((sum, a) => sum + (a.filledSize || 0), 0)

export const truncId = (id) => id ? id.slice(0, 8) + '...' : '-'

/**
 * A tracked trade's P&L cell (issue #3088). `realizedPnl` is the server's
 * cycle-pairing figure for the trade's sell, net of fees: the number Filled
 * Orders shows. A paired trade shows only that. A trade the pairing does not
 * price (a sell-first recovery's foreign sell) keeps the price spread, marked
 * as before fees.
 * @returns {{pnl: number|null, pnlTitle: string|undefined}}
 */
export const trackedTradePnl = (trade) => {
  if (trade.status !== 'completed') return { pnl: null, pnlTitle: undefined }
  if (trade.realizedPnlUnavailable) return { pnl: null, pnlTitle: 'Realized P&L unavailable: the fill ledger could not be read' }
  if (typeof trade.realizedPnl === 'number') return { pnl: trade.realizedPnl, pnlTitle: 'Realized P&L after fees, as in Filled Orders' }
  if (trade.tradeType === 'paired' || !trade.buyPrice || !trade.sellPrice) return { pnl: null, pnlTitle: undefined }
  return {
    pnl: (trade.sellPrice - trade.buyPrice) * (trade.sellSize || trade.buySize),
    pnlTitle: 'Price spread before fees',
  }
}

/**
 * Sizes of a candidate pair (issue #3088), with the same tolerance the server
 * uses to decide the pair is mismatched. `buyRemainder` is what a larger buy
 * keeps after the sale; `sellExcess` is what a larger sell sold beyond the buy.
 */
export const pairRemainder = (order, match) => {
  const buy = order.side === 'buy' ? order : match
  const sell = order.side === 'sell' ? order : match
  const diff = (buy.totalBtc || 0) - (sell.totalBtc || 0)
  return {
    buyRemainder: diff > SIZE_EPSILON ? diff : 0,
    sellExcess: -diff > SIZE_EPSILON ? -diff : 0,
  }
}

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
