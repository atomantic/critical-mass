// @ts-check
const { BASIS_POINTS_DIVISOR, floorToIncrement, incrementToDecimals } = require('../shared-utils');
const { roundPrice } = require('../regime/volatility-utils');

/** How far above the best ask a buy that fills at once may be priced. */
const TAKER_BUY_MAX_ABOVE_ASK_BPS = 10;
/** How long such a buy may rest before its unfilled part is cancelled. */
const TAKER_BUY_STALE_MS = 10_000;

/**
 * Compute the maker-preferred entry price from a valid book.
 * @param {{bestBid: number, bestAsk: number, offsetBps: number, priceIncrement: number}} input
 * @returns {{price: number} | {rejected: string}}
 */
const computeEntryBid = ({ bestBid, bestAsk, offsetBps, priceIncrement }) => {
  // Reject before deriving a price that could produce an infinite order size (#1336).
  if (!(bestBid > 0 && bestAsk > 0) || bestBid > bestAsk) {
    return { rejected: 'invalid bid/ask' };
  }

  const offsetMultiplier = 1 - (offsetBps / BASIS_POINTS_DIVISOR);
  const bidPrice = bestBid * offsetMultiplier;

  // Back off from the ask to keep the entry maker-preferred.
  return { price: roundPrice(bidPrice >= bestAsk ? bestAsk * 0.999 : bidPrice, priceIncrement) };
};

/**
 * Highest tick at or below a price, without the float dust `ticks * increment`
 * leaves (82 * 0.1 is 8.200000000000001), so it compares exactly with a quote.
 * @param {number} price
 * @param {number} priceIncrement
 * @returns {number}
 */
const tickAtOrBelow = (price, priceIncrement) =>
  Number(floorToIncrement(price, priceIncrement).toFixed(incrementToDecimals(priceIncrement)));

/**
 * Limit price for a buy that fills at once: up to 10 bps above the best ask,
 * so a small move does not leave it resting, and at least one tick below the
 * fund's own lowest resting sell, so it never buys from itself.
 * @param {{bestAsk: number, lowestOwnSell: number|null, priceIncrement: number}} input
 * @returns {{price: number, ownSell?: undefined} | {rejected: string, ownSell?: true}} `ownSell`: only the fund's own sell stands in the way
 */
const computeTakerBuy = ({ bestAsk, lowestOwnSell, priceIncrement }) => {
  if (!(bestAsk > 0 && Number.isFinite(bestAsk))) return { rejected: 'invalid ask' };

  const ceiling = bestAsk * (1 + TAKER_BUY_MAX_ABOVE_ASK_BPS / BASIS_POINTS_DIVISOR);
  let price = Math.max(tickAtOrBelow(ceiling, priceIncrement), bestAsk);
  if (lowestOwnSell !== null) {
    price = Math.min(price, tickAtOrBelow(lowestOwnSell - priceIncrement, priceIncrement));
  }
  // Negated so an unreadable own sell price (NaN) refuses the buy.
  if (!(price >= bestAsk)) return { rejected: 'best ask is at or above the fund\'s own take-profit', ownSell: true };
  return { price };
};

/**
 * Cumulative fill figures as a cancel result reports them.
 * @typedef {{filledSize?: number, filledValue?: number, averageFilledPrice?: number, totalFees?: number}} FillSummary
 */

/**
 * Upper-bound quote spent per filled unit, fees included.
 * @param {{price?: number}} order
 * @param {FillSummary} result
 * @returns {number}
 */
const fillUnitCost = (order, result) => {
  const filledSize = Number(result.filledSize) || 0;
  const averagePrice = Math.max(
    Number(result.averageFilledPrice) || 0,
    filledSize > 0 ? (Number(result.filledValue) || 0) / filledSize : 0,
    Number(order.price) || 0,
  );
  return averagePrice + (filledSize > 0 ? (Number(result.totalFees) || 0) / filledSize : 0);
};

/**
 * Quote spent by the part of a cancel-time fill not already booked as a
 * partial. Prorating the cumulative value by size assumes every tranche filled
 * at the same price; a ladder rung is a buy LIMIT, so no tranche can fill above
 * `order.price` — never report less than the new size at that price.
 * @param {{price?: number}} order
 * @param {FillSummary} result
 * @param {number} alreadyBooked - Base size already booked, at most `result.filledSize`
 * @returns {number}
 */
const newFillCost = (order, result, alreadyBooked) => {
  const filledSize = Number(result.filledSize) || 0;
  const newSize = filledSize - alreadyBooked;
  const newShare = filledSize > 0 ? newSize / filledSize : 1;
  const fees = (Number(result.totalFees) || 0) * newShare;
  const prorated = (Number(result.filledValue) || 0) * newShare + fees;
  const limitBound = newSize * (Number(order.price) || 0) + fees;
  return Math.max(prorated, limitBound);
};

module.exports = {
  TAKER_BUY_MAX_ABOVE_ASK_BPS, TAKER_BUY_STALE_MS,
  computeEntryBid, computeTakerBuy, fillUnitCost, newFillCost,
};
