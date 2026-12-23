import { sellPairKey, quoteOf, pairCycleFills } from './cycle-pairing.mjs';

// Pure P&L decoration for the Transactions (Regime) view.
//
// Every number here comes from the shared cycle pairing (shared/cycle-pairing.mjs
// pairCycleFills), the same rule set behind the server's
// computeRealizedFromCyclePairs (src/ledger/fill-ledger-realized.js) and the Filled
// Orders totals. This module prices nothing itself: no running position, no
// average cost, no cost-basis fallback, and no untracked-sell check of its own
// (pairCycleFills already zeroes a sell flagged untrackedSell).
//
// The engine writes server-annotated bodyPnl/satellitePnl/bodyHoldbackAsset
// identically to EVERY partial-fill row of the same orderId (see
// src/ledger/fill-ledger-booking.js and the project AGENTS.md P&L section:
// "don't sum bodyPnl across an orderId's partial fill rows — it multiplies
// pnl by N"). Summing per row would therefore multiply Total P&L and
// Holdback by the number of partial fills for any TP that filled in N
// pieces. The pairing takes each annotation ONCE per orderId and this module
// prorates it across that order's partial rows, so:
//   - per-row display shows a fair (prorated) share instead of the whole
//     order's value repeated on every partial, and
//   - summing the prorated shares across all rows of an order reproduces
//     exactly the single order total (not N× it), so Σ row pnl equals
//     pairCycleFills().realizedPnL and Σ row holdback equals realizedAssetPnL.
//
// Exported as a standalone pure function (no React) so it can be unit
// tested directly.
function isChronological(fills) {
  let prev = -Infinity
  for (let i = 0; i < fills.length; i++) {
    const ts = fills[i].timestamp
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < prev) return false
    prev = ts
  }
  return true
}

/**
 * @param {any[]} fills
 * @param {string} [baseCurrency]
 * @param {import('./cycle-pairing.mjs').CyclePairing} [precomputedPairing]
 */
export function computeFillsWithPnL(fills, baseCurrency = '', precomputedPairing = undefined) {
  const ordered = isChronological(fills)
  // Pair over ALL fills (not just the currently-filtered subset), in
  // chronological order, so orderId aggregation matches the totals.
  const chronological = ordered ? fills : [...fills].sort((a, b) => a.timestamp - b.timestamp)

  const { sells } = ordered && precomputedPairing
    ? precomputedPairing
    : pairCycleFills(chronological, baseCurrency)

  return chronological.map(fill => {
    const order = fill.side === 'sell' ? sells.get(sellPairKey(fill)) : undefined
    if (!order) return { ...fill, pnl: null, holdbackAsset: null, holdbackValue: null }
    // This partial fill's share of its order's total sell value. Used to
    // prorate once-per-orderId totals across partial rows so the per-row
    // values sum back to the single order total (not N× it).
    const fillShare = order.quote > 0 ? quoteOf(fill) / order.quote : 1
    // null when the sell is unpriced (no annotation, no linked buys) or is a
    // foreign sell that closed no cycle.
    const pnl = order.pnl == null ? null : order.pnl * fillShare
    // Holdback is net of reserves a stale TP sold beyond its body (#770), so
    // this page's holdback total matches the server's realizedAssetPnL;
    // negative when the sale drew reserves down.
    const netHoldbackTotal = order.holdback - order.reservesSold
    const holdbackAsset = netHoldbackTotal !== 0 ? netHoldbackTotal * fillShare : null
    // Market valuation is applied to the returned page with the latest price.
    return { ...fill, pnl, holdbackAsset, holdbackValue: null }
  })
}
