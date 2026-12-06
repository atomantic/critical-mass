// @ts-check
const { floorToIncrement, incrementToDecimals } = require('../shared-utils');
const { buildFill } = require('./base-adapter');

/**
 * Parse execution evidence without letting coercion or underflow turn an
 * unknown or positive quantity into a zero fill.
 * @param {unknown} raw
 * @returns {number}
 */
const parseStrictNonNegativeDecimal = (raw) => {
  const text = typeof raw === 'string' ? raw.trim() : '';
  const decimal = /^(\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.exec(text);
  const value = typeof raw === 'number' ? raw : decimal ? Number(text) : NaN;
  if (!Number.isFinite(value) || value < 0 || (value === 0 && decimal && /[1-9]/.test(decimal[1]))) {
    throw new Error('Invalid non-negative decimal');
  }
  return value;
};

/** @param {number} rounded @param {string} increment */
const formatAtIncrement = (rounded, increment) => rounded.toFixed(incrementToDecimals(increment));

/**
 * @param {number} value
 * @param {string} increment
 * @param {number} [tick] Legacy fallback where an adapter supplies one
 */
const roundAndFormat = (value, increment, tick = parseFloat(increment)) => {
  const rounded = floorToIncrement(value, tick);
  return { rounded, formatted: formatAtIncrement(rounded, increment) };
};

/**
 * @param {import('../types').ProductIncrements} product
 * @param {number} baseAmount
 * @returns {{roundedAmount: number, minimum: number, baseIncrement: number, size?: string, rejected?: string}}
 */
const prepareOrderSize = (product, baseAmount) => {
  const baseIncrement = parseFloat(product.baseIncrement);
  const roundedAmount = floorToIncrement(baseAmount, baseIncrement);
  const minimum = parseFloat(product.baseMinSize) || baseIncrement;
  const amounts = { roundedAmount, minimum, baseIncrement };
  if (roundedAmount < minimum) {
    return { ...amounts, rejected: `Order quantity ${baseAmount} rounds to ${roundedAmount}, below minimum ${minimum}` };
  }
  return { ...amounts, size: formatAtIncrement(roundedAmount, product.baseIncrement) };
};

/**
 * @param {import('../types').ProductIncrements} product
 * @param {number} baseAmount
 * @param {number} price
 */
const prepareLimitOrder = (product, baseAmount, price) => {
  const size = prepareOrderSize(product, baseAmount);
  const roundedPrice = floorToIncrement(price, parseFloat(product.quoteIncrement));
  return { ...size, roundedPrice, price: size.rejected ? undefined : formatAtIncrement(roundedPrice, product.quoteIncrement) };
};

/**
 * @typedef {Parameters<typeof buildFill>[0] & {
 *   commissionDetail?: object,
 *   feeCurrency?: string,
 *   timestamp?: number,
 * }} NormalizedTrade
 */

/** @param {NormalizedTrade} trade */
const toOrderFill = (trade) => {
  const fill = buildFill(trade);
  return trade.commissionDetail === undefined ? fill : { ...fill, commissionDetail: trade.commissionDetail };
};

/**
 * @param {NormalizedTrade} trade
 * @returns {import('../types').ReconciliationFill}
 */
const toReconciliationFill = (trade) => {
  const totalCommission = trade.totalCommission ?? trade.commission;
  const rebate = trade.rebate ?? 0;
  const netFee = trade.netFee ?? (totalCommission - rebate);
  return {
    tradeId: trade.tradeId,
    orderId: trade.orderId,
    side: /** @type {'buy'|'sell'} */ (trade.side?.toLowerCase()),
    price: trade.price,
    size: trade.size,
    quoteAmount: trade.sizeInQuote ?? trade.price * trade.size,
    fee: netFee,
    ...(rebate ? { rebate } : {}),
    feeCurrency: trade.feeCurrency,
    timestamp: trade.timestamp,
    liquidityIndicator: trade.liquidityIndicator,
  };
};

/**
 * Skip absent or repeated trade IDs before reading the remaining raw fields.
 * @param {unknown} rawId
 * @param {Set<string>} seen
 */
const takeReconciliationTradeId = (rawId, seen) => {
  const id = String(rawId || '');
  if (!id || seen.has(id)) return null;
  seen.add(id);
  return id;
};

module.exports = {
  parseStrictNonNegativeDecimal,
  prepareOrderSize,
  prepareLimitOrder,
  roundAndFormat,
  toOrderFill,
  toReconciliationFill,
  takeReconciliationTradeId,
};
