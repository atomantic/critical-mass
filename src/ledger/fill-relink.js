// @ts-check
/**
 * Rebuild a fund's buy-to-sell links so every bought unit is consumed by
 * exactly one sale or stays in the open position.
 *
 * Older sales can carry links that no longer add up to what they sold and
 * held back: body merges re-stamped their buys onto a later sale. Those sales
 * keep a booked P&L that cannot be checked against the ledger. This module
 * plans new `consumedBy` records for the buy rows only; sell rows and the open
 * position's buys are never touched. A sale whose links add up is priced from
 * them (shared/cycle-pairing.mjs), so after a rebuild the per-sale figures sum
 * to the fund's cash-basis total.
 *
 * The ledger can also hold more quantity open than the bodies do, when a sale
 * reduced its body but recorded no consumption. Given the bodies' quantity,
 * the plan lets a sale that is still short take that excess from buys the
 * ledger holds open, so the ledger's open quantity comes back to the bodies'.
 *
 * Where the ledger shows a sale taking more than had been bought by then, the
 * sale takes the earliest later buys; `lateQty` reports how much.
 *
 * With `collapse`, the whole history becomes one closed cycle: every sell row
 * and every fully consumed buy row moves to `closedCycleId`. Buys with
 * quantity still open stay where they are if they are in `openCycleId` (the
 * engine's active cycle, whose buy count limits entries) and otherwise move to
 * `carriedCycleId`, the open position carried in from before. A sale that is still short then
 * draws the remainder from reserves (`bodyReservesSoldAsset`) and loses its
 * `holdbackCostCharged` flag, so it is priced from its links like the rest.
 * Those are the only sell-row changes this module makes.
 *
 * Which buys a broken sale gets is a rule, not a fact: its surviving links
 * first, then the latest earlier buys nothing else claims, same body first.
 * Pure and side-effect-free; scripts/relink-fills.js reads and writes files.
 */
const { pairCycleFills, buyPairKey, sellPairKey, LEGACY_CONSUMPTION_KEY, SIZE_EPSILON } = require('../../shared/cycle-pairing.mjs');
const { computeRealizedFromCyclePairs } = require('./fill-ledger-realized');
const { roundAsset } = require('../regime/volatility-utils');

// A plan closes when no sale is short and no closed buy is left over by more than this.
const CLOSE_TOLERANCE = 0.000001;

/** @param {any[]} fills @returns {Map<string, number>} last fill time per order */
const lastFillTimes = (fills) => {
  const times = new Map();
  for (const f of fills) {
    const key = f.side === 'buy' ? buyPairKey(f) : sellPairKey(f);
    times.set(key, Math.max(times.get(key) || 0, new Date(f.timestamp).getTime()));
  }
  return times;
};

/** The links the pairing reads today, as quantities per sale. */
const currentLinks = (pairing) => {
  const links = new Map([...pairing.sells.keys()].map(id => [id, []]));
  for (const buy of pairing.buys.values()) {
    const entries = Object.entries(buy.consumedBy || {});
    if (entries.some(([sellId]) => sellId !== LEGACY_CONSUMPTION_KEY)) {
      for (const [sellId, qty] of entries) {
        if (sellId !== LEGACY_CONSUMPTION_KEY && links.has(sellId) && qty > 0) links.get(sellId).push({ buy, qty: Math.min(qty, buy.size) });
      }
    } else if (buy.pairedSellOrderId && links.has(buy.pairedSellOrderId)) {
      const legacyQty = buy.consumedBy?.[LEGACY_CONSUMPTION_KEY];
      links.get(buy.pairedSellOrderId).push({ buy, qty: Number.isFinite(legacyQty) ? Math.min(Math.max(legacyQty, 0), buy.size) : buy.size });
    }
  }
  return links;
};

/**
 * @param {any[]} fills - ledger rows
 * @param {string} [baseCurrency]
 * @param {{heldQty?: number, collapse?: {closedCycleId: string, carriedCycleId: string, openCycleId: string}}} [options] -
 *   heldQty: Σ open body quantity; quantity the ledger holds open beyond it may be given to
 *   sales that are short. collapse: fold the history into one closed cycle.
 * @returns {{closes: boolean, lateQty: number, reservesDrawn: number, relabeledRows: number, shortSales: Array<{orderId: string, qty: number}>, leftoverQty: number,
 *   changedBuys: Map<string, {consumedBy: Object<string, number>, sellOrderId: string|null}>,
 *   sales: Array<{orderId: string, timestamp: number, size: number, before: number|null, after: number}>,
 *   before: ReturnType<typeof computeRealizedFromCyclePairs>, after: ReturnType<typeof computeRealizedFromCyclePairs>,
 *   rows: any[]}}
 */
