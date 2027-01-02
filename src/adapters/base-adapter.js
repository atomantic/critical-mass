// @ts-check
/**
 * Base adapter interface definition
 * All exchange adapters must implement these methods
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const timersPromises = require('node:timers/promises');
const { mapWithConcurrencySettled } = require('../concurrency');
const { ORDER_STATUS, normalizeOrderStatus, hasOrderExecution } = require('../engine/order-status');

/**
 * @typedef {import('../types').OrderFill} OrderFill
 * @typedef {import('../types').OrderDetails} OrderDetails
 * @typedef {{status: 'fulfilled', value: OrderDetails} | {status: 'rejected', reason: any}} SettledOrderLookup
 */

/**
 * Carries per-call REST throttle/backoff wait time (ms) from an adapter's
 * request layer (e.g. Gemini's `makeRestRequest`) out to the health-monitor
 * instrumentation wrapper, so the wrapper can subtract time spent waiting in
 * a client-side rate-limit queue from the latency it attributes to the
 * exchange (issue #680). `instrumentAdapterForHealth` runs each call inside
 * `restQueueTiming.run({ queuedMs: 0 }, ...)`; the request layer adds to
 * `restQueueTiming.getStore()?.queuedMs` when a store is present (it is a
 * no-op — and therefore harmless — for adapters/call paths that never run
 * inside that store, e.g. outside instrumentation or during tests).
 * @type {import('node:async_hooks').AsyncLocalStorage<{queuedMs: number}>}
 */
const restQueueTiming = new AsyncLocalStorage();

/*
 * Required adapter methods that each exchange must implement:
 *
 * loadCredentials() - Load API credentials from keys file
 *   @returns {{apiKey: string, apiSecret: string}}
 *
 * getAccountBalance(currency) - Get account balance for a currency
 *   @param {string} currency - Currency code (e.g., 'USDC', 'BTC', 'USD')
 *   @returns {Promise<{available: number, hold: number, total: number}>}
 *
 * getCurrentPrice(productId) - Get current price for a product
 *   @param {string} productId - Product ID (e.g., 'BTC-USDC', 'BTCUSD')
 *   @returns {Promise<number>}
 *
 * getProductIncrements(productId) - Get the product's order increments (cached; never reads the live price)
 *   @param {string} productId - Product ID
 *   @returns {Promise<{baseIncrement: string, quoteIncrement: string, baseMinSize?: string}>}
 *
 * placeLimitSell(productId, baseAmount, price) - Place limit sell order
 *   @param {string} productId - Product ID
 *   @param {number} baseAmount - Amount of base currency to sell
 *   @param {number} price - Limit price in quote currency
 *   @returns {Promise<{orderId: string, clientOrderId: string, success: boolean, errorMessage?: string, baseSize: number, limitPrice: number}>}
 *
 * getOrder(orderId) - Get order details
 *   @param {string} orderId - Order ID
 *   @returns {Promise<{orderId: string, productId: string, side: string, status: string, filledSize: number, filledValue: number, averageFilledPrice: number, completionPercentage: number, totalFees: number, createdTime: string}>}
 *
 * getOrders(orderIds) [optional] - Batch-fetch authoritative order details by ID (e.g. Coinbase)
 *   @param {string[]} orderIds - Order IDs to fetch
 *   @returns {Promise<Array<{orderId: string, productId: string, side: string, status: string, filledSize: number, filledValue: number, averageFilledPrice: number, completionPercentage: number, totalFees: number, createdTime: string}>>}
 *
 * getOpenOrders(productId) - Get all open orders for a product
 *   @param {string} productId - Product ID
 *   @returns {Promise<Array<{orderId: string, productId: string, side: string, status: string, filledSize: number, createdTime: string}>>}
 *
 * cancelOrder(orderId) - Cancel an order
 *   @param {string} orderId - Order ID
 *   @returns {Promise<{success: boolean, order?: OrderDetails}>}
 *
 * cancelOrders(orderIds) [optional] - Batch-cancel multiple orders in one request (e.g. Coinbase)
 *   @param {string[]} orderIds - Order IDs to cancel
 *   @returns {Promise<Array<{orderId: string, success: boolean, errorMessage?: string, order?: OrderDetails}>>}
 *
 * getOrderFills(orderId) - Get fills for an order
 *   @param {string} orderId - Order ID
 *   @returns {Promise<Array>}
 *
 * getReconciliationFills(productId, startTimestampMs) - Get normalized fills for ledger reconciliation
 *   @param {string|undefined} productId - Exchange product ID; adapter supplies its legacy default when omitted
 *   @param {number} startTimestampMs - Inclusive start timestamp in milliseconds
 *   @returns {Promise<Array>}
 *
 * getCandles(productId, start, end, granularity) - Get historical price candles
 *   @param {string} productId - Product ID
 *   @param {number} start - Start timestamp (seconds)
 *   @param {number} end - End timestamp (seconds)
 *   @param {string} granularity - Candle granularity
 *   @returns {Promise<Array<{timestamp: number, open: number, high: number, low: number, close: number, volume: number}>>}
 */

