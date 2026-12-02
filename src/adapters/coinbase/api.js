// @ts-check
const path = require('path');
const { ORDER_STATUS, normalizeOrderStatus } = require('../../order-status');
const crypto = require('crypto');
const { getAuthHeaders } = require('./auth');
const { createBaseAdapter, isUsableOrderId, createPriceUnavailableError } = require('../base-adapter');
const {
  parseStrictNonNegativeDecimal, prepareOrderSize, prepareLimitOrder, roundAndFormat,
  toOrderFill, toReconciliationFill,
} = require('../normalize');
const { createExchangeRequester, readRetryDelay, createNetworkError, describeTransportError } = require('../http');
const { finiteFloat, sleep: defaultSleep } = require('../../shared-utils');
const { createContextLogger } = require('../../logger');
const { DATA_DIR } = require('../../paths');
const { validateCoinbaseKeys, createKeyFileLoader } = require('../key-validation');

/**
 * @typedef {import('../../types').AccountBalance} AccountBalance
 * @typedef {import('../../types').ProductDetails} ProductDetails
 * @typedef {import('../../types').MarketBuyResult} MarketBuyResult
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

const BASE_URL = 'https://api.coinbase.com';

const CLIENT_ORDER_LOOKUP_MAX_PAGES = 64;
// Created-time window searched around a known dispatch time. An unbounded scan
// of a busy product's history never completes, so without it an absent order
// could never be proven absent. The window tolerates clock skew and a slow POST.
const CLIENT_ORDER_LOOKUP_WINDOW_MS = 30 * 60_000;
// Open-order listing page budget; past it the result is marked incomplete.
const OPEN_ORDERS_MAX_PAGES = 20;
const ORDER_FILLS_PAGE_LIMIT = 250;
const ORDER_FILLS_MAX_PAGES = 64;
const RECONCILIATION_MAX_PAGES = 10000;

/**
 * @param {any} raw
 * @returns {import('../normalize').NormalizedTrade}
 */
const parseTrade = (raw) => {
  // Coinbase's size_in_quote flag changes the currency of the raw size.
  const price = parseFloat(raw.price);
  const rawSize = parseFloat(raw.size);
  const sizeInQuote = raw.size_in_quote === true || raw.size_in_quote === 'true';
  const size = sizeInQuote && price > 0 ? rawSize / price : rawSize;
  const tradeTime = raw.trade_time;
  const commission = parseFloat(raw.commission || 0);
  const commissionDetail = raw.commission_detail_total || {};
  const totalCommission = commissionDetail.total_commission;
  return {
    tradeId: raw.trade_id,
    orderId: raw.order_id,
    productId: raw.product_id,
    side: raw.side,
    price,
    size,
    sizeInQuote: sizeInQuote ? rawSize : price * size,
    commission,
    totalCommission: totalCommission ? parseFloat(totalCommission) : commission,
    rebate: parseFloat(commissionDetail.rebate || 0),
    tradeTime,
    timestamp: new Date(tradeTime).getTime(),
    liquidityIndicator: raw.liquidity_indicator,
    commissionDetail,
  };
};

/**
 * Identical copies contribute one execution. Refuse conflicting economics
 * before either reader can use the result to size or reconcile inventory.
 * @param {any[]} rawFills
 * @param {string} scope
 * @param {boolean} [reconciliation] Reconciliation uses string IDs and skips absent IDs
 * @returns {import('../normalize').NormalizedTrade[]}
 */
const parseUniqueTrades = (rawFills, scope, reconciliation = false) => {
  const seen = new Map();
  const trades = [];
  for (const raw of rawFills) {
    const trade = parseTrade(raw);
    const tradeId = reconciliation ? String(trade.tradeId || '') : trade.tradeId;
    if (typeof tradeId !== 'string' || !tradeId) {
      // Leave malformed order-fill IDs visible to the order caller's validation.
      if (!reconciliation) trades.push(trade);
      continue;
    }
    const prior = seen.get(tradeId);
    if (prior) {
      // commissionDetail is debug-only; normalized scalar fields are canonical.
      if (Object.keys(trade).some(key => key !== 'commissionDetail' && !Object.is(prior[key], trade[key]))) {
        throw new Error(`Conflicting Coinbase fill data for trade ${tradeId} on ${scope}`);
      }
      continue;
    }
    seen.set(tradeId, trade);
    trades.push(reconciliation ? { ...trade, tradeId } : trade);
  }
  return trades;
};

/**
 * Construct an incomplete-fills rejection error recognized across retry and recovery paths.
 * @param {string} message
 * @returns {Error & { incompleteFills: true }}
 */
const incompleteFillsError = (message) =>
  Object.assign(new Error(message), { incompleteFills: true });

/**
 * @param {any} result - Raw create-order response
 * @returns {string|undefined} First available rejection text or code
 */
