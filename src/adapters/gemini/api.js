// @ts-check
const path = require('node:path');
const { ORDER_STATUS } = require('../../engine/order-status');
const crypto = require('node:crypto');
const { getRestAuthHeaders } = require('./auth');
const { toGeminiSymbol, splitGeminiSymbol } = require('./symbol');
const {
  createBaseAdapter, defaultSleep,
  collectOrderFillsWithRetry, FILL_SCAN_RETRIES, isUsableOrderId, createPriceUnavailableError, isIncomplete, markIncomplete,
} = require('../base-adapter');
const {
  parseStrictNonNegativeDecimal, parseOpenOrderFilledSize, withFilledSizeKnown, validateProductIncrements, prepareLimitOrder, buildRejectedLimitOrderResult, toOrderFill, toReconciliationFill,
  takeReconciliationTradeId, priceTradeFees: priceTradeFeesShared, toAccountFeeRates, parseBidAsk,
} = require('../normalize');
const {
  createNetworkError, createPublicNetworkError, createPublicRequester, createExchangeRequester,
  createRestThrottle, readRetryDelay, isCancelOrderStateRefusal, withErrorPrefix,
} = require('../http');
const { createStandardKeyFileLoader } = require('../key-validation');
const { finiteFloat, parseFiniteNumber } = require('../../shared-utils');
const { createContextLogger } = require('../../logger');
const { DATA_DIR } = require('../../config/paths');
const { createIncrementsCache } = require('../increments-cache');
const { tradeEvents } = require('../../trade-events');

const INCOMPLETE_TRADE_HISTORY = 'Gemini trade history ended before completeness could be verified';

/**
 * @typedef {import('../../types').AccountBalance} AccountBalance
 * @typedef {import('../../types').ProductIncrements} ProductIncrements
 * @typedef {import('../../types').LimitSellResult} LimitSellResult
 * @typedef {import('../../types').LimitBuyResult} LimitBuyResult
 * @typedef {import('../../types').OrderDetails} OrderDetails
 * @typedef {import('../../types').OpenOrder} OpenOrder
 * @typedef {import('../../types').CancelResult} CancelResult
 * @typedef {import('../../types').OrderFill} OrderFill
 * @typedef {import('../../types').Candle} Candle
 * @typedef {import('../../types').ApiCredentials} ApiCredentials
 * @typedef {import('../../types').ExchangeAdapter} ExchangeAdapter
 */

const REST_BASE_URL = 'https://api.gemini.com';

// Gemini private REST limit is ~5 req/s. Spacing every 200ms keeps a reconcile
// burst (order/status × N + balances + mytrades) from tripping the rate limiter
// and 429-failing the heartbeat — the call that keeps resting orders alive
// (issue #193). Spacing is plain FIFO, not priority: the heartbeat can queue
// behind a burst, but the worst-case delay (~N×200ms) is negligible against
// both the 60s heartbeat cadence and Gemini's ~5-min order-cancel window.
const REST_MIN_INTERVAL_MS = 200;
const RATE_LIMIT_MAX_RETRIES = 2;   // attempts beyond the first, on HTTP 429 only
const RATE_LIMIT_BACKOFF_MS = 500;  // linear: 500ms, 1000ms

// Consecutive 60s heartbeats that fail before the operator is told, which still
// leaves time to act inside Gemini's ~5-min order-cancel window.
const HEARTBEAT_ALERT_FAILURES = 3;

// The only endpoint that can create an order. A transport or response-decoding
// failure here is AMBIGUOUS (Gemini may already hold the order), so it surfaces
// as an unknown outcome carrying the client_order_id instead of a plain network
// error that a caller would read as "it never happened". (#427)
const ORDER_PLACEMENT_ENDPOINT = '/v1/order/new';
const ORDER_STATUS_ENDPOINT = '/v1/order/status';
const PRIVATE_READS = new Set(['/v1/balances', '/v1/notionalvolume', '/v1/orders', '/v1/mytrades', ORDER_STATUS_ENDPOINT]);

/** @param {unknown} value @param {number} multiplier */
const parseTimestampMs = (value, multiplier) => {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const ms = new Date(Number(value) * multiplier).getTime();
  return Number.isFinite(ms) ? ms : null;
};

/** @param {{timestampms?: number|string, timestamp?: number|string}} item */
const getTimestampMs = (item) => parseTimestampMs(item.timestampms, 1) ?? parseTimestampMs(item.timestamp, 1000);

/** @param {{timestampms?: number|string, timestamp?: number|string}} item */
const toIsoTimestamp = (item) => new Date(getTimestampMs(item) ?? Date.now()).toISOString();

/**
 * @param {any} raw
 * @param {Set<string>} [seenTrades] Reconciliation's trade IDs seen so far
 * @returns {import('../normalize').NormalizedTrade|null}
 */
const parseTrade = (raw, seenTrades) => {
  const tradeId = seenTrades ? takeReconciliationTradeId(raw.tid, seenTrades) : raw.tid?.toString();
  if (seenTrades && !tradeId) return null;

  const timestamp = getTimestampMs(raw);
  const rawFeeCurrency = typeof raw.fee_currency === 'string' ? raw.fee_currency.trim() : '';
  return {
    tradeId,
    orderId: seenTrades ? String(raw.order_id || '') : raw.order_id?.toString(),
    productId: raw.symbol,
    side: seenTrades ? String(raw.type || '') : raw.type?.toUpperCase(),
    price: parseFloat(raw.price || 0),
    size: parseFloat(raw.amount || 0),
    commission: finiteFloat(raw.fee_amount),
    tradeTime: seenTrades ? undefined : new Date(timestamp ?? Date.now()).toISOString(),
    timestamp: timestamp ?? 0,
    feeCurrency: rawFeeCurrency ? rawFeeCurrency.toUpperCase() : undefined,
    liquidityIndicator: raw.is_maker ? 'MAKER' : 'TAKER',
  };
};