// Keep this list aligned with required ExchangeAdapter properties in types.js.
const REQUIRED_METHODS = [
  'loadCredentials',
  'hasValidKeys',
  'getAccountBalance',
  'getCurrentPrice',
  'getProductIncrements',
  'getBidAsk',
  'placeLimitBuy',
  'placeLimitSell',
  'getOrder',
  'findOrderByClientOrderId',
  'getOpenOrders',
  'cancelOrder',
  'getOrderFills',
  'getReconciliationFills',
  'getCandles',
];

/**
 * Build the ambiguous-placement error every adapter throws when an order POST
 * fails in transport (socket reset, timeout, abort), returns a server error,
 * or has an undecodable response. The exchange may ALREADY hold the order, so the
 * outcome is UNKNOWN — never a clean failure and never safe to blind-retry.
 *
 * `clientOrderId` is the deterministic id the adapter sent with the placement:
 * place-with-reconcile's placeWithUnknownReconcile reconciles by it (via the adapter's
 * findOrderByClientOrderId) and adopts the real exchange order instead of
 * placing a second one. Dropping the id here is what turns an accepted-but-
 * unacknowledged order into an untracked live position. (#199/#226/#427)
 * @param {string} exchange - Human-readable exchange name for the message
 * @param {string} endpoint - Endpoint label, e.g. 'POST /v1/order/new'
 * @param {string|undefined} clientOrderId - Deterministic client order id we sent
 * @param {string} cause - Underlying failure message
 * @returns {Error & {status: string, unknownOutcome: boolean, endpoint: string, clientOrderId: string|undefined}}
 */
const createAmbiguousPlacementError = (exchange, endpoint, clientOrderId, cause) => {
  const err = /** @type {any} */ (new Error(
    `${exchange} API unknown order outcome on ${endpoint}: ${cause} — order may have reached the matching engine; reconcile by client_order_id before re-placing`
  ));
  err.status = 'unknown';
  err.unknownOutcome = true;
  err.endpoint = endpoint;
  err.clientOrderId = clientOrderId;
  return err;
};

/**
 * Validate that an adapter implements all required methods
 * @param {Object} adapter - Adapter instance to validate
 * @param {string} name - Adapter name for error messages
 * @returns {void}
 * @throws {Error} If adapter is missing required methods
 */
const validateAdapter = (adapter, name) => {
  const missing = REQUIRED_METHODS.filter(method => typeof adapter[method] !== 'function');
  if (missing.length > 0) {
    throw new Error(`Adapter '${name}' missing required methods: ${missing.join(', ')}`);
  }
};

/**
 * Create a base adapter
 * @param {string} exchangeName - Name of the exchange
 * @returns {{name: string}} Base adapter object
 */
const createBaseAdapter = (exchangeName) => ({
  name: exchangeName,
});

/**
 * Await `waitPromise` (if any) and, when running inside a
 * `restQueueTiming.run(...)` store, add the elapsed time to `store.queuedMs`
 * so `instrumentAdapterForHealth` can subtract client-side throttle/backoff
 * wait from the latency it attributes to the exchange (issue #680). A no-op —
 * and therefore harmless — when no store is present (e.g. a call made outside
 * health instrumentation, or in tests).
 * @param {Promise<void>|null|undefined} waitPromise
 * @returns {Promise<void>}
 */