const getPlacementRejection = (result) => [
  result?.failure_response?.message,
  result?.error_response?.message,
  result?.error_response?.error,
  result?.failure_response?.error,
].find(value => typeof value === 'string' && value.trim());

/**
 * Map a Coinbase create-order response to the adapter's placement result.
 * @param {any} result - Raw create-order response
 * @param {string} clientOrderId
 * @param {Object} [extra] - Call-specific fields (baseSize, limitPrice, ...)
 */
const mapOrderResponse = (result, clientOrderId, extra = {}) => ({
  orderId: result.order_id || result.success_response?.order_id,
  clientOrderId,
  status: result.success === false ? ORDER_STATUS.REJECTED : normalizeOrderStatus(result.success_response?.status ?? result.status),
  success: result.success !== false && isUsableOrderId(result.order_id || result.success_response?.order_id),
  errorMessage: getPlacementRejection(result),
  ...extra,
});

/**
 * Create a Coinbase adapter instance
 * @param {string|null} [keysPath] - Path to keys file (defaults to data/coinbase-keys.json)
 * @param {{sleep?: (ms: number) => Promise<void>, random?: () => number}} [deps] - Injectable for tests
 * @returns {ExchangeAdapter} Coinbase adapter with all required methods
 */
const createCoinbaseAdapter = (keysPath = null, { sleep = defaultSleep, random = Math.random } = {}) => {
  // Resolve keys path
  const resolvedKeysPath = keysPath || path.join(DATA_DIR, 'coinbase-keys.json');

  // Start with base adapter
  const adapter = createBaseAdapter('coinbase');
  const logger = createContextLogger({ exchange: 'coinbase' });

  // Shared keys-file loader. Only ever reads `resolvedKeysPath` — no legacy
  // root-`keys.json` fallback (issue #688: a fallback here meant deleting the
  // configured key via the API left the engine signing with the old credential).
  // `src/migration.js`'s one-time migration is the only way a legacy file is consumed.
  const keyLoader = createKeyFileLoader({
    keysPath: resolvedKeysPath,
    label: 'Coinbase',
    validate: validateCoinbaseKeys,
    // Handle both old format (name/privateKey) and direct format
    pick: (keys) => ({ apiKey: keys.name || keys.apiKey, apiSecret: keys.privateKey || keys.apiSecret }),
    requiredMessage: 'Invalid API keys. Both API key name and private key are required.',
  });
  adapter.hasValidKeys = keyLoader.hasValidKeys;
  adapter.loadCredentials = keyLoader.loadCredentials;

  /**
   * Whether this endpoint places a new order. A network error on one of these
   * POSTs is the ambiguous case: the request may have reached the matching
   * engine and executed, so it must NOT be blind-retried (the retry re-sends
   * the same deterministic client_order_id → duplicate-rejected while the first
   * order actually filled → untracked position + double-spend). See issue #199.
   * batch_cancel is intentionally excluded — it is not order placement.
   * @param {string} apiPath - API path (may include a query string)
   * @returns {boolean}
   */
  const isOrderPlacementEndpoint = (apiPath) =>
    apiPath.split('?')[0] === '/api/v3/brokerage/orders';

  /**
   * Extract product context from Coinbase product paths and query parameters.
   * @param {string} apiPath
   * @returns {string|undefined}
   */
  const getPairFromApiPath = (apiPath) => {
    const [endpoint, query = ''] = apiPath.split('?');
    const pathMatch = endpoint.match(/\/products\/([^/]+)/);
    if (pathMatch) return decodeURIComponent(pathMatch[1]);
    const params = new URLSearchParams(query);
    return params.get('product_id') || params.get('product_ids') || undefined;
  };

  const request = createExchangeRequester({
    label: 'Coinbase',
    buildRequest: ({ method, path, payload, credentials }) => {
      const headers = getAuthHeaders(credentials.apiKey, credentials.apiSecret, method, path);
      return {
        url: BASE_URL + path,
        options: {
          method,
          headers: payload ? { ...headers, 'Content-Type': 'application/json' } : headers,
          ...(payload ? { body: JSON.stringify(payload) } : {}),
        },
      };
    },
    isPlacement: ({ method, path }) => method === 'POST' && isOrderPlacementEndpoint(path),
    clientOrderIdOf: ({ payload }) => payload?.client_order_id,
    classifyAck: data => data?.success === false
      ? Boolean(getPlacementRejection(data))
      : isUsableOrderId(data?.order_id || data?.success_response?.order_id),
    toApiError: (response, data, { method, endpoint }) => {
      if (response.ok) {
        if (method !== 'GET') return null;
        if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length === 0) {
          return Object.assign(createNetworkError(`Coinbase API malformed response envelope on ${endpoint}`, endpoint),
            { code: 'MALFORMED_RESPONSE' });
        }
        if (!data.error && !data.error_response && !data.failure_response && data.success !== false) return null;
      }
      const message = getPlacementRejection(data) || data?.message || data?.error_details || response.statusText;
      return Object.assign(new Error(`Coinbase API ${response.status}: ${message}${data?.error ? ` (${data.error})` : ''}`), {
        status: response.status, endpoint, responseData: data,
      });
    },
    retryPolicy: ({ method, path }, ctx) => {
      if (method !== 'GET') return null;
      const delayMs = readRetryDelay(ctx, random);
      if (delayMs === null) return null;
      const endpoint = path.split('?')[0];
      const context = { pair: getPairFromApiPath(path), method, endpoint, delayMs };
      if (ctx.status !== undefined) {
        logger.warn(`⚠️ [coinbase] HTTP ${ctx.status} on ${method} ${endpoint}, retrying in ${delayMs}ms (retry ${ctx.httpRetries + 1}/2)`,
          { ...context, status: ctx.status });
      } else {
        logger.warn(`⚠️ [coinbase] Network error on ${method} ${endpoint}, retrying in ${delayMs}ms (attempt ${ctx.attempt + 1}/3)`,
          { ...context, attempt: ctx.attempt + 1, retries: 3, error: describeTransportError(ctx.error) });
      }
      return delayMs;
    },
    sleep,
  });

  const makeRequest = async (method, path, payload = null) => request({
    method, path, endpoint: `${method} ${path}`, payload, credentials: adapter.loadCredentials(),
  });

  // These callers represent malformed data as PRICE_UNAVAILABLE, incomplete
  // orders or incomplete fills. Keep their domain-specific recovery signals.
  const malformedAsNull = error => {
    if (error.code === 'MALFORMED_RESPONSE' || (error.status >= 200 && error.status < 300)) return null;
    throw error;
  };

  /**
   * Get account balance for a specific currency (handles pagination)
   * Prefers non-vault accounts with balances
   * @param {string} currency - Currency code (e.g., 'USDC', 'BTC')
   * @returns {Promise<AccountBalance>}
   */
  adapter.getAccountBalance = async (currency) => {
    // Paginate defensively, mirroring the hardened getOrderFills loop: this API
    // family can echo a non-empty cursor on the final page, and a stuck cursor
    // that round-trips to the same page would otherwise spin an infinite loop
    // on the hot path (entry sizing, reconcile) — burning rate limit until
    // restart. Guards: honor has_next === false, reject incomplete pagination,
    // cap total pages, and encodeURIComponent the opaque cursor token. (#208C)
    const basePath = '/api/v3/brokerage/accounts?limit=250';
    const MAX_PAGES = 1000;
    let cursor = null;
    const seenCursors = new Set();
    let allMatchingAccounts = [];

    // Collect all accounts for this currency across pages
    for (let page = 0; page < MAX_PAGES; page++) {
      const apiPath = cursor ? `${basePath}&cursor=${encodeURIComponent(cursor)}` : basePath;
      const data = await makeRequest('GET', apiPath);

      if (!Array.isArray(data?.accounts)) {
        throw createNetworkError('Coinbase accounts response is malformed: expected accounts array', 'GET /api/v3/brokerage/accounts');
      }
      const matches = data.accounts.filter(a => a.currency === currency);
      allMatchingAccounts = allMatchingAccounts.concat(matches);

      const nextCursor = data.cursor;
      if (data.has_next === false || (data.has_next == null && !nextCursor)) {
        cursor = null;
        break;
      }
      if (typeof nextCursor !== 'string' || !nextCursor.trim() || seenCursors.has(nextCursor)) {
        throw createNetworkError('Coinbase accounts pagination is incomplete: missing or repeated cursor', 'GET /api/v3/brokerage/accounts');
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    if (cursor) {
      throw createNetworkError(`Coinbase accounts pagination exceeded ${MAX_PAGES}-page limit`, 'GET /api/v3/brokerage/accounts');
    }

    if (allMatchingAccounts.length === 0) {
      return { available: 0, hold: 0, total: 0 };
    }

    // Prefer: non-vault with balance > default > any non-vault > first found
    const account = allMatchingAccounts.find(a =>
      a.type === 'ACCOUNT_TYPE_CRYPTO' &&
      (parseFloat(a.available_balance?.value || 0) > 0 || parseFloat(a.hold?.value || 0) > 0)
    ) || allMatchingAccounts.find(a => a.default === true)
      || allMatchingAccounts.find(a => a.type === 'ACCOUNT_TYPE_CRYPTO')
      || allMatchingAccounts[0];

    return {
      available: parseFloat(account.available_balance?.value || 0),
      hold: parseFloat(account.hold?.value || 0),
      total: parseFloat(account.available_balance?.value || 0) + parseFloat(account.hold?.value || 0),
    };
  };

  /**
   * Get current price for a product
   * @param {string} productId - Product ID (e.g., 'BTC-USDC')
   * @returns {Promise<number>} Current price
   */
  adapter.getCurrentPrice = async (productId) => {
    const data = await makeRequest('GET', `/api/v3/brokerage/products/${productId}`).catch(malformedAsNull);
    const price = parseFloat(data?.price);
    if (!Number.isFinite(price) || price <= 0) {
      throw createPriceUnavailableError('coinbase', productId, data?.price);
    }
    return price;
  };

  /**
   * Get current bid/ask for a product
   * @param {string} productId - Product ID (e.g., 'BTC-USDC')
   * @returns {Promise<{bid: number, ask: number}>} Bid and ask prices
   */
  adapter.getBidAsk = async (productId) => {
    const data = await makeRequest('GET', `/api/v3/brokerage/best_bid_ask?product_ids=${productId}`);
    const pricebook = data.pricebooks?.[0];
    return {
      bid: parseFloat(pricebook?.bids?.[0]?.price || 0),
      ask: parseFloat(pricebook?.asks?.[0]?.price || 0),
    };
  };

  /**
   * Get product details including base/quote increments
   * @param {string} productId - Product ID
   * @returns {Promise<ProductDetails>} Product details
   */
  adapter.getProductDetails = async (productId) => {
    const data = await makeRequest('GET', `/api/v3/brokerage/products/${productId}`);
    return {
      baseIncrement: data.base_increment,
      quoteIncrement: data.quote_increment,
      baseMinSize: data.base_min_size,
      quoteMinSize: data.quote_min_size,
      price: parseFloat(data.price),
    };
  };

  /**
   * Place a market buy order using quote currency (USDC)
   * @param {string} productId - Product ID (e.g., 'BTC-USDC')
   * @param {number} quoteAmount - Amount in quote currency to spend
   * @param {{clientOrderId?: string}} [options] - Client order id to send (random when omitted)
   * @returns {Promise<MarketBuyResult>} Order result
   */
  adapter.placeMarketBuy = async (productId, quoteAmount, options = {}) => {
    const clientOrderId = options.clientOrderId || crypto.randomUUID();

    const orderData = {
      client_order_id: clientOrderId,
      product_id: productId,
      side: 'BUY',
      order_configuration: {
        market_market_ioc: {
          quote_size: quoteAmount.toFixed(2),
        },
      },
    };

    const result = await makeRequest('POST', '/api/v3/brokerage/orders', orderData);

    return mapOrderResponse(result, clientOrderId);
  };

  /**
   * Place a post-only GTC limit order (shared implementation for buy and sell)
   * @param {'BUY'|'SELL'} side - Order side
   * @param {string} productId - Product ID
   * @param {number} baseAmount - Amount of base currency
   * @param {number} price - Limit price in quote currency
   * @param {Object} [options] - Order options
   * @param {boolean} [options.postOnly] - Whether to use post-only mode (default: true)
   * @param {string} [options.clientOrderId] - Deterministic client order id to send (random when omitted)
   * @returns {Promise<LimitSellResult|LimitBuyResult>} Order result
   */
  const placeLimitOrder = async (side, productId, baseAmount, price, options = {}) => {
    // A caller-supplied id makes the placement reconcilable from its own
    // durable record (manual recovery buys, issue #1058).
    const clientOrderId = options.clientOrderId || crypto.randomUUID();
    const postOnly = options.postOnly !== false; // Default to true

    // Get product details for proper rounding
    const product = await adapter.getProductDetails(productId);

    const { size, price: limitPrice, roundedAmount, roundedPrice, rejected } = prepareLimitOrder(product, baseAmount, price);
    if (rejected) {
      return {
        orderId: '', clientOrderId, status: ORDER_STATUS.REJECTED, success: false,
        errorMessage: rejected, baseSize: roundedAmount, limitPrice: roundedPrice, postOnly,
      };
    }

    const orderData = {
      client_order_id: clientOrderId,
      product_id: productId,
      side,
      order_configuration: {
        limit_limit_gtc: {
          base_size: size,
          limit_price: limitPrice,
          post_only: postOnly,
        },
      },
    };

    const result = await makeRequest('POST', '/api/v3/brokerage/orders', orderData);

    return mapOrderResponse(result, clientOrderId, { baseSize: roundedAmount, limitPrice: roundedPrice, postOnly });
  };

  /**
   * Place a post-only limit sell order
   * @param {string} productId - Product ID
   * @param {number} baseAmount - Amount of base currency to sell
   * @param {number} price - Limit price in quote currency
   * @param {Object} [options] - Order options
   * @returns {Promise<LimitSellResult>} Order result
   */
  adapter.placeLimitSell = async (productId, baseAmount, price, options = {}) => {
    return placeLimitOrder('SELL', productId, baseAmount, price, options);
  };

  /**
   * Place a post-only limit buy order (maker-prefer)
   * @param {string} productId - Product ID
   * @param {number} baseAmount - Amount of base currency to buy
   * @param {number} price - Limit price in quote currency
   * @param {Object} [options] - Order options
   * @param {boolean} [options.postOnly] - Whether to use post-only mode (default: true)
   * @returns {Promise<LimitBuyResult>} Order result
   */
  adapter.placeLimitBuy = async (productId, baseAmount, price, options = {}) => {
    return placeLimitOrder('BUY', productId, baseAmount, price, options);
  };

  /**
   * Get order details by order ID (includes fee info)
   * @param {string} orderId - Order ID
   * @returns {Promise<OrderDetails>} Order details
   */
  adapter.getOrder = async (orderId) => {
    const data = await makeRequest('GET', `/api/v3/brokerage/orders/historical/${orderId}`);
    const order = data?.order;
    if (!order || typeof order !== 'object' || Array.isArray(order)) {
      throw createNetworkError(`Coinbase order response is malformed for order ${orderId}`, `GET /api/v3/brokerage/orders/historical/${orderId}`);
    }

    return {
      orderId: order.order_id,
      productId: order.product_id,
      side: order.side,
      status: normalizeOrderStatus(order.status),
      filledSize: parseFloat(order.filled_size || 0),
      filledValue: parseFloat(order.filled_value || 0),
      averageFilledPrice: parseFloat(order.average_filled_price || 0),
      completionPercentage: parseFloat(order.completion_percentage || 0),
      totalFees: parseFloat(order.total_fees || 0),
      createdTime: order.created_time,
      clientOrderId: order.client_order_id || null,
    };
  };

  /**
   * Find an order on the exchange by its deterministic client_order_id.
   * Used to reconcile an ambiguous 'unknown' placement outcome (issue #226): a
   * network error after the order POST may have reached the matching engine, so
   * before re-placing we look for an order carrying the client_order_id we sent.
   * Scans paginated history (scoped to productId when provided) and normalizes
   * the match into the same shape as getOrder. Only a completed scan returns
   * null; incomplete or malformed history throws so callers retain ownership.
   * @param {string} clientOrderId - Deterministic client order ID we submitted
   * @param {string|null} [productId] - Optional product to scope the lookup
   * @param {{placedAt?: number}} [options] - placedAt: when the order was dispatched (ms); scopes the scan to orders created around then
   * @returns {Promise<OrderDetails|null>} Normalized order details, or null if absent
   */
  adapter.findOrderByClientOrderId = async (clientOrderId, productId = null, { placedAt } = {}) => {
    if (!clientOrderId) return null;

    const query = [];
    if (productId) query.push(`product_ids=${encodeURIComponent(productId)}`);
    if (Number.isFinite(placedAt)) {
      query.push(`start_date=${encodeURIComponent(new Date(placedAt - CLIENT_ORDER_LOOKUP_WINDOW_MS).toISOString())}`);
      query.push(`end_date=${encodeURIComponent(new Date(placedAt + CLIENT_ORDER_LOOKUP_WINDOW_MS).toISOString())}`);
    }
    query.push('limit=100');
    const params = `?${query.join('&')}`;
    let cursor = null;
    const seenCursors = new Set();
    let match;
    for (let page = 0; page < CLIENT_ORDER_LOOKUP_MAX_PAGES; page++) {
      const continuation = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
      let data;
      try {
        data = await makeRequest('GET', `/api/v3/brokerage/orders/historical/batch${params}${continuation}`);
      } catch (err) {
        throw new Error(`Coinbase client order lookup inconclusive: ${err.message}`, { cause: err });
      }
      if (!data || !Array.isArray(data.orders) || typeof data.has_next !== 'boolean'
        || data.orders.some(order => !order || typeof order !== 'object' || Array.isArray(order))) {
        throw new Error('Coinbase client order lookup inconclusive: malformed history page');
      }
      match = data.orders.find(order => order.client_order_id === clientOrderId);
      if (match) break;
      if (!data.has_next) return null;
      if (typeof data.cursor !== 'string' || !data.cursor.trim() || seenCursors.has(data.cursor)) {
        throw new Error('Coinbase client order lookup inconclusive: missing or repeated history cursor');
      }
      seenCursors.add(data.cursor);
      cursor = data.cursor;
    }
    if (!match) {
      throw new Error(`Coinbase client order lookup inconclusive: exceeded ${CLIENT_ORDER_LOOKUP_MAX_PAGES}-page history budget`);
    }

    if (!isUsableOrderId(match.order_id)) {
      throw new Error('Coinbase client order lookup inconclusive: matched order missing usable order_id');
    }
    if (productId && Object.hasOwn(match, 'product_id') && match.product_id !== productId) {
      throw new Error('Coinbase client order lookup inconclusive: matched order has a different product_id');
    }

    let filledSize;
    try {
      filledSize = parseStrictNonNegativeDecimal(match.filled_size);
    } catch {
      throw new Error('Coinbase client order lookup inconclusive: invalid filled_size');
    }

    return {
      orderId: match.order_id,
      productId: match.product_id,
      side: match.side,
      status: normalizeOrderStatus(match.status),
      filledSize,
      filledValue: parseFloat(match.filled_value || 0),
      averageFilledPrice: parseFloat(match.average_filled_price || 0),
      completionPercentage: parseFloat(match.completion_percentage || 0),
      totalFees: parseFloat(match.total_fees || 0),
      createdTime: match.created_time,
      clientOrderId: match.client_order_id || null,
    };
  };

  /**
   * Get all open orders for a product, following pagination cursors. When the
   * listing cannot be read to the end (page budget, or `has_next` without a
   * usable cursor) the returned array carries a non-enumerable
   * `incomplete: true`, so callers that must prove an order is absent
   * (placement-evidence) never read a truncated page as "no such order".
   * @param {string} productId - Product ID
   * @returns {Promise<OpenOrder[]>} List of open orders
   */
  adapter.getOpenOrders = async (productId) => {
    const basePath = `/api/v3/brokerage/orders/historical/batch?product_ids=${productId}&order_status=OPEN`;
    const rawOrders = [];
    const seenCursors = new Set();
    let cursor = null;
    let truncated = false;
    for (let page = 1; ; page++) {
      const data = await makeRequest('GET', cursor ? `${basePath}&cursor=${encodeURIComponent(cursor)}` : basePath).catch(malformedAsNull);
      // A page without an orders array is not evidence of an empty book.
      if (!Array.isArray(data?.orders)) {
        truncated = true;
        break;
      }
      rawOrders.push(...data.orders);
      if (data.has_next === false) break;
      // A missing or malformed continuation flag cannot prove this was the last page.
      if (data.has_next !== true) {
        truncated = true;
        break;
      }
      const nextCursor = typeof data.cursor === 'string' ? data.cursor.trim() : '';
      if (!nextCursor || seenCursors.has(nextCursor) || page >= OPEN_ORDERS_MAX_PAGES) {
        truncated = true;
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    const seenOrderIds = new Set();
    const uniqueOrders = rawOrders.filter(order => {
      if (!order?.order_id) return true;
      if (seenOrderIds.has(order.order_id)) return false;
      seenOrderIds.add(order.order_id);
      return true;
    });

    const orders = uniqueOrders.map(order => {
      // Extract size and price from order configuration (varies by order type)
      const cfg = order.order_configuration || {};
      const limitCfg = cfg.limit_limit_gtc || cfg.limit_limit_gtd || cfg.limit_limit_fok || {};
      const stopCfg = cfg.stop_limit_stop_limit_gtc || cfg.stop_limit_stop_limit_gtd || {};
      // finiteFloat (not a bare `parseFloat(x || 0)`) guards a TRUTHY but
      // non-numeric field too — e.g. filled_size: "N/A" — which would
      // otherwise parse to NaN and poison the size subtraction below (NaN
      // fails every `> 0` gate the same way undefined did before this fix).
      const originalSize = finiteFloat(limitCfg.base_size || stopCfg.base_size);
      const price = finiteFloat(limitCfg.limit_price || stopCfg.limit_price);
      const filledSize = finiteFloat(order.filled_size);
      // size is the REMAINING unfilled quantity, not the size the order was
      // originally placed for (issue #684 — a caller like the orphan-sell
      // detector wants "how much is still on the book," and reporting the
      // original size on a partial fill misrepresents it). Clamp at zero: an
      // unrecognized order_configuration shape can leave originalSize at its
      // 0 fallback while filled_size is still reported nonzero, which would
      // otherwise yield a negative size.
      const size = Math.max(0, originalSize - filledSize);

      return {
        orderId: order.order_id,
        productId: order.product_id,
        side: order.side,
        status: normalizeOrderStatus(order.status),
        size,
        originalSize,
        price,
        filledSize,
        createdTime: order.created_time,
        clientOrderId: order.client_order_id || null,
      };
    });
    if (truncated) Object.defineProperty(orders, 'incomplete', { value: true });
    return orders;
  };

  /**
   * Cancel an order
   * @param {string} orderId - Order ID to cancel
   * @returns {Promise<CancelResult>} Cancel result
   */
  adapter.cancelOrder = async (orderId) => {
    const result = await makeRequest('POST', '/api/v3/brokerage/orders/batch_cancel', {
      order_ids: [orderId],
    });

    return {
      success: result.results?.[0]?.success || false,
    };
  };

  /**
   * Get fills for an order with detailed fee/rebate info
   * @param {string} orderId - Order ID
   * @returns {Promise<OrderFill[]>} List of fills with fee details
   */
  adapter.getOrderFills = async (orderId) => {
    // Coinbase paginates this endpoint (~100 fills/page by default). Loop on the
    // response cursor accumulating every page so high-fill-count orders aren't
    // truncated — a truncated set under-reports totalSize and corrupts cost-basis
    // proration, holdback, and partial-fill detection downstream.
    // Guard against repeated cursors, cursor cycles, missing continuations,
    // malformed pages, and runaway pagination: reject with incompleteFills rather
    // than returning a partial or corrupted set to callers (#1801).
    const basePath = `/api/v3/brokerage/orders/historical/fills?order_id=${encodeURIComponent(orderId)}&limit=${ORDER_FILLS_PAGE_LIMIT}`;
    let cursor = null;
    const seenCursors = new Set();
    const allFills = [];

    for (let page = 0; page < ORDER_FILLS_MAX_PAGES; page++) {
      // Cursors are opaque tokens that may contain =, +, / — encode before interpolating.
      const apiPath = cursor ? `${basePath}&cursor=${encodeURIComponent(cursor)}` : basePath;
      const data = await makeRequest('GET', apiPath).catch(malformedAsNull);

      if (!data || typeof data !== 'object' || !Array.isArray(data.fills)
        || (data.has_next !== undefined && typeof data.has_next !== 'boolean')
        || data.fills.some(fill => !fill || typeof fill !== 'object' || Array.isArray(fill))) {
        throw incompleteFillsError(`Coinbase order fills pagination failed for order ${orderId}: malformed fills page`);
      }

      allFills.push(...data.fills);

      // Explicit has_next === false is terminal per Coinbase docs, even if cursor is echoed.
      if (data.has_next === false) {
        cursor = null;
        break;
      }

      // Legacy final pages with no continuation indicators.
      if (data.has_next !== true && (!data.cursor || typeof data.cursor !== 'string' || !data.cursor.trim())) {
        cursor = null;
        break;
      }

      const nextCursor = typeof data.cursor === 'string' ? data.cursor.trim() : '';
      if (!nextCursor) {
        throw incompleteFillsError(`Coinbase order fills pagination failed for order ${orderId}: missing continuation cursor`);
      }

      if (seenCursors.has(nextCursor)) {
        throw incompleteFillsError(`Coinbase order fills pagination failed for order ${orderId}: repeated cursor ${nextCursor}`);
      }

      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    if (cursor) {
      throw incompleteFillsError(`Coinbase order fills pagination failed for order ${orderId}: exceeded ${ORDER_FILLS_MAX_PAGES}-page budget`);
    }

    return parseUniqueTrades(allFills, `order ${orderId}`).map(toOrderFill);
  };

  /**
   * Fetch and normalize every fill used by the ledger reconciliation tools.
   * @param {string|undefined} productId
   * @param {number} startTimestampMs
   * @param {import('../../types').ReconciliationScanOptions} [options]
   * @returns {Promise<import('../../types').ReconciliationFill[]>}
   */
  adapter.getReconciliationFills = async (productId, startTimestampMs, { signal } = {}) => {
    const normalizedProductId = productId || 'BTC-USDC';
    const startISO = new Date(startTimestampMs).toISOString();
    const basePath = `/api/v3/brokerage/orders/historical/fills?product_id=${encodeURIComponent(normalizedProductId)}&start_sequence_timestamp=${encodeURIComponent(startISO)}&limit=500`;
    const rawFills = [];
    const seenCursors = new Set();
    let cursor = null;
    // A scan that reaches the page cap with a cursor still has unread history.
    let complete = false;

    for (let page = 0; page < RECONCILIATION_MAX_PAGES; page++) {
      signal?.throwIfAborted();
      const apiPath = cursor ? `${basePath}&cursor=${encodeURIComponent(cursor)}` : basePath;
      const data = await makeRequest('GET', apiPath).catch(malformedAsNull);
      // A page without a fills array ({}, an error body) proves nothing about the
      // history; never let it end pagination as if the history were complete.
      if (!Array.isArray(data?.fills)) {
        logger.warn(`Coinbase reconciliation response for ${normalizedProductId} carried no fills array; treating the history as incomplete`, {
          productId: normalizedProductId,
          fills: rawFills.length,
        });
        break;
      }
      rawFills.push(...data.fills);

      if (data.has_next === false) { complete = true; break; }

      const nextCursor = data.cursor;
      // List Fills carries no has_next field: an explicit empty cursor is its last page.
      if (data.has_next === undefined && typeof nextCursor === 'string' && nextCursor.trim() === '') {
        complete = true;
        break;
      }
      if (!nextCursor) {
        // Coinbase has returned has_next=true without a cursor for otherwise
        // complete responses. There is no safe request to make for a page the
        // API did not identify, so preserve the fills received and stop rather
        // than making every reconciliation pass fail on the inconsistent flag.
        // Routine API quirk, so info rather than warn — it repeats every sweep.
        logger.info(`Coinbase reconciliation response for ${normalizedProductId} indicated more pages without a cursor; treating the current page as final`, {
          productId: normalizedProductId,
          fills: rawFills.length,
        });
        break;
      }
      if (seenCursors.has(nextCursor)) {
        throw new Error(`Coinbase reconciliation cursor repeated for ${normalizedProductId}; refusing to return incomplete fills`);
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    const feeCurrency = normalizedProductId.split('-')[1] || 'USDC';
    const fills = parseUniqueTrades(rawFills, `product ${normalizedProductId}`, true)
      .map(trade => toReconciliationFill({
        ...trade,
        orderId: String(trade.orderId || ''),
        side: String(trade.side || ''),
        feeCurrency,
        liquidityIndicator: trade.liquidityIndicator || 'TAKER',
      }));
    // Callers that must prove a fill is absent (placement-evidence) check this;
    // non-enumerable so the array still compares and serializes as before.
    if (!complete) Object.defineProperty(fills, 'incomplete', { value: true });
    return fills;
  };

  adapter.capabilities.fillReconciliation = true;

  /**
   * Get historical price candles
   * @param {string} productId - Product ID
   * @param {number} start - Start timestamp (seconds)
   * @param {number} end - End timestamp (seconds)
   * @param {string} granularity - Candle granularity (e.g., 'ONE_DAY', 'ONE_HOUR')
   * @returns {Promise<Candle[]>} Array of candle data
   */
  adapter.getCandles = async (productId, start, end, granularity) => {
    const apiPath = `/api/v3/brokerage/products/${productId}/candles?start=${start}&end=${end}&granularity=${granularity}`;
    const data = await makeRequest('GET', apiPath);

    return (data.candles || []).map(c => ({
      timestamp: parseInt(c.start) * 1000,
      open: parseFloat(c.open),
      high: parseFloat(c.high),
      low: parseFloat(c.low),
      close: parseFloat(c.close),
      volume: parseFloat(c.volume),
    }));
  };

  /**
   * Place a stop-limit sell order (GTC)
   * Triggers a limit sell when price drops to stopPrice
   * @param {string} productId - Product ID (e.g., 'BTC-USDC')
   * @param {number} baseAmount - Amount of base currency to sell
   * @param {number} stopPrice - Price that triggers the order
   * @param {number} limitPrice - Limit price for execution once triggered
   * @returns {Promise<LimitSellResult & {stopPrice: number}>}
   */
  adapter.placeStopLimitSell = async (productId, baseAmount, stopPrice, limitPrice) => {
    const clientOrderId = crypto.randomUUID();

    const product = await adapter.getProductDetails(productId);

    const { size, price, roundedAmount, roundedPrice: roundedLimitPrice, rejected } =
      prepareLimitOrder(product, baseAmount, limitPrice);
    const { rounded: roundedStopPrice, formatted: stop } = roundAndFormat(stopPrice, product.quoteIncrement);
    if (rejected) {
      return {
        orderId: '', clientOrderId, status: ORDER_STATUS.REJECTED, success: false,
        errorMessage: rejected, baseSize: roundedAmount, stopPrice: roundedStopPrice,
        limitPrice: roundedLimitPrice,
      };
    }

    const orderData = {
      client_order_id: clientOrderId,
      product_id: productId,
      side: 'SELL',
      order_configuration: {
        stop_limit_stop_limit_gtc: {
          base_size: size,
          limit_price: price,
          stop_price: stop,
          stop_direction: 'STOP_DIRECTION_STOP_DOWN',
        },
      },
    };

    const result = await makeRequest('POST', '/api/v3/brokerage/orders', orderData);

    return mapOrderResponse(result, clientOrderId, { baseSize: roundedAmount, stopPrice: roundedStopPrice, limitPrice: roundedLimitPrice });
  };

  /**
   * Place a market sell order using base currency amount
   * @param {string} productId - Product ID (e.g., 'BTC-USDC')
   * @param {number} baseAmount - Amount of base currency to sell
   * @returns {Promise<{orderId: string, clientOrderId: string, status: import('../../types').ExchangeOrderStatus,
   *   success: boolean, errorMessage?: string, baseSize: number}>}
   */
  adapter.placeMarketSell = async (productId, baseAmount) => {
    const clientOrderId = crypto.randomUUID();

    const product = await adapter.getProductDetails(productId);
    const { roundedAmount, size, rejected } = prepareOrderSize(product, baseAmount);
    if (rejected) {
      return {
        orderId: '', clientOrderId, status: ORDER_STATUS.REJECTED, success: false,
        errorMessage: rejected, baseSize: roundedAmount,
      };
    }

    const orderData = {
      client_order_id: clientOrderId,
      product_id: productId,
      side: 'SELL',
      order_configuration: {
        market_market_ioc: {
          base_size: size,
        },
      },
    };

    const result = await makeRequest('POST', '/api/v3/brokerage/orders', orderData);

    return mapOrderResponse(result, clientOrderId, { baseSize: roundedAmount });
  };

  return adapter;
};

module.exports = {
  createCoinbaseAdapter,
};
