// @ts-check
/**
 * What a fund bought lately, and what the Minimum Buy and Daily Buy Limit
 * settings make of it. Pure: no I/O, no logging, no clock. Only filled buys
 * count, at their cost with fees. A sale takes its buys off the Daily Buy Limit;
 * the Minimum Buy window counts them sold or not.
 */

const { floorToCent } = require('./regime-pure-helpers');
const { roundUSDC } = require('./volatility-utils');

/** @typedef {{startedAt: number, boughtUsdc: number, lastBuyAt: number|null}} MinimumBuyWindow */
/** @typedef {{celestialBodies?: import('./celestial-hierarchy').CelestialBody[], pendingEntryOrders?: Array<{sizeUsdc: number}>}} HeldPosition */

const DAY_MS = 86_400_000;
/** Share of the amount a window may miss and still be met: a fill can land slightly under its limit price. */
const MET_TOLERANCE = 0.005;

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
 * Record a filled buy in the Minimum Buy window. Call it once for each newly
 * booked amount, with the time of the fill.
 * @param {{minimumBuy?: MinimumBuyWindow|null}} positionState
 * @param {{usdc: number, at: number}} buy
 * @returns {void}
 */
const recordFilledBuy = ({ minimumBuy: window }, { usdc, at }) => {
  if (!window || at < window.startedAt) return;
  window.boughtUsdc += usdc;
  window.lastBuyAt = Math.max(window.lastBuyAt ?? at, at);
};

/**
 * Cost of what the fund bought in the last 24 hours and still holds, read from
 * the buys its open bodies list. A partial sale takes its share off; a body that
 * closes takes all of its buys with it.
 * @param {HeldPosition['celestialBodies']} bodies
 * @param {number} now
 * @returns {number}
 */
const heldFromLastDay = (bodies, now) => {
  let usdc = 0;
  for (const body of bodies ?? []) {
    for (const { filledAt = 0, sizeUsdc = 0, assetQty = 0, consumedQty = 0 } of body.buyOrders ?? []) {
      if (filledAt <= now - DAY_MS) continue;
      usdc += assetQty > 0 ? sizeUsdc * Math.max(0, 1 - consumedQty / assetQty) : sizeUsdc;
    }
  }
  return usdc;
};

/**
 * What counts against the Daily Buy Limit: the last 24 hours of buys still held
 * and the bids now resting.
 * @param {HeldPosition} positionState
 * @param {number} now
 * @returns {number}
 */
const dailyBuyUsed = (positionState, now) => heldFromLastDay(positionState.celestialBodies, now)
  + (positionState.pendingEntryOrders ?? []).reduce((sum, order) => sum + (order.sizeUsdc || 0), 0);

/**
 * What the Daily Buy Limit still allows. Rounded down to the cent. Compare an
 * order's size with this value: adding the parts up again can pass the limit by
 * float error and refuse an order that was trimmed to it.
 * @param {HeldPosition} positionState
 * @param {number} limitUsdc - 0 is no limit
 * @param {number} now
 * @returns {number}
 */
const dailyBuyAllowance = (positionState, limitUsdc, now) =>
  (limitUsdc > 0 ? floorToCent(Math.max(0, limitUsdc - dailyBuyUsed(positionState, now))) : Infinity);

module.exports = {
  settleMinimumBuyWindow, minimumBuyShortfall, recordFilledBuy, heldFromLastDay, dailyBuyUsed, dailyBuyAllowance,
};