const awaitAndAccountQueuedTime = async (waitPromise) => {
  if (!waitPromise) return;
  const startedAt = Date.now();
  await waitPromise;
  const store = restQueueTiming.getStore();
  if (store) store.queuedMs += Date.now() - startedAt;
};

/**
 * The shared delay is defined here so shared-utils can import the incomplete
 * array contract without a circular dependency.
 * @param {number} ms
 * @returns {Promise<void>}
 */
const defaultSleep = (ms) => timersPromises.setTimeout(ms);

const FILL_SCAN_RETRIES = 2;
const FILL_SCAN_RETRY_DELAY_MS = 750;

/**
 * Eventual-consistency verification shared by the `getOrderFills`
 * implementations. Fetches the fills matching an order, sums them, and — while
 * the sum is short of what the exchange says executed — retries a bounded
 * number of times (queued-time accounted) before throwing an
 * `incompleteFills` error. A short sum right after a fill is normally the
 * exchange's own trade-history indexing lag; a persistent shortfall must stay a
 * rejection because order-executor removes a terminal order from tracking
 * BEFORE invoking its fill callback, so a silent under-report would strand it.
 *
 * `fetchMatching` is invoked once per attempt, so any state it closes over
 * (e.g. Crypto.com's shared page `budget`) persists across retries.
 * @template T
 * @param {Object} params
 * @param {number} params.expected - Quantity the exchange reports as executed
 * @param {() => Promise<T[]>} params.fetchMatching - Fetch this order's matching rows
 * @param {(row: T) => number} params.sumOf - Quantity contributed by one row
 * @param {string} params.label - Message prefix (e.g. '[gemini]', 'Crypto.com')
 * @param {string|number} params.orderId
 * @param {number} [params.retries] - Re-scans after the first attempt
 * @param {number} [params.delayMs] - Wait between attempts
 * @param {(ms: number) => Promise<void>} [params.sleep]
 * @returns {Promise<T[]>} The matching rows once they account for `expected`
 */
const collectOrderFillsWithRetry = async ({
  expected,
  fetchMatching,
  sumOf,
  label,
  orderId,
  retries = FILL_SCAN_RETRIES,
  delayMs = FILL_SCAN_RETRY_DELAY_MS,
  sleep = defaultSleep,
}) => {
  if (!Number.isFinite(expected) || expected < 0) {
    throw Object.assign(
      new Error(`${label} getOrderFills: invalid executed quantity for ${orderId}: ${expected}`),
      { incompleteFills: true }
    );
  }

  let matching;
  let totalMatched;
  for (let attempt = 0; ; attempt++) {
    matching = await fetchMatching();
    totalMatched = matching.reduce((sum, row) => sum + sumOf(row), 0);
    if ((Number.isFinite(totalMatched) && totalMatched >= expected - 1e-9) || attempt >= retries) break;
    await awaitAndAccountQueuedTime(sleep(delayMs));
  }

  if (!Number.isFinite(totalMatched) || totalMatched < expected - 1e-9) {
    throw Object.assign(
      new Error(`${label} getOrderFills: fills incomplete for ${orderId}: ${totalMatched} of ${expected}`),
      { incompleteFills: true }
    );
  }
  return matching;
};

/**
 * Construct the normalized `OrderFill` returned by every adapter's
 * `getOrderFills`. Exchange-specific field mapping stays in the adapter; this
 * only owns the shape and the derived defaults.
 * @param {Object} f
 * @param {string|undefined} f.tradeId
 * @param {string|undefined} f.orderId
 * @param {string|undefined} f.productId
 * @param {string|undefined} f.side
 * @param {number} f.price
 * @param {number} f.size - Base-currency size
 * @param {number} [f.sizeInQuote] - Quote notional (default price * size)
 * @param {number} f.commission
 * @param {number} [f.totalCommission] - Default `commission`
 * @param {number} [f.rebate] - Default 0
 * @param {number} [f.netFee] - Default totalCommission - rebate
 * @param {string} f.tradeTime - ISO timestamp (or the exchange's raw value)
 * @param {string|undefined} f.liquidityIndicator
 * @param {string} [f.feeCurrency] - Fee denomination, published as
 *   `commissionAsset` so the ledger can tell a base-asset fee from quote dollars
 * @returns {OrderFill}
 */