/**
 * Whether a raw Gemini trade carries a valid finite fee_amount.
 * Trades without a fee do not cover expected fill size yet and must be
 * filtered before normalization (which defaults absent fees to 0).
 * @param {any} trade
 * @returns {boolean}
 */
const hasValidFeeAmount = (trade) => {
  const fee = trade?.fee_amount;
  return (typeof fee === 'number' || (typeof fee === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(fee.trim())))
    && Number.isFinite(Number(fee));
};

/** Gemini reports lifecycle flags instead of a status string. A full fill
 * requires a positive original amount; absent flags leave the order unresolved. */
const geminiOrderStatus = (order, executed, original) => {
  if (order.result === 'error') return ORDER_STATUS.REJECTED;
  if (order.is_cancelled === true) return ORDER_STATUS.CANCELLED;
  if (order.is_live === true) return executed > 0 ? ORDER_STATUS.PARTIALLY_FILLED : ORDER_STATUS.OPEN;
  if (order.is_live === false) return original > 0 && executed >= original ? ORDER_STATUS.FILLED : ORDER_STATUS.EXPIRED;
  return ORDER_STATUS.UNKNOWN;
};

/**
 * Whether an HTTP error should be retried. Only a 429 (rate limit) qualifies,
 * and only while attempts remain. The shared requester excludes placement before consulting the retry policy.
 * @param {number} status
 * @param {number} attempt - zero-based attempt index already performed
 * @param {number} maxRetries
 * @returns {boolean}
 */
const isRetryableRateLimit = (status, attempt, maxRetries) =>
  status === 429 && attempt < maxRetries;

/**
 * Create a Gemini adapter instance
 * @param {string|null} [keysPath] - Path to keys file (defaults to data/gemini-keys.json)
 * @param {{sleep?: (ms: number) => Promise<void>, random?: () => number}} [options] - Adapter options; `sleep` overrides the 429 retry backoff delay and defaults to the production sleep.
 * @returns {ExchangeAdapter} Gemini adapter with all required methods
 */
