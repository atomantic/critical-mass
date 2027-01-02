// @ts-check
const path = require('node:path');
const { ORDER_STATUS, normalizeOrderStatus } = require('../../engine/order-status');
const crypto = require('node:crypto');
const { createAuthenticatedRequest } = require('./auth');
const { toCryptocomSymbol } = require('./symbol');
const {
  createBaseAdapter, isUsableOrderId, defaultSleep, awaitAndAccountQueuedTime,
  FILL_SCAN_RETRIES, collectOrderFillsWithRetry, createPriceUnavailableError,
} = require('../base-adapter');
const {
  parseStrictNonNegativeDecimal, parseOpenOrderFilledSize, withFilledSizeKnown, validateProductIncrements, prepareLimitOrder, buildRejectedLimitOrderResult, toOrderFill, toReconciliationFill,
  takeReconciliationTradeId, priceTradeFees: priceTradeFeesShared, toAccountFeeRates, parseBidAsk,
} = require('../normalize');
const {
  createNetworkError, createPublicRequester, createExchangeRequester, createRestThrottle,
  readRetryDelay, isCancelOrderStateRefusal, withErrorPrefix,
} = require('../http');
const { createStandardKeyFileLoader } = require('../key-validation');
const { finiteFloat } = require('../../shared-utils');
const { createContextLogger } = require('../../logger');
const { DATA_DIR } = require('../../config/paths');
const { createIncrementsCache } = require('../increments-cache');

/**
 * @typedef {import('../../types').AccountBalance} AccountBalance
 * @typedef {import('../../types').ProductIncrements} ProductIncrements
 * @typedef {import('../../types').LimitSellResult} LimitSellResult
 * @typedef {import('../../types').OrderDetails} OrderDetails
 * @typedef {import('../../types').OpenOrder} OpenOrder
 * @typedef {import('../../types').CancelResult} CancelResult
 * @typedef {import('../../types').OrderFill} OrderFill
 * @typedef {import('../../types').Candle} Candle
 * @typedef {import('../../types').ApiCredentials} ApiCredentials
 * @typedef {import('../../types').ExchangeAdapter} ExchangeAdapter
 */

const REST_BASE_URL = 'https://api.crypto.com/exchange/v1';
const CRYPTOCOM_RATE_LIMIT_CODES = new Set([42901, 10006]);

// The only method that can create an order. A transport or response-decoding
// failure here is AMBIGUOUS (Crypto.com may already hold the order), so it
// surfaces as an unknown outcome carrying the client_oid instead of a plain
// network error a caller would read as "it never happened". (#427)
const ORDER_PLACEMENT_METHOD = 'private/create-order';
const PRIVATE_READS = new Set(['private/user-balance', 'private/get-instrument-fee-rate', 'private/get-order-detail', 'private/get-open-orders', 'private/get-trades']);
const TRADE_SCAN_INTERVAL_MS = 200;
const TRADE_SCAN_MAX_PAGES = 64;
const FILL_SCAN_RETRY_DELAY_MS = 750; // paces reconciliation-scan page retries (fill-scan retries use base-adapter's default)
// Consecutive transient page failures a reconciliation scan retries in place
// (its cursor never moves on a failed page) before rejecting (issue #966).
const RECONCILIATION_SCAN_MAX_RETRIES = 3;

/**
 * Custom JSON parser that converts large integers to strings to avoid precision loss.
 * Order IDs from Crypto.com exceed JavaScript's MAX_SAFE_INTEGER (9007199254740991).
 * @param {string} data - Raw JSON string
 * @returns {any} Parsed object with large integers preserved as strings
 */
const safeParseBigInt = (data) => {
  // Match integers larger than MAX_SAFE_INTEGER and wrap them in quotes
  // This regex finds standalone integers (not already in quotes) that are 16+ digits
  const processed = data.replace(/:(\s*)(\d{16,})(\s*[,}\]])/g, ':$1"$2"$3');
  return JSON.parse(processed);
};

/**
 * @param {unknown} data
 * @returns {boolean}
 */
const isResponseObject = (data) => data !== null && typeof data === 'object' && !Array.isArray(data);

/**
 * Crypto.com's own internal fault (50001 ERR_INTERNAL), which it reports with
 * HTTP 400. Recognised by the body: any other 400 is a genuine rejection.
 * @param {any} data
 * @returns {boolean}
 */
const isInternalFault = (data) =>
  Number(data?.code) === 50001 || /^\s*internal error\s*$/i.test(data?.message || data?.description || '');

/**
 * @param {{code: number | string, message?: string}} data
 * @param {string} endpoint
 */
const createResponseError = (data, endpoint) => {
  const error = Object.assign(
    new Error(`Crypto.com API error: ${data.message || 'Unknown error'} (code: ${data.code})`),
    { code: data.code, responseData: data, endpoint, serverFault: isInternalFault(data) },
  );
  return CRYPTOCOM_RATE_LIMIT_CODES.has(Number(data.code))
    ? Object.assign(error, { status: 429 })
    : error;
};

/**
 * @param {any} raw
 * @param {Set<string>} [seenTrades] - Reconciliation trade IDs
 * @returns {import('../normalize').NormalizedTrade|null}
 */
const parseTrade = (raw, seenTrades) => {
  const tradeId = seenTrades
    ? takeReconciliationTradeId(raw.trade_id, seenTrades)
    : raw.trade_id?.toString();
  if (seenTrades && !tradeId) return null;

  const time = raw.create_time || raw.trade_time;
  const numericTime = Number(time || 0);
  const tradeDate = new Date(Number.isFinite(numericTime) ? numericTime : time);
  // Exchange v1 calls its maker/taker classification taker_side.
  const liquidityIndicator = raw.taker_side || raw.liquidity_indicator || 'TAKER';
  // 'fees' is a cash flow (charges negative). Legacy 'fee' uses cost sign.
  // An explicit zero in 'fees' takes precedence over the legacy field.
  const commission = raw.fees !== undefined ? -parseFloat(raw.fees || 0) : parseFloat(raw.fee || 0);
  return {
    tradeId,
    orderId: seenTrades ? String(raw.order_id || '') : raw.order_id?.toString(),
    productId: raw.instrument_name,
    side: seenTrades ? String(raw.side || '') : (raw.side || '').toUpperCase(),
    price: parseFloat(raw.traded_price || raw.price || 0),
    size: parseFloat(raw.traded_quantity || raw.quantity || 0),
    commission,
    tradeTime: undefined,
    timestamp: time || seenTrades ? tradeDate.getTime() : Date.now(),
    feeCurrency: raw.fee_instrument_name || raw.fee_currency,
    liquidityIndicator,
  };
};