const buildFill = ({
  tradeId, orderId, productId, side, price, size,
  sizeInQuote = price * size,
  commission,
  totalCommission = commission,
  rebate = 0,
  netFee = totalCommission - rebate,
  tradeTime, liquidityIndicator,
  feeCurrency,
}) => ({
  ...(feeCurrency ? { commissionAsset: feeCurrency } : {}),
  tradeId,
  orderId,
  productId,
  side,
  price,
  size,
  sizeInQuote,
  commission,
  totalCommission,
  rebate,
  netFee,
  tradeTime,
  liquidityIndicator,
});

/**
 * Error for a ticker reply that carried no usable price (missing, blank,
 * zero or negative). Worded and tagged as a transient dependency outage so
 * fund-start-supervisor's isTransientStartError retries it rather than
 * blocking the fund (its /invalid/ check would otherwise fail closed).
 * @param {string} exchange
 * @param {string} productId
 * @param {unknown} raw - the raw ticker value that failed validation
 * @returns {Error & { code: 'PRICE_UNAVAILABLE' }}
 */
const createPriceUnavailableError = (exchange, productId, raw) => Object.assign(
  new Error(`Price temporarily unavailable from ${exchange} for ${productId} (ticker returned ${JSON.stringify(raw ?? null)})`),
  { code: /** @type {const} */ ('PRICE_UNAVAILABLE') }
);

/** A decoded placement must identify an order, never an object/boolean/blank id.
 * @param {unknown} value
 * @returns {boolean}
 */
const isUsableOrderId = (value) =>
  (typeof value === 'string' && value.trim().length > 0) ||
  (typeof value === 'number' && Number.isSafeInteger(value) && value > 0);

/**
 * Preserve known rows from an incomplete scan without changing array
 * enumeration or serialization.
 * @template T
 * @param {T[]} array
 * @param {string} reason
 * @returns {T[]}
 */
const markIncomplete = (array, reason) => Object.defineProperties(array, {
  incomplete: { value: true },
  incompleteReason: { value: reason },
});

/**
 * @param {(unknown[] & {incomplete?: boolean})|null|undefined} array
 */
const isIncomplete = (array) => Boolean(array?.incomplete);

const DEFAULT_BATCH_ORDER_LOOKUP_CONCURRENCY = 8;

/**
 * Detect a lagged/incomplete batch row that reports zero filledSize alongside
 * contradictory execution evidence (FILLED/PARTIALLY_FILLED status, positive
 * completionPercentage, or positive filledValue). Such rows must fall back to
 * a point `getOrder(orderId)` lookup rather than being treated as zero-fill.
 * Truly execution-free zero-size cancellations (CANCELLED with 0% completion
 * and 0 filledValue) return false and remain eligible as batch hits.
 * @param {any} order
 * @returns {boolean}
 */
const hasContradictoryZeroFill = (order) => {
  if (!order || typeof order !== 'object') return false;
  const filledSize = Number(order.filledSize);
  if (!Number.isFinite(filledSize) || filledSize !== 0) return false;
  const status = normalizeOrderStatus(order.status);
  return status === ORDER_STATUS.PARTIALLY_FILLED
    || hasOrderExecution(order)
    || Number(order.filledValue) > 0;
};

/**
 * Batch-fetch authoritative order details by ID using `adapter.getOrders` when
 * supported and more than one unique ID is requested, falling back to bounded
 * per-order `adapter.getOrder` calls for any missing IDs (or all IDs when
 * `getOrders` is absent, throws, or returns a non-array).
 *
 * Calls `adapter.getOrders` and `adapter.getOrder` directly on `adapter` so
 * health-monitor instrumentation records latency, errors, and rate limits.
 * Per-order fallback errors are captured as `{ status: 'rejected', reason }`
 * without short-circuiting remaining IDs.
 *
 * @typedef {Object} FetchOrdersByIdsOptions
 * @property {number} [concurrency=8] - Max concurrent per-order fallback calls
 * @property {AbortSignal} [signal] - Optional abort signal checked before the batch call and before each fallback item
 * @property {(message: string, meta?: Record<string, any>) => void} [onWarn] - Optional warning callback for batch errors or incomplete/non-array responses
 * @property {string} [context] - Optional short label included in warning messages
 * @property {(order: any) => boolean} [acceptBatchOrder] - Optional caller predicate; batch rows returning false are treated as missing and fetched via point `getOrder`
 *
 * @param {{getOrder: (orderId: string) => Promise<any>, getOrders?: ((orderIds: string[]) => Promise<any>) | undefined}} adapter
 * @param {readonly (string|null|undefined)[]} orderIds
 * @param {FetchOrdersByIdsOptions} [options]
 * @returns {Promise<Map<string, SettledOrderLookup>>}
 */
