// @ts-check
/**
 * Resolve a stuck placement intent from exchange evidence.
 *
 * A client-order-id lookup cannot settle every intent: a process that died
 * before the response never recorded the id, and an empty lookup may reflect
 * bounded exchange history. Both used to block the fund until an operator
 * searched the exchange by hand. This does that search: it looks for an order
 * this engine does not already own that matches the intent's side, price and
 * size and was created when the intent was dispatched, either still resting or
 * visible through fills. One match is adopted, none clears the intent, and
 * anything ambiguous leaves it blocking.
 *
 * Open orders and fills are separate reads, so an order that fills just before
 * the open-order read can be missing from both if the fill history lags. An
 * absent verdict therefore needs the fill history to cover a moment after the
 * first open-order read, and a second open-order read taken after the fills
 * that also shows no match; any disagreement is left to the next pass. An
 * intent whose client-order-id lookup positively found nothing may skip the
 * fill-history dating once it is older than CLIENT_ID_SETTLE_MS.
 */

const { isIncomplete } = require('../adapters/base-adapter');
const { floorToIncrement } = require('../shared-utils');

// Exchange order timestamps may skew slightly ahead of ours, and a dispatch can
// sit in retries or a slow response for a while after the intent was written.
const CREATED_BEFORE_INTENT_MS = 10_000;
const CREATED_AFTER_INTENT_MS = 120_000;
// Wait until any dispatch tied to the intent has landed on the exchange.
const MIN_INTENT_AGE_MS = 2 * 60_000;
// Past this age, an intent whose client-order-id lookup positively found
// nothing no longer needs a post-read trade to date the fill history (#3051).
const CLIENT_ID_SETTLE_MS = 10 * 60_000;
// Each untracked fill's order costs a status request; above this the result is
// treated as inconclusive rather than spending a burst of requests.
const MAX_ORDER_LOOKUPS = 20;
// Match DEFAULT_LADDER_PLACE_CONCURRENCY in src/engine/order-executor.js.
const ORDER_LOOKUP_CONCURRENCY = 8;
// Adapters round the requested size to the product's increment before sending.
const SIZE_TOLERANCE = 1e-3;
// An order size derived from filled size and a completion percentage carries
// the exchange's rounding of that percentage.
const DERIVED_SIZE_TOLERANCE = 0.02;
const PRICE_TOLERANCE = 1e-6;

/**
 * @param {number} actual
 * @param {number} expected
 * @param {number} tolerance - Relative tolerance
 * @returns {boolean}
 */
const withinTolerance = (actual, expected, tolerance) =>
  Number.isFinite(actual) && Math.abs(actual - expected) <= Math.abs(expected) * tolerance + 1e-12;

/**
 * @param {string|number|undefined} createdTime - Exchange order creation time (ISO string or ms)
 * @param {number} intentCreatedAt - When the intent was written (ms)
 * @returns {boolean}
 */
const createdWithDispatch = (createdTime, intentCreatedAt) => {
  const created = typeof createdTime === 'number' ? createdTime : Date.parse(createdTime ?? '');
  return Number.isFinite(created)
    && created >= intentCreatedAt - CREATED_BEFORE_INTENT_MS
    && created <= intentCreatedAt + CREATED_AFTER_INTENT_MS;
};

/**
 * @param {{side?: string}} order
 * @param {string} side - Lowercase intent side
 * @returns {boolean}
 */
const sameSide = (order, side) => !order.side || String(order.side).toLowerCase() === side;

/**
 * The values an intent's order could carry on the exchange. The intent records
 * the requested size and price, but adapters floor both to the product's
 * increments before sending, which can move them well past the matching
 * tolerances on coarse-tick products (e.g. a ~$0.10 price on a 1e-5 tick).
 * Both the requested and the floored value are candidates.
 * @typedef {{sizes: number[], prices: number[]}} PlacementCandidates
 * @param {Object} intent
 * @param {{baseIncrement?: string|number, quoteIncrement?: string|number}|null} increments
 * @returns {PlacementCandidates}
 */
const placementCandidates = (intent, increments) => {
  const floored = (value, increment) => {
    const inc = Number(increment);
    return inc > 0 && Number.isFinite(value) ? floorToIncrement(value, inc) : value;
  };
  const sizes = [intent.size, floored(intent.size, increments?.baseIncrement)];
  const prices = intent.price == null ? [] : [intent.price, floored(intent.price, increments?.quoteIncrement)];
  return { sizes: [...new Set(sizes)], prices: [...new Set(prices)] };
};

