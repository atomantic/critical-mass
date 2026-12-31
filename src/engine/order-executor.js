// @ts-check
/**
 * Order Executor
 *
 * Handles order placement with maker-preference:
 * - Places post-only limit orders below current bid
 * - Places a price-capped buy that fills at once when the engine asks for one
 * - Manages order lifecycle (timeout, refresh, cancel)
 * - Implements atomic order replacement
 * - Anti-churn logic for TP updates
 */

const timersPromises = require('node:timers/promises');
const { roundAsset, roundPrice } = require('../regime/volatility-utils');
const { createMutex } = require('../async-mutex');
const { getBaseCurrency } = require('../config/config-utils');
const { fmtCurrency: fmtPrice, ENTRY_NOT_ADMITTED, isFilledStatus, isCancelledStatus, isPostOnlyRejection, sleep } = require('../shared-utils');
const { ORDER_STATUS, isOpenStatus, normalizeOrderStatus } = require('./order-status');
const { placeWithUnknownReconcile } = require('../storage/place-with-reconcile');
const {
  resolvePlacementIntentsAsync,
  markPlacementIntentsUnresolvedAsync,
  retainPlacementIntentInProcess,
  deferPlacementIntentRemoval,
} = require('../storage/placement-intent-storage');
const { createContextLogger } = require('../logger');
const { createExecutorOrderState } = require('./executor-order-state');
const { TAKER_BUY_STALE_MS, computeEntryBid, computeTakerBuy, fillUnitCost, newFillCost } = require('./executor-order-math');
const { createEngineClientOrderId } = require('./engine-client-order-id');
const { isAuthDeniedError } = require('./health-monitor');
const { isIncomplete } = require('../adapters/base-adapter');

/**
 * @typedef {import('../types').RegimeStrategyConfig} RegimeStrategyConfig
 * @typedef {import('../types').PendingOrder} PendingOrder
 * @typedef {import('../types').ExchangeAdapter} ExchangeAdapter
 */

/**
 * A ladder rung whose reconciled placement threw. `pending` is true when the
 * throw itself signals an unresolved outcome; otherwise it is an ordinary
 * failure the next tick may retry.
 * @typedef {{success: false, pending: boolean, abortedBeforeDispatch?: undefined, errorMessage: string}} LadderPlacementThrow
 */

/**
 * Create order executor instance
 * @param {string} exchange - Exchange name
 * @param {Pick<RegimeStrategyConfig, 'orderStaleMs'|'entryOffsetBps'> &
 *   Partial<Pick<RegimeStrategyConfig, 'entryMaxRetries'|'maxIntervalMs'>>} config - Configuration
 * @param {ExchangeAdapter} adapter - Exchange adapter
 * @param {string} productId - Product to trade
 * @param {Object} [callbacks] - Event callbacks
 * @param {Function} [callbacks.onFillDetected] - Called when fill is detected via polling: (orderId, orderStatus). Returning/resolving false leaves an unchanged partial retryable.
 * @param {(orderId: string) => boolean} [callbacks.isAttachedBodyTp] - Reconciliation owns status transitions for a body's current TP
 * @param {(orderId: string) => number} [callbacks.getRecordedSizeForOrder] - Durable fill-ledger size, used to distinguish detected partials from booked partials during a cancel sweep
 * @param {Function} [callbacks.onEntryCancelled] - Called when an entry order is cancelled (stale timeout, refresh, etc.): (orderId, {filledSize})
 * @param {(run: () => Promise<void>) => Promise<void>} [callbacks.withStaleCheckFence] - Runs each fired stale-order check, so the consumer can hold it behind a backup fence (#1959); defaults to running it directly
 * @param {string} [pair] - Fund pair name (the `data/<exchange>/<pair>/` directory), used to scope durable placement intents; defaults to productId
 * @returns {import('../types').OrderExecutor}
 */