const fetchOrdersByIds = async (adapter, orderIds, options = {}) => {
  /** @type {Map<string, SettledOrderLookup>} */
  const outcomes = new Map();
  if (!Array.isArray(orderIds) || orderIds.length === 0) return outcomes;

  /** @type {string[]} */
  const uniqueIds = [];
  /** @type {Set<string>} */
  const requestedSet = new Set();
  for (const rawId of orderIds) {
    if (typeof rawId !== 'string' || !rawId.trim()) continue;
    if (requestedSet.has(rawId)) continue;
    requestedSet.add(rawId);
    uniqueIds.push(rawId);
  }
  if (uniqueIds.length === 0) return outcomes;

  const {
    concurrency = DEFAULT_BATCH_ORDER_LOOKUP_CONCURRENCY,
    signal,
    onWarn,
    context,
    acceptBatchOrder,
  } = options;
  if (signal?.aborted) return outcomes;

  const normalizedConcurrency = Number.isFinite(concurrency)
    ? Math.max(1, Math.floor(concurrency))
    : 1;
  const contextLabel = context ? ` during ${context}` : '';

  if (typeof adapter.getOrders === 'function' && uniqueIds.length > 1) {
    try {
      const batchResult = await adapter.getOrders(uniqueIds);
      if (Array.isArray(batchResult)) {
        if (isIncomplete(batchResult)) {
          onWarn?.(
            `getOrders returned incomplete batch${contextLabel} — falling back to per-order getOrder for missing IDs`,
            { count: uniqueIds.length, returned: batchResult.length, reason: /** @type {any} */ (batchResult).incompleteReason },
          );
        }
        for (const item of batchResult) {
          if (!item || typeof item !== 'object' || !isUsableOrderId(item.orderId)) continue;
          const id = String(item.orderId);
          if (!requestedSet.has(id) || outcomes.has(id)) continue;
          if (hasContradictoryZeroFill(item)) continue;
          if (typeof acceptBatchOrder === 'function' && !acceptBatchOrder(item)) continue;
          outcomes.set(id, { status: 'fulfilled', value: item });
        }
      } else {
        onWarn?.(
          `getOrders returned non-array${contextLabel} — falling back to per-order getOrder`,
          { count: uniqueIds.length },
        );
      }
    } catch (err) {
      const message = err?.message || String(err);
      onWarn?.(
        `getOrders failed${contextLabel}: ${message} — falling back to per-order getOrder`,
        { error: message, count: uniqueIds.length },
      );
    }
  }

  const missingIds = uniqueIds.filter((id) => !outcomes.has(id));
  if (missingIds.length === 0 || signal?.aborted) return outcomes;

  const { results } = await mapWithConcurrencySettled(
    missingIds,
    normalizedConcurrency,
    async (orderId) => {
      if (signal?.aborted) return null;
      try {
        const value = await adapter.getOrder(orderId);
        return /** @type {SettledOrderLookup} */ ({ status: 'fulfilled', value });
      } catch (reason) {
        return /** @type {SettledOrderLookup} */ ({ status: 'rejected', reason });
      }
    },
    signal ? () => !signal.aborted : undefined,
  );

  for (const entry of results) {
    if (entry.status === 'fulfilled' && entry.value) {
      outcomes.set(entry.item, entry.value);
    }
  }

  return outcomes;
};

module.exports = {
  markIncomplete,
  isIncomplete,
  DEFAULT_BATCH_ORDER_LOOKUP_CONCURRENCY,
  fetchOrdersByIds,
  REQUIRED_METHODS,
  createPriceUnavailableError,
  validateAdapter,
  createBaseAdapter,
  createAmbiguousPlacementError,
  isUsableOrderId,
  restQueueTiming,
  defaultSleep,
  awaitAndAccountQueuedTime,
  FILL_SCAN_RETRIES,
  collectOrderFillsWithRetry,
  buildFill,
};