/**
 * Whether a resting order is the intent's placement.
 * @param {import('../types').OpenOrder} order
 * @param {Object} intent
 * @param {string} side
 * @param {PlacementCandidates} candidates
 * @returns {boolean}
 */
const openOrderMatches = (order, intent, side, candidates) =>
  String(order.side).toLowerCase() === side
  && (intent.price == null || candidates.prices.some(p => withinTolerance(order.price, p, PRICE_TOLERANCE)))
  && candidates.sizes.some(s => withinTolerance(order.originalSize ?? order.size, s, SIZE_TOLERANCE))
  && createdWithDispatch(order.createdTime, intent.createdAt);

/**
 * An order's requested size from its status: filled size over the completion
 * percentage. Null when the status cannot say (nothing filled yet).
 * @param {import('../types').OrderDetails} order
 * @returns {number|null}
 */
const derivedOrderSize = (order) => (
  order.completionPercentage > 0 && order.filledSize > 0 ? order.filledSize * 100 / order.completionPercentage : null
);

/**
 * Whether one order's fills could have come from the intent's placement: no
 * fill on the wrong side of the limit, and no more filled than was requested.
 * The limit is the loosest candidate price, so a fill at the floored limit of a
 * sell still fits (a buy's floored limit is lower, so its requested price is
 * already the looser bound).
 * @param {Array<import('../types').ReconciliationFill>} fills
 * @param {Object} intent
 * @param {string} side
 * @param {PlacementCandidates} candidates
 * @returns {boolean}
 */
const fillsFitIntent = (fills, intent, side, candidates) => {
  const filled = fills.reduce((sum, f) => sum + f.size, 0);
  if (filled > Math.max(...candidates.sizes) * (1 + SIZE_TOLERANCE) + 1e-12) return false;
  if (intent.price == null) return true;
  const limit = side === 'buy'
    ? Math.max(...candidates.prices) * (1 + PRICE_TOLERANCE)
    : Math.min(...candidates.prices) * (1 - PRICE_TOLERANCE);
  return fills.every(f => (side === 'buy' ? f.price <= limit : f.price >= limit));
};

/**
 * Pass-scoped cache shared across intents reconciled in one tick so
 * exchange snapshots and `getOrder` lookups are fetched at most once.
 * @typedef {Array<import('../types').ReconciliationFill> & {coveredThrough?: number, incomplete?: boolean}} ReconciliationFillsList
 * @typedef {Object} PlacementEvidenceCache
 * @property {number|undefined} fillsStartAt
 * @property {Promise<{baseIncrement?: string|number, quoteIncrement?: string|number}|null>|null} increments
 * @property {Promise<{openOrders: Array<import('../types').OpenOrder>|null|undefined, acquiredAt: number, readAt: number}>|null} firstOpen
 * @property {Promise<{startAt: number, fills: ReconciliationFillsList|null|undefined}>|null} fills
 * @property {Promise<Array<import('../types').OpenOrder>|null|undefined>|null} secondOpen
 * @property {Map<string, Promise<import('../types').OrderDetails>>} orders
 */

/**
 * Create a pass-scoped cache for `findPlacementOnExchange`.
 * Discard when the pass exits so exchange snapshots never leak across ticks.
 * @param {{fillsStartAt?: number}} [options]
 * @returns {PlacementEvidenceCache}
 */
const createPlacementEvidenceCache = ({ fillsStartAt } = {}) => ({
  fillsStartAt: Number.isFinite(fillsStartAt) ? fillsStartAt : undefined,
  increments: null,
  firstOpen: null,
  fills: null,
  secondOpen: null,
  orders: new Map(),
});

/**
 * Run an async mapper over `items` with at most `limit` in-flight calls.
 * Stops launching new work on the first rejection while awaiting in-flight
 * workers so no rejection goes unhandled.
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
const mapWithConcurrency = async (items, limit, fn) => {
  /** @type {R[]} */
  const results = new Array(items.length);
  let nextIndex = 0;
  /** @type {{caught: boolean, value: unknown}} */
  const failure = { caught: false, value: null };
  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length && !failure.caught) {
      const idx = nextIndex;
      nextIndex += 1;
      try {
        results[idx] = await fn(items[idx]);
      } catch (err) {
        if (!failure.caught) {
          failure.caught = true;
          failure.value = err;
        }
      }
    }
  }));
  if (failure.caught) throw failure.value;
  return results;
};

