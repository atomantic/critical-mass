// @ts-check
/**
 * What a fund bought lately, and what the Minimum Buy and Daily Buy Limit
 * settings make of it. Pure: no I/O, no logging, no clock. Only filled buys
 * count, at their cost with fees; sales never change either record.
 */

const { buyFillCost, isBodyOwnedFill } = require('../../shared/cycle-pairing.mjs');
const { floorToCent } = require('./regime-pure-helpers');
const { roundUSDC } = require('./volatility-utils');

/** @typedef {{startedAt: number, boughtUsdc: number, lastBuyAt: number|null}} MinimumBuyWindow */
/** @typedef {{at: number, usdc: number}} BuyBucket  `at` is the END of its 5-minute bucket */

const DAY_MS = 86_400_000;
const BUCKET_MS = 300_000;
/** Share of the amount a window may miss and still be met: a fill can land slightly under its limit price. */
const MET_TOLERANCE = 0.005;

/** @param {number} at */
const bucketEnd = (at) => Math.ceil(at / BUCKET_MS) * BUCKET_MS;

/** @param {number} end - A bucket's `at` @param {number} now */
const isInLastDay = (end, now) => end > now - DAY_MS;

/**
 * Add a buy to its bucket. Fills can arrive out of time order, so the list is
 * not sorted.
 * @param {BuyBucket[]} buckets
 * @param {{usdc: number, at: number}} buy
 */
const addToBucket = (buckets, { usdc, at }) => {
  const end = bucketEnd(at);
  const bucket = buckets.find((b) => b.at === end);
  if (bucket) bucket.usdc += usdc;
  else buckets.push({ at: end, usdc });
};

/**
 * What the window still has to buy, to the cent.
 * @param {MinimumBuyWindow} window
 * @param {number} amountUsdc
 * @returns {number}
 */
const minimumBuyShortfall = (window, amountUsdc) => Math.max(0, roundUSDC(amountUsdc - window.boughtUsdc));

/**
 * Start, keep, restart or drop the Minimum Buy window. A met window restarts
 * at the buy that met it. It is met when less than one minimum order is
 * missing, because no order could buy the rest.
 * @param {MinimumBuyWindow|null|undefined} window
 * @param {{enabled: boolean, amountUsdc: number, minSize: number, now: number}} settings
 * @returns {MinimumBuyWindow|null} The same object when nothing changed
 */
const settleMinimumBuyWindow = (window, { enabled, amountUsdc, minSize, now }) => {
  if (!enabled) return null;
  if (!window) return { startedAt: now, boughtUsdc: 0, lastBuyAt: null };
  const met = minimumBuyShortfall(window, amountUsdc) < Math.max(minSize, amountUsdc * MET_TOLERANCE);
  return met ? { startedAt: window.lastBuyAt ?? now, boughtUsdc: 0, lastBuyAt: null } : window;
};

/**
 * Record a filled buy in the window and in the 24-hour list. Call it once for
 * each newly booked amount, with the time of the fill. A null list stays null:
 * it is seeded later from the ledger, which already holds this fill.
 * @param {{minimumBuy?: MinimumBuyWindow|null, recentBuys?: BuyBucket[]|null}} positionState
 * @param {{usdc: number, at: number}} buy
 * @returns {void}
 */
const recordFilledBuy = (positionState, { usdc, at }) => {
  const window = positionState.minimumBuy;
  if (window && at >= window.startedAt) {
    window.boughtUsdc += usdc;
    window.lastBuyAt = Math.max(window.lastBuyAt ?? at, at);
  }
  if (positionState.recentBuys) {
    addToBucket(positionState.recentBuys, { usdc, at });
    const newest = Math.max(...positionState.recentBuys.map((b) => b.at));
    positionState.recentBuys = positionState.recentBuys.filter((b) => b.at >= newest - DAY_MS);
  }
};

/**
 * The 24-hour list a fund starts with, from the buys its ledger has booked to
 * a body.
 * @param {Iterable<import('../types').Fill>} fills
 * @param {string} baseCurrency
 * @param {number} now
 * @returns {BuyBucket[]}
 */
const seedRecentBuys = (fills, baseCurrency, now) => {
  /** @type {BuyBucket[]} */
  const buckets = [];
  for (const fill of fills) {
    if (fill.side !== 'buy' || !isBodyOwnedFill(fill) || !isInLastDay(bucketEnd(fill.timestamp), now)) continue;
    addToBucket(buckets, { usdc: buyFillCost(fill, baseCurrency), at: fill.timestamp });
  }
  return buckets;
};

/**
 * Cost of the buys filled in the last 24 hours. A buy leaves the total up to 5
 * minutes late, never early.
 * @param {BuyBucket[]|null|undefined} recentBuys
 * @param {number} now
 * @returns {number}
 */
const boughtInLastDay = (recentBuys, now) =>
  (recentBuys ?? []).reduce((sum, bucket) => (isInLastDay(bucket.at, now) ? sum + bucket.usdc : sum), 0);

/**
 * What counts against the Daily Buy Limit: the last 24 hours of buys and the
 * bids now resting.
 * @param {{recentBuys?: BuyBucket[]|null, pendingEntryOrders?: Array<{sizeUsdc: number}>}} positionState
 * @param {number} now
 * @returns {number}
 */
const dailyBuyUsed = (positionState, now) => boughtInLastDay(positionState.recentBuys, now)
  + (positionState.pendingEntryOrders ?? []).reduce((sum, order) => sum + (order.sizeUsdc || 0), 0);

/**
 * What the Daily Buy Limit still allows, after the last 24 hours of buys and
 * the bids now resting. Rounded down to the cent. Compare an order's size with
 * this value: adding the parts up again can pass the limit by float error and
 * refuse an order that was trimmed to it.
 * @param {{recentBuys?: BuyBucket[]|null, pendingEntryOrders?: Array<{sizeUsdc: number}>}} positionState
 * @param {number} limitUsdc - 0 is no limit
 * @param {number} now
 * @returns {number}
 */
const dailyBuyAllowance = (positionState, limitUsdc, now) =>
  (limitUsdc > 0 ? floorToCent(Math.max(0, limitUsdc - dailyBuyUsed(positionState, now))) : Infinity);

module.exports = {
  settleMinimumBuyWindow, minimumBuyShortfall, recordFilledBuy, seedRecentBuys, boughtInLastDay, dailyBuyUsed,
  dailyBuyAllowance,
};
