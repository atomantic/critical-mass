// @ts-check
const { floorToIncrement, incrementToDecimals } = require('../shared-utils');
const { ORDER_STATUS } = require('../engine/order-status');
const { buildFill, createPriceUnavailableError } = require('./base-adapter');
const { createNetworkError } = require('./http');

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

/**
 * Validate a raw top-of-book quote. A missing, blank, non-positive,
 * non-numeric or crossed quote throws instead of becoming 0 or NaN: callers
 * fall back only on a rejection.
 * @param {string} exchange
 * @param {string} productId
 * @param {unknown} rawBid
 * @param {unknown} rawAsk
 * @returns {{bid: number, ask: number}}
 */
const parseBidAsk = (exchange, productId, rawBid, rawAsk) => {
  const unavailable = () => createPriceUnavailableError(exchange, productId, { bid: rawBid, ask: rawAsk });
  let bid, ask;
  try {
    bid = parseStrictNonNegativeDecimal(rawBid);
    ask = parseStrictNonNegativeDecimal(rawAsk);
  } catch {
    throw unavailable();
  }
  if (!(bid > 0 && bid <= ask)) throw unavailable();
  return { bid, ask };
};

/** @param {unknown} raw */
const isPositiveDecimal = (raw) => {
  try {
    return parseStrictNonNegativeDecimal(raw) > 0;
  } catch {
    return false;
  }
};

/**
 * Validate an instrument's increments before they are cached. A malformed
 * response throws, so the increments cache evicts it and the next call retries.
 * `baseMinSize` is optional.
 * @param {{baseIncrement?: unknown, quoteIncrement?: unknown, baseMinSize?: unknown}} raw
 * @param {string} exchange
 * @param {string} productId
 * @param {string} endpoint
 * @returns {import('../types').ProductIncrements}
 */
const validateProductIncrements = (raw, exchange, productId, endpoint) => {
  const field = (/** @type {'baseIncrement'|'quoteIncrement'|'baseMinSize'} */ name) => {
    const value = raw[name];
    if (!isPositiveDecimal(value)) {
      throw createNetworkError(`${exchange} returned invalid ${name} for ${productId}: ${JSON.stringify(value)}`, endpoint);
    }
    return String(value).trim();
  };
  return {
    baseIncrement: field('baseIncrement'),
    quoteIncrement: field('quoteIncrement'),
    ...(raw.baseMinSize == null ? {} : { baseMinSize: field('baseMinSize') }),
  };
};

/**
 * Parse a raw executed-size field from an open-orders summary without
 * confusing missing/malformed values with a verified zero fill.
 * @param {unknown} raw
 * @returns {{filledSize: number, filledSizeKnown: boolean}}
 */
const parseOpenOrderFilledSize = (raw) => {
  try {
    return { filledSize: parseStrictNonNegativeDecimal(raw), filledSizeKnown: true };
  } catch {
    return { filledSize: 0, filledSizeKnown: false };
  }
};

/**
 * Attach non-enumerable `filledSizeKnown` metadata to an OpenOrder without
 * changing object enumeration, serialization, or deep-equality shape.
 * @template {object} T
 * @param {T} order
 * @param {boolean} filledSizeKnown
 * @returns {T & {filledSizeKnown: boolean}}
 */
const withFilledSizeKnown = (order, filledSizeKnown) =>
  /** @type {T & {filledSizeKnown: boolean}} */ (
    Object.defineProperty(order, 'filledSizeKnown', { value: filledSizeKnown })
  );

/** @param {number} rounded @param {string} increment */
const formatAtIncrement = (rounded, increment) => rounded.toFixed(incrementToDecimals(increment));

/**
 * @param {import('../types').ProductIncrements} product
 * @param {number} baseAmount
 * @returns {{roundedAmount: number, minimum: number, baseIncrement: number, size?: string, rejected?: string}}
 */
const prepareOrderSize = (product, baseAmount) => {
  const baseIncrement = parseFloat(product.baseIncrement);
  if (!isPositiveDecimal(product.baseIncrement) || !isPositiveDecimal(baseAmount)) {
    const rejected = `Invalid order quantity ${baseAmount} or base increment ${product.baseIncrement}`;
    return { roundedAmount: 0, minimum: 0, baseIncrement, rejected };
  }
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
  const valid = isPositiveDecimal(product.quoteIncrement) && isPositiveDecimal(price);
  const roundedPrice = valid ? floorToIncrement(price, parseFloat(product.quoteIncrement)) : 0;
  if (!(roundedPrice > 0)) {
    const rejected = `Invalid limit price ${price} at quote increment ${product.quoteIncrement}`;
    return { ...size, rejected, roundedPrice, size: undefined, price: undefined };
  }
  return { ...size, roundedPrice, price: size.rejected ? undefined : formatAtIncrement(roundedPrice, product.quoteIncrement) };
};

