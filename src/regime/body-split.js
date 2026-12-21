// @ts-check
'use strict';

/**
 * Operator body split: divide one celestial body's buys into two bodies so
 * each gets its own take-profit. The reverse of a manual roll-up. Pure: plans
 * and applies the data change; the caller (regime-operator-actions) cancels
 * the old TP, places the two new ones and re-annotates the moved buys.
 *
 * A body's buys are its `buyOrders` tranches, grouped by order id into split
 * units and sorted by price (cheapest first), so every split point draws one
 * line: the cheaper buys move to a new body and the rest stay. Each unit
 * carries its OPEN quantity (size − consumedQty, the part earlier sales did not
 * take) and the matching share of its cost. Untracked parts of the body (no
 * measured tranche, the synthetic 'core-migration' tranche) are never moved:
 * they stay on the original body, which takes the remainder of the body's
 * quantity and cost so the two halves always sum to the original exactly.
 */

const { roundAsset, roundUSDC } = require('./volatility-utils');
const { classifyTier, generateBodyId } = require('./celestial-hierarchy');

/** @typedef {import('./celestial-hierarchy').CelestialBody} CelestialBody */
/**
 * @typedef {object} SplitUnit
 * @property {string} orderId
 * @property {number} price - Weighted price of the order's tranches in this body
 * @property {number} assetQty - Open quantity
 * @property {number} costBasis - Open cost
 * @property {number} filledAt
 */
/**
 * @typedef {object} SplitHalf
 * @property {number} assetQty
 * @property {number} costBasis
 * @property {number} avgPrice
 * @property {string} tier
 * @property {string[]} orderIds - Split units moving to this half (none are listed for the untracked remainder)
 */

/** @param {CelestialBody['buyOrders']} [entries] */
const measuredEntries = (entries) => (entries || []).filter((entry) => (
  entry && entry.orderId && entry.orderId !== 'core-migration' && Number(entry.assetQty) > 0
));

/**
 * The body's split units, cheapest first.
 * @param {CelestialBody} body
 * @param {(orderId: string) => number} [legacyConsumedFraction] - Consumed share for a tranche recorded before consumedQty existed
 * @returns {SplitUnit[]}
 */
const listSplitUnits = (body, legacyConsumedFraction = () => 0) => {
  /** @type {Map<string, {orderId: string, assetQty: number, costBasis: number, priceQty: number, filledAt: number}>} */
  const byOrder = new Map();
  for (const entry of measuredEntries(body.buyOrders)) {
    const orderId = /** @type {string} */ (entry.orderId);
    const size = Number(entry.assetQty);
    const consumed = Number.isFinite(entry.consumedQty)
      ? Math.min(Math.max(Number(entry.consumedQty), 0), size)
      : size * Math.min(Math.max(Number(legacyConsumedFraction(orderId)) || 0, 0), 1);
    const open = size - consumed;
    if (!(open > 0)) continue;
    const fullCost = Number(entry.sizeUsdc) > 0 ? Number(entry.sizeUsdc) : (Number(entry.price) || 0) * size;
    const unit = byOrder.get(orderId) || { orderId, assetQty: 0, costBasis: 0, priceQty: 0, filledAt: Number(entry.filledAt) || 0 };
    unit.assetQty += open;
    unit.costBasis += fullCost * (open / size);
    unit.priceQty += (Number(entry.price) || 0) * open;
    byOrder.set(orderId, unit);
  }
  return [...byOrder.values()]
    .map(({ priceQty, ...unit }) => ({ ...unit, price: unit.assetQty > 0 ? priceQty / unit.assetQty : 0 }))
    .sort((a, b) => (a.price - b.price) || (a.filledAt - b.filledAt));
};

/**
 * Totals of the two halves when the cheapest `cut` units move to the new body.
 * Unit sums are scaled down when the tranches claim more than the body holds,
 * and the original body keeps the exact remainder.
 * @param {CelestialBody} body
 * @param {SplitUnit[]} units - From listSplitUnits
 * @param {Set<string>} movedIds - Order ids moving to the new body
 * @param {number} maxUsdcDeployed - For tier classification
 * @returns {{moved: SplitHalf, kept: SplitHalf} | {error: string}}
 */