/**
 * `settledByClientIdLookup` marks an absent verdict that needed the
 * client-order-id settle rule because no trade dated the fill history.
 * @typedef {{verdict: 'absent', settledByClientIdLookup?: true}
 *   | {verdict: 'match', order: import('../types').OrderDetails, resting: boolean}
 *   | {verdict: 'inconclusive', reason: string}} PlacementEvidence
 */

/**
 * Search the exchange for the order behind a placement intent.
 * @param {Object} params
 * @param {Object} params.adapter - Exchange adapter
 * @param {string} params.productId - Product the intent was placed on
 * @param {Object} params.intent - Persisted placement intent
 * @param {(orderId: string) => boolean} params.isKnownOrder - True for orders this fund already owns
 * @param {(tradeId: string) => boolean} params.isKnownTrade - True for fills already in this fund's ledger
 * @param {boolean} [params.clientIdLookupEmpty] - The exchange positively reported no order for the intent's client order id
 * @param {number} [params.now] - Clock override for tests
 * @param {() => number} [params.clock] - Read-time clock override for tests
 * @param {PlacementEvidenceCache} [params.evidenceCache] - Optional pass-scoped cache shared across intents
 * @param {number} [params.minSnapshotAt] - Earliest acceptable snapshot acquisition timestamp (ms)
 * @returns {Promise<PlacementEvidence>}
 */