const createOrderExecutor = (exchange, config, adapter, productId, callbacks = {}, pair = productId) => {
  const logger = createContextLogger({ exchange, pair: productId });

  /**
   * Describe a placement so place-with-reconcile can persist a durable intent for it
   * BEFORE the POST is dispatched, and refuse a second placement on this fund
   * while an earlier one is unresolved — across restarts (#472).
   * @param {string} action - What is being placed, e.g. 'entry_bid'
   * @param {'buy'|'sell'} side - Order side
   * @param {{price?: number, size?: number, sizeUsdc?: number, bodyId?: string, ladderIndex?: number, clientOrderId?: string, staleMs?: number}} [details] - Requested order parameters
   * @returns {{intent: Object}} Options bag for placeWithUnknownReconcile
   */
  const intentFor = (action, side, details = {}) => ({
    intent: { exchange, pair, action, side, ...details },
  });

  /**
   * A fresh fund-scoped client order id for one logical order. It is written
   * to the placement intent BEFORE dispatch and sent with the order, so a
   * crash or an ambiguous outcome is reconciled by the exact id the exchange
   * holds, and startup recovery can prove the order is this fund's own. Each
   * placeWithUnknownReconcile call is one logical order: a re-placement after
   * a definite reject or an immediate cancel gets a new id (Coinbase answers
   * a reused client_order_id with the original order instead of a new one).
   * @returns {string}
   */
  const newClientOrderId = () => createEngineClientOrderId(exchange, pair);
  const orderState = createExecutorOrderState({
    mode: 'live',
    onUntrackedFill: (orderId) => {
      logger.error(`🚨 [${exchange}] WS fill for untracked order ${orderId} — likely orphan`, { orderId, orphan: true });
    },
  });
  const { pendingOrders, bodyTpOrders, orderLookups, getPendingCounts, getPendingEntries,
    getPendingLadderOrders, getLowestBodyTpPrice, isBodyTpOrder,
    getBodyByTpOrderId, removeBodyTracking, markSettled, handleOrderFill, handleOrderCancel } = orderState;
  const baseCurrency = getBaseCurrency(productId);
  const withStaleCheckFence = callbacks.withStaleCheckFence || ((run) => run());

  let staleTimeoutMultiplier = 1.0; // Can be adjusted by regime
  let priceIncrement = 0.01; // Updated via setPriceIncrement from product details

  // Auto-release of the per-body TP mutex. A body TP's critical section can
  // legitimately run for a long time: safeCancelOrder polls up to ~5.5s, and
  // each placeLimitSell has a 30s per-attempt timeout with up to 3 retries +
  // backoff (~127s worst case under a degraded network). The auto-release is
  // ONLY a last-resort deadlock guard and MUST sit well above that ceiling, or
  // it would admit a second concurrent section and two live TP sells for one
  // body (issue #209 B). Callers release via try/finally, so this timer should
  // essentially never fire.
  const TP_MUTEX_DEADLOCK_GUARD_MS = 5 * 60 * 1000; // 300s, > 2× the ~127s ceiling
  /** @type {Map<string, ReturnType<typeof createMutex>>} bodyId -> per-body TP mutex */
  const bodyTpMutexes = new Map();

  /**
   * Acquire the per-body TP mutex, serializing concurrent placeBodyTpOrder/
   * cancelBodyTpOrder calls for the SAME bodyId (a price-driven resize racing
   * a merge/rollup could otherwise place two live TP sells for one body,
   * silently orphaning the older one).
   * @param {string} bodyId
   * @returns {Promise<() => void>} Release function
   */
  const acquireBodyTpMutex = async (bodyId) => {
    let mutex = bodyTpMutexes.get(bodyId);
    if (!mutex) {
      mutex = createMutex(TP_MUTEX_DEADLOCK_GUARD_MS);
      bodyTpMutexes.set(bodyId, mutex);
    }
    const release = await mutex.acquire();
    return () => {
      release();
      // Evict once nobody is queued behind us, so the map doesn't grow
      // unboundedly across the celestial hierarchy's full body lifetime.
      if (!mutex.isLocked()) bodyTpMutexes.delete(bodyId);
    };
  };

  /** @type {Map<string, number>} orderId -> last known partial filled size (high-water mark) */
  const partialFillTracker = new Map();
  // A body TP can be retired by reconciliation while a cancel is reading its
  // final status. Both readers retain the same pending-order object, so its
  // watermark outlives that cancel without retaining settled TP ids forever.
  const bodyTpPartialSizes = new WeakMap();
  const partialSizeFor = (orderId, order = pendingOrders.get(orderId)) =>
    order?.type === 'body_tp' ? bodyTpPartialSizes.get(order) || 0 : partialFillTracker.get(orderId) || 0;
  const recordPartialSize = (orderId, order, size) => {
    if (order.type === 'body_tp') bodyTpPartialSizes.set(order, size);
    else partialFillTracker.set(orderId, size);
  };
  // Retry ownership follows the pending-order object; cancellation still needs
  // the high-water mark above, even when booking failed or history lagged.
  const retryablePartials = new WeakSet();

  // A post-only placement can leave the book with a real execution. Remember
  // that quantity until polling books it, even if the next status omits it.
  const isEmptyPlacementCancel = (orderId, status, placementFilledSize = 0) => {
    if (!isCancelledStatus(status) || isFilledStatus(status)) return false;
    const knownFilledSize = Math.max(
      partialFillTracker.get(orderId) || 0, Number(status.filledSize) || 0, placementFilledSize,
    );
    if (knownFilledSize > 0) partialFillTracker.set(orderId, knownFilledSize);
    return knownFilledSize === 0 && status.filledSize === 0;
  };

  // Track stale order timeouts for cleanup on shutdown
  const staleTimers = new Set();
  /** @type {Map<string, any>} orderId -> its live stale timer, so a re-restored entry is never double-armed */
  const staleTimerByOrder = new Map();

  // A restored entry whose stale window already elapsed during downtime is
  // cancelled this soon after restore, not instantly — startup is still
  // booking offline partials for it.
  const RESTORED_STALE_MIN_MS = 5_000;
  // Fixed delay before re-running a stale check that left its entry resting (#2911).
  const STALE_RETRY_MS = 15_000;
  // How long, and how often, cancelAllEntries checks for a caller that needs its cancels confirmed.
  const ENTRY_CANCEL_CONFIRM_MS = 5_000;
  const ENTRY_CANCEL_POLL_MS = 500;
  // Bumped by clearTimers so a stale check still in flight cannot re-arm afterwards.
  let timerGeneration = 0;

  const LOOKUP_FAILURE_LOG_INTERVAL_MS = 60_000;
  /** @type {Map<string, number>} lookup context -> last time its failure was logged */
  const lookupFailureLoggedAt = new Map();

  /**
   * adapter.getOrder() that resolves null on failure — callers treat null as
   * "unknown, keep tracking" — but leaves a rate-limited warning so a
   * persistent auth/rate-limit/transport failure is not silent.
   * @param {string} orderId
   * @param {string} context - Short label for the call site (also the rate-limit key)
   * @param {(error: Error) => void} [onError] - Retain the failed read when another consumer shares it
   * @returns {Promise<any|null>}
   */
  const lookupOrderOrNull = (orderId, context, onError) => adapter.getOrder(orderId).catch(err => {
    const now = Date.now();
    if (now - (lookupFailureLoggedAt.get(context) || 0) >= LOOKUP_FAILURE_LOG_INTERVAL_MS) {
      lookupFailureLoggedAt.set(context, now);
      logger.warn(`⚠️ [${exchange}] getOrder failed during ${context} for ${orderId} (${productId}): ${err?.message || err} — treating as unknown`, {
        orderId,
        context,
        error: err?.message || String(err),
      });
    }
    onError?.(err);
    return null;
  });

  const CANCEL_VERIFY_DELAY_MS = 500;
  const CANCEL_POLL_DELAY_MS = 1000;
  const CANCEL_MAX_POLL_ATTEMPTS = 6;
  const CANCEL_MAX_ACK_RETRIES = 2;

  /**
   * Resolve the terminal filled quantity: prefer the status' own filledSize,
   * fall back to the last-known partial high-water mark for this order.
   * @param {string} orderId
   * @param {any} orderAtCancel
   * @param {any} status
   * @returns {number}
   */
  const resolveCancelFilledSize = (orderId, orderAtCancel, status) => {
    const fromStatus = parseFloat(status?.filledSize);
    if (Number.isFinite(fromStatus) && fromStatus > 0) return fromStatus;
    return partialSizeFor(orderId, orderAtCancel);
  };

  /**
   * Fill details from a terminal status payload so callers can route fills
   * without issuing a redundant getOrder() call.
   * @param {any} status
   * @param {number} filledSize
   */
  const buildCancelFillDetails = (status, filledSize) => ({
    filledSize,
    filledValue: parseFloat(status?.filledValue) || 0,
    averageFilledPrice: parseFloat(status?.averageFilledPrice) || 0,
    totalFees: status?.totalFees == null || String(status.totalFees).trim() === ''
      ? undefined
      : parseFloat(String(status.totalFees)),
  });

  /**
   * Validate that an order payload carries an explicit terminal status
   * (`FILLED` or `CANCELLED`) with a finite non-negative `filledSize`.
   * @param {any} order
   * @returns {import('../types').OrderDetails|null}
   */
  const extractTerminalOrder = (order) => {
    if (!order || typeof order !== 'object') return null;
    const status = normalizeOrderStatus(order.status);
    if (status !== ORDER_STATUS.CANCELLED && status !== ORDER_STATUS.FILLED) return null;
    const filledSize = typeof order.filledSize === 'number'
      ? order.filledSize
      : (typeof order.filledSize === 'string' && order.filledSize.trim() !== '' ? Number(order.filledSize) : NaN);
    if (!Number.isFinite(filledSize) || filledSize < 0) return null;
    return order;
  };

  /**
   * Extract authoritative terminal order details returned directly by a cancel
   * response (e.g., Gemini POST /v1/order/cancel). Returns null unless the
   * payload carries an explicit terminal status (`FILLED` or `CANCELLED`) with
   * a finite non-negative `filledSize`.
   * @param {any} cancelResult
   * @returns {import('../types').OrderDetails|null}
   */
  const extractTerminalCancelOrder = (cancelResult) => extractTerminalOrder(cancelResult?.order);

  /**
   * Convert an authoritative terminal order payload into the normalized
   * safeCancelOrder result shape.
   * @param {string} orderId
   * @param {any} orderAtCancel
   * @param {import('../types').OrderDetails} terminalOrder
   * @param {string} [source='cancel response']
   */
  const settleTerminalCancelOrder = (orderId, orderAtCancel, terminalOrder, source = 'cancel response') => {
    if (isFilledStatus(terminalOrder)) {
      logger.info(`📋 [${exchange}] Order ${orderId.slice(0, 8)} filled (reported by ${source})`, {
        orderId,
        status: terminalOrder.status,
      });
      return {
        cancelled: false,
        filled: true,
        ...buildCancelFillDetails(terminalOrder, resolveCancelFilledSize(orderId, orderAtCancel, terminalOrder)),
      };
    }
    const filledSize = resolveCancelFilledSize(orderId, orderAtCancel, terminalOrder);
    if (filledSize > 0) {
      logger.info(`📋 [${exchange}] Order ${orderId.slice(0, 8)} cancelled with ${filledSize} partial fill (reported by ${source})`, {
        orderId,
        filledSize,
      });
    }
    return {
      cancelled: true,
      filled: false,
      ...buildCancelFillDetails(terminalOrder, filledSize),
    };
  };

  /**
   * Safe cancel: cancel order, then check status on failure to detect fills
   *
   * Once the exchange ack's the cancel (success=true), we POLL the order
   * status — we do NOT re-issue the cancel. Re-issuing causes false-negatives
   * on exchanges with eventually-consistent status reads (notably Gemini):
   * the first cancel succeeds server-side, but `getOrder` lags showing OPEN,
   * and a second cancel returns is_cancelled=false because the order is
   * already cancelling — which we'd then misclassify as failure.
   *
   * When `adapter.cancelOrder` returns authoritative terminal order details
   * (`CANCELLED` or `FILLED`, e.g. Gemini `/v1/order/cancel`), settle
   * immediately without sleeping or polling `getOrder`.
   *
   * Total wait budget when ack'd without terminal details: ~5.5s (verifyDelayMs + 5 × pollDelayMs).
   *
   * `filledSize` is additive (issue #227): callers that need the exact sold
   * quantity of a cancelled-with-partials or filled-during-cancel order can read
   * it directly instead of re-deriving it via a separate `getOrder`. It is 0 on
   * a clean cancel / failure and resolved from the terminal status, falling back
   * to `partialFillTracker`'s high-water mark when the cancel-status response
   * omits the cumulative filled size (e.g. Gemini PARTIALLY_FILLED → CANCELLED).
   *
   * @param {string} orderId - Order ID to cancel
   * @param {number} [maxAckRetries] - Retry budget beyond the first attempt
   * @returns {Promise<{cancelled: boolean, filled: boolean, filledSize: number, filledValue?: number, averageFilledPrice?: number, totalFees?: number}>}
   */
  const safeCancelOrderInternal = async (orderId, maxAckRetries = CANCEL_MAX_ACK_RETRIES) => {
    const orderAtCancel = pendingOrders.get(orderId);
    const verifyDelayMs = CANCEL_VERIFY_DELAY_MS;
    const pollDelayMs = CANCEL_POLL_DELAY_MS;
    const maxPollAttempts = CANCEL_MAX_POLL_ATTEMPTS;

    for (let attempt = 0; attempt <= maxAckRetries; attempt++) {
      let result;
      try {
        result = await adapter.cancelOrder(orderId);
      } catch (err) {
        if (isAuthDeniedError(err)) throw err;
        logger.warn(`⚠️ [${exchange}] Cancel request threw for ${orderId.slice(0, 8)}: ${err?.message || err} — checking order status`, {
          orderId,
          attempt: attempt + 1,
          maxAttempts: maxAckRetries + 1,
          error: err?.message || String(err),
        });
        result = { success: false };
      }

      const terminalOrder = extractTerminalCancelOrder(result);
      if (terminalOrder) {
        return settleTerminalCancelOrder(orderId, orderAtCancel, terminalOrder);
      }

      if (!result?.success) {
        // Cancel call rejected — check terminal state before deciding to retry
        const status = await lookupOrderOrNull(orderId, 'cancel-rejected check');
        if (isFilledStatus(status)) {
          logger.info(`📋 [${exchange}] Order ${orderId.slice(0, 8)} already filled (discovered during cancel)`, {
            orderId,
            status: status?.status || 'unknown',
          });
          return { cancelled: false, filled: true, ...buildCancelFillDetails(status, resolveCancelFilledSize(orderId, orderAtCancel, status)) };
        }
        if (isCancelledStatus(status)) {
          return { cancelled: true, filled: false, ...buildCancelFillDetails(status, resolveCancelFilledSize(orderId, orderAtCancel, status)) };
        }
        if (attempt < maxAckRetries) {
          logger.warn(`⚠️ [${exchange}] Cancel rejected for ${orderId.slice(0, 8)} (status=${status?.status || 'unknown'}) — retrying (${attempt + 1}/${maxAckRetries})`, {
            orderId,
            status: status?.status || 'unknown',
            attempt: attempt + 1,
            maxAttempts: maxAckRetries,
          });
          await sleep(pollDelayMs);
          continue;
        }
        logger.error(`🚨 [${exchange}] Cancel rejected for ${orderId.slice(0, 8)} after ${maxAckRetries} retries, status=${status?.status || 'unknown'}`, {
          orderId,
          status: status?.status || 'unknown',
          attempts: maxAckRetries,
        });
        return { cancelled: false, filled: false, filledSize: 0 };
      }

      // Cancel ack'd — poll for the status to actually settle. Do NOT re-cancel.
      for (let poll = 0; poll < maxPollAttempts; poll++) {
        await sleep(poll === 0 ? verifyDelayMs : pollDelayMs);
        const verified = await lookupOrderOrNull(orderId, 'cancel verify poll');

        if (isFilledStatus(verified)) {
          logger.info(`📋 [${exchange}] Order ${orderId.slice(0, 8)} filled between cancel and verify`, {
            orderId,
            status: verified?.status || 'unknown',
          });
          return { cancelled: false, filled: true, ...buildCancelFillDetails(verified, resolveCancelFilledSize(orderId, orderAtCancel, verified)) };
        }
        if (isCancelledStatus(verified)) {
          const filledSize = resolveCancelFilledSize(orderId, orderAtCancel, verified);
          if (filledSize > 0) {
            logger.info(`📋 [${exchange}] Order ${orderId.slice(0, 8)} cancelled with ${filledSize} partial fill`, {
              orderId,
              filledSize,
            });
          }
          return { cancelled: true, filled: false, ...buildCancelFillDetails(verified, filledSize) };
        }
        // status OPEN, PENDING_CANCEL, null (fetch error), or unknown — keep polling
      }

      logger.error(`🚨 [${exchange}] Cancel ack'd but order ${orderId.slice(0, 8)} never reported CANCELLED after ${maxPollAttempts} polls`, {
        orderId,
        pollAttempts: maxPollAttempts,
      });
      return { cancelled: false, filled: false, filledSize: 0 };
    }

    return { cancelled: false, filled: false, filledSize: 0 };
  };

  /**
   * @param {string} orderId
   */
  const safeCancelOrder = (orderId) => safeCancelOrderInternal(orderId, CANCEL_MAX_ACK_RETRIES);

  /** Track an accepted entry and arm its stale timer. */
  const trackPlacedEntry = (orderId, { price, size, sizeUsdc, staleMs }) => {
    pendingOrders.set(orderId, {
      type: 'entry',
      price,
      size,
      sizeUsdc,
      placedAt: Date.now(),
      staleMs: staleMs ?? null,
    });
    scheduleStaleOrderTimeout(orderId, staleMs);
  };

  /** Drop an accepted entry that has nothing to book here, with its stale timer. */
  const untrackPlacedEntry = (orderId) => {
    pendingOrders.delete(orderId);
    const timer = staleTimerByOrder.get(orderId);
    clearTimeout(timer);
    staleTimerByOrder.delete(orderId);
    staleTimers.delete(timer);
  };

  /**
   * An unresolved outcome is NOT a clean failure: a real buy may be live on
   * the exchange. Surface it as pending so the engine reports it and stops
   * entering, instead of retrying into a double position.
   * @param {{intentId?: string|null, blockedByIntentId?: string, errorMessage?: string}} result
   * @param {string} label - What was placed, for the log line
   */
  const unresolvedEntryResult = (result, label) => {
    const intentId = result.intentId ?? result.blockedByIntentId ?? null;
    logger.error(`⏸️ [${exchange}] ${label} outcome unresolved — placements are blocked for this fund until an operator reconciles: ${result.errorMessage}`, {
      orderType: 'entry',
      pending: true,
      intentId,
      error: result.errorMessage,
    });
    return { success: false, pending: true, intentId, errorMessage: result.errorMessage };
  };

  /**
   * Place entry bid (maker-prefer post-only)
   * @param {number} sizeUsdc - Order size in USDC
   * @param {number} currentBid - Current best bid
   * @param {number} currentAsk - Current best ask
   * @param {number} [retryCount=0] - Current retry attempt
   * @param {number} [effectiveOffsetBps] - Optional dynamic offset (defaults to config.entryOffsetBps)
   * @param {number} [staleMs] - Optional per-order stale timeout (ATR/offset-adaptive, computed by the engine); defaults to the regime-adjusted global timeout
   * @param {import('../types').EntryBidOptions} [options]
   * @returns {Promise<{success: boolean, notAdmitted?: boolean, pending?: boolean, intentId?: string|null, orderId?: string, price?: number, assetQty?: number, errorMessage?: string}>}
   */
  const placeEntryBid = async (sizeUsdc, currentBid, currentAsk, retryCount = 0, effectiveOffsetBps = null, staleMs = null, options = {}) => {
    // The engine stopped or the fund started draining while this entry was
    // being prepared (or between retries): submit nothing new (#1009).
    if (options.isAdmitted && !options.isAdmitted()) {
      return { success: false, notAdmitted: true, errorMessage: ENTRY_NOT_ADMITTED };
    }

    const offsetBps = effectiveOffsetBps ?? config.entryOffsetBps;
    const entry = computeEntryBid({ bestBid: currentBid, bestAsk: currentAsk, offsetBps, priceIncrement });
    if ('rejected' in entry) {
      return { success: false, errorMessage: entry.rejected };
    }

    const bidPrice = entry.price;
    const assetQty = roundAsset(sizeUsdc / bidPrice);
    const staleSeconds = Math.round((staleMs ?? getEffectiveStaleMs()) / 1000);

    logger.info(`📝 [${exchange}] Placing entry bid: ${assetQty} ${baseCurrency} @ ${fmtPrice(bidPrice)} (size $${sizeUsdc}, offset=${offsetBps}bps, stale=${staleSeconds}s)${retryCount > 0 ? ` [retry ${retryCount}]` : ''}`, {
      orderType: 'entry',
      assetQty,
      baseCurrency,
      bidPrice,
      sizeUsdc,
      offsetBps,
      staleSeconds,
      retryCount,
    });

    // Reconcile an ambiguous 'unknown' outcome by client_order_id (issue #226
    // follow-up) instead of treating a network error as a clean failure — a
    // real entry bid may have reached the exchange despite it.
    const clientOrderId = newClientOrderId();
    const result = await placeWithUnknownReconcile(
      adapter,
      productId,
      () => adapter.placeLimitBuy(productId, assetQty, bidPrice, { postOnly: true, clientOrderId }),
      {
        ...intentFor('entry_bid', 'buy', { price: bidPrice, size: assetQty, sizeUsdc, clientOrderId, ...(staleMs > 0 ? { staleMs } : {}) }),
        onAccepted: async ({ orderId }) => {
          trackPlacedEntry(orderId, { price: bidPrice, size: assetQty, sizeUsdc, staleMs });
          try {
            await options.onAccepted?.({ orderId, price: bidPrice, assetQty });
          } catch (err) {
            untrackPlacedEntry(orderId);
            throw err;
          }
        },
      },
    ).catch(/** @returns {import('../storage/place-with-reconcile').PlaceResult} */ err => {
      // Crypto.com throws its post-only rejection instead of returning it. Only
      // definitive outcomes are thrown here (an ambiguous one resolves pending)
      // and the intent is already cleared, so the retry below is safe.
      if (!isPostOnlyRejection(err)) throw err;
      return { success: false, errorMessage: err.message };
    });

    if (result.pending) return unresolvedEntryResult(result, 'Entry bid');

    if (result.success) {
      logger.info(`✅ [${exchange}] Entry bid placed: orderId=${result.orderId} ${assetQty} ${baseCurrency} @ ${fmtPrice(bidPrice)}`, {
        orderId: result.orderId,
        orderType: 'entry',
        assetQty,
        baseCurrency,
        bidPrice,
      });

      // Verify order is actually open on exchange (post-only orders can be immediately cancelled).
      // Retry only a confirmed empty cancellation. An unavailable status or a fill needs tracking.
      await sleep(750);
      const orderStatus = await lookupOrderOrNull(result.orderId, 'entry bid verify');

      if (isEmptyPlacementCancel(result.orderId, orderStatus, result.filledSize)) {
        logger.warn(`⚠️ [${exchange}] Order ${result.orderId} was immediately cancelled by exchange`, { orderId: result.orderId });
        untrackPlacedEntry(result.orderId);
        await options.onEmptyCancel?.(result.orderId);

        const maxRetries = config.entryMaxRetries ?? 3;
        if (retryCount < maxRetries) {
          logger.info(`🔄 [${exchange}] Retrying with fresh prices (retry ${retryCount + 1}/${maxRetries})`, {
            orderId: result.orderId,
            retryCount: retryCount + 1,
            maxRetries,
          });
          const freshPrices = await adapter.getBidAsk(productId);
          // Preserve the dynamic (momentum-adjusted) offset and adaptive stale
          // timeout across retries — dropping the args silently reverts to
          // config.entryOffsetBps / the global stale timeout.
          return placeEntryBid(sizeUsdc, freshPrices.bid, freshPrices.ask, retryCount + 1, effectiveOffsetBps, staleMs, options);
        }

        return {
          success: false,
          errorMessage: 'Order immediately cancelled by exchange (post-only)',
        };
      }

      return {
        success: true,
        orderId: result.orderId,
        price: bidPrice,
        assetQty,
      };
    }

    // Retry on post-only rejection if we have retries remaining
    const maxRetries = config.entryMaxRetries ?? 3;
    if (retryCount < maxRetries && isPostOnlyRejection(result.errorMessage)) {
      logger.info(`🔄 [${exchange}] Post-only rejected (market moved), fetching fresh prices (retry ${retryCount + 1}/${maxRetries})`, {
        orderType: 'entry',
        error: result.errorMessage,
        retryCount: retryCount + 1,
        maxRetries,
      });

      const freshPrices = await adapter.getBidAsk(productId);
      // Preserve the dynamic offset and stale timeout across retries (see note above).
      return placeEntryBid(sizeUsdc, freshPrices.bid, freshPrices.ask, retryCount + 1, effectiveOffsetBps, staleMs, options);
    }

    logger.error(`❌ [${exchange}] Entry bid failed: ${result.errorMessage || 'unknown error'} (${assetQty} ${baseCurrency} @ ${fmtPrice(bidPrice)})`, {
      orderId: result.orderId,
      error: result.errorMessage || 'unknown error',
      assetQty,
      baseCurrency,
      bidPrice,
    });

    return {
      success: false,
      errorMessage: result.errorMessage || 'Order placement failed',
    };
  };

  /**
   * Buy at once: one limit buy just above the best ask, with post-only off, so
   * it fills immediately but never above that limit. Whatever does not fill is
   * cancelled after TAKER_BUY_STALE_MS. Never retries.
   * @param {number} sizeUsdc - Order size in USDC
   * @param {number} bestAsk - Current best ask
   * @param {import('../types').TakerBuyOptions} [options]
   * @returns {ReturnType<import('../types').OrderExecutor['placeTakerBuy']>} `filled`: the whole order filled and its fill has been routed
   */
  const placeTakerBuy = async (sizeUsdc, bestAsk, { isAdmitted, onAccepted } = {}) => {
    if (isAdmitted && !isAdmitted()) {
      return { success: false, notAdmitted: true, errorMessage: ENTRY_NOT_ADMITTED };
    }
    const buy = computeTakerBuy({ bestAsk, lowestOwnSell: getLowestBodyTpPrice(), priceIncrement });
    if ('rejected' in buy) {
      return { success: false, errorMessage: buy.rejected, ...(buy.ownSell ? { ownSell: true } : {}) };
    }

    const { price } = buy;
    const assetQty = roundAsset(sizeUsdc / price);
    const staleMs = TAKER_BUY_STALE_MS;
    const details = { orderType: 'entry', assetQty, baseCurrency, price, sizeUsdc, bestAsk };
    logger.info(`📝 [${exchange}] Placing buy at the ask: ${assetQty} ${baseCurrency} up to ${fmtPrice(price)} (size $${sizeUsdc}, ask ${fmtPrice(bestAsk)})`, details);

    const clientOrderId = newClientOrderId();
    const result = await placeWithUnknownReconcile(
      adapter,
      productId,
      () => adapter.placeLimitBuy(productId, assetQty, price, { postOnly: false, clientOrderId }),
      {
        ...intentFor('entry_bid', 'buy', { price, size: assetQty, sizeUsdc, clientOrderId, staleMs }),
        // The fill can be reported before this call returns, while the intent
        // is still being cleared: track the order first.
        onAccepted: async ({ orderId }) => {
          trackPlacedEntry(orderId, { price, size: assetQty, sizeUsdc, staleMs });
          await onAccepted?.({ orderId, price, assetQty, staleMs });
        },
      },
    );

    if (result.pending) {
      // Accepted, but its owner could not record it: recovery adopts the order
      // from its intent, so nothing here may settle it as well.
      if (result.orderId) untrackPlacedEntry(result.orderId);
      return unresolvedEntryResult(result, 'Buy at the ask');
    }
    if (!result.success) {
      const errorMessage = result.errorMessage || 'Order placement failed';
      logger.error(`❌ [${exchange}] Buy at the ask failed: ${errorMessage} (${assetQty} ${baseCurrency} up to ${fmtPrice(price)})`, { ...details, error: errorMessage });
      return { success: false, errorMessage };
    }

    const { orderId } = result;
    const accepted = { success: true, orderId, price, assetQty };
    logger.info(`✅ [${exchange}] Buy at the ask placed: orderId=${orderId} ${assetQty} ${baseCurrency} up to ${fmtPrice(price)}`, { ...details, orderId });

    await sleep(750);
    const status = await lookupOrderOrNull(orderId, 'buy at the ask verify');
    // Gone from tracking: the WebSocket or a cancel sweep settled it meanwhile.
    const order = pendingOrders.get(orderId);

    if (isFilledStatus(status)) {
      if (order) await settleFilledOrder(orderId, order, status, 'Buy at the ask');
      return { ...accepted, filled: true };
    }
    if (isEmptyPlacementCancel(orderId, status, result.filledSize)) {
      logger.warn(`⚠️ [${exchange}] Buy at the ask ${orderId} was cancelled by the exchange before it filled`, { ...details, orderId });
      if (order) {
        untrackPlacedEntry(orderId);
        callbacks.onEntryCancelled?.(orderId, { filledSize: 0 });
      }
      return { success: false, errorMessage: 'Order cancelled by exchange before it filled' };
    }
    return accepted;
  };

  /**
   * Set stale timeout multiplier (for regime-based adjustment)
   * @param {number} multiplier - Multiplier to apply to orderStaleMs (e.g., 0.7 for faster timeout)
   */
  const setStaleTimeoutMultiplier = (multiplier) => {
    staleTimeoutMultiplier = Math.max(0.3, Math.min(2.0, multiplier)); // Clamp between 0.3x and 2x
  };

  /**
   * Get current effective stale timeout
   * @returns {number} Effective timeout in ms
   */
  const getEffectiveStaleMs = () => {
    return Math.round(config.orderStaleMs * staleTimeoutMultiplier);
  };

  /** Finish tracking before awaiting booking so a concurrent poll cannot claim the same fill. */
  const settleFilledOrder = async (orderId, order, status, context) => {
    pendingOrders.delete(orderId);
    partialFillTracker.delete(orderId);
    markSettled(orderId);
    try {
      await callbacks.onFillDetected?.(orderId, { ...status, placedAt: order.placedAt });
    } catch (err) {
      logger.error(`❌ [${exchange}] ${context} fill handling failed for ${orderId}: ${err?.message || err}`, {
        orderId, orderType: order.type, context, error: err?.message || String(err),
      });
    }
  };

  /**
   * Settle a cancelled order detected via polling. If it had any partial
   * fills, route them through onFillDetected so the regime engine ingests
   * them before we drop the order from tracking (Gemini has no order-events
   * WS backstop). Uses partialFillTracker's high-water mark when the
   * cancel-status response doesn't carry cumulative filledSize.
   * @param {string} orderId
   * @param {Object} order Pending order entry (provides type, placedAt)
   * @param {Object} status Adapter getOrder result
   * @param {string} context Log prefix label ('Stale check', 'Refresh', 'Fill check')
   */
  const handleCancelledOrder = async (orderId, order, status, context) => {
    const trackedPartial = partialSizeFor(orderId, order);
    const filledSize = Math.max(Number(status.filledSize) || 0, trackedPartial);
    logger.info(`⏰ [${exchange}] ${context} found cancelled ${order.type} order ${orderId}${filledSize > 0 ? ` (with ${filledSize} partial fill)` : ''}`, {
      orderId,
      orderType: order.type,
      status: status.status || 'CANCELLED',
      reconciliationContext: context,
      filledSize,
    });
    // Drop tracking BEFORE awaiting the fill callback below — not after. A
    // concurrent sweep (another checkPendingOrderFills pass, or a second
    // stale timer) reads `pendingOrders` synchronously; if
    // this order were still in it while we `await` a slow fill/TP-placement
    // callback, that concurrent pass could re-discover the same "cancelled"
    // order and re-run this same booking a second time. Clearing state here
    // matches this function's original (pre-#674) synchronous timing, which
    // never awaited the callback and so always cleared immediately.
    pendingOrders.delete(orderId);
    partialFillTracker.delete(orderId);
    // Pass filledSize along so a consumer (regime-engine.js) can tell a
    // genuinely empty cancel (safe to retire immediately) apart from one that
    // is about to be routed through onFillDetected below — issue #673: the
    // regime engine's own retry for that fill can still fail, and a consumer
    // that purges its saved-order bookkeeping unconditionally here would
    // orphan a real fill before its outcome is even known, with nothing left
    // to rediscover it.
    if (order.type === 'entry' || order.type === 'ladder_entry') callbacks.onEntryCancelled?.(orderId, { filledSize });
    if (filledSize > 0 && callbacks.onFillDetected) {
      markSettled(orderId);
      // Await the fill callback (async in live mode) before returning. Most
      // callers fire-and-forget this (they have no synchronous continuation
      // that depends on ledger state), but cancelAllLadderOrders is awaited
      // directly by resetCycle/rebuildLadder/cancelLadder, which immediately
      // reset cycle state and call fillLedger.startNewCycle() afterward — if
      // the fill's ledger ingestion (which stamps the CURRENT cycleId at
      // ingest time) hasn't completed yet, it would be silently attributed to
      // the new cycle instead of the one it actually belongs to (issue #674
      // review finding). Making this awaitable, while every existing
      // fire-and-forget caller keeps working unchanged, closes that race.
      await callbacks.onFillDetected(orderId, { ...status, filledSize, placedAt: order.placedAt, isPartialFill: true });
    }
  };

  // Fire-and-forget wrapper for call sites that must not await (inside polling
  // loops / .then chains). handleCancelledOrder is async, so any rejection
  // (throwing callback, null status) would otherwise surface as an unhandled
  // rejection and take down the whole exchange engine.
  const settleCancelled = (orderId, order, status, context) =>
    handleCancelledOrder(orderId, order, status, context).catch(err => {
      logger.error(`❌ [${exchange}] ${context} cancelled-order handling failed for ${orderId}: ${err?.message || err}`, {
        orderId,
        orderType: order?.type,
        context,
        error: err?.message || String(err),
      });
    });

  /**
   * Schedule stale order timeout for entry order
   * Uses the per-order adaptive timeout when provided (already ATR-scaled, so
   * the regime multiplier is deliberately NOT applied on top of it), otherwise
   * orderStaleMs * staleTimeoutMultiplier for regime-aware timeout
   * @param {string} orderId - Order ID to check
   * @param {number} [staleMsOverride] - Per-order adaptive timeout in ms
   */
  const scheduleStaleOrderTimeout = (orderId, staleMsOverride = null) => {
    const staleMs = staleMsOverride ?? getEffectiveStaleMs();
    const timer = setTimeout(() => {
      staleTimers.delete(timer);
      if (staleTimerByOrder.get(orderId) === timer) staleTimerByOrder.delete(orderId);
      // Backup fence (#1959): a timer that fires during a hold waits for the
      // release, then re-checks the order, instead of cancelling while the
      // durability save it triggers is deferred.
      Promise.resolve()
        .then(() => withStaleCheckFence(() => runStaleCheck(orderId, staleMs)))
        .catch(err => logger.error(`❌ [${exchange}] Stale order check failed for ${orderId}: ${err?.message || err}`, { orderId, error: err?.message || String(err) }));
    }, staleMs);
    // Pending stale checks must not keep the process alive on their own
    timer.unref?.();
    staleTimers.add(timer);
    staleTimerByOrder.set(orderId, timer);
  };

  /**
   * The stale-timeout check itself: re-read the order and settle it. Returns
   * once every callback it fires has settled, so a fenced caller counts the
   * whole check (cancel, fill routing, cancel bookkeeping) as one writer.
   * @param {string} orderId
   * @param {number} staleMs
   * @returns {Promise<void>}
   */
  const runStaleCheck = async (orderId, staleMs) => {
    const order = pendingOrders.get(orderId);
    if (!order || order.type !== 'entry') return;

    const armedGeneration = timerGeneration;
    await runStaleCheckOnce(orderId, order, staleMs);
    // The one-shot timer is spent. A check that left the bid resting (read or
    // cancel failed, unknown status) would otherwise strand it and block every
    // reactive entry, so re-arm a single fixed-delay retry (#2911). The timer
    // map guard keeps it to one timer per order; fill, cancel and clearTimers
    // clear it through the same paths as the original. A check that was
    // mid-request when clearTimers ran (the fund stopped) must not re-arm.
    if (armedGeneration === timerGeneration
      && pendingOrders.get(orderId) === order && !staleTimerByOrder.has(orderId)) {
      scheduleStaleOrderTimeout(orderId, STALE_RETRY_MS);
    }
  };

  const runStaleCheckOnce = async (orderId, order, staleMs) => {
    await adapter.getOrder(orderId)
      .then(status => {
        if (pendingOrders.get(orderId) !== order) return;
        const normalizedStatus = normalizeOrderStatus(status.status);

        if (isFilledStatus(status)) {
          // Order filled but WebSocket missed it - notify regime engine
          logger.info(`✅ [${exchange}] Stale check detected filled order ${orderId} (WebSocket missed)`, {
            orderId,
            orderType: order.type,
            status: status.status || 'FILLED',
            reconciliationContext: 'Stale check',
          });
          return settleFilledOrder(orderId, order, status, 'Stale check');
        } else if (isCancelledStatus(status)) {
          return settleCancelled(orderId, order, status, 'Stale check');
        } else if (isOpenStatus(status)) {
          // Still resting past its stale window — cancel, including a bid that
          // has partially filled (Coinbase reports that as OPEN with
          // completionPercentage > 0): the timer is one-shot, so leaving it
          // would keep it resting and block every new reactive entry until
          // price returns. The cancel result routes any filled portion
          // through onFillDetected below. Use safeCancelOrder
          // instead of a raw adapter.cancelOrder: the exchange refuses a cancel
          // when the order already filled, and a fill (full or partial) can also
          // land while the cancel is in flight. Either race must be routed
          // through the fill handlers instead of silently dropping the order
          // from tracking (issue #674, mirrors handleCancelledOrder's other
          // callers). Entry orders are always buy-side.
          logger.info(`⏰ [${exchange}] Stale order timeout, cancelling unfilled order ${orderId}`, {
            orderId,
            orderType: order.type,
            status: normalizedStatus,
            staleMs,
          });
          return safeCancelOrder(orderId).then(result => {
            if (pendingOrders.get(orderId) !== order) return;
            const details = {
              filledSize: result.filledSize || 0,
              filledValue: result.filledValue || 0,
              averageFilledPrice: result.averageFilledPrice || 0,
              totalFees: result.totalFees,
            };
            if (result.filled) {
              logger.info(`📋 [${exchange}] Order ${orderId.slice(0, 8)} filled during stale-timeout cancel`, {
                orderId,
                orderType: order.type,
                filledSize: details.filledSize,
              });
              return settleFilledOrder(orderId, order, { status: 'FILLED', side: 'buy', ...details }, 'Stale check');
            }
            if (result.cancelled) {
              return settleCancelled(orderId, order, { status: 'CANCELLED', side: 'buy', ...details }, 'Stale check');
            }
            // Neither filled nor cancelled (ack'd but never settled, or the
            // cancel call itself errored) — keep it tracked so the polling
            // backstop (checkPendingOrderFills) can still catch it.
            logger.warn(`⚠️ [${exchange}] Stale order cancel for ${orderId} left in unknown state — keeping tracked for polling backstop`, { orderId });
          }).catch(err => logger.error(`❌ [${exchange}] Stale order cancel failed for ${orderId}: ${err.message}`, { orderId, error: err.message }));
        }
      })
      .catch(err => {
        logger.error(`❌ [${exchange}] Stale order check failed for ${orderId}: ${err.message}`, { orderId, error: err.message });
      });
  };

  /**
   * Check all pending orders for fills (backup fill detection)
   * Call this periodically to catch fills that WebSocket missed
   * Checks entry, ladder and body_tp orders
   * @returns {Promise<{filled: number, cancelled: number, polled: number, statuses: import('../types').PolledOrderStatuses}>}
   */
  const checkPendingOrderFills = async () => {
    let filled = 0;
    let cancelled = 0;
    let polled = 0; // count of order-status round-trips that actually succeeded

    /** @type {import('../types').PolledOrderStatuses} */
    const statuses = new Map();

    const snapshot = [...pendingOrders];
    if (snapshot.length === 0) {
      return { filled, cancelled, polled, statuses };
    }

    // Fetch one open-orders snapshot first; satisfy untouched resting orders
    // directly and fall back to targeted getOrder calls only for orders that
    // are absent, non-open, or have an actionable/retryable partial fill.
    /** @type {Map<string, import('../types').OpenOrder>|null} */
    let openOrdersById = null;
    if (typeof adapter.getOpenOrders === 'function') {
      try {
        const openOrders = await adapter.getOpenOrders(productId);
        if (Array.isArray(openOrders)) {
          openOrdersById = new Map();
          for (const openOrder of openOrders) {
            if (openOrder?.orderId) openOrdersById.set(openOrder.orderId, openOrder);
          }
        } else {
          logger.warn(`⚠️ [${exchange}] getOpenOrders returned non-array during pending-order fill poll (${productId}) — falling back to per-order checks`);
        }
      } catch (err) {
        logger.warn(`⚠️ [${exchange}] getOpenOrders failed during pending-order fill poll (${productId}): ${err?.message || err} — falling back to per-order checks`, {
          error: err?.message || String(err),
        });
      }
    }

    /**
     * Decide whether an open-orders summary entry is safe to satisfy on the
     * fast path without a targeted getOrder detail lookup. Summaries are not
     * authoritative for settlement or stale/missing fields, so any missing or
     * unverified filledSize, inconsistent status/remaining size, pending
     * retryable partial, regressed amount (e.g. 0 vs known positive), or
     * advancing partial falls back to getOrder.
     * @param {string} orderId
     * @param {PendingOrder} order
     * @param {import('../types').OpenOrder|undefined} openOrder
     */
    const isUntouchedSnapshotOrder = (orderId, order, openOrder) => {
      if (!openOrder || !isOpenStatus(openOrder) || isFilledStatus(openOrder)) return false;
      if (openOrder.filledSizeKnown !== true) return false;
      const observed = typeof openOrder.filledSize === 'number' ? openOrder.filledSize : NaN;
      if (!Number.isFinite(observed) || observed < 0) return false;
      if (normalizeOrderStatus(openOrder.status) === ORDER_STATUS.PARTIALLY_FILLED && observed === 0) {
        return false;
      }
      if (observed === 0
        && Number.isFinite(openOrder.originalSize) && openOrder.originalSize > 0
        && Number.isFinite(openOrder.size) && openOrder.size < openOrder.originalSize) {
        return false;
      }
      if (retryablePartials.has(order)) return false;
      const known = partialSizeFor(orderId, order);
      if (order.type === 'body_tp' && callbacks.isAttachedBodyTp?.(orderId)) {
        return observed === 0 && known === 0;
      }
      return observed === known;
    };

    /** @type {Array<[string, PendingOrder]>} */
    const needsPoll = [];
    for (const [orderId, order] of snapshot) {
      const openOrder = openOrdersById?.get(orderId);
      if (openOrdersById !== null && isUntouchedSnapshotOrder(orderId, order, openOrder)) {
        statuses.set(orderId, openOrder);
        polled++;
      } else {
        // Reserve key slot so statuses preserves deterministic snapshot order.
        statuses.set(orderId, null);
        needsPoll.push([orderId, order]);
      }
    }

    const batchSize = 8;
    for (let start = 0; start < needsPoll.length; start += batchSize) {
      const batch = needsPoll.slice(start, start + batchSize);
      const results = await Promise.all(batch.map(async ([orderId]) => {
        let hasError = false;
        let lookupError;
        const status = await lookupOrderOrNull(orderId, 'pending-order fill poll', err => {
          hasError = true;
          lookupError = err;
        });
        return { status, hasError, lookupError };
      }));

      for (const [index, [orderId, order]] of batch.entries()) {
        const { status, hasError, lookupError } = results[index];
        if (hasError) statuses.set(orderId, { lookupError });
        else statuses.set(orderId, status);
        if (!status) continue;
        polled++; // a non-null status proves the order-status REST path is alive
        if (pendingOrders.get(orderId) !== order) continue;

        if (order.type === 'body_tp' && callbacks.isAttachedBodyTp?.(orderId)) {
          // Detection precedes booking: a cancel racing reconciliation must see
          // the cumulative size even when its terminal status omits it. If the
          // TP detaches while still pending, its unchanged partial is retryable.
          if (isOpenStatus(status) || isCancelledStatus(status)) {
            const known = partialSizeFor(orderId, order);
            const observed = Number(status.filledSize) || 0;
            if (observed > known) {
              recordPartialSize(orderId, order, observed);
              retryablePartials.add(order);
            } else if (known > observed) {
              statuses.set(orderId, { ...status, filledSize: known });
            }
          }
          continue;
        }

        const normalizedStatus = normalizeOrderStatus(status.status);

        if (isFilledStatus(status)) {
          logger.info(`✅ [${exchange}] Fill check detected filled ${order.type} order ${orderId}`, {
            orderId,
            orderType: order.type,
            status: status.status || 'FILLED',
            reconciliationContext: 'Fill check',
          });
          await settleFilledOrder(orderId, order, status, 'Fill check');
          filled++;
        } else if (status.filledSize > 0 && (normalizedStatus === ORDER_STATUS.PARTIALLY_FILLED
          || order.type !== 'body_tp' && isOpenStatus(status))) {
          // Partial fill detected — notify handler with partial flag so body state can be updated
          // Coinbase reports a partly filled resting order as OPEN with filledSize > 0,
          // so entries and ladder rungs treat OPEN like PARTIALLY_FILLED (issue #2908).
          // The partialSizeFor high-water mark below keeps each size from booking twice.
          // Keep order in pendingOrders since it's still open on the exchange
          const lastPartialSize = partialSizeFor(orderId, order);
          if (status.filledSize > lastPartialSize
            || status.filledSize === lastPartialSize && retryablePartials.has(order)) {
            const placedAt = order.placedAt;
            logger.info(`📦 [${exchange}] Fill check detected partial fill on ${order.type} order ${orderId}: ${status.filledSize} filled (was ${lastPartialSize})`, {
              orderId,
              orderType: order.type,
              status: normalizedStatus,
              filledSize: status.filledSize,
              previousFilledSize: lastPartialSize,
              reconciliationContext: 'Fill check',
            });
            recordPartialSize(orderId, order, status.filledSize);
            retryablePartials.delete(order);
            if (callbacks.onFillDetected) {
              // This watermark means detection, not completed booking. Keep the
              // callback asynchronous (cancel sweeps can run while it books),
              // but own its outcome so a failed/incomplete booking is offered
              // again even if the exchange's cumulative size never advances.
              const retryPartial = (err) => {
                // A slower, older callback must not erase a newer detection.
                if (pendingOrders.get(orderId) === order && partialSizeFor(orderId, order) === status.filledSize) retryablePartials.add(order);
                if (err) logger.error(`❌ [${exchange}] Partial fill processing failed for ${orderId}: ${err.message}`, { orderId, error: err.message });
              };
              try {
                Promise.resolve(callbacks.onFillDetected(orderId, { ...status, placedAt, isPartialFill: true }))
                  .then(result => { if (result === false) retryPartial(); }, retryPartial);
              } catch (err) {
                retryPartial(err);
              }
            }
          }
        } else if (isCancelledStatus(status)) {
          // Match isCancelledStatus's full CANCELLED/CANCELED/EXPIRED/FAILED
          // set, not a literal 'CANCELLED' string — Gemini normalizes any
          // off-book, not-explicitly-cancelled order to EXPIRED (see
          // shared-utils.js). A narrower check here left an order the reconcile
          // sweep re-armed via restorePendingOrder() after a failed catch-up
          // (issue #673) permanently unpolled once its status came back
          // EXPIRED/FAILED: tracked (so the sweep no longer saw it as an
          // orphan) but never revisited by this loop either.
          settleCancelled(orderId, order, status, 'Fill check');
          cancelled++;
        }
      }
    }

    return { filled, cancelled, polled, statuses };
  };

  /**
   * Cancel all entry orders (for SAFE mode)
   *
   * All three adapters resolve `{success:false}` (they do NOT reject) when the
   * exchange refuses a cancel — the canonical reason being that the order
   * already filled. A refused cancel therefore must NOT be treated as a
   * successful cancel: before dropping tracking we query the order and route
   * any fill through `onFillDetected` (mirroring safeCancelOrder /
   * handleCancelledOrder), otherwise the polling backstop never sees the fill
   * and on Gemini (no order-events WS) the bought asset stays invisible until
   * the next restart's catch-up (issue #209 A).
   *
   * Continues on individual failures so every order is attempted.
   *
   * Each status is read once, unless `confirmWhile` is given: a cancel the
   * exchange does not report yet is then checked again, for
   * ENTRY_CANCEL_CONFIRM_MS over all orders and only while it returns true.
   * @param {{confirmWhile?: () => boolean}} [options]
   * @returns {Promise<number>} Number of orders actually cancelled
   */
  const cancelAllEntries = async ({ confirmWhile } = {}) => {
    let cancelled = 0;
    let filled = 0;
    let failed = 0;

    const entryOrders = Array.from(pendingOrders.entries())
      .filter(([, order]) => order.type === 'entry');

    const results = await Promise.allSettled(
      entryOrders.map(([orderId]) => adapter.cancelOrder(orderId))
    );
    const confirmBy = Date.now() + ENTRY_CANCEL_CONFIRM_MS;

    for (let index = 0; index < results.length; index++) {
      const result = results[index];
      const [orderId, order] = entryOrders[index];

      if (result.status === 'rejected') {
        logger.warn(`⚠️ [${exchange}] Cancel threw for entry order ${orderId}: ${result.reason?.message || 'unknown'}`, {
          orderId,
          error: result.reason?.message || 'unknown',
        });
      }

      // Both acknowledged and refused cancels can race a fill. Only a
      // terminal status proves that this order can leave tracking.
      let status = await lookupOrderOrNull(orderId, 'SAFE-mode cancel verify');
      while (confirmWhile?.() && Date.now() < confirmBy && pendingOrders.get(orderId) === order
        && !isFilledStatus(status) && !isCancelledStatus(status)) {
        await sleep(ENTRY_CANCEL_POLL_MS);
        status = await lookupOrderOrNull(orderId, 'SAFE-mode cancel verify');
      }
      if (pendingOrders.get(orderId) !== order) continue;

      if (isFilledStatus(status)) {
        logger.info(`📋 [${exchange}] Entry order ${orderId.slice(0, 8)} already filled (discovered during SAFE-mode cancel) — routing fill`, {
          orderId,
          orderType: order.type,
          status: status.status || 'FILLED',
          reconciliationContext: 'SAFE-mode cancel',
        });
        await settleFilledOrder(orderId, order, status, 'SAFE-mode cancel');
        filled++;
        continue;
      }

      const normalizedStatus = (status?.status || '').toUpperCase();
      if (isCancelledStatus(status)) {
        // Cleanly cancelled (possibly with partial fills) — the shared handler
        // routes any partial through onFillDetected before dropping tracking.
        await settleCancelled(orderId, order, status, 'SAFE-mode cancel');
        cancelled++;
        continue;
      }

      // The cancel may still be settling. Keep tracking for the polling backstop.
      failed++;
      logger.warn(`⚠️ [${exchange}] Entry order ${orderId} not cancelled (status=${normalizedStatus || 'unknown'}) — keeping tracked for polling backstop`, {
        orderId,
        status: normalizedStatus || 'unknown',
      });
    }

    logger.info(`🚫 [${exchange}] Cancelled ${cancelled} entry orders${filled > 0 ? ` (${filled} filled during cancel)` : ''}${failed > 0 ? ` (${failed} failed, still tracked)` : ''}`, {
      orderType: 'entry',
      cancelled,
      filled,
      failed,
    });
    return cancelled;
  };

  /**
   * Get all pending orders as array for UI display
   * @returns {Array<{orderId: string, type: string, price: number, size: number, sizeUsdc: number, placedAt: number, status: string}>}
   */
  const getPendingOrdersList = () => {
    return Array.from(pendingOrders.entries()).map(([orderId, order]) => ({
      orderId,
      type: order.type,
      side: (order.type === 'entry' || order.type === 'ladder_entry') ? 'buy' : 'sell',
      price: order.price,
      size: order.size,
      sizeUsdc: order.sizeUsdc,
      placedAt: order.placedAt,
      staleMs: order.staleMs ?? null,
      status: 'open',
      filledSize: partialSizeFor(orderId, order),
    }));
  };

  /**
   * Restore pending order (for recovery from exchange)
   * @param {string} orderId - Order ID
   * @param {PendingOrder} order - Order details
   */
  const restorePendingOrder = (orderId, order) => {
    pendingOrders.set(orderId, order);

    // A restored resting entry needs its own stale timer — the one placeEntryBid
    // armed died with the previous process. Arm only the REMAINDER of its window
    // (placedAt is the exchange creation time when known), and skip when a timer
    // is already live so repeated re-arms (reconcile sweeps) cannot postpone it.
    if (order.type === 'entry' && !staleTimerByOrder.has(orderId)) {
      const windowMs = order.staleMs ?? getEffectiveStaleMs();
      if (Number.isFinite(windowMs)) {
        const elapsedMs = Math.max(0, Date.now() - (order.placedAt || Date.now()));
        scheduleStaleOrderTimeout(orderId, Math.max(RESTORED_STALE_MIN_MS, windowMs - elapsedMs));
      }
    }
    // body_tp orders are restored via restoreBodyTpOrder
  };

  // ============================================================================
  // Body TP Functions (celestial hierarchy)
  // ============================================================================

  /**
   * Place a body TP sell order (celestial hierarchy)
   * @param {number} assetQty - BTC quantity to sell
   * @param {number} tpPrice - Take-profit price
   * @param {string} bodyId - Celestial body ID
   * @param {number} [_avgBuyPrice] - Dry-run executor only; positional parity
   * @param {{onAccepted?: ((placement: {orderId: string, clientOrderId?: string|null, baseSize?: number, limitPrice?: number}) => void|Promise<void>)|null, postOnly?: boolean}} [options] - `onAccepted` durably records the body's ownership of the accepted order before its dispatch intent is released
   * @returns {Promise<{success: boolean, orderId?: string, baseSize?: number, limitPrice?: number, errorMessage?: string}>}
   */
  const placeBodyTpOrder = async (assetQty, tpPrice, bodyId, _avgBuyPrice, { onAccepted = null, postOnly = true } = {}) => {
    const release = await acquireBodyTpMutex(bodyId);
    try {
      const roundedPrice = roundPrice(tpPrice, priceIncrement);
      const roundedQty = roundAsset(assetQty);

      logger.info(`📝 [${exchange}] Placing body TP: ${roundedQty} ${baseCurrency} @ ${fmtPrice(roundedPrice)} (body=${bodyId.slice(-8)})`, {
        bodyId,
        orderType: 'body_tp',
        assetQty: roundedQty,
        baseCurrency,
        price: roundedPrice,
      });

      // Body TPs are post-only: the planner prices them at or above the best
      // ask, so they rest on the book and pay the maker fee. A rejection means
      // the market moved up through the price; the caller re-prices and
      // retries. `postOnly: false` is the operator's "sell now" manual edit.
      // Reconcile an ambiguous 'unknown' outcome by client_order_id (issue #226
      // follow-up) instead of treating a network error as a clean failure.
      const clientOrderId = newClientOrderId();
      const result = await placeWithUnknownReconcile(
        adapter,
        productId,
        () => adapter.placeLimitSell(productId, roundedQty, roundedPrice, { postOnly, clientOrderId }),
        { ...intentFor('body_tp', 'sell', { price: roundedPrice, size: roundedQty, bodyId, clientOrderId }), onAccepted },
      ).catch(/** @returns {import('../storage/place-with-reconcile').PlaceResult} */ err => {
        // Crypto.com throws its post-only rejection instead of returning it
        // (a definitive outcome: the intent is already cleared).
        if (!postOnly || !isPostOnlyRejection(err)) throw err;
        return { success: false, errorMessage: err.message };
      });

      if (result.success) {
        const adapterBaseSize = 'baseSize' in result ? result.baseSize : undefined;
        const hasAdapterBaseSize = Number.isFinite(adapterBaseSize) && adapterBaseSize > 0;
        const reconciledWithoutSize = 'reconciled' in result && result.reconciled === true && !hasAdapterBaseSize;
        const baseSize = hasAdapterBaseSize
          ? roundAsset(adapterBaseSize)
          : (reconciledWithoutSize ? undefined : roundedQty);
        const adapterLimitPrice = 'limitPrice' in result ? result.limitPrice : undefined;
        const hasAdapterLimitPrice = Number.isFinite(adapterLimitPrice) && adapterLimitPrice > 0;
        const reconciledWithoutPrice = 'reconciled' in result && result.reconciled === true && !hasAdapterLimitPrice;
        const limitPrice = hasAdapterLimitPrice
          ? adapterLimitPrice
          : (reconciledWithoutPrice ? undefined : roundedPrice);
        const trackedSize = baseSize ?? roundedQty;
        const trackedPrice = limitPrice ?? roundedPrice;
        logger.info(`✅ [${exchange}] Body TP placed: orderId=${result.orderId} ${trackedSize} ${baseCurrency} @ ${fmtPrice(trackedPrice)} (body=${bodyId.slice(-8)})`, {
          bodyId,
          orderId: result.orderId,
          orderType: 'body_tp',
          assetQty: trackedSize,
          baseCurrency,
          price: trackedPrice,
        });
        orderState.trackBodyTp(bodyId, {
          tpOrderId: result.orderId,
          assetQty: trackedSize,
          tpPrice: trackedPrice,
        });

        pendingOrders.set(result.orderId, {
          type: 'body_tp',
          price: trackedPrice,
          size: trackedSize,
          sizeUsdc: trackedSize * trackedPrice,
          placedAt: Date.now(),
        });

        return {
          success: true,
          orderId: result.orderId,
          ...(baseSize === undefined ? {} : { baseSize }),
          ...(limitPrice === undefined ? {} : { limitPrice }),
        };
      }

      return {
        success: false,
        errorMessage: result.errorMessage || 'Body TP order failed',
        ...(postOnly && isPostOnlyRejection(result.errorMessage) ? { postOnlyRejected: true } : {}),
      };
    } finally {
      release();
    }
  };

  /**
   * Cancel a specific body TP order.
   *
   * `cancelled` confirms cancellation; `filled` denotes the fully-filled outcome,
   * not whether any asset sold. `filledSize` is known cumulative execution,
   * including a prior polling high-water mark when terminal size is omitted.
   * Value, average price, and fees accompany cancelled execution for immediate
   * booking; optional fields remain absent on other outcomes.
   *
   * Postconditions: cancellation
   * removes pendingOrders, tpOrderToKey, and bodyTpOrders tracking, so callers
   * must handle any executed tranche immediately instead of waiting for polling.
   * A fully-filled outcome removes the body mappings but retains pendingOrders
   * for polling to process the fill. An unresolved outcome retains all tracking.
   * @param {string} bodyId - Celestial body ID
   * @param {string} [fallbackOrderId] - Order ID to cancel if body isn't in executor tracking
   * @returns {Promise<{cancelled: boolean, filled: boolean, filledSize: number, filledValue?: number, averageFilledPrice?: number, totalFees?: number}>}
   */
  const cancelBodyTpOrder = async (bodyId, fallbackOrderId) => {
    const release = await acquireBodyTpMutex(bodyId);
    try {
      const body = bodyTpOrders.get(bodyId);
      const orderToCancel = body?.tpOrderId || fallbackOrderId;

      if (!orderToCancel) {
        // No tracking AND no fallback — nothing to cancel
        return { cancelled: true, filled: false, filledSize: 0 };
      }

      if (!body && fallbackOrderId) {
        logger.warn(`⚠️ [${exchange}] Body ${bodyId.slice(-8)} not in executor tracking, using fallback orderId ${fallbackOrderId.slice(0, 8)} for cancel`, {
          bodyId,
          orderId: fallbackOrderId,
        });
      }

      const result = await safeCancelOrder(orderToCancel);
      if (result.cancelled) {
        pendingOrders.delete(orderToCancel);
        orderState.deleteBodyTp(bodyId, orderToCancel);
        // filledSize > 0 here means the TP partially filled during the cancel —
        // surfaced (issue #227) so the merge path can react to the sold tranche.
        // filledValue/averageFilledPrice/totalFees ride along too (issue #227
        // follow-up) so a caller that needs to book this fill immediately
        // (rather than hoping a future WS/poll event finds it, when tracking
        // for this order has just been fully removed above) has everything
        // needed without a redundant re-fetch.
        return {
          cancelled: true,
          filled: false,
          filledSize: result.filledSize || 0,
          filledValue: result.filledValue || 0,
          averageFilledPrice: result.averageFilledPrice || 0,
          totalFees: result.totalFees,
        };
      }
      if (result.filled) {
        orderState.deleteBodyTp(bodyId, orderToCancel);
        // Leave in pendingOrders for polling to process the fill
        return { cancelled: false, filled: true, filledSize: result.filledSize || 0 };
      }
      return { cancelled: false, filled: false, filledSize: 0 };
    } finally {
      release();
    }
  };

  /**
   * Restore body TP order tracking (for recovery)
   * @param {string} bodyId - Body ID
   * @param {string} tpOrderId - Exchange sell order ID
   * @param {number} assetQty - BTC quantity
   * @param {number} tpPrice - TP price
   * @param {number} [placedAt] - Original placement timestamp (ms), defaults to now
   */
  const restoreBodyTpOrder = (bodyId, tpOrderId, assetQty, tpPrice, placedAt) => {
    orderState.trackBodyTp(bodyId, { tpOrderId, assetQty, tpPrice });

    pendingOrders.set(tpOrderId, {
      type: 'body_tp',
      price: tpPrice,
      size: assetQty,
      sizeUsdc: assetQty * tpPrice,
      placedAt: placedAt || Date.now(),
    });
  };

  /**
   * Map a durable placement intent's action onto the pendingOrders `type` the
   * rest of the executor (fill routing, stale refresh, cancel-all) keys off.
   */
  const INTENT_ORDER_TYPES = Object.freeze({
    entry_bid: 'entry',
    entry_replacement: 'entry',
    ladder_entry: 'ladder_entry',
    body_tp: 'body_tp',
  });

  const adoptedEntryStaleMs = (intent) => {
    if (Number.isFinite(intent?.staleMs) && intent.staleMs > 0) return intent.staleMs;
    const longest = Math.max(config.orderStaleMs || 0, config.maxIntervalMs || 0);
    return longest > 0 ? longest : undefined;
  };

  /**
   * Adopt an exchange order that an operator matched back to an unresolved
   * placement intent, putting it under normal tracking and fill processing as
   * if the original placement had acknowledged.
   *
   * Adoption is idempotent: an order id already tracked is reported as such and
   * never registered twice (the intent row is what makes it exactly-once, but a
   * duplicate here would double-count a fill, so it is refused outright).
   * @param {{orderId: string, price?: number, size?: number, originalSize?: number}} order - Order found on the exchange
   * @param {{action?: string, price?: number, size?: number, baseSize?: number, sizeUsdc?: number, staleMs?: number, bodyId?: string, ladderIndex?: number, createdAt?: number}} intent - The intent it satisfies
   * @returns {{tracked: boolean, message: string}} What was done
   */
  const adoptPlacement = (order, intent) => {
    const orderId = order?.orderId;
    if (!orderId) return { tracked: false, message: 'Exchange order carried no order id — nothing to adopt' };
    if (pendingOrders.has(orderId)) {
      return { tracked: false, message: `Order ${orderId} is already tracked — intent cleared, nothing further to adopt` };
    }

    const type = INTENT_ORDER_TYPES[intent?.action];
    if (!type) {
      return { tracked: false, message: `Intent action '${intent?.action ?? 'unknown'}' has no tracked order type — intent cleared; verify the order on the exchange` };
    }

    const price = intent?.price ?? order?.price ?? 0;
    const size = (Number.isFinite(order?.originalSize) && order.originalSize > 0 ? order.originalSize : null)
      ?? (Number.isFinite(intent?.baseSize) && intent.baseSize > 0 ? intent.baseSize : null)
      ?? intent?.size
      ?? order?.size
      ?? 0;
    const placedAt = intent?.createdAt ?? Date.now();

    if (type === 'body_tp') {
      if (!intent?.bodyId) {
        return { tracked: false, message: `Body TP intent carried no bodyId — intent cleared; cancel ${orderId} on the exchange if it is a duplicate` };
      }
      restoreBodyTpOrder(intent.bodyId, orderId, size, price, placedAt);
      return { tracked: true, message: `Adopted body TP ${orderId} for body ${intent.bodyId}` };
    }

    // An adopted entry keeps the adaptive stale window it was placed with (carried
    // on the intent); an intent without one falls back to the longest window the
    // adaptive timeout can produce, never the floor, so a deep bid is not
    // cancelled seconds after adoption.
    const staleMs = type === 'entry' ? adoptedEntryStaleMs(intent) : undefined;

    restorePendingOrder(orderId, {
      type,
      price,
      size,
      sizeUsdc: intent?.sizeUsdc ?? size * price,
      placedAt,
      ...(staleMs === undefined ? {} : { staleMs }),
      ...(intent?.ladderIndex === undefined ? {} : { ladderIndex: intent.ladderIndex }),
    });
    return { tracked: true, message: `Adopted ${type} order ${orderId} into tracking` };
  };

  // ============================================================================
  // Ladder Mode Functions
  // ============================================================================

  const DEFAULT_LADDER_PLACE_CONCURRENCY = 8;

  /**
   * Clear a batch of deferred placement intents after their outcome is durable
   * (or definitively cancelled). Mirrors safeClearIntent: a local housekeeping
   * write failure is deferred for retry rather than costing the caller its
   * already-committed placement.
   * @param {Array<string|null|undefined>} intentIds
   * @param {string} context
   */
  const safeClearDeferredIntents = async (intentIds, context) => {
    const ids = intentIds.filter(/** @returns {id is string} */ (id) => Boolean(id));
    if (ids.length === 0) return;
    try {
      await resolvePlacementIntentsAsync(exchange, pair, ids);
    } catch (clearErr) {
      for (const intentId of ids) deferPlacementIntentRemoval(exchange, pair, intentId);
      logger.error(`⚠️ Placement outcome resolved (${context}) but clearing ${ids.length} placement intent(s) failed (${clearErr.message}) — removal will be retried automatically`, {
        context,
        count: ids.length,
        error: clearErr.message,
      });
    }
  };

  /**
   * Place multiple ladder entry orders using a bounded worker pool, single
   * open-orders snapshot verification, and deferred placement-intent clearing.
   * @param {Array<{index: number, price: number, sizeUsdc: number, assetQty: number}>} levels - Ladder levels
   * @param {import('../types').LadderBuyOptions} [options]
   * @returns {Promise<{orders: Array<{orderId: string, ladderIndex: number, price: number, sizeUsdc: number, assetQty: number}>, failedCount: number, notAdmitted?: boolean, pending?: boolean, errorMessage?: string}>}
   */
  const placeLadderOrders = async (levels, options = {}) => {
    if (!levels.length) return { orders: [], failedCount: 0 };

    const rawConcurrency = options.concurrency;
    const concurrency = Number.isFinite(rawConcurrency) && rawConcurrency >= 1
      ? Math.floor(rawConcurrency)
      : DEFAULT_LADDER_PLACE_CONCURRENCY;

    /**
     * @typedef {{
     *   level: {index: number, price: number, sizeUsdc: number, assetQty: number},
     *   orderId: string,
     *   clientOrderId: string,
     *   filledSize: number,
     *   baseSize: number,
     *   deferredIntentId: string|null,
     * }} AcceptedLadderSlot
     */

    /** @type {Array<AcceptedLadderSlot|null>} */
    const acceptedSlots = new Array(levels.length).fill(null);
    let failedCount = 0;
    let nextIndex = 0;
    let halted = false;
    let notAdmitted = false;
    /** @type {string|null} */
    let pendingError = null;

    const runPlaceWorker = async () => {
      while (!halted && nextIndex < levels.length) {
        if (options.isAdmitted && !options.isAdmitted()) {
          const level = levels[nextIndex];
          notAdmitted = true;
          halted = true;
          logger.info(`🚦 [${exchange}] Ladder halted before level ${level.index} — ${ENTRY_NOT_ADMITTED}`, {
            ladderIndex: level.index,
            placed: acceptedSlots.filter(Boolean).length,
          });
          return;
        }

        const slotIndex = nextIndex++;
        const level = levels[slotIndex];

        // Reconcile an ambiguous 'unknown' outcome by client_order_id (issue
        // #226 follow-up) instead of treating a network error as a clean
        // failure — a real ladder entry may have reached the exchange despite it.
        const clientOrderId = newClientOrderId();
        let abortedByAdmission = false;
        const result = await placeWithUnknownReconcile(
          adapter,
          productId,
          () => adapter.placeLimitBuy(productId, level.assetQty, level.price, { postOnly: true, clientOrderId }),
          {
            ...intentFor('ladder_entry', 'buy', { price: level.price, size: level.assetQty, sizeUsdc: level.sizeUsdc, ladderIndex: level.index, clientOrderId }),
            deferIntentClear: true,
            canDispatch: () => {
              if (halted) return false;
              if (options.isAdmitted && !options.isAdmitted()) {
                abortedByAdmission = true;
                notAdmitted = true;
                halted = true;
                return false;
              }
              return true;
            },
            onPending: (reason) => {
              halted = true;
              if (pendingError === null) pendingError = reason || 'placement unresolved';
            },
            onAccepted: async ({ orderId }) => {
              const { price, sizeUsdc, assetQty, index: ladderIndex } = level;
              const placedAt = Date.now();
              pendingOrders.set(orderId, { type: 'ladder_entry', price, size: assetQty, sizeUsdc, ladderIndex, placedAt });
              try {
                await options.onAccepted?.({ orderId, price, sizeUsdc, assetQty, ladderIndex, placedAt });
              } catch (err) {
                pendingOrders.delete(orderId);
                throw err;
              }
            },
          },
        ).catch(/** @returns {LadderPlacementThrow} */ err => {
          // A thrown reconcile is NOT a clean failure — folding it into
          // {success:false} here is what let the next rung (and the next tick)
          // place against an order that may already be live (#472). The durable
          // intent is already on disk; mark the result pending and stop the pool.
          const unresolved = err?.status === 'unknown' || err?.unknownOutcome === true || err?.placementPending === true;
          logger[unresolved ? 'error' : 'warn'](`${unresolved ? '⏸️' : '⚠️'} [${exchange}] ${unresolved ? 'Unresolved' : 'Error'} placing ladder order at $${level.price}: ${err.message}`, {
            price: level.price,
            pending: unresolved,
            error: err.message,
          });
          return { success: false, pending: unresolved, errorMessage: err.message };
        });

        // A worker waiting on the durable intent lock/write may observe that
        // admission closed or a sibling worker halted the pool before its POST
        // was submitted. Its unsubmitted intent was already retired; do not
        // count the refused rung as a placement failure.
        if (result.abortedBeforeDispatch) {
          logger.info(`🚦 [${exchange}] Ladder halted before level ${level.index} — ${abortedByAdmission || notAdmitted ? ENTRY_NOT_ADMITTED : 'placement unresolved'}`, {
            ladderIndex: level.index,
            placed: acceptedSlots.filter(Boolean).length,
          });
          return;
        }

        // Stop dispatching new rungs immediately on an unresolved placement:
        // every later rung would be refused by place-with-reconcile anyway, and
        // continuing would report them as ordinary failures the engine may retry.
        if (result.pending) {
          halted = true;
          if (pendingError === null) pendingError = result.errorMessage || 'placement unresolved';
          logger.error(`⏸️ [${exchange}] Ladder halted at level ${level.index} — placement unresolved, operator reconcile required: ${result.errorMessage}`, {
            ladderIndex: level.index,
            pending: true,
            placed: acceptedSlots.filter(Boolean).length,
            error: result.errorMessage,
          });
          return;
        }

        if (result.success) {
          acceptedSlots[slotIndex] = {
            level,
            orderId: result.orderId,
            clientOrderId: result.clientOrderId || clientOrderId,
            filledSize: Number(result.filledSize) || 0,
            baseSize: Number.isFinite(result.baseSize) && result.baseSize > 0 ? result.baseSize : level.assetQty,
            deferredIntentId: result.deferredIntentId ?? null,
          };
        } else {
          logger.warn(`⚠️ [${exchange}] Failed to place ladder order at $${level.price}: ${result.errorMessage}`, { price: level.price, error: result.errorMessage });
          failedCount++;
        }
      }
    };

    const workerCount = Math.min(concurrency, levels.length);
    const workers = [];
    for (let i = 0; i < workerCount; i++) workers.push(runPlaceWorker());
    await Promise.all(workers);

    /** @type {AcceptedLadderSlot[]} */
    const orderedAccepted = [];
    for (let i = 0; i < acceptedSlots.length; i++) {
      const slot = acceptedSlots[i];
      if (slot) orderedAccepted.push(slot);
    }

    // Verify accepted orders with one getOpenOrders snapshot; fall back to
    // targeted lookupOrderOrNull only for orders absent from the snapshot (or
    // all accepted orders if getOpenOrders fails or is unavailable).
    /** @type {Set<string>|null} */
    let openOrderIds = null;
    if (orderedAccepted.length > 0 && typeof adapter.getOpenOrders === 'function') {
      try {
        const openOrders = await adapter.getOpenOrders(productId);
        if (Array.isArray(openOrders)) {
          openOrderIds = new Set(openOrders.map(o => o?.orderId).filter(Boolean));
        }
      } catch (err) {
        logger.warn(`⚠️ [${exchange}] getOpenOrders failed during ladder order verify (${productId}): ${err?.message || err} — falling back to per-order checks`, {
          error: err?.message || String(err),
        });
      }
    }

    /** @type {AcceptedLadderSlot[]} */
    const needsFallback = openOrderIds
      ? orderedAccepted.filter(slot => !openOrderIds.has(slot.orderId))
      : orderedAccepted;
    /** @type {Map<string, any>} */
    const fallbackStatuses = new Map();
    if (needsFallback.length > 0) {
      let verifyIndex = 0;
      const runVerifyWorker = async () => {
        while (verifyIndex < needsFallback.length) {
          const slot = needsFallback[verifyIndex++];
          fallbackStatuses.set(slot.orderId, await lookupOrderOrNull(slot.orderId, 'ladder order verify'));
        }
      };
      const verifyWorkers = [];
      const verifyWorkerCount = Math.min(concurrency, needsFallback.length);
      for (let i = 0; i < verifyWorkerCount; i++) verifyWorkers.push(runVerifyWorker());
      await Promise.all(verifyWorkers);
    }

    /** @type {AcceptedLadderSlot[]} */
    const survivingSlots = [];
    /** @type {Array<string|null>} */
    const emptyCancelIntentIds = [];
    for (const slot of orderedAccepted) {
      if (openOrderIds && openOrderIds.has(slot.orderId)) {
        survivingSlots.push(slot);
        continue;
      }
      const orderStatus = fallbackStatuses.get(slot.orderId) ?? null;

      // Only treat as immediately cancelled when we positively know it's cancelled.
      // If we failed to fetch status (null), track the order and let later refresh reconcile.
      if (isEmptyPlacementCancel(slot.orderId, orderStatus, slot.filledSize)) {
        logger.warn(`⚠️ [${exchange}] Ladder order at $${slot.level.price} was immediately cancelled`, { orderId: slot.orderId, price: slot.level.price });
        pendingOrders.delete(slot.orderId);
        await options.onEmptyCancel?.(slot.orderId);
        failedCount++;
        emptyCancelIntentIds.push(slot.deferredIntentId);
        continue;
      }

      if (!orderStatus) {
        logger.warn(`⚠️ [${exchange}] Could not verify ladder order at $${slot.level.price}, tracking it for reconciliation`, { orderId: slot.orderId, price: slot.level.price });
      }
      survivingSlots.push(slot);
    }

    await safeClearDeferredIntents(emptyCancelIntentIds, 'empty post-only ladder cancel');

    if (survivingSlots.length > 0 && typeof options.onBatchCommit === 'function') {
      try {
        await options.onBatchCommit();
      } catch (commitErr) {
        const reason = `exchange accepted ${survivingSlots.length} ladder order(s) but batch state commit failed (${commitErr.message})`;
        for (const slot of survivingSlots) {
          pendingOrders.delete(slot.orderId);
          if (slot.deferredIntentId) retainPlacementIntentInProcess(slot.deferredIntentId);
        }
        const unresolvedEntries = survivingSlots
          .filter(slot => Boolean(slot.deferredIntentId))
          .map(slot => ({
            intentId: /** @type {string} */ (slot.deferredIntentId),
            clientOrderId: slot.clientOrderId,
            orderId: slot.orderId,
            baseSize: slot.baseSize,
            reason,
          }));
        if (unresolvedEntries.length > 0) {
          try {
            await markPlacementIntentsUnresolvedAsync(exchange, pair, unresolvedEntries);
          } catch (markErr) {
            logger.error(`⚠️ Could not mark ${unresolvedEntries.length} ladder placement intent(s) unresolved (${markErr.message}) — they stay blocking in this process and block any restarted process`, {
              count: unresolvedEntries.length,
              error: markErr.message,
            });
          }
        }
        logger.error(`❌ Ladder batch commit failed (${commitErr.message}) — holding ${survivingSlots.length} placement intent(s) unresolved; no replacement will be submitted until an operator reconciles`, {
          count: survivingSlots.length,
          pending: true,
          error: commitErr.message,
        });
        return { orders: [], failedCount: levels.length, pending: true, errorMessage: reason };
      }
    }

    await safeClearDeferredIntents(survivingSlots.map(slot => slot.deferredIntentId), 'ladder batch accepted');

    const results = survivingSlots.map(slot => ({
      orderId: slot.orderId,
      ladderIndex: slot.level.index,
      price: slot.level.price,
      sizeUsdc: slot.level.sizeUsdc,
      assetQty: slot.level.assetQty,
    }));

    if (pendingError !== null) {
      return { orders: results, failedCount: levels.length - results.length, pending: true, errorMessage: pendingError };
    }
    if (notAdmitted) {
      return { orders: results, failedCount, notAdmitted: true };
    }
    return { orders: results, failedCount };
  };

  /**
   * Cancel all unfilled ladder orders
   *
   * A cancel that the exchange honors (`result.cancelled`) can still carry a
   * partial fill that landed in the race window before the cancel took
   * (`result.filledSize > 0`) — a bare `pendingOrders.delete` would drop that
   * bought asset with no body and no TP (issue #674). Route it through the
   * same `handleCancelledOrder` path the other cancel call sites use, which
   * books the fill via `onFillDetected` before dropping tracking. Ladder
   * entries are always buy-side.
   *
   * `partialFillOrderIds` / `partialFillsCost` report what those mid-cancel
   * bookings bought (issue #711): the quote spent (filledValue + fees, the
   * same cost the body's costBasis carries) lets rebuildLadder keep its
   * exchange-balance clamp honest without re-fetching, and the order IDs let
   * callers reason about which buys landed inside their own sweep.
   * `unbookedFills` lists the rungs that filled COMPLETELY before their
   * cancel took: those stay tracked for polling to book later, so no body
   * carries their cost yet — the caller must reserve it itself. Each entry
   * carries the cumulative `filledSize` and a per-unit `unitCost` bound, so
   * the caller can reserve exactly what its persisted fill ledger does not
   * hold yet (this executor's tracker is empty after a restart).
   * `partialFillsCost` and each entry's `cost` cover only what was not
   * already recorded in the fill ledger. The polling tracker's high-water
   * mark means only that a callback was started; it must not make an in-flight
   * booking disappear from the caller's budget. `partialFillReservations`
   * carries the partial rungs' cumulative sizes so the caller can re-check the
   * ledger after the sweep and reserve any tranche still waiting to be booked.
   * @returns {Promise<{cancelled: number, remainingTracked: number, partialFills: number, partialFillOrderIds: string[], partialFillsCost: number, partialFillReservations: Array<{orderId: string, filledSize: number, unitCost: number}>, unbookedFills: Array<{orderId: string, filledSize: number, unitCost: number, cost: number}>}>} Cancel results
   */
  const cancelAllLadderOrders = async () => {
    let cancelled = 0;
    let partialFills = 0;
    const partialFillOrderIds = [];
    let partialFillsCost = 0;
    const partialFillReservations = [];
    const unbookedFills = [];

    // The poller's tracker is advanced before its fire-and-forget booking
    // callback resolves. Use persisted fill rows as the booked watermark when
    // the engine provides it; retain the tracker fallback for standalone
    // executor users that do not own a ledger.
    const alreadyRecordedSize = (orderId, filledSize) => {
      let recordedSize = partialFillTracker.get(orderId) || 0;
      if (typeof callbacks.getRecordedSizeForOrder === 'function') {
        try {
          const value = Number(callbacks.getRecordedSizeForOrder(orderId));
          recordedSize = Number.isFinite(value) && value > 0 ? value : 0;
        } catch {
          // An unavailable ledger read must fail closed for budget accounting:
          // treat the fill as unrecorded and reserve it.
          recordedSize = 0;
        }
      }
      return Math.min(Math.max(0, recordedSize), filledSize);
    };

    // Cost of the not-yet-booked part of a rung's cancel-time fill. The tracker
    // is only a poll high-water mark, not proof the fill callback completed, so
    // the ledger-backed watermark is used when available.
    const unbookedCost = (orderId, order, result) =>
      newFillCost(order, result, alreadyRecordedSize(orderId, Number(result.filledSize) || 0));

    const ladderOrders = Array.from(pendingOrders.entries())
      .filter(([, order]) => order.type === 'ladder_entry');

    if (ladderOrders.length === 0) {
      return { cancelled, remainingTracked: 0, partialFills, partialFillOrderIds, partialFillsCost, partialFillReservations, unbookedFills };
    }

    const concurrency = 8;
    /** @type {Array<Awaited<ReturnType<typeof safeCancelOrder>>|null>} */
    const cancelResults = new Array(ladderOrders.length).fill(null);
    /** @type {Array<'unstarted'|'settled'|'ack'|'failed'|'auth_denied'>} */
    const phaseAState = new Array(ladderOrders.length).fill('unstarted');
    /** @type {unknown} */
    let authError = null;

    // Phase A: Submit cancels — batch via adapter.cancelOrders when available
    // (for multi-rung ladders), otherwise fan out adapter.cancelOrder across
    // up to 8 workers while preserving immediate auth-denial short-circuiting.
    if (typeof adapter.cancelOrders === 'function' && ladderOrders.length > 1) {
      const orderIds = ladderOrders.map(([orderId]) => orderId);
      try {
        const batchResults = await adapter.cancelOrders(orderIds);
        if (Array.isArray(batchResults)) {
          /** @type {Map<string, import('../types').BatchCancelItemResult>} */
          const byId = new Map();
          for (const item of batchResults) {
            if (item?.orderId != null) byId.set(String(item.orderId), item);
          }
          for (let i = 0; i < ladderOrders.length; i++) {
            const [orderId, order] = ladderOrders[i];
            const item = byId.get(String(orderId));
            const terminalOrder = extractTerminalCancelOrder(item);
            if (terminalOrder) {
              cancelResults[i] = settleTerminalCancelOrder(orderId, order, terminalOrder);
              phaseAState[i] = 'settled';
            } else if (item?.success === true) {
              phaseAState[i] = 'ack';
            } else {
              phaseAState[i] = 'failed';
            }
          }
        } else {
          logger.warn(`⚠️ [${exchange}] cancelOrders returned non-array for ${orderIds.length} ladder order(s) — checking order statuses`);
          for (let i = 0; i < ladderOrders.length; i++) phaseAState[i] = 'failed';
        }
      } catch (err) {
        if (isAuthDeniedError(err)) {
          authError = err;
          for (let i = 0; i < ladderOrders.length; i++) phaseAState[i] = 'auth_denied';
        } else {
          logger.warn(`⚠️ [${exchange}] Batch cancel request threw for ${orderIds.length} ladder order(s): ${err?.message || err} — checking order statuses`, {
            count: orderIds.length,
            error: err?.message || String(err),
          });
          for (let i = 0; i < ladderOrders.length; i++) phaseAState[i] = 'failed';
        }
      }
    } else {
      let nextIndex = 0;
      const runCancelWorker = async () => {
        while (!authError && nextIndex < ladderOrders.length) {
          const index = nextIndex++;
          const [orderId, order] = ladderOrders[index];
          try {
            const res = await adapter.cancelOrder(orderId);
            const terminalOrder = extractTerminalCancelOrder(res);
            if (terminalOrder) {
              cancelResults[index] = settleTerminalCancelOrder(orderId, order, terminalOrder);
              phaseAState[index] = 'settled';
            } else if (res?.success) {
              phaseAState[index] = 'ack';
            } else {
              phaseAState[index] = 'failed';
            }
          } catch (err) {
            if (isAuthDeniedError(err)) {
              if (!authError) authError = err;
              phaseAState[index] = 'auth_denied';
              return;
            }
            logger.warn(`⚠️ [${exchange}] Cancel request threw for ${orderId.slice(0, 8)}: ${err?.message || err} — checking order status`, {
              orderId,
              error: err?.message || String(err),
            });
            phaseAState[index] = 'failed';
          }
        }
      };

      const workerCount = Math.min(concurrency, ladderOrders.length);
      const workers = [runCancelWorker()];
      if (workerCount > 1) {
        // Yield once past microtasks before launching remaining workers so an
        // immediate auth-denial rejection on the first rung short-circuits
        // before dispatching additional rungs, while async I/O still overlaps
        // across the full pool.
        await timersPromises.setImmediate();
        for (let i = 1; i < workerCount && !authError && nextIndex < ladderOrders.length; i++) {
          workers.push(runCancelWorker());
        }
      }
      await Promise.all(workers);
    }

    // Phase B: Verify remaining acknowledged rungs with authoritative terminal
    // order details after a single verifyDelayMs wait. When adapter.getOrders
    // is available (e.g. Coinbase historical/batch), fetch all acknowledged
    // rungs in one batch and settle only those carrying explicit terminal
    // details (CANCELLED or FILLED). Never infer execution-free cancellation
    // from absence in an open-order snapshot: any rung without authoritative
    // terminal details falls back to per-order getOrder polling without
    // re-issuing acknowledged cancels.
    /** @type {number[]} */
    const ackIndices = [];
    /** @type {number[]} */
    const failedIndices = [];
    for (let i = 0; i < ladderOrders.length; i++) {
      if (phaseAState[i] === 'ack') ackIndices.push(i);
      else if (phaseAState[i] === 'failed') failedIndices.push(i);
    }

    /** @type {number[]} */
    const needsAckPollIndices = [];
    let batchVerifyAuthDenied = false;

    if (ackIndices.length > 0) {
      await sleep(CANCEL_VERIFY_DELAY_MS);
      /** @type {Map<string, import('../types').OrderDetails>|null} */
      let batchOrdersById = null;
      if (typeof adapter.getOrders === 'function') {
        const ackOrderIds = ackIndices.map((index) => ladderOrders[index][0]);
        try {
          const batchOrders = await adapter.getOrders(ackOrderIds);
          if (Array.isArray(batchOrders) && !isIncomplete(batchOrders)) {
            batchOrdersById = new Map();
            for (const item of batchOrders) {
              if (item?.orderId != null) batchOrdersById.set(String(item.orderId), item);
            }
          } else if (Array.isArray(batchOrders) && isIncomplete(batchOrders)) {
            logger.warn(`⚠️ [${exchange}] getOrders returned incomplete batch during ladder cancel verify (${productId}) — falling back to per-order checks`);
          } else {
            logger.warn(`⚠️ [${exchange}] getOrders returned non-array during ladder cancel verify (${productId}) — falling back to per-order checks`);
          }
        } catch (err) {
          if (isAuthDeniedError(err)) {
            if (!authError) authError = err;
            batchVerifyAuthDenied = true;
          } else {
            logger.warn(`⚠️ [${exchange}] getOrders failed during ladder cancel verify (${productId}): ${err?.message || err} — falling back to per-order checks`, {
              error: err?.message || String(err),
            });
          }
        }
      }

      if (!batchVerifyAuthDenied) {
        for (const index of ackIndices) {
          const [orderId, order] = ladderOrders[index];
          const terminalOrder = batchOrdersById ? extractTerminalOrder(batchOrdersById.get(String(orderId))) : null;
          if (terminalOrder) {
            cancelResults[index] = settleTerminalCancelOrder(orderId, order, terminalOrder, 'batch cancel verify');
          } else {
            needsAckPollIndices.push(index);
          }
        }
      }
    }

    /**
     * Poll an already-acknowledged cancel without re-issuing cancelOrder.
     * The initial verifyDelayMs sleep already elapsed before the snapshot.
     * @param {string} orderId
     * @param {any} orderAtCancel
     */
    const pollAckedOrder = async (orderId, orderAtCancel) => {
      for (let poll = 0; poll < CANCEL_MAX_POLL_ATTEMPTS; poll++) {
        if (poll > 0) await sleep(CANCEL_POLL_DELAY_MS);
        /** @type {unknown} */
        let pollErr = null;
        const verified = await lookupOrderOrNull(orderId, 'cancel verify poll', (err) => { pollErr = err; });
        if (pollErr && isAuthDeniedError(pollErr)) throw pollErr;

        if (isFilledStatus(verified)) {
          logger.info(`📋 [${exchange}] Order ${orderId.slice(0, 8)} filled between cancel and verify`, {
            orderId,
            status: verified?.status || 'unknown',
          });
          return { cancelled: false, filled: true, ...buildCancelFillDetails(verified, resolveCancelFilledSize(orderId, orderAtCancel, verified)) };
        }
        if (isCancelledStatus(verified)) {
          const filledSize = resolveCancelFilledSize(orderId, orderAtCancel, verified);
          if (filledSize > 0) {
            logger.info(`📋 [${exchange}] Order ${orderId.slice(0, 8)} cancelled with ${filledSize} partial fill`, {
              orderId,
              filledSize,
            });
          }
          return { cancelled: true, filled: false, ...buildCancelFillDetails(verified, filledSize) };
        }
      }

      logger.error(`🚨 [${exchange}] Cancel ack'd but order ${orderId.slice(0, 8)} never reported CANCELLED after ${CANCEL_MAX_POLL_ATTEMPTS} polls`, {
        orderId,
        pollAttempts: CANCEL_MAX_POLL_ATTEMPTS,
      });
      return { cancelled: false, filled: false, filledSize: 0 };
    };

    /**
     * Verify a rung whose initial cancel failed or threw, retrying via
     * safeCancelOrder only if the order is not already terminal.
     * @param {string} orderId
     * @param {any} orderAtCancel
     */
    const verifyOrRetryRejectedCancel = async (orderId, orderAtCancel) => {
      /** @type {unknown} */
      let pollErr = null;
      const status = await lookupOrderOrNull(orderId, 'cancel-rejected check', (err) => { pollErr = err; });
      if (pollErr && isAuthDeniedError(pollErr)) throw pollErr;

      if (isFilledStatus(status)) {
        logger.info(`📋 [${exchange}] Order ${orderId.slice(0, 8)} already filled (discovered during cancel)`, {
          orderId,
          status: status?.status || 'unknown',
        });
        return { cancelled: false, filled: true, ...buildCancelFillDetails(status, resolveCancelFilledSize(orderId, orderAtCancel, status)) };
      }
      if (isCancelledStatus(status)) {
        return { cancelled: true, filled: false, ...buildCancelFillDetails(status, resolveCancelFilledSize(orderId, orderAtCancel, status)) };
      }
      logger.warn(`⚠️ [${exchange}] Cancel rejected for ${orderId.slice(0, 8)} (status=${status?.status || 'unknown'}) — retrying (1/${CANCEL_MAX_ACK_RETRIES})`, {
        orderId,
        status: status?.status || 'unknown',
        attempt: 1,
        maxAttempts: CANCEL_MAX_ACK_RETRIES,
      });
      await sleep(CANCEL_POLL_DELAY_MS);
      return safeCancelOrderInternal(orderId, CANCEL_MAX_ACK_RETRIES - 1);
    };

    /** @type {Array<{index: number, mode: 'ack'|'failed'}>} */
    const targetedTasks = [
      ...needsAckPollIndices.map((index) => ({ index, mode: /** @type {const} */ ('ack') })),
      ...failedIndices.map((index) => ({ index, mode: /** @type {const} */ ('failed') })),
    ];

    if (targetedTasks.length > 0 && !batchVerifyAuthDenied) {
      let targetedNext = 0;
      let phaseBAuthDenied = false;
      const runVerifyWorker = async () => {
        while (!phaseBAuthDenied && targetedNext < targetedTasks.length) {
          const task = targetedTasks[targetedNext++];
          const [orderId, order] = ladderOrders[task.index];
          try {
            cancelResults[task.index] = task.mode === 'ack'
              ? await pollAckedOrder(orderId, order)
              : await verifyOrRetryRejectedCancel(orderId, order);
          } catch (err) {
            if (isAuthDeniedError(err)) {
              if (!authError) authError = err;
              phaseBAuthDenied = true;
              return;
            }
            cancelResults[task.index] = null;
          }
        }
      };

      const verifyWorkerCount = Math.min(concurrency, targetedTasks.length);
      const verifyWorkers = [];
      for (let i = 0; i < verifyWorkerCount; i++) verifyWorkers.push(runVerifyWorker());
      await Promise.all(verifyWorkers);
    }

    for (let i = 0; i < ladderOrders.length; i++) {
      const [orderId, order] = ladderOrders[i];
      const result = cancelResults[i];
      if (result?.cancelled) {
        if (result.filledSize > 0) {
          const cost = unbookedCost(orderId, order, result);
          const filledSize = Number(result.filledSize) || 0;
          partialFillReservations.push({ orderId, filledSize, unitCost: fillUnitCost(order, result) });
          // Await the booking. resetCycle/rebuildLadder/cancelLadder all
          // await this whole function then immediately reset cycle state and
          // call fillLedger.startNewCycle() — an un-awaited fire-and-forget
          // here could let that cycle turnover race the fill's ledger
          // ingestion (which stamps the CURRENT cycleId), silently
          // attributing this buy to the new cycle instead of the one it
          // actually belongs to (issue #674 review finding).
          // NOTE: this serializes fill-booking (which can place a TP order,
          // with retries) behind each partially-filled rung, one at a time —
          // correctness over speed is the right tradeoff here (a lost fill is
          // much worse than a slower cancel sweep), but multiple partial
          // fills in one sweep will extend however long the caller's own
          // critical section (e.g. resetCycle's fill-gate) stays held.
          await handleCancelledOrder(orderId, order, {
            status: 'CANCELLED',
            side: 'buy',
            filledSize: result.filledSize,
            filledValue: result.filledValue || 0,
            averageFilledPrice: result.averageFilledPrice || 0,
            totalFees: result.totalFees,
          }, 'Ladder cancel');
          partialFills++;
          partialFillOrderIds.push(orderId);
          partialFillsCost += cost;
        } else {
          pendingOrders.delete(orderId);
          partialFillTracker.delete(orderId);
        }
        cancelled++;
      } else if (result?.filled) {
        const filledSize = Number(result.filledSize) || 0;
        // Upper-bound quote per unit: a buy limit never fills above
        // order.price, plus the order's average fee per unit.
        const unitCost = fillUnitCost(order, result);
        unbookedFills.push({ orderId, filledSize, unitCost, cost: unbookedCost(orderId, order, result) });
        logger.info(`📋 [${exchange}] Ladder order ${orderId.slice(0, 8)} filled during cancel — polling will process`, {
          orderId,
          orderType: 'ladder_entry',
          filledSize: result.filledSize || 0,
        });
      } else if (!authError) {
        logger.warn(`⚠️ [${exchange}] Failed to cancel ladder order ${orderId.slice(0, 8)}`, { orderId });
      }
    }

    if (authError) throw authError;

    const remainingTracked = Array.from(pendingOrders.values())
      .filter(o => o.type === 'ladder_entry').length;

    return { cancelled, remainingTracked, partialFills, partialFillOrderIds, partialFillsCost, partialFillReservations, unbookedFills };
  };

  return {
    capabilities: {
      liveReconciliation: true,
    },
    placeEntryBid,
    placeTakerBuy,
    cancelAllEntries,
    // Bounded cancel-and-confirm for an order this executor does not track
    // (startup's orphaned-order rectification).
    safeCancelOrder,
    handleOrderFill,
    handleOrderCancel,
    /** Mark an orderId as intentionally settled so a subsequent
     * `handleOrderFill(orderId)` no-op cleanup doesn't fire the
     * "untracked order — likely orphan" warning. Use from offline-recovery
     * paths in regime-engine.js where pendingOrders never had the order
     * (engine restart cleared it; the saved order filled while offline). */
    markSettled,
    getPendingCounts,
    getPendingEntries,
    getPendingOrdersList,
    restorePendingOrder,
    checkPendingOrderFills,
    // Fill time tracking
    ...orderLookups,
    // Regime-based stale timeout
    setStaleTimeoutMultiplier,
    getEffectiveStaleMs,
    // Body TP functions (celestial hierarchy)
    placeBodyTpOrder,
    cancelBodyTpOrder,
    getLowestBodyTpPrice,
    isBodyTpOrder,
    restoreBodyTpOrder,
    removeBodyTracking,
    adoptPlacement,
    // Test-only observability (issue #1611): no production caller
    _test: { getBodyByTpOrderId },
    // Ladder mode functions
    placeLadderOrders,
    cancelAllLadderOrders,
    getPendingLadderOrders,
    // Timer cleanup
    clearTimers: () => { timerGeneration++; for (const t of staleTimers) clearTimeout(t); staleTimers.clear(); staleTimerByOrder.clear(); },
    // Price precision
    setPriceIncrement: (inc) => { priceIncrement = inc; },
  };
};

module.exports = {
  createOrderExecutor,
};
