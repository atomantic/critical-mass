// @ts-check
/**
 * Fill ledger realized-P&L derivation (issue #1613).
 *
 * Pure, read-only functions over the ledger's fill rows: the cycle-pair
 * source of truth (`computeRealizedFromCyclePairs`) behind
 * position.realizedPnL / realizedAssetPnL / heldOpenAssetQty. It does
 * not mutate a fill. `createFillLedger` (fill-ledger.js) owns the fills Map and the
 * ledgerVersion memoization, and exposes both under its unchanged method
 * names.
 *
 * The `consumedBy` record helpers are re-exported from shared/cycle-pairing.mjs
 * for the ledger's consumption store.
 *
 * Accounting-critical: read the P&L model in AGENTS.md and
 * docs/pnl-architecture.md before changing anything here.
 */

const { roundAsset, roundUSDC } = require('../regime/volatility-utils');
// Canonical cycle pairing shared with the admin Filled Orders view (issue #697).
const { pairCycleFills, mergeConsumedBy, sumConsumedBy, sumBaseFeeCashflow } = require('../../shared/cycle-pairing.mjs');

/**
 * @typedef {import('../types').Fill} Fill
 */

/**
 * Source-of-truth derivation: walk the ledger by buy↔sell pairing and sum
 * per-cycle outcomes. The engine's contract is buy(n)→sell(1) per cycle:
 * every buy gets a sellOrderId stamp when its TP is *placed* (for
 * crash-resilient linkage); the buy only counts as closed once that sell
 * order has fills in this ledger.
 *
 * Pairing and per-sell pnl/holdback are shared/cycle-pairing.mjs
 * (pairCycleFills) — the same rules the dashboard's Filled Orders view uses
 * (issue #697):
 *   - Annotated sells: bodyPnl/satellitePnl, taken once per orderId. The
 *     engine prorates body cost basis when a TP sells less than full body
 *     content, so the annotation reflects the prorated calc.
 *   - Other paired sells: match net proceeds and linked buy cost on the
 *     covered quantity. A shortfall beyond size tolerance remains unpaired.
 *   - Buys pair by sellOrderId; an orphaned sellOrderId (re-placed TP) is
 *     redirected via bodyId to that body's latest filled sell.
 *
 *   realizedPnL          = Σ per-sell pnl, over sells not flagged `untrackedSell`
 *                          (the pairing prices a flagged sell as pnl null,
 *                          holdback 0, reservesSold 0, whatever it carries)
 *   realizedAssetPnL     = base-asset fee cashflow + Σ holdback per sell (zero for a partly covered
 *                          unannotated sale, otherwise its holdback annotation
 *                          or max(0, Σ paired_buy_size − sell_size))
 *                          − Σ bodyReservesSoldAsset (a stale TP that sold
 *                          more than its body held drew the excess out of
 *                          reserves — issue #770)
 *   heldOpenAssetQty     = per buy order, the open base quantity (used only by
 *                          position coverage), Σ pairing.buys openQty:
 *                          - with a `consumedBy` record (issue #607):
 *                            size − Σ consumedBy — the unsold remainder of a
 *                            partly-sold order stays held; invalid or negative
 *                            entries are dropped (a record with none left is legacy)
 *                          - otherwise (legacy): full size × (1 − consumedCostFraction)
 *                            when sellOrderId is absent or has no sell fills yet,
 *                            unless the pairing redirected it onto an unannotated
 *                            sell (its quantity is then already booked on that sell).
 *                            sellOrderId is stamped at TP placement, so the stamp
 *                            alone does not close a buy; consumedCostFraction is
 *                            the share already realized by partial TP fills (#128)
 *                          A consumed remainder of SIZE_EPSILON or less is dust (0).
 *   ledgerNetAsset       = Σ buy size − Σ sell size over the whole ledger,
 *                          plus base-asset fee cashflow (a CRO/BTC fee the
 *                          exchange took out of the fill; quote fees are not
 *                          base and do not move this)
 *   untrackedSellQty     = Σ size of sell orders annotated `untrackedSell`
 *                          (foreign sells — manual/tooling — that closed no
 *                          cycle; issues #672/#750). Already inside
 *                          ledgerNetAsset; broken out so position coverage
 *                          can attribute the gap they open instead of the
 *                          engine guessing which holding they drew down.
 *
 * Every body sale records sold + booked holdback as consumed, so wherever
 * sells were booked with `consumedBy` records,
 * `ledgerNetAsset == heldOpenAssetQty + realizedAssetPnL` holds by
 * construction — the position-coverage identity, from the ledger alone.
 * Legacy boolean closure is what can break it (a partly-sold order read as
 * fully closed).
 *
 * Reserves (realizedAssetPnL) are zero-cost: the sale that created them is
 * charged their purchase cost, so realizedPnL is the quote currency gained.
 *
 * Side-effect-free — safe to call on every status emit and state save.
 * @param {Map<string, Fill>|Fill[]} fills - the ledger rows; `.values()` must
 *   yield a fresh iterator on every call
 * @param {string} [baseCurrency] - Fund base, used to distinguish fees in other assets
 * @returns {{realizedPnL: number, realizedAssetPnL: number, heldOpenAssetQty: number, ledgerNetAsset: number, unpairedSellQty: number, untrackedSellQty: number}}
 */
