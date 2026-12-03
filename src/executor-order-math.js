// @ts-check
const { BASIS_POINTS_DIVISOR } = require('./shared-utils');
const { roundPrice } = require('./volatility-utils');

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
 * Skip a TP replacement only if both price and size changes are small.
 * @param {number} currentPrice
 * @param {number} nextPrice
 * @param {{currentSize: number, nextSize: number, tpUpdateThresholdPct: number}} config
 * @returns {boolean}
 */
const isTpUpdateBelowThreshold = (currentPrice, nextPrice, { currentSize, nextSize, tpUpdateThresholdPct }) => {
  if (!(currentPrice > 0 && currentSize > 0)) return false;

  const priceChange = Math.abs(nextPrice - currentPrice) / currentPrice * 100;
  const sizeChange = Math.abs(nextSize - currentSize) / currentSize * 100;
  return priceChange < tpUpdateThresholdPct && sizeChange < 1;
};

module.exports = { computeEntryBid, isTpUpdateBelowThreshold };