/**
 * Build the standard rejected limit-order result when `prepareLimitOrder` rejects locally.
 * @param {{rejected?: string, roundedAmount: number, roundedPrice: number}} prepared
 * @param {string} clientOrderId
 * @param {Record<string, any>} [extra]
 */
const buildRejectedLimitOrderResult = (prepared, clientOrderId, extra = {}) => ({
  orderId: '',
  status: ORDER_STATUS.REJECTED,
  clientOrderId,
  success: false,
  errorMessage: prepared.rejected,
  baseSize: prepared.roundedAmount,
  limitPrice: prepared.roundedPrice,
  ...extra,
});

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

/**
 * Settle each trade's fee denomination in place before a fill reader
 * publishes it. Quote fees pass through. A fee charged in the pair's base
 * asset stays in base units with `feeCurrency = base`, sign-flipped to the
 * ledger's signed base-fee cashflow (a charge is negative, a rebate positive):
 * it left the wallet as asset, so `baseFeeCashflow` takes it out of reserves
 * and the ledger net instead of adding phantom dollars to cost basis (#2989).
 * Third-currency fees (e.g. CRO on BTC_USD) are converted to quote dollars at
 * one market quote per read and fail closed with `feePriceUnavailable` when
 * no usable conversion price exists.
 * @param {NormalizedTrade[]} trades
 * @param {{
 *   exchange: string,
 *   label: string,
 *   split: (trade: NormalizedTrade) => { base: string, quote: string },
 *   fetchRate: (feeCurrency: string, quote: string, signal?: AbortSignal) => Promise<number>,
 *   signal?: AbortSignal,
 * }} options
 */
const priceTradeFees = async (trades, { exchange, label, split, fetchRate, signal }) => {
  const rates = new Map();
  for (const trade of trades) {
    signal?.throwIfAborted();
    const { base, quote } = split(trade);
    const feeCurrency = String(trade.feeCurrency || quote).trim().toUpperCase() || quote;
    trade.feeCurrency = quote;
    if (trade.commission === 0 || feeCurrency === quote) continue;
    if (feeCurrency === base) {
      trade.feeCurrency = base;
      trade.commission = -trade.commission;
      continue;
    }

    const market = `${feeCurrency}-${quote}`;
    try {
      if (!rates.has(market)) rates.set(market, await fetchRate(feeCurrency, quote, signal));
      const rate = rates.get(market);
      if (!Number.isFinite(rate) || rate <= 0) throw createPriceUnavailableError(exchange, market, rate);
      trade.commission *= rate;
    } catch (cause) {
      signal?.throwIfAborted();
      throw Object.assign(new Error(`${label} fee price unavailable for ${market} on trade ${trade.tradeId}`, { cause }), {
        incompleteFills: true,
        feePriceUnavailable: true,
      });
    }
  }
  signal?.throwIfAborted();
};

/**
 * The account's spot fee rates as fractions per side (0.001 = 10 bps), from
 * whatever the exchange's fee endpoint returned. A rebate (negative rate)
 * reads as 0: the take-profit fee floor must never count on being paid to
 * trade. Throws when either rate is missing, not a number, or above 5%, so
 * the engine keeps its previous rate instead of pricing with a bad one.
 * @param {{maker: unknown, taker: unknown, tier?: unknown, divisor?: number}} raw - `divisor` 10000 for basis points
 * @returns {import('../types').AccountFeeRates}
 */
const toAccountFeeRates = ({ maker, taker, tier, divisor = 1 }) => {
  const rate = (/** @type {unknown} */ value) => {
    const parsed = typeof value === 'number' ? value
      : typeof value === 'string' && value.trim() ? Number(value) : NaN;
    const fraction = parsed / divisor;
    if (!Number.isFinite(fraction) || fraction > 0.05) throw new Error(`Invalid account fee rate: ${String(value)}`);
    return Math.max(0, fraction);
  };
  return {
    makerRate: rate(maker),
    takerRate: rate(taker),
    tier: typeof tier === 'string' && tier.trim() ? tier.trim() : null,
  };
};

module.exports = {
  validateProductIncrements,
  toAccountFeeRates,
  parseBidAsk,
  parseStrictNonNegativeDecimal,
  parseOpenOrderFilledSize,
  withFilledSizeKnown,
  prepareLimitOrder,
  buildRejectedLimitOrderResult,
  priceTradeFees,
  toOrderFill,
  toReconciliationFill,
  takeReconciliationTradeId,
};