const createGeminiAdapter = (keysPath = null, { sleep = defaultSleep, random = Math.random } = {}) => {
  // Resolve keys path
  const resolvedKeysPath = keysPath || path.join(DATA_DIR, 'gemini-keys.json');

  // Start with base adapter
  // Built up by assignment below; every ExchangeAdapter method is attached
  // before the factory returns (src/adapters/index.js validates it).
  const adapter = /** @type {ExchangeAdapter} */ (createBaseAdapter('gemini'));
  const incrementsCache = createIncrementsCache();
  const logger = createContextLogger({ exchange: 'gemini' });

  // Serializes all private REST calls to ~5 req/s (issue #193).
  const acquireRestSlot = createRestThrottle({ minIntervalMs: REST_MIN_INTERVAL_MS });

  const keyLoader = createStandardKeyFileLoader({ keysPath: resolvedKeysPath, label: 'Gemini' });
  adapter.hasValidKeys = keyLoader.hasValidKeys;
  adapter.loadCredentials = keyLoader.loadCredentials;

  /**
   * Gemini's "this order does not exist" signal: HTTP 404, or a reason code of
   * OrderNotFound on any status. Anything else is an inconclusive lookup.
   * @param {any} err
   * @returns {boolean}
   */
  const isOrderNotFound = (err) =>
    err?.status === 404 || /ordernotfound/i.test(err?.responseData?.reason ?? '');

  /**
   * @param {Response} response
   * @param {string} endpoint
   * @param {any} responseData
   */
  const createApiError = (response, endpoint, responseData) => {
    const detail = responseData?.reason || responseData?.message || '';
    const error = Object.assign(new Error(`Gemini API ${response.status}: ${response.statusText}${detail ? ` (${detail})` : ''}`), {
      status: response.status,
      endpoint,
      responseData,
    });
    return Object.assign(error, { orderNotFound: isOrderNotFound(error) });
  };

  const request = createExchangeRequester({
    label: 'Gemini',
    buildRequest: ({ path, payload }) => {
      const { apiKey, apiSecret } = adapter.loadCredentials();
      const headers = getRestAuthHeaders(apiKey, apiSecret, path, payload);
      return { url: REST_BASE_URL + path, options: { method: 'POST', headers } };
    },
    parseBody: (raw, ok) => JSON.parse(ok ? raw.replace(/"(order_id|tid)":\s*(\d{15,})/g, '"$1":"$2"') : raw),
    isPlacement: ({ path }) => path === ORDER_PLACEMENT_ENDPOINT,
    clientOrderIdOf: ({ payload }) => payload?.client_order_id,
    classifyAck: acknowledgement => {
      const rejected = acknowledgement?.result === 'error' &&
        typeof acknowledgement.reason === 'string' && acknowledgement.reason.trim().length > 0;
      const cancelled = acknowledgement?.is_cancelled;
      const validCancellationFlag = cancelled === undefined || typeof cancelled === 'boolean';
      const executed = acknowledgement?.executed_amount;
      const confirmedCancellation = acknowledgement?.is_cancelled !== true ||
        (((typeof executed === 'string' && executed.trim().length > 0) || typeof executed === 'number') &&
          Number.isFinite(Number(executed)) && Number(executed) >= 0);
      // An identified IOC cancellation still needs a known fill amount: a
      // missing/invalid amount cannot establish that no money moved.
      return rejected || (isUsableOrderId(acknowledgement?.order_id) && validCancellationFlag && confirmedCancellation);
    },
    toApiError: (response, data, { endpoint }, placement) => {
      if (!response.ok) return createApiError(response, endpoint, data);
      if (placement) return null;
      if (data === null || typeof data !== 'object') {
        return createNetworkError(`Gemini API expected a JSON object or array on ${endpoint}`, endpoint);
      }
      return data.result === 'error' ? createApiError(response, endpoint, data) : null;
    },
    throttle: acquireRestSlot,
    retryPolicy: ({ path }, ctx) => {
      if (PRIVATE_READS.has(path)) return readRetryDelay(ctx, random);
      // Cancellation and heartbeat keep their existing HTTP 429-only policy.
      return isRetryableRateLimit(ctx.status, ctx.attempt, RATE_LIMIT_MAX_RETRIES)
        ? RATE_LIMIT_BACKOFF_MS * (ctx.attempt + 1) : null;
    },
    sleep,
  });
  const makeRestRequest = (path, payload = {}, signal = undefined) => request({ method: 'POST', path, endpoint: `POST ${path}`, payload, signal });

  // Public market-data reads: retried under the read policy, never throttled with the private slot.
  const publicRequest = createPublicRequester({
    label: 'Gemini',
    buildUrl: ({ path }) => `${REST_BASE_URL}${path}`,
    toApiError: (response, _body, { endpoint }) => response.ok ? null
      : Object.assign(new Error(`Gemini API ${response.status}: ${response.statusText}`), { status: response.status, endpoint }),
    sleep,
    random,
  });
  /**
   * Make public REST request (no auth)
   * @param {string} endpoint - API endpoint
   * @param {AbortSignal} [signal]
   * @returns {Promise<any>} API response
   */
  const readPublic = (endpoint, signal) => publicRequest({ method: 'GET', path: endpoint, endpoint, signal });

  /**
   * The account's current API fee rates (Gemini reports them in basis points).
   * @returns {Promise<import('../../types').AccountFeeRates>}
   */
  adapter.getFeeRates = async () => {
    const data = await makeRestRequest('/v1/notionalvolume');
    return toAccountFeeRates({
      maker: data?.api_maker_fee_bps, taker: data?.api_taker_fee_bps, tier: data?.fee_tier?.tier, divisor: 10000,
    });
  };

  /**
   * Get account balance for a specific currency
   * @param {string} currency - Currency code (e.g., 'USD', 'BTC', 'USDC')
   * @returns {Promise<AccountBalance>}
   */
  adapter.getAccountBalance = async (currency) => {
    const requested = currency.toUpperCase();

    const balances = await makeRestRequest('/v1/balances');
    if (!Array.isArray(balances)) {
      throw createNetworkError('Gemini API expected an array of balances', 'POST /v1/balances');
    }

    const findCurrency = (code) =>
      balances.find(b => typeof b?.currency === 'string' && b.currency.toUpperCase() === code);
    // toGeminiSymbol trades *-USDC funds on the USD book, so their quote balance is the USD row.
    const account = findCurrency(requested === 'USDC' ? 'USD' : requested);

    if (!account) {
      return { available: 0, hold: 0, total: 0 };
    }

    const available = finiteFloat(account.available);
    const total = finiteFloat(account.amount);
    const hold = Math.max(0, total - available);

    return { available, hold, total };
  };

  /**
   * @param {string} symbol - Gemini lowercase symbol (e.g. 'btcusd')
   * @param {string} productLabel - Human-readable product label for errors
   * @param {AbortSignal} [signal]
   * @returns {Promise<number>}
   */
  const fetchTickerPrice = async (symbol, productLabel, signal) => {
    const ticker = await readPublic(`/v1/pubticker/${symbol}`, signal);
    const price = parseFloat(ticker?.last);
    if (!Number.isFinite(price) || price <= 0) {
      throw createPriceUnavailableError('gemini', productLabel, ticker?.last);
    }
    return price;
  };

  /**
   * Get current price for a product
   * @param {string} productId - Product ID (e.g., 'BTC-USD' or 'BTCUSD')
   * @param {AbortSignal} [signal]
   * @returns {Promise<number>} Current price
   */
  const getCurrentPrice = (productId, signal) =>
    fetchTickerPrice(toGeminiSymbol(productId), productId, signal);
  adapter.getCurrentPrice = getCurrentPrice;

  /**
   * Convert non-quote trade fees into the pair's quote currency before either
   * fill reader publishes them (mirrors Crypto.com's #2793 contract).
   * Base-currency fees use the trade's own execution price; third-currency fees
   * use a per-read market quote and fail closed with feePriceUnavailable when
   * no usable conversion price is available.
   * @param {import('../normalize').NormalizedTrade[]} trades
   * @param {string|null} [fallbackProductId]
   * @param {AbortSignal} [signal]
   */
  const priceTradeFees = (trades, fallbackProductId, signal) => priceTradeFeesShared(trades, {
    exchange: 'gemini',
    label: '[gemini]',
    split: (trade) => splitGeminiSymbol(trade.productId || fallbackProductId || 'btcusd'),
    signal,
    fetchRate: async (feeCurrency, quote, sig) => {
      try {
        return await fetchTickerPrice(`${feeCurrency}${quote}`.toLowerCase(), `${feeCurrency}-${quote}`, sig);
      } catch (directErr) {
        sig?.throwIfAborted();
        // Gemini only lists one orientation for many pairs (e.g. btcusd, not usdbtc).
        // Fall back to the inverse ticker when the direct pair is unavailable.
        try {
          return 1 / await fetchTickerPrice(`${quote}${feeCurrency}`.toLowerCase(), `${quote}-${feeCurrency}`, sig);
        } catch {
          throw directErr;
        }
      }
    },
  });

  /**
   * Get current bid/ask for a product
   * @param {string} productId - Product ID (e.g., 'BTC-USD' or 'BTCUSD')
   * @returns {Promise<{bid: number, ask: number}>} Bid and ask prices
   */
  adapter.getBidAsk = async (productId) => {
    const symbol = toGeminiSymbol(productId);
    const ticker = await readPublic(`/v1/pubticker/${symbol}`);
    return parseBidAsk('gemini', productId, ticker?.bid, ticker?.ask);
  };

  /**
   * Static instrument increments for order rounding, cached per product with
   * in-flight deduplication. Never reads the live ticker, so a failing public
   * ticker cannot block limit placement.
   * @param {string} productId - Product ID
   * @returns {Promise<Readonly<ProductIncrements>>}
   */
  adapter.getProductIncrements = (productId) => incrementsCache(productId, async () => {
    const endpoint = `/v1/symbols/details/${toGeminiSymbol(productId)}`;
    const details = await readPublic(endpoint);
    if (!details || typeof details !== 'object' || details.result === 'error') {
      throw createNetworkError(`gemini returned no product details for ${productId}`, endpoint);
    }
    return validateProductIncrements({
      baseIncrement: details.tick_size,
      quoteIncrement: details.quote_increment,
      baseMinSize: details.min_order_size ?? '0.00001',
    }, 'gemini', productId, endpoint);
  });

  /**
   * Place a limit buy or sell order through Gemini's shared order/new shape.
   * @param {'buy'|'sell'} side
   * @param {string} productId
   * @param {number} baseAmount
   * @param {number} price
   * @param {{postOnly?: boolean, clientOrderId?: string}} [options]
   * @returns {Promise<LimitSellResult|LimitBuyResult>}
   */
  const placeLimitOrder = async (side, productId, baseAmount, price, options = {}) => {
    const symbol = toGeminiSymbol(productId);
    // A caller-supplied id makes the placement reconcilable from its own
    // durable record (manual recovery buys, issue #1058).
    const clientOrderId = options.clientOrderId || crypto.randomUUID().replace(/-/g, '');
    const postOnly = options.postOnly !== false; // Default to true

    // Static increments for proper rounding (cached; no live price needed)
    const product = await adapter.getProductIncrements(productId);
    const prepared = prepareLimitOrder(product, baseAmount, price);
    const { roundedAmount, roundedPrice } = prepared;
    if (prepared.rejected) {
      return buildRejectedLimitOrderResult(prepared, clientOrderId);
    }

    const orderPayload = {
      symbol,
      amount: prepared.size,
      price: prepared.price,
      side,
      type: 'exchange limit',
      client_order_id: clientOrderId,
      options: postOnly ? ['maker-or-cancel'] : [],
    };

    const result = await makeRestRequest('/v1/order/new', orderPayload);

    // A cancelled remainder can still leave an execution for the caller to book.
    const filledSize = Math.max(0, parseFiniteNumber(result.executed_amount) || 0);
    const filledPrice = Math.max(0, parseFiniteNumber(result.avg_execution_price) || 0);
    const success = isUsableOrderId(result.order_id) && (!result.is_cancelled || filledSize > 0);
    const cancellationMessage = postOnly ? 'Order was cancelled (maker-or-cancel rejected)' : 'Order was cancelled';

    return {
      orderId: result.order_id,
      status: geminiOrderStatus(result, filledSize, Number(result.original_amount)),
      clientOrderId,
      success,
      errorMessage: success ? null : result.reason || (result.is_cancelled ? cancellationMessage : null),
      baseSize: roundedAmount,
      limitPrice: roundedPrice,
      filledSize,
      filledPrice,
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
    placeLimitOrder('sell', productId, baseAmount, price, options);

  /**
   * Place a post-only limit buy order (maker-prefer)
   * @param {string} productId - Product ID
   * @param {number} baseAmount - Amount of base currency to buy
   * @param {number} price - Limit price in quote currency
   * @param {Object} [options] - Order options
   * @param {boolean} [options.postOnly] - Whether to use post-only mode (default: true)
   * @returns {Promise<LimitBuyResult>} Order result
   */
  adapter.placeLimitBuy = (productId, baseAmount, price, options = {}) =>
    placeLimitOrder('buy', productId, baseAmount, price, options);

  /** @param {any} result @param {number} [executedAmount] @returns {OrderDetails} */
  const normalizeOrderDetail = (result, executedAmount = parseFloat(result.executed_amount || 0)) => {
    const originalAmount = parseFloat(result.original_amount || 0);
    const avgPrice = parseFloat(result.avg_execution_price || 0);

    return {
      orderId: result.order_id?.toString(),
      productId: result.symbol,
      side: result.side?.toUpperCase(),
      status: geminiOrderStatus(result, executedAmount, originalAmount),
      filledSize: executedAmount,
      filledValue: executedAmount * avgPrice,
      averageFilledPrice: avgPrice,
      completionPercentage: originalAmount > 0 ? (executedAmount / originalAmount) * 100 : 0,
      totalFees: 0, // Gemini fees are deducted from proceeds, need to calculate separately
      createdTime: toIsoTimestamp(result),
      clientOrderId: result.client_order_id || null,
      ...(Number.isFinite(originalAmount) && originalAmount > 0 ? { originalSize: originalAmount } : {}),
    };
  };

  /** @param {string} orderId */
  const fetchOrderStatus = async (orderId) => {
    const order = await makeRestRequest(ORDER_STATUS_ENDPOINT, { order_id: orderId });
    if (Array.isArray(order) || !isUsableOrderId(order.order_id)) {
      throw createNetworkError('Gemini API order status did not identify an order', `POST ${ORDER_STATUS_ENDPOINT}`);
    }
    return order;
  };

  /**
   * Get order status
   * @param {string} orderId - Order ID (kept as string to preserve precision for large IDs)
   * @returns {Promise<OrderDetails>} Order details
   */
  adapter.getOrder = async (orderId) => {
    return normalizeOrderDetail(await fetchOrderStatus(orderId));
  };

  /**
   * Find an order on the exchange by the deterministic client_order_id we sent.
   * Resolves an ambiguous placement outcome (#427): Gemini's order/status
   * endpoint accepts client_order_id in place of order_id, so this is an
   * authoritative point lookup rather than a scan of recent history.
   *
   * Returns null ONLY when Gemini positively reports the order does not exist —
   * i.e. the placement never landed and is safe to re-place. Any other lookup
   * failure propagates: "we could not check" must never be read as "it isn't
   * there", which is exactly how a live order gets double-placed.
   * @param {string} clientOrderId - Deterministic client order id we submitted
   * @param {string|null} [productId] - Optional product identity check
   * @returns {Promise<OrderDetails|null>} Normalized order details, or null if absent
   */
  adapter.findOrderByClientOrderId = async (clientOrderId, productId = null) => {
    if (!clientOrderId) return null;

    const notFound = Symbol('order-not-found');
    let result = await makeRestRequest(ORDER_STATUS_ENDPOINT, { client_order_id: clientOrderId })
      .catch((err) => {
        if (isOrderNotFound(err)) return notFound;
        throw err;
      });

    if (result === notFound) return null;

    // Client-id lookups return an array in production. Select only an exact,
    // unique match; an empty or ambiguous array is not proof of absence.
    if (Array.isArray(result)) {
      const matches = result.filter(order => order?.client_order_id === clientOrderId);
      if (matches.length !== 1) {
        throw new Error(`Gemini client order lookup returned ${matches.length} matching orders — outcome still unresolved`);
      }
      result = matches[0];
    }
    if ((result?.client_order_id && result.client_order_id !== clientOrderId)
      || (productId && result?.symbol && result.symbol.toLowerCase() !== toGeminiSymbol(productId))) {
      throw new Error('Gemini client order lookup returned a different order — outcome still unresolved');
    }

    // A decoded response that carries no order_id is INCONCLUSIVE, not absent.
    // Throwing keeps the placement unresolved (the caller re-raises rather than
    // re-placing); returning null here would invite a double-place, and
    // adopting it would register an undefined order id into pending tracking.
    if (!result?.order_id) {
      throw new Error(`Gemini order lookup for client_order_id ${clientOrderId} returned no order id — outcome still unresolved`);
    }

    let executedAmount;
    try {
      executedAmount = parseStrictNonNegativeDecimal(result.executed_amount);
    } catch {
      throw new Error('Gemini client order lookup returned no valid fill amount — outcome still unresolved');
    }
    return normalizeOrderDetail(result, executedAmount);
  };

  /**
   * Get all open orders for a product
   * @param {string} productId - Product ID
   * @returns {Promise<OpenOrder[]>} List of open orders
   */
  adapter.getOpenOrders = async (productId) => {
    const orders = await makeRestRequest('/v1/orders');
    if (!Array.isArray(orders)) {
      throw createNetworkError('Gemini API expected an array of open orders', 'POST /v1/orders');
    }
    const symbol = toGeminiSymbol(productId);

    return orders
      .filter(order => typeof order?.symbol === 'string' && order.symbol.toLowerCase() === symbol)
      .map(order => {
        // finiteFloat (not a bare `parseFloat(x || 0)`) guards a TRUTHY but
        // non-numeric field too — e.g. original_amount: "N/A" — which would
        // otherwise parse to NaN and poison the fallback subtraction below.
        const originalSize = finiteFloat(order.original_amount);
        const { filledSize, filledSizeKnown } = parseOpenOrderFilledSize(order.executed_amount);
        // Gemini's /v1/orders response carries remaining_amount directly when
        // present; fall back to originalSize - filledSize so a payload that
        // omits it — or an older API shape — still yields a real number.
        // NaN would defeat this exact fix: the orphan-sell detector's
        // `o.size > 0` check treats `NaN > 0` as false, same as `undefined >
        // 0`, so Gemini's untracked-sell warning would silently never fire
        // (issue #684). Validate the parsed value is finite, not just that
        // the raw field is non-null — a present-but-unparseable value (e.g.
        // "", "N/A") would otherwise take this branch and still yield NaN.
        const remainingParsed = parseFloat(order.remaining_amount);
        // Clamp the fallback at zero too, same as Coinbase's getOpenOrders —
        // a payload missing/unparseable original_amount can leave
        // originalSize at its 0 fallback while executed_amount is still
        // reported nonzero, which would otherwise go negative.
        const size = Number.isFinite(remainingParsed)
          ? remainingParsed
          : Math.max(0, originalSize - filledSize);
        return withFilledSizeKnown({
          orderId: order.order_id?.toString(),
          productId: order.symbol,
          side: order.side?.toUpperCase(),
          status: geminiOrderStatus(order, filledSize, originalSize),
          size,
          originalSize,
          price: finiteFloat(order.price),
          filledSize,
          createdTime: toIsoTimestamp(order),
          clientOrderId: order.client_order_id || null,
        }, filledSizeKnown);
      });
  };

  const GEMINI_CANCEL_REFUSAL_PATTERN = /order[_\s-]*(?:not[_\s-]*(?:found|live|active|open)|already[_\s-]*(?:filled|cancell?ed|closed)|is[_\s-]*(?:filled|cancell?ed|closed))/i;

  /**
   * Cancel an order
   * @param {string} orderId - Order ID (kept as string to preserve precision for large IDs)
   * @returns {Promise<CancelResult>} Cancel result (with normalized terminal `order` when Gemini returns valid terminal fields)
   */
  adapter.cancelOrder = async (orderId) => {
    let result;
    try {
      result = await makeRestRequest('/v1/order/cancel', { order_id: orderId });
    } catch (err) {
      if (isCancelOrderStateRefusal(err, GEMINI_CANCEL_REFUSAL_PATTERN)) return { success: false };
      throw err;
    }

    const success = result.is_cancelled === true;
    if (result && typeof result === 'object' && !Array.isArray(result)
      && isUsableOrderId(result.order_id)
      && String(result.order_id) === String(orderId)
      && result.is_live !== true) {
      try {
        const executedAmount = parseStrictNonNegativeDecimal(result.executed_amount);
        if (executedAmount > 0) {
          const avgPrice = parseStrictNonNegativeDecimal(result.avg_execution_price);
          if (!(avgPrice > 0)) throw new Error('missing positive avg_execution_price');
        }
        if (result.original_amount !== undefined && result.original_amount !== null && String(result.original_amount).trim() !== '') {
          parseStrictNonNegativeDecimal(result.original_amount);
        }
        const order = normalizeOrderDetail(result, executedAmount);
        if (order.status === ORDER_STATUS.CANCELLED || order.status === ORDER_STATUS.FILLED) {
          return { success, order };
        }
      } catch {
        // Missing or malformed fill fields — fall back to plain ack/refusal so
        // callers verify via getOrder instead of trusting partial data.
      }
    }

    return { success };
  };

  /**
   * Walk /v1/mytrades forward from a timestamp, paginating past the
   * per-request trade cap and stitching slices so the whole [since, now]
   * window is reachable even when it holds far more than one page of trades.
   * @param {string|null} symbol - Gemini symbol (e.g., 'ethusd'), or null for all symbols
   * @param {number} sinceTimestampMs - Start timestamp in milliseconds
   * @param {{ signal?: AbortSignal, shouldStop?: (byTid: Map<string, any>) => boolean, holdCursorAt?: (trade: any) => boolean, scanState?: { byTid: Map<string, any>, sinceMs: number } }} [options]
   * @returns {Promise<Array>} Raw trade rows since the timestamp (deduped by tid)
   */
  const fetchTradesSince = async (symbol, sinceTimestampMs, { signal, shouldStop, holdCursorAt, scanState } = {}) => {
    const PAGE_SIZE = 500;

    // /v1/mytrades treats `timestamp` as a SINCE lower bound and, when more
    // than limit_trades match, returns the OLDEST limit_trades at-or-after it
    // (the page is rendered most-recent-first, which originally looked like a
    // "newest page", but live-probing 2026-06-11 with limit=1/5/50 against a
    // fixed early `since` showed the OLDEST trade is always retained while the
    // newest edge grows with the limit — i.e. the cap drops the NEWEST overflow,
    // not the oldest). symbol omitted (null) → all-symbol scan (also
    // live-verified: HTTP 200, trades across all symbols).
    //
    // Because the cap keeps the oldest matches, a forward-advancing `since`
    // cursor is the correct pagination idiom (Gemini has no upper-bound/
    // older-than param, but it doesn't need one here): each full page tells us
    // the newest timestamp it reached, and re-requesting with `since` set to
    // that timestamp walks forward into the next slice. The boundary trade(s)
    // at exactly that second reappear and are dropped by tid dedup. This
    // reaches EVERY trade in [since, now], so >500-fill orders are no longer
    // truncated (issue #130).
    const symbolLabel = symbol || 'all-symbols';
    const byTid = scanState ? scanState.byTid : new Map();
    let sinceMs = scanState ? scanState.sinceMs : sinceTimestampMs;
    let prevNewestMs = -1;

    // Each full page must advance `since` past at least one trade, so a finite
    // window yields finite pages. Cap iterations anyway to guarantee
    // termination against a pathological response.
    const MAX_PAGES = 10000;
    // Set only when the window was read to its end; an unreachable same-second
    // cluster or an exhausted page cap leaves the result incomplete.
    let complete = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      signal?.throwIfAborted();
      const params = { limit_trades: PAGE_SIZE, timestamp: Math.floor(sinceMs / 1000) };
      if (symbol) params.symbol = symbol;
      const trades = await makeRestRequest('/v1/mytrades', params, signal);

      // Only a real empty array is an empty page; any other body leaves the scan incomplete.
      if (!Array.isArray(trades)) break;
      if (trades.length === 0) { complete = true; break; }

      let newestMs = -1;
      for (const trade of trades) {
        // tid is a big-int string (preserved by makeRestRequest); never Number() it.
        const tid = trade.tid?.toString();
        if (tid !== undefined) byTid.set(tid, trade);
        const ts = getTimestampMs(trade) ?? 0;
        if (ts > newestMs) newestMs = ts;
      }

      if (scanState) {
        // Never advance the retry resume cursor past a target trade that still
        // needs a later retry to refresh it (e.g. fee_amount not yet populated).
        let resumeCeilingMs = Infinity;
        if (holdCursorAt) {
          for (const trade of byTid.values()) {
            if (holdCursorAt(trade)) {
              const ts = getTimestampMs(trade);
              const effectiveTs = ts != null ? ts : -Infinity;
              if (effectiveTs < resumeCeilingMs) resumeCeilingMs = effectiveTs;
            }
          }
        }
        const nextResumeMs = Math.min(newestMs, resumeCeilingMs);
        if (nextResumeMs > scanState.sinceMs) {
          scanState.sinceMs = nextResumeMs;
        }
      }

      if (shouldStop?.(byTid)) { complete = true; break; }

      // Partial page → the whole window is covered, we're done.
      if (trades.length < PAGE_SIZE) { complete = true; break; }

      // Full page. Advance `since` to the newest timestamp reached so the next
      // slice starts where this one ended (boundary trades dedup by tid).
      if (newestMs <= sinceMs && newestMs === prevNewestMs) {
        // No forward progress is possible — >PAGE_SIZE trades share the same
        // second AND we already requested that second. Gemini's `timestamp` is
        // second-granular with no sub-second/older-than cursor, so the newest
        // of that same-second cluster is genuinely unreachable. Surface it
        // rather than loop forever.
        logger.warn(`⚠️ [gemini] mytrades has >${PAGE_SIZE} trades at the same second for ${symbolLabel} (${new Date(newestMs).toISOString()}); the newest of that cluster is unreachable via Gemini's API — fill recovery may be incomplete`, {
          symbol: symbol || undefined,
          pageSize: PAGE_SIZE,
          newestTimestamp: new Date(newestMs).toISOString(),
        });
        break;
      }
      prevNewestMs = newestMs;
      sinceMs = newestMs;
    }

    const result = Array.from(byTid.values());
    if (!complete) markIncomplete(result, INCOMPLETE_TRADE_HISTORY);
    return result;
  };

  /**
   * Get fills for an order.
   * Gemini includes fees in the trade response.
   *
   * Gemini has no per-order trades endpoint — fills are synthesized from
   * /v1/mytrades. The old implementation hardcoded symbol 'btcusd' and the
   * most recent 100 trades with no time bound, so non-BTC funds always got
   * [] (fees lost, offline TP recovery corrupted) and even BTC orders became
   * unfindable once 100 newer trades occurred — the same failure mode as the
   * May 2026 Crypto.com CRO partial-fill leak (cryptocom/api.js getOrderFills).
   *
   * Fix (mirrors the Crypto.com approach): look up the order to learn its
   * symbol and creation time, then walk /v1/mytrades forward from that time
   * with pagination so fills are found regardless of product or trade volume.
   *
   * A failed order-status lookup, or a matched-fill total short of the
   * order's own `executed_amount`, throws `{ incompleteFills: true }` instead
   * of returning a partial set with no error (issue #679) — callers already
   * treat a throw here as retryable (see `ingestNewFillsForOrder`).
   * @param {string} orderId - Order ID
   * @returns {Promise<OrderFill[]>} List of fills
   */
  adapter.getOrderFills = async (orderId) => {
    // Step 1: locate the order so the trade scan uses the right symbol and
    // is bounded to the order's actual lifetime, and so completeness can be
    // verified against Gemini's own executed_amount. A lookup failure means
    // we can do neither — rethrow instead of degrading to a fixed 1h/
    // all-symbol scan that would silently under-report a fully-filled sell.
    const order = await withErrorPrefix(
      `[gemini] getOrderFills: order-status lookup failed for ${orderId}`,
      () => fetchOrderStatus(orderId),
    );
    const symbol = typeof order.symbol === 'string' ? order.symbol.toLowerCase() : null;
    const createdMs = getTimestampMs(order);
    const sinceMs = createdMs > 0 ? createdMs - 60000 : Date.now() - 60 * 60 * 1000; // 60s pad, or last hour when order carries no timestamp
    let executedAmount;
    try {
      executedAmount = parseStrictNonNegativeDecimal(order?.executed_amount);
    } catch {
      throw Object.assign(
        new Error(`[gemini] getOrderFills: invalid executed_amount for ${orderId}: ${JSON.stringify(order?.executed_amount ?? null)}`),
        { incompleteFills: true },
      );
    }

    // Step 2: paginate trades since order creation and filter by order.
    // Step 3: verify the matched fills actually account for everything the
    // exchange says executed — a short sum is the "partial fill" case worth
    // guarding against (distinct from designed holdback, which is computed
    // downstream from the fills this function returns). The most common
    // cause of a short match right after a fill is Gemini's own
    // trade-history eventual consistency (the fill just landed and
    // /v1/mytrades hasn't caught up yet), which normally clears within a
    // couple of seconds — retry briefly before rejecting. This matters
    // beyond this call alone: order-executor's polling-based fill detection
    // (checkPendingOrderFills) removes a terminal order from tracking
    // BEFORE invoking its fill callback, and Gemini has no order-event
    // WebSocket to rediscover it afterward, so a reject here on a merely
    // transient gap can strand that fill with no automatic retry path.
    const targetOrderId = orderId.toString();
    const isCountedOrderTrade = (trade) =>
      trade.order_id?.toString() === targetOrderId && hasValidFeeAmount(trade);
    const isUnpricedOrderTrade = (trade) =>
      trade.order_id?.toString() === targetOrderId && !hasValidFeeAmount(trade);
    const shouldStop = (byTid) => {
      if (!(executedAmount > 0)) return false;
      let matched = 0;
      for (const trade of byTid.values()) {
        if (isCountedOrderTrade(trade)) {
          matched += parseFloat(trade.amount || 0);
        }
      }
      return Number.isFinite(matched) && matched >= executedAmount - 1e-9;
    };
    const scanState = { byTid: new Map(), sinceMs };
    let attempt = 0;

    const matching = await collectOrderFillsWithRetry({
      expected: executedAmount,
      label: '[gemini]',
      orderId,
      sumOf: (trade) => trade.size,
      retries: FILL_SCAN_RETRIES,
      sleep,
      fetchMatching: async () => {
        // Intermediate retries resume from the cursor to save requests. A fill
        // that indexes late can be older than a trade already seen, so the
        // final retry rescans from the order's creation bound (byTid dedups,
        // shouldStop still exits early).
        if (attempt === FILL_SCAN_RETRIES) scanState.sinceMs = sinceMs;
        attempt++;
        const trades = await fetchTradesSince(symbol, sinceMs, {
          shouldStop,
          holdCursorAt: isUnpricedOrderTrade,
          scanState,
        });
        return trades
          .filter(isCountedOrderTrade)
          .map(raw => parseTrade(raw));
      },
    });

    await priceTradeFees(matching, symbol);
    return matching.map(toOrderFill);
  };

  // The newest bar returned is always a finished one, unlike Coinbase and Crypto.com.
  adapter.closedCandlesOnly = true;
  adapter.ignoresCandleRange = true;

  /**
   * Get historical price candles
   * NOTE: Gemini's public candles API only returns ~500 most recent candles
   * and is limited to 7 calendar days of data. The start/end params are ignored.
   * For longer backtests, cached data should be used.
   * @param {string} productId - Product ID
   * @param {number} start - Start timestamp (seconds) - NOT USED by Gemini API
   * @param {number} end - End timestamp (seconds) - NOT USED by Gemini API
   * @param {string} granularity - Candle granularity (1m, 5m, 15m, 30m, 1hr, 6hr, 1day)
   * @returns {Promise<Candle[]>} Array of candle data (max ~500 candles)
   */
  adapter.getCandles = async (productId, start, end, granularity) => {
    const symbol = toGeminiSymbol(productId);

    // Map Coinbase granularity to Gemini
    const granularityMap = {
      'ONE_MINUTE': '1m',
      'FIVE_MINUTE': '5m',
      'FIFTEEN_MINUTE': '15m',
      'ONE_HOUR': '1hr',
      'ONE_DAY': '1day',
    };

    const geminiGranularity = granularityMap[granularity] || '1day';

    const endpoint = `/v2/candles/${symbol}/${geminiGranularity}`;
    const candles = await readPublic(endpoint).catch(err => {
      logger.error(`Gemini candles API error for ${symbol}: ${err.message}`, {
        pair: productId,
        symbol,
        granularity: geminiGranularity,
        error: err.message,
      });
      throw err;
    });

    if (!Array.isArray(candles)) {
      const error = createPublicNetworkError('Gemini', endpoint, new Error('Unexpected response format (expected an array)'));
      logger.error(`Gemini candles API returned unexpected format for ${symbol}`, {
        pair: productId,
        symbol,
        granularity: geminiGranularity,
        responseType: typeof candles,
      });
      throw error;
    }

    // Gemini returns [timestamp, open, high, low, close, volume]
    return candles.map(c => ({
      timestamp: c[0],
      open: parseFloat(c[1]),
      high: parseFloat(c[2]),
      low: parseFloat(c[3]),
      close: parseFloat(c[4]),
      volume: parseFloat(c[5]),
    }));
  };

  /**
   * Start sending periodic heartbeats to keep orders alive.
   * Gemini API keys with "Requires Heartbeat" enabled will cancel
   * all open orders if no heartbeat is received within ~5 minutes.
   *
   * The adapter is a cached per-exchange singleton shared by every fund in
   * the process, so the single heartbeat timer is refcounted by owner key:
   * each consumer (fund) registers on start and deregisters on stop, and the
   * timer is only cleared when the last consumer stops. This prevents
   * stopping fund A from killing fund B's heartbeat (which would let Gemini
   * auto-cancel fund B's open orders ~5 minutes later).
   * Calls are idempotent per owner — double-start/double-stop from the same
   * engine cannot skew the refcount.
   */
  let heartbeatTimer = null;
  let heartbeatRun = 0;
  let heartbeatFailures = 0;
  // Outlives a stop/start, so a reported outage still gets its recovery line.
  let heartbeatAlerted = false;
  const heartbeatOwners = new Set();
  const heartbeatContext = (owner) => ({
    pair: owner.includes('/') ? owner.slice(owner.indexOf('/') + 1) : undefined,
    owner,
    consumers: heartbeatOwners.size,
  });
  const sharedHeartbeatContext = () => ({
    owners: Array.from(heartbeatOwners),
    consumers: heartbeatOwners.size,
  });
  adapter.startHeartbeat = (owner = 'default') => {
    heartbeatOwners.add(owner);
    if (heartbeatTimer) {
      logger.info(`💓 [gemini] Heartbeat already running — ${owner} registered (${heartbeatOwners.size} consumer(s))`, heartbeatContext(owner));
      return;
    }
    const HEARTBEAT_MS = 60000; // Send every 60s (well within 5-min timeout)
    const run = ++heartbeatRun;
    heartbeatFailures = 0;
    // Nothing else watches this call: it bypasses the health monitor's
    // instrumented methods, so a persistent failure would never reach safe_mode.
    const recordHeartbeat = (ok) => {
      // A reply that lands after the heartbeat stopped says nothing about now.
      if (run !== heartbeatRun || !heartbeatTimer) return;
      if (ok) {
        if (heartbeatAlerted) {
          heartbeatAlerted = false;
          tradeEvents.error('gemini', 'Heartbeat recovered', { action: 'heartbeat-recovered' });
        }
        heartbeatFailures = 0;
      } else if (++heartbeatFailures >= HEARTBEAT_ALERT_FAILURES && !heartbeatAlerted) {
        heartbeatAlerted = true;
        tradeEvents.error('gemini', `Heartbeat failed ${HEARTBEAT_ALERT_FAILURES} times in a row — a key with Requires Heartbeat has its open orders cancelled about 5 min after the last success`, { action: 'heartbeat-failed' });
      }
    };
    const sendHeartbeat = () => {
      makeRestRequest('/v1/heartbeat')
        .then(res => {
          const ok = res?.result === 'ok';
          if (!ok) {
            logger.warn(`⚠️ [gemini] Heartbeat response: ${JSON.stringify(res)}`, {
              ...sharedHeartbeatContext(),
              response: res,
            });
          }
          recordHeartbeat(ok);
        }, err => {
          logger.warn(`⚠️ [gemini] Heartbeat failed: ${err.message}`, {
            ...sharedHeartbeatContext(),
            error: err.message,
          });
          recordHeartbeat(false);
        });
    };
    sendHeartbeat(); // Send immediately
    heartbeatTimer = setInterval(sendHeartbeat, HEARTBEAT_MS);
    logger.info(`💓 [gemini] Heartbeat started by ${owner} (every ${HEARTBEAT_MS / 1000}s)`, {
      ...heartbeatContext(owner),
      intervalMs: HEARTBEAT_MS,
    });
  };

  adapter.stopHeartbeat = (owner = 'default') => {
    heartbeatOwners.delete(owner);
    if (heartbeatOwners.size > 0) {
      logger.info(`💓 [gemini] Heartbeat kept alive after ${owner} stopped (${heartbeatOwners.size} consumer(s) remain)`, heartbeatContext(owner));
      return;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      logger.info(`💔 [gemini] Heartbeat stopped by ${owner} (no consumers remain)`, heartbeatContext(owner));
    }
  };

  /**
   * Fetch and normalize every fill used by the ledger reconciliation tools.
   * @param {string|undefined} productId
   * @param {number} startTimestampMs
   * @param {import('../../types').ReconciliationScanOptions} [options]
   * @returns {Promise<import('../../types').ReconciliationFill[]>}
   */
  adapter.getReconciliationFills = async (productId, startTimestampMs, { signal } = {}) => {
    const normalizedSymbol = productId ? toGeminiSymbol(productId) : 'btcusd';
    const trades = await fetchTradesSince(normalizedSymbol, startTimestampMs, { signal });
    const seenTrades = new Set();
    const parsed = trades.map(raw => parseTrade(raw, seenTrades)).filter(Boolean);
    await priceTradeFees(parsed, normalizedSymbol, signal);
    const fills = parsed.map(toReconciliationFill);
    if (isIncomplete(trades)) markIncomplete(fills, INCOMPLETE_TRADE_HISTORY);
    return fills;
  };

  return adapter;
};

module.exports = {
  createGeminiAdapter,
  isRetryableRateLimit,
};