const planSplitHalves = (body, units, movedIds, maxUsdcDeployed) => {
  const moved = units.filter((u) => movedIds.has(u.orderId));
  if (moved.length === 0 || moved.length === units.length) {
    return { error: 'Each half needs at least one buy' };
  }
  const sum = (/** @type {SplitUnit[]} */ list, /** @type {'assetQty'|'costBasis'} */ key) => list.reduce((s, u) => s + u[key], 0);
  const qtyScale = Math.min(1, body.assetQty / sum(units, 'assetQty'));
  const costScale = Math.min(1, body.costBasis / sum(units, 'costBasis'));
  const movedQty = roundAsset(sum(moved, 'assetQty') * qtyScale);
  const movedCost = roundUSDC(sum(moved, 'costBasis') * costScale);
  const keptQty = roundAsset(body.assetQty - movedQty);
  const keptCost = roundUSDC(body.costBasis - movedCost);
  if (!(movedQty > 0) || !(keptQty > 0) || !(movedCost > 0) || !(keptCost > 0)) {
    return { error: 'Split would leave a half with no quantity or cost' };
  }
  /** @returns {SplitHalf} */
  const half = (assetQty, costBasis, orderIds) => ({
    assetQty, costBasis, avgPrice: costBasis / assetQty,
    tier: classifyTier(costBasis, maxUsdcDeployed).name, orderIds,
  });
  return {
    moved: half(movedQty, movedCost, moved.map((u) => u.orderId)),
    kept: half(keptQty, keptCost, units.filter((u) => !movedIds.has(u.orderId)).map((u) => u.orderId)),
  };
};

/**
 * Suggested split points: the number of cheapest units that move.
 * - `count`: half the buys
 * - `value`: the cut whose moved cost is closest to half the total
 * - `price`: the buys priced below the body's average cost
 * @param {SplitUnit[]} units
 * @param {number} avgPrice
 * @returns {{count: number, value: number, price: number}|null} null when fewer than two units
 */
const suggestSplitCuts = (units, avgPrice) => {
  const n = units.length;
  if (n < 2) return null;
  const clamp = (/** @type {number} */ k) => Math.min(Math.max(k, 1), n - 1);
  const total = units.reduce((s, u) => s + u.costBasis, 0);
  let value = 1;
  let best = Infinity;
  let running = 0;
  for (let k = 1; k < n; k++) {
    running += units[k - 1].costBasis;
    const gap = Math.abs(running - total / 2);
    if (gap < best) { best = gap; value = k; }
  }
  return {
    count: clamp(Math.floor(n / 2)),
    value,
    price: clamp(units.filter((u) => u.price < avgPrice).length),
  };
};

/**
 * Apply a planned split: `body` becomes the kept half and a new body holding
 * the moved tranches is returned. TP fields are cleared on both; the caller
 * places the two TPs. Manual and recovery targets are dropped so the caller
 * sets the new targets.
 * @param {CelestialBody} body
 * @param {{moved: SplitHalf, kept: SplitHalf}} plan - From planSplitHalves
 * @param {number} [now]
 * @returns {CelestialBody} The new body
 */
const applyBodySplit = (body, { moved, kept }, now = Date.now()) => {
  const movedIds = new Set(moved.orderIds);
  const isMoved = (/** @type {{orderId?: string}} */ entry) => Boolean(entry?.orderId && movedIds.has(entry.orderId));
  /** @type {CelestialBody} */
  const created = {
    id: generateBodyId(moved.orderIds[0]),
    tier: moved.tier,
    assetQty: moved.assetQty,
    costBasis: moved.costBasis,
    avgPrice: moved.avgPrice,
    tpOrderId: null,
    tpPrice: 0,
    assetOnOrder: 0,
    createdAt: now,
    lastMergedAt: now,
    sourceOrderIds: (body.sourceOrderIds || []).filter((id) => movedIds.has(id)),
    buyOrders: (body.buyOrders || []).filter(isMoved),
    mergeCount: 0,
    ...(body.consumedCostFraction != null && { consumedCostFraction: body.consumedCostFraction }),
  };
  body.assetQty = kept.assetQty;
  body.costBasis = kept.costBasis;
  body.avgPrice = kept.avgPrice;
  body.tier = kept.tier;
  body.sourceOrderIds = (body.sourceOrderIds || []).filter((id) => !movedIds.has(id));
  body.buyOrders = (body.buyOrders || []).filter((entry) => !isMoved(entry));
  body.tpOrderId = null;
  body.tpPrice = 0;
  body.assetOnOrder = 0;
  body.lastMergedAt = now;
  for (const target of [body, created]) {
    delete target.manualTpPct;
    delete target.recovery;
    delete target._maxTpPct;
    delete target._overrideTpPct;
    delete target._tpMayCross;
  }
  return created;
};

module.exports = { listSplitUnits, planSplitHalves, suggestSplitCuts, applyBodySplit };