/**
 * Create a Crypto.com adapter instance
 * @param {string|null} [keysPath] - Path to keys file (defaults to data/cryptocom-keys.json)
 * @param {{sleep?: (ms: number) => Promise<void>, random?: () => number}} [options]
 * @returns {ExchangeAdapter} Crypto.com adapter with all required methods
 */
const createCryptocomAdapter = (keysPath = null, { sleep = defaultSleep, random = Math.random } = {}) => {
  // Resolve keys path
  const resolvedKeysPath = keysPath || path.join(DATA_DIR, 'cryptocom-keys.json');

  // Start with base adapter
  // Built up by assignment below; every ExchangeAdapter method is attached
  // before the factory returns (src/adapters/index.js validates it).
  const adapter = /** @type {ExchangeAdapter} */ (createBaseAdapter('cryptocom'));
  const incrementsCache = createIncrementsCache();
  const logger = createContextLogger({ exchange: 'cryptocom' });
  const acquireTradeSlot = createRestThrottle({ minIntervalMs: TRADE_SCAN_INTERVAL_MS });

  const keyLoader = createStandardKeyFileLoader({ keysPath: resolvedKeysPath, label: 'Crypto.com' });
  adapter.hasValidKeys = keyLoader.hasValidKeys;
  adapter.loadCredentials = keyLoader.loadCredentials;

  /**
   * Crypto.com's positive "this order does not exist" signal: HTTP 404, the
   * 40401 NOT_FOUND / 316 NO_ORDER reject codes, or a not-found message.
   * Anything else (auth, rate limit, transport) is an INCONCLUSIVE lookup and
   * must NOT read as absent — that reading is what permits a double-place.
   * @param {any} err
   * @returns {boolean}
   */
  const isOrderNotFound = (err) =>
    err?.status === 404
    || Number(err?.code) === 40401
    || Number(err?.code) === 316
    || /order\s*not\s*found|no\s*order\s*found/i.test(err?.message ?? '');

  const request = createExchangeRequester({
    label: 'Crypto.com',
    buildRequest: ({ path, payload }) => {
      const { apiKey, apiSecret } = adapter.loadCredentials();
      const body = createAuthenticatedRequest(path, payload, apiKey, apiSecret);
      return {
        url: `${REST_BASE_URL}/${path}`,
        options: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      };
    },
    parseBody: safeParseBigInt,
    isPlacement: ({ path }) => path === ORDER_PLACEMENT_METHOD,
    clientOrderIdOf: ({ payload }) => payload?.client_oid,
    classifyAck: data => Number.isInteger(data?.code) && (data.code !== 0 || isUsableOrderId(data.result?.order_id)),
    toApiError: (response, data, { endpoint }) => {
      if (!response.ok) {
        const detail = data?.message || data?.description || '';
        const error = Object.assign(new Error(`Crypto.com API ${response.status}: ${response.statusText}${detail ? ` (${detail})` : ''}`), {
          status: response.status, endpoint, responseData: data, code: data?.code, serverFault: isInternalFault(data),
        });
        return Object.assign(error, { orderNotFound: isOrderNotFound(error) });
      }
      if (!isResponseObject(data)) return createNetworkError(`Crypto.com API malformed response envelope on ${endpoint}`, endpoint);
      if (data.code === 0) return null;
      const error = createResponseError(data, endpoint);
      return Object.assign(error, { orderNotFound: isOrderNotFound(error) });
    },
    retryPolicy: ({ path }, ctx) => PRIVATE_READS.has(path) ? readRetryDelay(ctx, random) : null,
    sleep,
    throttle: ({ path }) => path === 'private/get-trades' ? acquireTradeSlot() : null,
  });
  const makePrivateRequest = async (path, payload = {}, signal = undefined, retryDelay = undefined) =>
    (await request({ method: 'POST', path, endpoint: path, payload, signal }, retryDelay)).result;

  // Public market-data reads: retried under the read policy, same envelope handling as the private path.
  const publicRequest = createPublicRequester({
    label: 'Crypto.com',
    buildUrl: ({ path, payload }) => {
      const queryString = Object.entries(payload ?? {})
        .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
        .join('&');
      return queryString ? `${REST_BASE_URL}/${path}?${queryString}` : `${REST_BASE_URL}/${path}`;
    },
    headers: { 'Content-Type': 'application/json' },
    parseBody: (raw, ok) => {
      const data = safeParseBigInt(raw);
      if (ok && !isResponseObject(data)) throw new Error('Malformed response envelope');
      return data;
    },
    toApiError: (response, data, { endpoint }) => {
      if (!response.ok) {
        return Object.assign(new Error(`Crypto.com API ${response.status}: ${response.statusText}`), {
          status: response.status, endpoint,
        });
      }
      return data.code === 0 ? null : createResponseError(data, endpoint);
    },
    sleep,
    random,
  });
  /**
   * Make public REST request (no auth)
   * @param {string} method - API method
   * @param {Object} [params] - Query parameters
   * @param {AbortSignal} [signal]
   * @returns {Promise<any>} API response result
   */
  const readPublic = async (method, params = {}, signal) =>
    (await publicRequest({ method: 'GET', path: method, endpoint: method, payload: params, signal })).result;

  /**
   * The account's current fee rates on one pair (in basis points, as strings;
   * a maker rebate comes back negative). Never read `private/get-fee-rate`
   * here: its account-wide rate is not what every pair charges. An account it
   * reports at 0 maker is charged 0 on CRO pairs but quoted 20 bps on BTC_USD.
   * @param {string} productId
   * @returns {Promise<import('../../types').AccountFeeRates>}
   */
  adapter.getFeeRates = async (productId) => {
    const result = await makePrivateRequest('private/get-instrument-fee-rate', { instrument_name: toCryptocomSymbol(productId) });
    return toAccountFeeRates({
      maker: result?.effective_maker_rate_bps, taker: result?.effective_taker_rate_bps, divisor: 10000,
    });
  };

  /**
   * Get account balance for a specific currency
   * @param {string} currency - Currency code (e.g., 'USDT', 'BTC')
   * @returns {Promise<AccountBalance>}
   */
  adapter.getAccountBalance = async (currency) => {
    const normalizedCurrency = currency.toUpperCase();

    const method = 'private/user-balance';
    const result = await makePrivateRequest(method);
    if (!Array.isArray(result?.data) || (result.data.length && !isResponseObject(result.data[0]))) {
      throw createNetworkError(`Crypto.com API malformed balance result on ${method}`, method);
    }

    // Find position balance for the currency
    const data = result.data?.[0];
    if (data?.position_balances === undefined) {
      return { available: 0, hold: 0, total: 0 };
    }

    if (!Array.isArray(data.position_balances)) {
      throw createNetworkError(`Crypto.com API malformed position_balances on ${method}`, method);
    }
    const position = data.position_balances.find(
      p => p.instrument_name?.toUpperCase() === normalizedCurrency
    );

    if (!position) {
      return { available: 0, hold: 0, total: 0 };
    }

    const total = parseFloat(position.quantity || 0);
    const maxWithdrawal = position.max_withdrawal_balance;
    const available = maxWithdrawal == null || maxWithdrawal === '' ? total : parseFloat(maxWithdrawal);
    const hold = total - available;

    return { available, hold: Math.max(0, hold), total };
  };

  /**
   * Get current price for a product
   * @param {string} productId - Product ID (e.g., 'BTC-USDT' or 'BTC_USDT')
   * @param {AbortSignal} [signal]
   * @returns {Promise<number>} Current price
   */
  const getCurrentPrice = async (productId, signal) => {
    const instrument = toCryptocomSymbol(productId);
    const result = await readPublic('public/get-tickers', {
      instrument_name: instrument,
    }, signal);

    const ticker = result.data?.find(t => t.i === instrument);
    if (!ticker) {
      throw new Error(`Ticker not found for ${instrument}`);
    }

    // 'a' is the last trade price
    const price = parseFloat(ticker.a || ticker.b);
    if (!Number.isFinite(price) || price <= 0) {
      throw createPriceUnavailableError('cryptocom', productId, ticker.a || ticker.b);
    }
    return price;
  };
  adapter.getCurrentPrice = getCurrentPrice;

  /**
   * Normalize commission in place before either fill reader can publish it.
   * Share a market quote within this read, so a later retry can fetch it afresh.
   * @param {import('../normalize').NormalizedTrade[]} trades
   * @param {string} [productId]
   * @param {AbortSignal} [signal]
   */
  const priceTradeFees = (trades, productId, signal) => priceTradeFeesShared(trades, {
    exchange: 'cryptocom',
    label: 'Crypto.com',
    split: (trade) => {
      const [base, quote = 'USDT'] = toCryptocomSymbol(trade.productId || productId || '').split('_');
      return { base, quote };
    },
    signal,
    fetchRate: (feeCurrency, quote, sig) => getCurrentPrice(`${feeCurrency}-${quote}`, sig),
  });

  /**
   * Get current bid/ask for a product
   * @param {string} productId - Product ID (e.g., 'BTC-USDT' or 'BTC_USDT')
   * @returns {Promise<{bid: number, ask: number}>} Bid and ask prices
   */
  adapter.getBidAsk = async (productId) => {
    const instrument = toCryptocomSymbol(productId);
    const result = await readPublic('public/get-tickers', {
      instrument_name: instrument,
    });

    const ticker = Array.isArray(result?.data) ? result.data.find(t => t?.i === instrument) : undefined;
    // 'b' is best bid, 'k' is best ask
    return parseBidAsk('cryptocom', productId, ticker?.b, ticker?.k);
  };

  /**
   * Static instrument increments for order rounding, cached per product with
   * in-flight deduplication. Never reads the live ticker, so a failing public
   * ticker cannot block limit placement.
   * @param {string} productId - Product ID
   * @returns {Promise<Readonly<ProductIncrements>>}
   */
  adapter.getProductIncrements = (productId) => incrementsCache(productId, async () => {
    const instrument = toCryptocomSymbol(productId);
    const result = await readPublic('public/get-instruments', {});

    const instrumentData = Array.isArray(result?.data) ? result.data.find(i => i?.symbol === instrument) : undefined;
    if (!instrumentData) {
      throw new Error(`Instrument not found: ${instrument}`);
    }

    // Crypto.com uses qty_tick_size for base increment and price_tick_size for quote
    return validateProductIncrements({
      baseIncrement: instrumentData.qty_tick_size,
      quoteIncrement: instrumentData.price_tick_size,
      baseMinSize: instrumentData.min_quantity ?? '0.00001',
    }, 'cryptocom', productId, 'public/get-instruments');
  });

  /**
   * Place a limit buy or sell order through Crypto.com's shared create-order shape.
   * @param {'BUY'|'SELL'} side
   * @param {string} productId
   * @param {number} baseAmount
   * @param {number} price
   * @param {{postOnly?: boolean, clientOrderId?: string}} [options]
   * @returns {Promise<LimitSellResult|Object>}
   */
  const placeLimitOrder = async (side, productId, baseAmount, price, options = {}) => {
    const instrument = toCryptocomSymbol(productId);
    // A caller-supplied id makes the placement reconcilable from its own
    // durable record (manual recovery buys, issue #1058).
    const clientOrderId = options.clientOrderId || crypto.randomUUID().replace(/-/g, '');
    const postOnly = options.postOnly !== false; // Default to true

    // Static increments for proper rounding (cached; no live price needed)
    const details = await adapter.getProductIncrements(productId);
    const prepared = prepareLimitOrder(details, baseAmount, price);
    const { roundedAmount, roundedPrice, minimum: minQty, baseIncrement } = prepared;
    if (prepared.rejected) {
      logger.warn(`⚠️ Crypto.com order qty ${roundedAmount} (from ${baseAmount}) below minimum ${minQty} (tick_size=${baseIncrement})`, {
        pair: productId,
        side,
        requestedAmount: baseAmount,
        roundedAmount,
        minimumAmount: minQty,
        baseIncrement,
      });
      return buildRejectedLimitOrderResult(prepared, clientOrderId);
    }

    const orderParams = {
      instrument_name: instrument,
      side,
      type: 'LIMIT',
      quantity: prepared.size,
      price: prepared.price,
      client_oid: clientOrderId,
      spot_margin: 'SPOT',
      time_in_force: 'GOOD_TILL_CANCEL',
      exec_inst: postOnly ? ['POST_ONLY'] : [],
    };

    logger.info(`Crypto.com limit ${side.toLowerCase()}: ${orderParams.quantity} ${instrument.split('_')[0]} @ ${orderParams.price}`, {
      pair: productId,
      clientOrderId,
      side,
      baseAmount: roundedAmount,
      price: roundedPrice,
      postOnly,
    });

    const result = await makePrivateRequest('private/create-order', orderParams);

    const success = !!result.order_id;

    return {
      orderId: result.order_id?.toString() || '',
      status: exchangeOrderStatus(result, Number(result.cumulative_quantity ?? result.filled_quantity)),
      clientOrderId,
      success,
      errorMessage: success ? undefined : 'Order placement failed',
      baseSize: roundedAmount,
      limitPrice: roundedPrice,
    };
  };

  /**
   * Place a limit sell order
   * @param {string} productId - Product ID
   * @param {number} baseAmount - Amount of base currency to sell
   * @param {number} price - Limit price
   * @returns {Promise<LimitSellResult>} Order result
   */
  adapter.placeLimitSell = (productId, baseAmount, price, options = {}) =>
    placeLimitOrder('SELL', productId, baseAmount, price, options);

  /**
   * Place a limit buy order
   * @param {string} productId - Product ID
   * @param {number} baseAmount - Amount of base currency to buy
   * @param {number} price - Limit price
   * @param {Object} [options] - Order options
   * @param {boolean} [options.postOnly] - Whether to use post-only mode (default: true)
   * @returns {Promise<Object>} Order result
   */
  adapter.placeLimitBuy = (productId, baseAmount, price, options = {}) =>
    placeLimitOrder('BUY', productId, baseAmount, price, options);

  /**
   * Get order status
   * @param {string} orderId - Order ID
   * @returns {Promise<OrderDetails>} Order details
   */
  adapter.getOrder = async (orderId) => {
    const result = await makePrivateRequest('private/get-order-detail', {
      order_id: orderId,
    });

    const order = extractOrderInfo(result);
    if (!order) {
      throw new Error(`No order data returned for order ${orderId}`);
    }

    return normalizeOrderDetail(order, orderId);
  };

  /**
   * Find an order on the exchange by the deterministic client_oid we sent.
   * Resolves an ambiguous placement outcome (#427): get-order-detail accepts
   * client_oid in place of order_id, so this is an authoritative point lookup.
   *
   * Returns null ONLY when Crypto.com positively reports no such order — i.e.
   * the placement never landed and is safe to re-place. Any other lookup
   * failure propagates: "we could not check" must never be read as "it isn't
   * there", which is exactly how a live order gets double-placed.
   * @param {string} clientOrderId - Deterministic client order id we submitted
   * @param {string|null} [_productId] - Unused; the lookup is global by id
   * @returns {Promise<OrderDetails|null>} Normalized order details, or null if absent
   */
  adapter.findOrderByClientOrderId = async (clientOrderId, _productId = null) => {
    if (!clientOrderId) return null;

    const notFound = Symbol('order-not-found');
    const result = await makePrivateRequest('private/get-order-detail', { client_oid: clientOrderId })
      .catch((err) => {
        if (isOrderNotFound(err)) return notFound;
        throw err;
      });

    if (result === notFound) return null;

    // A decoded response that carries no order_id is INCONCLUSIVE, not absent.
    // Throwing keeps the placement unresolved (the caller re-raises rather than
    // re-placing); returning null here would invite a double-place, and
    // adopting it would register the client_oid as if it were an exchange id.
    const order = extractOrderInfo(result);
    if (!order?.order_id) {
      throw new Error(`Crypto.com order lookup for client_oid ${clientOrderId} returned no order id — outcome still unresolved`);
    }

    // A client-id lookup is used to decide whether an ambiguous placement is
    // safe to retry. Missing or malformed execution evidence cannot mean zero:
    // that would release the durable intent for a possibly partial fill.
    const quantityField = Object.hasOwn(order, 'cumulative_quantity')
      ? 'cumulative_quantity'
      : 'filled_quantity';
    let filledQuantity;
    try {
      filledQuantity = parseStrictNonNegativeDecimal(order[quantityField]);
    } catch {
      throw new Error(`Crypto.com order lookup for client_oid ${clientOrderId} returned invalid ${quantityField} — outcome still unresolved`);
    }

    return normalizeOrderDetail({ ...order, cumulative_quantity: filledQuantity }, clientOrderId);
  };

  /**
   * Unwrap the order payload, which the API nests under `order_info`.
   * @param {any} result
   * @returns {any|null}
   */
  const extractOrderInfo = (result) => {
    const order = result?.order_info || result;
    return order && typeof order === 'object' ? order : null;
  };

  /** Crypto.com uses ACTIVE/NEW/PENDING and COMPLETED alongside the canonical statuses. */
  const exchangeOrderStatus = (order, filledQuantity) => {
    const raw = typeof order.status === 'string' ? order.status.toUpperCase() : '';
    if (raw === 'COMPLETED') return ORDER_STATUS.FILLED;
    if (['ACTIVE', 'NEW', 'PENDING', 'OPEN'].includes(raw)) {
      return filledQuantity > 0 ? ORDER_STATUS.PARTIALLY_FILLED : ORDER_STATUS.OPEN;
    }
    const status = normalizeOrderStatus(raw);
    if (raw && status === ORDER_STATUS.UNKNOWN) {
      logger.warn(`Crypto.com order status not recognized, reporting UNKNOWN: ${raw}`, { orderId: order.order_id });
    }
    return status;
  };

  /**
   * Normalize a get-order-detail payload into the shared OrderDetails shape.
   * Shared by getOrder and findOrderByClientOrderId so a reconcile lookup never
   * classifies the same order differently than the ordinary poll.
   * @param {any} order - Raw order payload
   * @param {string} fallbackId - Id to report when the payload omits order_id
   * @returns {OrderDetails}
   */
  const normalizeOrderDetail = (order, fallbackId) => {
    const filledQuantity = parseFloat(order.cumulative_quantity ?? order.filled_quantity ?? 0);
    const originalQuantity = parseFloat(order.quantity || order.order_value || 0);
    const rawOriginalSize = parseFloat(order.quantity);
    const avgPrice = parseFloat(order.avg_price || order.filled_price || 0);
    const filledValue = parseFloat(order.cumulative_value || 0) || filledQuantity * avgPrice;

    const rawFee = [order.cumulative_fee, order.fee, order.total_fee]
      .find((value) => value != null && String(value).trim() !== '');

    return {
      orderId: (order.order_id || fallbackId).toString(),
      productId: order.instrument_name || '',
      side: (order.side || '').toUpperCase(),
      status: exchangeOrderStatus(order, filledQuantity),
      filledSize: filledQuantity,
      filledValue,
      averageFilledPrice: avgPrice,
      completionPercentage: originalQuantity > 0 ? (filledQuantity / originalQuantity) * 100 : 0,
      totalFees: rawFee == null ? undefined : parseFloat(String(rawFee)),
      createdTime: order.create_time
        ? new Date(order.create_time).toISOString()
        : new Date().toISOString(),
      clientOrderId: order.client_oid || null,
      ...(Number.isFinite(rawOriginalSize) && rawOriginalSize > 0 ? { originalSize: rawOriginalSize } : {}),
    };
  };

  /**
   * Get all open orders for a product
   * @param {string} productId - Product ID
   * @returns {Promise<OpenOrder[]>} List of open orders
   */
  adapter.getOpenOrders = async (productId) => {
    const instrument = toCryptocomSymbol(productId);
    const endpoint = 'private/get-open-orders';

    const result = await makePrivateRequest(endpoint, {
      instrument_name: instrument,
    });

    const orders = result?.data;
    if (!Array.isArray(orders)) {
      throw createNetworkError('Crypto.com open orders response is malformed: expected result.data to be an array', endpoint);
    }

    return orders.map(order => {
      // finiteFloat (not a bare `parseFloat(x || 0)`) guards a TRUTHY but
      // non-numeric field too — e.g. quantity: "N/A" — which would otherwise
      // parse to NaN and poison the size subtraction below (issue #684).
      const quantity = finiteFloat(order.quantity || order.order_value);
      const rawFilled = order.cumulative_quantity !== undefined && order.cumulative_quantity !== null && order.cumulative_quantity !== ''
        ? order.cumulative_quantity
        : order.filled_quantity;
      const { filledSize: filledQty, filledSizeKnown } = parseOpenOrderFilledSize(rawFilled);
      return withFilledSizeKnown({
        orderId: order.order_id?.toString(),
        productId: order.instrument_name,
        side: (order.side || '').toUpperCase(),
        status: order.status == null
          ? (filledQty > 0 ? ORDER_STATUS.PARTIALLY_FILLED : ORDER_STATUS.OPEN)
          : exchangeOrderStatus(order, filledQty),
        size: Math.max(0, quantity - filledQty), // Remaining unfilled size, clamped at 0 (issue #684 follow-up)
        originalSize: quantity,
        filledSize: filledQty,
        price: finiteFloat(order.price || order.limit_price),
        createdTime: order.create_time
          ? new Date(order.create_time).toISOString()
          : new Date().toISOString(),
        clientOrderId: order.client_oid || null,
      }, filledSizeKnown);
    });
  };

  const CRYPTOCOM_CANCEL_REFUSAL_PATTERN = /no[_\s-]*active[_\s-]*order|order[_\s-]*(?:not[_\s-]*(?:found|active|open)|already[_\s-]*(?:filled|cancell?ed|closed)|is[_\s-]*(?:filled|cancell?ed|closed|inactive)|inactive)|invalid[_\s-]*order[_\s-]*status/i;

  /**
   * Cancel an order
   * @param {string} orderId - Order ID
   * @returns {Promise<CancelResult>} Cancel result
   */
  adapter.cancelOrder = async (orderId) => {
    try {
      await makePrivateRequest('private/cancel-order', {
        order_id: orderId,
      });
    } catch (err) {
      if (isCancelOrderStateRefusal(err, CRYPTOCOM_CANCEL_REFUSAL_PATTERN)) return { success: false };
      throw err;
    }

    // If no error thrown, cancellation was submitted successfully
    // Note: Crypto.com cancel is async, actual cancellation confirmed via order events
    return { success: true };
  };

  const NS_PER_MS = 1_000_000n;
  const DAY_NS = 24n * 60n * 60n * 1000n * NS_PER_MS;

  /**
   * Create a resumable backward walk of `private/get-trades` over the FIXED
   * nanosecond range [startNs, endNs]. All traversal state — the cursor, the
   * smaller window span after a saturated page, and the
   * trade_id dedup set — lives on this object, so a step that stops on its
   * page budget or on a request failure can be continued later from exactly
   * where it stopped instead of restarting at the newest day (issue #966).
   * @param {{instrument?: string, startNs: bigint, endNs: bigint}} params
   * @returns {import('../../types').CryptocomTradeScan}
   */
  const createTradeScan = ({ instrument, startNs, endNs }) => ({
    instrument,
    startNs,
    endNs,
    cursor: endNs,
    span: null,
    seen: new Set(),
    rawFills: [],
    pages: 0,
    done: endNs <= startNs,
  });

  /**
   * Advance a trade scan by at most `budget.remaining` paced requests,
   * halving any window that saturates the API's 100-row response cap and
   * throwing rather than accepting a bucket still saturated at 1ns. The
   * cursor only moves past a window after that window's below-cap response
   * has been accepted, so a thrown request error leaves the scan resumable
   * with no gap and no duplicate (rows are also deduped by trade_id).
   * @param {import('../../types').CryptocomTradeScan} scan
   * @param {{remaining: number}} budget - page budget for this step; decremented per request
   * @param {Object} [options]
   * @param {boolean} [options.resumable] - the reconciliation loop retries the current page itself
   * @param {AbortSignal} [options.signal] - aborts between requests
   * @param {(scan: import('../../types').CryptocomTradeScan) => void} [options.onPage] - called after each accepted or split page
   * @param {(scan: import('../../types').CryptocomTradeScan) => boolean} [options.shouldStop] - checked after each accepted page; true ends the walk early with the rows gathered so far
   * @returns {Promise<boolean>} true when the walk finished (the whole range, or an early `shouldStop`); false when the step budget ran out first
   */
  const advanceTradeScan = async (scan, budget, { signal, onPage, shouldStop, resumable = false } = {}) => {
    const endpoint = 'private/get-trades';
    // The resumable scan owns retries so it can also recover malformed pages.
    // For a one-shot scan every physical attempt consumes its shared fill budget.
    const pageRetryDelay = (_req, ctx) => {
      if (resumable || budget.remaining <= 0 || signal?.aborted) return null;
      const delay = readRetryDelay(ctx, random);
      if (delay !== null) budget.remaining--;
      return delay;
    };
    const baseParams = scan.instrument ? { instrument_name: scan.instrument } : {};
    while (scan.cursor > scan.startNs) {
      if (budget.remaining <= 0) return false;
      signal?.throwIfAborted();
      budget.remaining--;
      const remainingNs = scan.cursor - scan.startNs;
      const span = scan.span ?? (remainingNs < DAY_NS ? remainingNs : DAY_NS);
      const ws = scan.cursor - span;
      const result = await makePrivateRequest(endpoint, {
        ...baseParams,
        start_time: String(ws),
        end_time: String(scan.cursor),
        limit: 100,
      }, signal, pageRetryDelay);
      const trades = result?.data;
      if (!Array.isArray(trades)) {
        throw createNetworkError('Crypto.com trades response is malformed: expected result.data to be an array', endpoint);
      }
      scan.pages++;
      if (trades.length >= 100) {
        if (span <= 1n) {
          throw Object.assign(new Error(`Crypto.com trade scan is still saturated at 1ns for ${scan.instrument || 'all instruments'} in [${ws}, ${scan.cursor}]; refusing to return incomplete fills`), { incompleteFills: true });
        }
        scan.span = span / 2n;
        onPage?.(scan);
        continue;
      }
      for (const t of trades) {
        const tid = String(t.trade_id);
        if (scan.seen.has(tid)) continue;
        scan.seen.add(tid);
        scan.rawFills.push(t);
      }
      scan.cursor = ws;
      scan.span = null;
      onPage?.(scan);
      if (shouldStop?.(scan)) return true;
    }
    scan.done = true;
    return true;
  };

  /**
   * One-shot, fail-closed walk used by `getOrderFills` (bounded to one
   * order's own lifetime). Requests are spaced and capped per call;
   * exhausting the shared budget throws `incompleteFills` rather than
   * returning a partial scan (issues #679, #787). Reconciliation uses the
   * resumable scan directly instead (issue #966).
   * @param {Object} params
   * @param {string} [params.instrument] - instrument_name filter, or every product when omitted
   * @param {bigint} params.startNs - lower bound, nanoseconds
   * @param {bigint} params.endNs - upper bound, nanoseconds
   * @param {{remaining:number}} [params.budget] - shared page budget across fill retries
   * @param {(scan: import('../../types').CryptocomTradeScan) => boolean} [params.shouldStop] - ends the walk early once the caller has every row it needs
   * @param {import('../../types').CryptocomTradeScan} [params.scan] - existing scan state to reuse instead of creating a fresh one
   * @returns {Promise<any[]>} Raw trade rows in the window, deduped by trade_id
   */
  const walkTrades = async ({ instrument, startNs, endNs, budget = { remaining: TRADE_SCAN_MAX_PAGES }, shouldStop, scan: existingScan }) => {
    const scan = existingScan || createTradeScan({ instrument, startNs, endNs });
    const complete = await advanceTradeScan(scan, budget, { shouldStop });
    if (!complete) {
      throw Object.assign(new Error(`Crypto.com trade scan exceeded ${TRADE_SCAN_MAX_PAGES} pages; fills may be incomplete`), { incompleteFills: true });
    }
    return scan.rawFills;
  };

  /**
   * A reconciliation page failure worth retrying in place: transport errors,
   * rate limiting and server errors, including an internal fault sent as HTTP
   * 400. Auth/validation rejections, saturation (`incompleteFills`) and aborts
   * stay fatal so they remain visible.
   * @param {any} err
   * @returns {boolean}
   */
  const isRetryableScanError = (err) => {
    if (!err || err.incompleteFills || err.name === 'AbortError') return false;
    if (err.status === 'network' || err.status === 429 || err.serverFault) return true;
    return typeof err.status === 'number' && err.status >= 500;
  };

  /**
   * Get fills for an order.
   *
   * Crypto.com has no per-order trades endpoint. `private/get-trades` returns
   * at most 100 trades and applies an implicit ~24h window when no time range
   * is set — so the naive "fetch recent trades and filter" approach silently
   * drops fills for orders whose partial fills span longer than the window or
   * happen after >100 other trades. That's how the May 2026 CRO partial-fill
   * leak happened (28k CRO across 32 fills on 14 orders went unrecorded).
   *
   * Fix: look up the order to bound the trade scan to its actual lifetime
   * (create_time → update_time, padded), scope by instrument_name, and walk
   * the window (via the shared `walkTrades`) in 24h buckets with halving if a
   * bucket hits the 100-trade cap — throwing rather than accepting a
   * still-saturated bucket. The scan is bounded by the order's own
   * `create_time`, not an artificial lookback cap; page-budget exhaustion
   * fails explicitly for unusually long or dense scans (issues #679, #787).
   *
   * A failed order-detail lookup, or a matched-fill total short of the
   * order's own `cumulative_quantity`, throws `{ incompleteFills: true }`
   * instead of returning a partial set with no error — callers already treat
   * a throw here as retryable (see `ingestNewFillsForOrder`).
   *
   * @param {string} orderId - Order ID
   * @returns {Promise<OrderFill[]>} List of fills
   */
  adapter.getOrderFills = async (orderId) => {
    // Step 1: locate the order so we can bound the scan and verify
    // completeness. A lookup failure means we can do neither — rethrow
    // instead of degrading to a short, instrument-agnostic fallback scan
    // that would silently under-report a fully-filled sell.
    const detail = await withErrorPrefix(
      `Crypto.com getOrderFills: order-detail lookup failed for ${orderId}`,
      () => makePrivateRequest('private/get-order-detail', { order_id: orderId }),
    );
    const orderInfo = detail?.order_info || detail || {};
    const instrument = orderInfo.instrument_name;
    const createTime = Number(orderInfo.create_time || 0);
    const updateTime = Number(orderInfo.update_time || 0);
    // Fail closed: a missing, empty, or malformed executed quantity must not
    // coerce to 0 and report an empty fill set as complete.
    const quantityField = Object.hasOwn(orderInfo, 'cumulative_quantity') ? 'cumulative_quantity' : 'filled_quantity';
    let cumulativeQuantity;
    try {
      cumulativeQuantity = parseStrictNonNegativeDecimal(orderInfo[quantityField]);
    } catch {
      throw Object.assign(
        new Error(`Crypto.com getOrderFills: invalid executed quantity for ${orderId}: ${JSON.stringify(orderInfo[quantityField] ?? null)}`),
        { incompleteFills: true },
      );
    }

    if (!(createTime > 0)) {
      throw new Error(`Crypto.com getOrderFills: order-detail for ${orderId} has no create_time — cannot bound the trade scan`);
    }

    // Keep the upper clock-skew pad even when the exchange is ahead of the host.
    const latestOrderMs = Math.max(updateTime, createTime);
    const windowStartMs = createTime - 60_000;
    const windowEndMs = Math.max(latestOrderMs + 60_000, Math.min(latestOrderMs + 5 * 60_000, Date.now()));

    // Step 2: walk the window, then filter to this order.
    // Step 3: verify the matched fills actually account for everything the
    // exchange says filled — a short sum is the "partial fill" case worth
    // guarding against (distinct from designed holdback, which is computed
    // downstream from the fills this function returns). The most common
    // cause of a short match right after a fill is Crypto.com's own
    // trade-history indexing lag (the fill just landed and
    // private/get-trades hasn't surfaced it yet), which normally clears
    // within a couple of seconds — retry briefly before rejecting. The
    // window itself does not need to move: updateTime already bounds it
    // past the trade's own timestamp, so a retry only needs to re-poll for
    // a record the backend hasn't indexed yet. This matters beyond this
    // call alone: order-executor's polling-based fill detection
    // (checkPendingOrderFills) removes a terminal order from tracking
    // BEFORE invoking its fill callback, so a reject here on a merely
    // transient gap can strand that fill with no automatic retry path.
    // One page budget shared by every retry so a persistently lagging index
    // cannot multiply the per-call request ceiling.
    const budget = { remaining: TRADE_SCAN_MAX_PAGES };
    const startNs = BigInt(Math.trunc(windowStartMs)) * NS_PER_MS;
    const endNs = BigInt(Math.trunc(windowEndMs)) * NS_PER_MS;
    const tailStartNs = endNs - startNs > DAY_NS ? endNs - DAY_NS : startNs;
    const scan = createTradeScan({ instrument, startNs, endNs });
    let attempt = 0;
    // The walk is newest to oldest and an order fills at the end of its life,
    // so stop once the matched rows account for the exchange's executed
    // quantity. A short sum never stops early: the walk continues to the
    // window start and the usual budget/short-sum failure applies.
    const matchesOrder = (trade) => String(trade.order_id) === String(orderId);
    const accountsForOrder = (scan) => {
      const matched = scan.rawFills.reduce((sum, trade) => (
        matchesOrder(trade) ? sum + parseFloat(trade.traded_quantity || trade.quantity || 0) : sum
      ), 0);
      return cumulativeQuantity > 0 && Number.isFinite(matched) && matched >= cumulativeQuantity - 1e-9;
    };
    const matching = await collectOrderFillsWithRetry({
      expected: cumulativeQuantity,
      label: 'Crypto.com',
      orderId,
      sumOf: (trade) => trade.size,
      retries: FILL_SCAN_RETRIES,
      sleep,
      fetchMatching: async () => {
        if (attempt > 0) {
          // Intermediate retries re-poll only the newest 24-hour bucket where
          // indexing lag normally lands. The final retry falls back to the
          // full order window from endNs backward (reusing scan.seen,
          // scan.rawFills, early stop via accountsForOrder, and the shared
          // page budget) so delayed rows in older buckets or terminal updates
          // >24h after the last partial execution can still be recovered while
          // failing closed if the global budget is exhausted.
          const retryStartNs = attempt < FILL_SCAN_RETRIES ? tailStartNs : startNs;
          scan.startNs = retryStartNs;
          scan.cursor = endNs;
          scan.span = null;
          scan.done = endNs <= retryStartNs;
        }
        attempt++;
        const rawTrades = await walkTrades({
          instrument,
          startNs: scan.startNs,
          endNs,
          budget,
          shouldStop: accountsForOrder,
          scan,
        });
        return rawTrades
          .filter(matchesOrder)
          .map(raw => parseTrade(raw));
      },
    });

    await priceTradeFees(matching, instrument);
    return matching.map(trade => toOrderFill({
      ...trade,
      tradeTime: new Date(trade.timestamp).toISOString(),
    }));
  };

  /**
   * Fetch and normalize every fill used by the ledger reconciliation tools.
   * Crypto.com's trade endpoint caps responses at 100 rows, so walk backward
   * in daily windows and halve any saturated window before accepting it.
   *
   * The walk runs as a sequence of bounded, paced steps over one fixed
   * [start, now] range (issue #966). A spent step budget means "work
   * remains", not failure: the next step resumes from the same cursor and
   * window span, so histories longer than one step's page budget (64 daily
   * windows) complete instead of failing every time. Transient page failures
   * are retried in place without losing progress; anything else (or too many
   * consecutive failures) rejects, and no partial result is ever returned.
   * @param {string|undefined} productId
   * @param {number} startTimestampMs
   * @param {import('../../types').ReconciliationScanOptions} [options]
   * @returns {Promise<import('../../types').ReconciliationFill[]>}
   */
  adapter.getReconciliationFills = async (productId, startTimestampMs, options = {}) => {
    const {
      signal,
      onProgress,
      stepPages = TRADE_SCAN_MAX_PAGES,
      maxConsecutiveFailures = RECONCILIATION_SCAN_MAX_RETRIES,
    } = options;
    const normalizedProductId = productId || 'BTC_USDT';
    const instrument = toCryptocomSymbol(normalizedProductId);
    const startTimestampNs = BigInt(Math.trunc(startTimestampMs)) * NS_PER_MS;
    const endTimestampNs = BigInt(Date.now()) * NS_PER_MS;
    const scan = createTradeScan({ instrument, startNs: startTimestampNs, endNs: endTimestampNs });
    const totalNs = scan.endNs > scan.startNs ? scan.endNs - scan.startNs : 0n;
    const report = () => {
      if (!onProgress) return;
      const scannedNs = scan.endNs - scan.cursor;
      onProgress({
        pages: scan.pages,
        fills: scan.rawFills.length,
        fraction: totalNs > 0n ? Number((scannedNs * 10_000n) / totalNs) / 10_000 : 1,
        cursorMs: Number(scan.cursor / NS_PER_MS),
        startMs: Number(scan.startNs / NS_PER_MS),
        endMs: Number(scan.endNs / NS_PER_MS),
        done: scan.done,
      });
    };

    const pagesPerStep = Math.max(1, Math.trunc(stepPages) || TRADE_SCAN_MAX_PAGES);
    let failures = 0;
    let pagesAtLastFailure = -1;
    let httpRetries = 0;
    while (!scan.done) {
      try {
        await advanceTradeScan(scan, { remaining: pagesPerStep }, { signal, onPage: report, resumable: true });
      } catch (err) {
        // Only failures with no accepted page in between count as consecutive.
        if (scan.pages > pagesAtLastFailure) {
          failures = 0;
          httpRetries = 0;
        }
        pagesAtLastFailure = scan.pages;
        if (!isRetryableScanError(err) || signal?.aborted || ++failures > maxConsecutiveFailures) throw err;
        const status = typeof err.status === 'number' ? err.status : undefined;
        const delay = readRetryDelay({
          attempt: failures - 1, httpRetries, status, error: err.cause, retryAfter: err.retryAfter,
        }, random, FILL_SCAN_RETRY_DELAY_MS * failures);
        if (delay === null) throw err;
        if (status !== undefined) httpRetries++;
        logger.warn(`Crypto.com reconciliation scan page failed; retrying from the same cursor (${failures}/${maxConsecutiveFailures}): ${err.message}`, {
          instrument, pages: scan.pages, error: err.message,
        });
        await awaitAndAccountQueuedTime(sleep(delay));
      }
    }
    report();
    const seenTrades = new Set();
    const trades = scan.rawFills.map(raw => parseTrade(raw, seenTrades)).filter(Boolean);
    await priceTradeFees(trades, normalizedProductId, signal);
    const fills = trades.map(toReconciliationFill);
    // The request range stops at scan start. The exchange may still be indexing
    // trades up to this bound. Keep it non-enumerable for array consumers.
    Object.defineProperty(fills, 'coveredThrough', { value: Number(scan.endNs / NS_PER_MS) });
    return fills;
  };

  /**
   * Get historical price candles
   * @param {string} productId - Product ID
   * @param {number} start - Start timestamp (seconds)
   * @param {number} end - End timestamp (seconds)
   * @param {string} granularity - Candle granularity
   * @returns {Promise<Candle[]>} Array of candle data
   */
  adapter.getCandles = async (productId, start, end, granularity) => {
    const instrument = toCryptocomSymbol(productId);

    // Map standard granularity to Crypto.com format
    const granularityMap = {
      'ONE_MINUTE': '1m',
      'FIVE_MINUTE': '5m',
      'FIFTEEN_MINUTE': '15m',
      'ONE_HOUR': '1h',
      'ONE_DAY': '1D',
    };

    // Granularity → seconds per candle, used to size the count parameter
    const granularitySeconds = {
      'ONE_MINUTE': 60,
      'FIVE_MINUTE': 300,
      'FIFTEEN_MINUTE': 900,
      'ONE_HOUR': 3600,
      'ONE_DAY': 86400,
    };

    const timeframe = granularityMap[granularity] || '1D';
    const granSec = granularitySeconds[granularity] || 86400;

    // Crypto.com defaults count=25 and caps at 300. Without an explicit
    // count, large windows silently return only the 25 most recent candles
    // — which broke the long-term candle store. Compute a count that fills
    // the requested window, capped at the API's maximum.
    const windowSec = Math.max(0, end - start);
    const requestedCount = Math.min(300, Math.max(1, Math.ceil(windowSec / granSec)));

    const result = await readPublic('public/get-candlestick', {
      instrument_name: instrument,
      timeframe,
      start_ts: start * 1000, // Convert to milliseconds
      end_ts: end * 1000,
      count: requestedCount,
    });

    const candles = result.data || [];

    return candles.map(c => ({
      timestamp: c.t,
      open: parseFloat(c.o),
      high: parseFloat(c.h),
      low: parseFloat(c.l),
      close: parseFloat(c.c),
      volume: parseFloat(c.v),
    }));
  };

  return adapter;
};

module.exports = {
  createCryptocomAdapter,
};