const planRelink = (fills, baseCurrency, { heldQty, collapse } = {}) => {
  const pairing = pairCycleFills(fills, baseCurrency);
  const times = lastFillTimes(fills);
  const links = currentLinks(pairing);
  const timeOf = (key) => times.get(key) || 0;

  // The open position's quantity stays where it is; only closed quantity moves.
  const free = new Map([...pairing.buys.values()].map(b => [b.key, b.size - b.openQty]));
  /** @type {Map<string, Map<string, number>>} */
  const assigned = new Map();
  // Quantity the ledger holds open beyond what the bodies hold.
  const open = new Map([...pairing.buys.values()].map(b => [b.key, b.openQty]));
  let openExcess = 0;
  if (Number.isFinite(heldQty)) {
    for (const qty of open.values()) openExcess += qty;
    openExcess = Math.max(0, openExcess - /** @type {number} */ (heldQty));
  }
  // A buy order can fill over days. A sale may only take what had filled by
  // the time it sold, less what earlier sales already took.
  /** @type {Map<string, Array<{at: number, size: number}>>} */
  const buyRows = new Map();
  for (const f of fills) {
    if (f.side !== 'buy') continue;
    const key = buyPairKey(f);
    (buyRows.get(key) || buyRows.set(key, []).get(key)).push({ at: new Date(f.timestamp).getTime(), size: f.size || 0 });
  }
  const filledBy = (buy, at) => (buyRows.get(buy.key) || []).reduce((sum, r) => sum + (r.at <= at ? r.size : 0), 0);
  const take = (sell, buy, want, pool = free, anyTime = false) => {
    const taken = buy.size - (free.get(buy.key) || 0) - (open.get(buy.key) || 0);
    const filled = anyTime ? buy.size : filledBy(buy, timeOf(sell.orderId));
    const qty = Math.min(want, pool.get(buy.key) || 0, filled - taken);
    if (!(qty > SIZE_EPSILON)) return 0;
    pool.set(buy.key, (pool.get(buy.key) || 0) - qty);
    const bySell = assigned.get(buy.key) || assigned.set(buy.key, new Map()).get(buy.key);
    bySell.set(sell.orderId, (bySell.get(sell.orderId) || 0) + qty);
    return qty;
  };

  // The open excess can sit in buys made after a short sale. Then a later sale
  // that already claimed one of this sale's earlier buys takes the excess
  // instead, and hands the earlier buy over.
  const swapInOpenExcess = (sell, wanted) => {
    const soldAt = timeOf(sell.orderId);
    let want = wanted;
    for (const earlier of latestFirst) {
      if (!(filledBy(earlier, soldAt) > 0)) continue;
      for (const [laterId, claimed] of assigned.get(earlier.key) || []) {
        if (!(want > SIZE_EPSILON)) return wanted - want;
        const later = pairing.sells.get(laterId);
        if (!later || timeOf(laterId) <= soldAt) continue;
        let give = Math.min(want, claimed);
        for (const openBuy of latestFirst) {
          if (!(give > SIZE_EPSILON)) break;
          const qty = take(later, openBuy, give, open);
          if (!(qty > 0)) continue;
          const bySell = /** @type {Map<string, number>} */ (assigned.get(earlier.key));
          bySell.set(laterId, (bySell.get(laterId) || 0) - qty);
          if (!((bySell.get(laterId) || 0) > SIZE_EPSILON)) bySell.delete(laterId);
          bySell.set(sell.orderId, (bySell.get(sell.orderId) || 0) + qty);
          give -= qty;
          want -= qty;
        }
      }
    }
    return wanted - want;
  };

  const sells = [...pairing.sells.values()].filter(s => !s.untrackedSell).sort((a, b) => timeOf(a.orderId) - timeOf(b.orderId));
  const latestFirst = [...pairing.buys.values()].sort((a, b) => timeOf(b.key) - timeOf(a.key));
  const shortSales = [];
  let lateQty = 0;
  // collapse only: sell order → its new bodyReservesSoldAsset
  /** @type {Map<string, number>} */
  const fromReserves = new Map();
  let reservesDrawn = 0;
  for (const sell of sells) {
    let want = Math.max(0, sell.size + sell.holdback - sell.reservesSold);
    // Its own surviving links first, oldest buy first. A link to quantity bought
    // after the sale (a sell-first flip, or an earlier last-resort take) is kept
    // and reported, so an applied plan reads back unchanged.
    for (const link of links.get(sell.orderId).sort((a, b) => timeOf(a.buy.key) - timeOf(b.buy.key))) {
      const inTime = take(sell, link.buy, Math.min(want, link.qty));
      const late = take(sell, link.buy, Math.min(want - inTime, link.qty - inTime), free, true);
      want -= inTime + late;
      lateQty += late;
    }
    for (const sameBody of [true, false]) {
      for (const buy of latestFirst) {
        if (!(want > SIZE_EPSILON)) break;
        if (sameBody && (!sell.bodyId || buy.bodyId !== sell.bodyId)) continue;
        want -= take(sell, buy, want);
      }
    }
    for (const sameBody of [true, false]) {
      for (const buy of latestFirst) {
        if (!(want > SIZE_EPSILON) || !(openExcess > SIZE_EPSILON)) break;
        if (sameBody && (!sell.bodyId || buy.bodyId !== sell.bodyId)) continue;
        const taken = take(sell, buy, Math.min(want, openExcess), open);
        want -= taken;
        openExcess -= taken;
      }
    }
    if (want > SIZE_EPSILON && openExcess > SIZE_EPSILON) {
      const swapped = swapInOpenExcess(sell, Math.min(want, openExcess));
      want -= swapped;
      openExcess -= swapped;
    }
    // Last resort: the ledger shows this sale taking more than had been bought
    // by then (holdback booked ahead of its buys). Take the earliest later buys
    // and report the quantity, so the plan still closes.
    if (want > CLOSE_TOLERANCE) {
      for (const pool of [free, open]) {
        for (let i = latestFirst.length - 1; i >= 0 && want > SIZE_EPSILON; i--) {
          const cap = pool === open ? Math.min(want, openExcess) : want;
          const taken = take(sell, latestFirst[i], cap, pool, true);
          want -= taken;
          lateQty += taken;
          if (pool === open) openExcess -= taken;
        }
      }
    }
    if (want > CLOSE_TOLERANCE && collapse) {
      fromReserves.set(sell.orderId, roundAsset(want + sell.reservesSold));
      reservesDrawn += want;
      want = 0;
    }
    if (want > CLOSE_TOLERANCE) shortSales.push({ orderId: sell.orderId, qty: roundAsset(want) });
  }
  let leftoverQty = 0;
  for (const qty of free.values()) leftoverQty += qty;

  // New consumedBy per buy order, written only where the links the pairing
  // reads today differ from the plan.
  /** @type {Map<string, Object<string, number>>} */
  const effective = new Map();
  for (const [sellId, sellLinks] of links) {
    for (const { buy, qty } of sellLinks) effective.set(buy.key, { ...effective.get(buy.key), [sellId]: roundAsset(qty) });
  }
  const changedBuys = new Map();
  for (const buy of pairing.buys.values()) {
    const next = Object.fromEntries([...(assigned.get(buy.key) || [])].map(([sellId, qty]) => [sellId, roundAsset(qty)]));
    const now = effective.get(buy.key) || {};
    const same = Object.keys(next).length === Object.keys(now).length
      && Object.entries(next).every(([sellId, qty]) => Math.abs((now[sellId] ?? -1) - qty) <= SIZE_EPSILON);
    if (same) continue;
    const lastSale = Object.keys(next).sort((a, b) => timeOf(a) - timeOf(b)).pop() || null;
    // A partly open buy keeps its stamp: it names the take-profit still resting.
    changedBuys.set(buy.key, { consumedBy: next, sellOrderId: (open.get(buy.key) || 0) > SIZE_EPSILON ? null : lastSale });
  }

  const cycleOf = (f) => {
    const { closedCycleId, carriedCycleId, openCycleId } = /** @type {any} */ (collapse);
    if (f.side !== 'buy' || !((open.get(buyPairKey(f)) || 0) > SIZE_EPSILON)) return closedCycleId;
    return f.cycleId === openCycleId ? openCycleId : carriedCycleId;
  };
  let relabeledRows = 0;
  const rows = fills.map((f) => {
    const change = f.side === 'buy' ? changedBuys.get(buyPairKey(f)) : null;
    const reservesSold = f.side === 'sell' ? fromReserves.get(sellPairKey(f)) : undefined;
    const cycleId = collapse && (f.side === 'buy' || f.side === 'sell') ? cycleOf(f) : f.cycleId;
    if (!change && reservesSold === undefined && cycleId === f.cycleId) return f;
    const row = { ...f, cycleId };
    if (cycleId !== f.cycleId) relabeledRows += 1;
    if (change) {
      row.consumedBy = { ...change.consumedBy };
      if (change.sellOrderId) row.sellOrderId = change.sellOrderId;
    }
    if (reservesSold !== undefined) {
      row.bodyReservesSoldAsset = reservesSold;
      delete row.holdbackCostCharged;
    }
    return row;
  });

  const after = pairCycleFills(rows, baseCurrency);
  const sales = sells.map(s => ({
    orderId: s.orderId, timestamp: timeOf(s.orderId), size: s.size, before: s.pnl, after: after.sells.get(s.orderId)?.pnl ?? 0,
  }));
  return {
    closes: shortSales.length === 0 && Math.abs(leftoverQty) <= CLOSE_TOLERANCE,
    shortSales,
    leftoverQty: roundAsset(leftoverQty),
    lateQty: roundAsset(lateQty),
    reservesDrawn: roundAsset(reservesDrawn),
    relabeledRows,
    changedBuys,
    sales,
    before: computeRealizedFromCyclePairs(fills, baseCurrency),
    after: computeRealizedFromCyclePairs(rows, baseCurrency),
    rows,
  };
};

module.exports = { planRelink };