const computeRealizedFromCyclePairs = (fills, baseCurrency) => {
  // Pairing and per-sell pnl/holdback come from the shared rule set the
  // dashboard's Filled Orders rows also use (issue #697), so the Position
  // card and the Filled Orders grand total can never disagree.
  const pairing = pairCycleFills(fills.values(), baseCurrency);

  // Held-open quantity is each paired buy's `openQty`
  // (shared/cycle-pairing.mjs), so the server and the Filled Orders view
  // close a buy by the same rule.
  let heldOpenAssetQty = 0;
  for (const buy of pairing.buys.values()) heldOpenAssetQty += buy.openQty;

  // Net the rows in ledger order: summing all buys before subtracting sells can
  // round away a satoshi-sized residual on a high-unit asset.
  let ledgerNetAsset = 0;
  for (const f of fills.values()) {
    if (f.side === 'buy') ledgerNetAsset += f.size || 0;
    else if (f.side === 'sell') ledgerNetAsset -= f.size || 0;
  }

  // Foreign sells (issues #672/#750): the pairing folds the flag per order (a
  // row ingested after annotateFillsByOrderId ran carries none, yet belongs to
  // the same foreign order), so every row of a flagged order counts.
  let untrackedSellQty = 0;
  for (const sell of pairing.sells.values()) if (sell.untrackedSell) untrackedSellQty += sell.size;

  // A fee paid in the base asset left the account without a sell. The signed
  // cashflow is negative. It comes out of reserves (zero-cost asset) and out
  // of the ledger net together, so the coverage identity stays flat and the
  // exchange balance matches. Quote-currency fees are not in this sum.
  const baseFees = sumBaseFeeCashflow(fills.values(), baseCurrency);
  ledgerNetAsset += baseFees;

  return {
    realizedPnL: roundUSDC(pairing.realizedPnL),
    realizedAssetPnL: roundAsset(pairing.realizedAssetPnL + baseFees),
    heldOpenAssetQty: roundAsset(heldOpenAssetQty),
    ledgerNetAsset: roundAsset(ledgerNetAsset),
    unpairedSellQty: roundAsset(pairing.unpairedSellQty),
    untrackedSellQty: roundAsset(untrackedSellQty),
  };
};

/**
 * Per-sell realized P&L from the same cycle pairing, for the named sell
 * orders (issue #3088). The value is the one Filled Orders shows for that sell
 * (net of fees); null when the pairing prices no P&L for it (unpaired or a
 * foreign/manual sell). Sells absent from the ledger are omitted.
 * @param {Map<string, Fill>|Fill[]} fills
 * @param {Iterable<string>} sellOrderIds
 * @param {string} [baseCurrency]
 * @returns {Map<string, number|null>}
 */
const realizedPnlBySell = (fills, sellOrderIds, baseCurrency) => {
  const { sells } = pairCycleFills(fills.values(), baseCurrency);
  /** @type {Map<string, number|null>} */
  const result = new Map();
  for (const orderId of sellOrderIds) {
    const sell = sells.get(orderId);
    // Unrounded, like the Filled Orders row, so both format the same number.
    if (sell) result.set(orderId, sell.pnl);
  }
  return result;
};

module.exports = {
  sumConsumedBy,
  mergeConsumedBy,
  computeRealizedFromCyclePairs,
  realizedPnlBySell,
};
