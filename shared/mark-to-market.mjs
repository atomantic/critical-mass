/**
 * Unrealized P&L of a held quantity at a mark price: `qty × price − cost`.
 *
 * The one formula behind the server's held-position value
 * (`valueHeldPosition` in src/ledger/apy-calculator.js) and the per-body
 * figure in the celestial tooltip, so the two can never drift apart.
 * Returns null when there is nothing held or the price is unknown, so a
 * caller can show "price unavailable" instead of a fake loss.
 *
 * @param {number|null|undefined} qty
 * @param {number|null|undefined} cost
 * @param {number|string|null|undefined} price
 * @returns {number|null}
 */
export function unrealizedAt(qty, cost, price) {
  const held = Number(qty) || 0;
  const mark = Number(price) || 0;
  if (!(held > 0) || !(mark > 0)) return null;
  return held * mark - (Number(cost) || 0);
}