const findPlacementOnExchange = async ({
  adapter, productId, intent, isKnownOrder, isKnownTrade, clientIdLookupEmpty = false,
  now = Date.now(), clock = Date.now, evidenceCache = undefined, minSnapshotAt = undefined,
}) => {
  const inconclusive = (reason) => ({ verdict: /** @type {const} */ ('inconclusive'), reason });
  const side = String(intent?.side ?? '').toLowerCase();
  if ((side !== 'buy' && side !== 'sell') || !(intent.size > 0) || !Number.isFinite(intent.createdAt)) {
    return inconclusive('the intent lacks the side, size or time needed to match exchange orders');
  }
  if (now - intent.createdAt < MIN_INTENT_AGE_MS) {
    return inconclusive('the intent is too recent to rule out an order still landing');
  }
  if (!['getOpenOrders', 'getReconciliationFills', 'getOrder'].every(m => typeof adapter[m] === 'function')) {
    return inconclusive('this exchange adapter cannot list open orders and fills');
  }

  // Without the product's increments the exchange-rounded order may not match.
  const incrementsPromise = evidenceCache
    ? (evidenceCache.increments ??= adapter.getProductIncrements(productId).catch(() => null))
    : adapter.getProductIncrements(productId).catch(() => null);
  const increments = await incrementsPromise;
  if (!increments) return inconclusive('product increments are unavailable to match the exchange-rounded order');
  const placement = placementCandidates(intent, increments);

  /**
   * Untracked resting orders that match the intent, or null when the listing
   * may be truncated (it then cannot prove the placement is not resting).
   * @param {Array<import('../types').OpenOrder>|null|undefined} openOrders
   * @returns {Set<string>|null}
   */
  const matchRestingOrders = (openOrders) => {
    if (isIncomplete(openOrders)) return null;
    /** @type {Set<string>} */
    const ids = new Set();
    for (const order of openOrders ?? []) {
      if (order?.orderId && !isKnownOrder(order.orderId) && openOrderMatches(order, intent, side, placement)) {
        ids.add(order.orderId);
      }
    }
    return ids;
  };

  const requiredSnapshotAt = Math.max(
    intent.createdAt + MIN_INTENT_AGE_MS,
    clientIdLookupEmpty && now - intent.createdAt >= CLIENT_ID_SETTLE_MS ? intent.createdAt + CLIENT_ID_SETTLE_MS : -Infinity,
    Number.isFinite(minSnapshotAt) ? /** @type {number} */ (minSnapshotAt) : -Infinity,
  );

  const fetchFirstOpenOrders = async () => {
    const acquiredAt = Math.min(now, clock());
    const openOrders = await adapter.getOpenOrders(productId);
    return { openOrders, acquiredAt, readAt: clock() };
  };

  let useSharedSnapshot = Boolean(evidenceCache);
  /** @type {{openOrders: Array<import('../types').OpenOrder>|null|undefined, acquiredAt: number, readAt: number}} */
  let firstOpen;
  if (evidenceCache) {
    if (!evidenceCache.firstOpen) {
      evidenceCache.firstOpen = fetchFirstOpenOrders();
    }
    const cachedFirstOpen = await evidenceCache.firstOpen;
    if (cachedFirstOpen.acquiredAt < requiredSnapshotAt) {
      // A shared snapshot acquired before this intent reached its age, recheck,
      // or settlement boundary cannot prove absence; re-read fresh instead.
      useSharedSnapshot = false;
      firstOpen = await fetchFirstOpenOrders();
    } else {
      firstOpen = cachedFirstOpen;
    }
  } else {
    firstOpen = await fetchFirstOpenOrders();
  }

  const { openOrders: firstOpenOrders, acquiredAt: firstOpenAcquiredAt, readAt: firstOpenReadAt } = firstOpen;
  const snapshotNow = Math.min(now, firstOpenAcquiredAt);
  if (snapshotNow - intent.createdAt < MIN_INTENT_AGE_MS) {
    return inconclusive('the intent is too recent at snapshot acquisition to rule out an order still landing');
  }
  if (Number.isFinite(minSnapshotAt) && firstOpenAcquiredAt < /** @type {number} */ (minSnapshotAt)) {
    return inconclusive('the exchange snapshot predates the required recheck window');
  }
  const restingIds = matchRestingOrders(firstOpenOrders);
  if (!restingIds) return inconclusive('the exchange returned an incomplete open-order list');
  const candidates = new Set(restingIds);

  const intentFillsStartAt = intent.createdAt - CREATED_BEFORE_INTENT_MS;
  let usedSharedFills = false;
  let sharedFillsStartAt = intentFillsStartAt;
  /** @type {ReconciliationFillsList|null|undefined} */
  let fills;
  if (useSharedSnapshot && evidenceCache) {
    if (!evidenceCache.fills) {
      const sharedStartAt = evidenceCache.fillsStartAt ?? intentFillsStartAt;
      evidenceCache.fills = (async () => ({
        startAt: sharedStartAt,
        fills: await adapter.getReconciliationFills(productId, sharedStartAt),
      }))();
    }
    const shared = await evidenceCache.fills;
    if (intentFillsStartAt < shared.startAt) {
      // The shared snapshot started later than this intent needs; read per-intent.
      fills = await adapter.getReconciliationFills(productId, intentFillsStartAt);
    } else if (isIncomplete(shared.fills) && intentFillsStartAt > shared.startAt) {
      // A wider shared window hit the exchange page limit; retry this intent's narrower window.
      fills = await adapter.getReconciliationFills(productId, intentFillsStartAt);
    } else {
      fills = shared.fills;
      sharedFillsStartAt = shared.startAt;
      usedSharedFills = true;
    }
  } else {
    fills = await adapter.getReconciliationFills(productId, intentFillsStartAt);
  }
  // A partial history cannot prove that the placement never filled.
  if (isIncomplete(fills)) return inconclusive('the exchange returned an incomplete fill history');

  /** @type {Map<string, Array<import('../types').ReconciliationFill>>} */
  const untrackedFills = new Map();
  for (const fill of fills ?? []) {
    // Only filter fills whose finite timestamp is strictly before this intent's
    // narrower window; preserve fills with missing/nonfinite timestamps so
    // order.createdTime can still match them (matching the uncached path).
    if (usedSharedFills && intentFillsStartAt > sharedFillsStartAt
      && Number.isFinite(fill?.timestamp) && fill.timestamp < intentFillsStartAt) continue;
    if (!fill?.orderId || fill.side !== side || isKnownTrade(fill.tradeId) || isKnownOrder(fill.orderId)) continue;
    if (candidates.has(fill.orderId)) continue;
    untrackedFills.set(fill.orderId, [...(untrackedFills.get(fill.orderId) ?? []), fill]);
  }
  const fillOrderIds = [...untrackedFills].filter(([, orderFills]) => fillsFitIntent(orderFills, intent, side, placement)).map(([orderId]) => orderId);
  if (fillOrderIds.length > MAX_ORDER_LOOKUPS) {
    return inconclusive(`${fillOrderIds.length} untracked orders filled since the dispatch; too many to inspect`);
  }

  const orderCache = useSharedSnapshot && evidenceCache ? evidenceCache.orders : new Map();
  /**
   * @param {string} orderId
   * @returns {Promise<import('../types').OrderDetails>}
   */
  const getOrderCached = (orderId) => {
    let cached = orderCache.get(orderId);
    if (!cached) {
      cached = (async () => adapter.getOrder(orderId))();
      orderCache.set(orderId, cached);
    }
    return cached;
  };

  const fetchedOrders = await mapWithConcurrency(fillOrderIds, ORDER_LOOKUP_CONCURRENCY, getOrderCached);
  let unsizedCandidates = 0;
  for (let i = 0; i < fillOrderIds.length; i += 1) {
    const orderId = fillOrderIds[i];
    const order = fetchedOrders[i];
    if (!sameSide(order, side) || !createdWithDispatch(order.createdTime, intent.createdAt)) continue;
    // A smaller unrelated order also fits under the limit; require the order's
    // own size to match before treating it as the placement.
    const size = derivedOrderSize(order);
    if (size === null) unsizedCandidates += 1;
    else if (placement.sizes.some(s => withinTolerance(size, s, DERIVED_SIZE_TOLERANCE))) candidates.add(orderId);
  }
  if (unsizedCandidates > 0) {
    return inconclusive(`${unsizedCandidates} untracked order(s) filled at dispatch time without a reported size to compare`);
  }

  if (candidates.size === 0) {
    // The requested range can extend beyond what the exchange has indexed.
    // A trade on either side, even one already in the ledger, dates the history.
    // A fund whose placements are all refused makes no trades, so a quiet fund
    // could never date it. Once the intent is past the settle window and its
    // client-order-id lookup positively found nothing, a complete history and
    // two agreeing open-order reads are enough (#3051). Inside the window the
    // trade is still required, so a fill lagging the reads is not missed (#2041).
    const hasRecentTrade = fills?.some(fill => Number.isFinite(fill?.timestamp) && fill.timestamp >= firstOpenReadAt);
    const settledByClientIdLookup = !hasRecentTrade && clientIdLookupEmpty && snapshotNow - intent.createdAt >= CLIENT_ID_SETTLE_MS;
    if ((!hasRecentTrade && !settledByClientIdLookup)
      || (Number.isFinite(fills?.coveredThrough) && /** @type {number} */ (fills?.coveredThrough) < firstOpenReadAt)) {
      return inconclusive('the fill history does not yet reach past the open-order read');
    }
    // An order that filled between the reads can be missing from the first
    // listing and from a lagging history; only a second listing taken after
    // the fills that agrees (still no match) lets the intent be cleared.
    const secondOpenOrders = useSharedSnapshot && evidenceCache && usedSharedFills
      ? await (evidenceCache.secondOpen ??= adapter.getOpenOrders(productId))
      : await adapter.getOpenOrders(productId);
    const restingAfterFills = matchRestingOrders(secondOpenOrders);
    if (!restingAfterFills) return inconclusive('the exchange returned an incomplete open-order list on the re-read');
    if (restingAfterFills.size > 0) {
      return inconclusive(`untracked order(s) ${[...restingAfterFills].join(', ')} matching the intent appeared between open-order reads`);
    }
    return settledByClientIdLookup ? { verdict: 'absent', settledByClientIdLookup: true } : { verdict: 'absent' };
  }
  if (candidates.size > 1) {
    return inconclusive(`${candidates.size} untracked exchange orders (${[...candidates].join(', ')}) match the intent`);
  }
  const [orderId] = candidates;
  const resting = restingIds.has(orderId);
  // `resting` records that the open-order list showed this order live, so a
  // status that contradicts it is not taken as proof the placement is gone.
  // Fill-matched candidates were already fetched above; reuse that lookup
  // instead of issuing a duplicate getOrder call.
  const order = resting ? await adapter.getOrder(orderId) : await getOrderCached(orderId);
  return { verdict: 'match', order, resting };
};

module.exports = {
  findPlacementOnExchange,
  createPlacementEvidenceCache,
  CREATED_BEFORE_INTENT_MS,
  MIN_INTENT_AGE_MS,
  CLIENT_ID_SETTLE_MS,
  ORDER_LOOKUP_CONCURRENCY,
};
