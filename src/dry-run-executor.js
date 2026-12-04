// @ts-check
/**
 * Dry-Run Order Executor
 *
 * Simulates order placement and fills for testing the regime engine
 * against live market data without placing real orders.
 *
 * Features:
 * - Tracks hypothetical orders with simulated IDs
 * - Simulates fills based on market price movement
 * - Maintains decision log for analysis
 * - Calculates hypothetical P&L
 */

const { roundAsset, roundPrice } = require('./volatility-utils');
const { getBaseCurrency } = require('./config-utils');
const { fmtCurrency: fmtPrice, ENTRY_NOT_ADMITTED } = require('./shared-utils');
const { DEFAULT_FEE_RATE_PER_SIDE } = require('../shared/fee-defaults.mjs');
const { createContextLogger } = require('./logger');
const { createExecutorOrderState } = require('./executor-order-state');
const { computeEntryBid } = require('./executor-order-math');

/**
 * @typedef {import('./types').RegimeStrategyConfig} RegimeStrategyConfig
 * @typedef {import('./types').PendingOrder} PendingOrder
 */

/**
 * @typedef {Object} SimulatedOrder
 * @property {string} orderId - Simulated order ID
 * @property {'entry' | 'ladder_entry' | 'take_profit' | 'body_tp'} type - Order type
 * @property {'buy' | 'sell'} side - Order side
 * @property {number} price - Limit price
 * @property {number} size - Size in BTC
 * @property {number} sizeUsdc - Size in USDC
 * @property {number} placedAt - Timestamp when placed
 * @property {'open' | 'filled' | 'cancelled'} status - Order status
 * @property {number|null} filledAt - Timestamp when filled
 * @property {number|null} fillPrice - Actual fill price
 */

/**
 * @typedef {Object} DecisionLogEntry
 * @property {number} timestamp - Decision timestamp
 * @property {'entry_placed' | 'entry_filled' | 'entry_cancelled' | 'tp_placed' | 'tp_filled' | 'tp_cancelled' | 'entry_blocked'} action - Action type
 * @property {string} regime - Current regime
 * @property {number} price - Market price at decision
 * @property {Object} details - Additional details
 */

// Bound the retained filled-order history. Unbounded growth meant a long-lived
// dry-run (e.g. 1-min cadence for weeks) accumulated tens of thousands of orders
// that were serialized synchronously into dry-run-state.json on every debounced
// save, and re-scanned on every fill — growing event-loop stalls on a live
// process (#213E). Mirrors the decisionLog 1000-entry cap.
const MAX_FILLED_ORDERS = 1000;

let orderIdCounter = 0;

/**
 * Generate simulated order ID
 * @returns {string}
 */
const generateOrderId = () => {
  orderIdCounter++;
  return `DRY-${Date.now()}-${orderIdCounter}`;
};

/**
 * Set order ID counter (for state restoration)
 * @param {number} value - Counter value
 */
const setOrderIdCounter = (value) => {
  orderIdCounter = value;
};

/**
 * Get order ID counter (for state export)
 * @returns {number}
 */
const getOrderIdCounter = () => orderIdCounter;

/**
 * Create dry-run order executor instance
 * @param {string} exchange - Exchange name
 * @param {RegimeStrategyConfig} config - Configuration
 * @param {Object} marketStateRef - Reference to market state (for simulating fills)
 * @param {{onBuyFill?: (orderId: string, assetQty: number, price: number, costBasis: number) => void, onSellFill?: (orderId: string, assetQty: number, price: number, proceeds: number, pnl: number) => void}|undefined} callbacks - Buy/sell fill callbacks
 * @param {string} productId - Trading pair
 * @param {Object} [deps] - Optional dependencies
 * @param {Object} [deps.logger] - Context logger override
 * @returns {import('./types').OrderExecutor}
 */
const createDryRunExecutor = (exchange, config, marketStateRef, callbacks, productId, deps = {}) => {
  if (callbacks === undefined) callbacks = {};
  const orderState = createExecutorOrderState({
    mode: 'dry-run',
  });
  const { pendingOrders, bodyTpOrders, orderLookups, getPendingCounts, getPendingEntries,
    getPendingLadderOrders, isBodyTpOrder,
    getBodyByTpOrderId, removeBodyTracking, markSettled, handleOrderFill } = orderState;
  /** @param {string} orderId */
  const handleOrderCancel = (orderId) => orderState.handleOrderCancel(orderId);
  const baseCurrency = getBaseCurrency(productId);
  const logger = deps.logger || createContextLogger({ exchange, pair: productId, mode: 'dry-run' });
  let priceIncrement = 0.01; // Updated via setPriceIncrement from product details

  /** @type {DecisionLogEntry[]} */
  const decisionLog = [];

  /** @type {SimulatedOrder[]} */
  const filledOrders = [];

  /**
   * Append a filled order to the bounded history, trimming the oldest entries
   * once the cap is exceeded (#213E).
   * @param {SimulatedOrder} order - Filled order snapshot
   */
  const recordFilledOrder = (order) => {
    filledOrders.push(order);
    while (filledOrders.length > MAX_FILLED_ORDERS) {
      filledOrders.shift();
    }
  };

  // Body simulated P&L tracking
  let simulatedBodyRealizedPnL = 0;
  let simulatedBodyRealizedBtcPnL = 0;

  // Simulated P&L tracking
  let simulatedRealizedPnL = 0;
  let simulatedRealizedAssetPnL = 0;
  let simulatedTotalBought = 0;
  let simulatedTotalSold = 0;

  /**
   * Log a decision
   * @param {DecisionLogEntry['action']} action - Action type
   * @param {string} regime - Current regime
   * @param {number} price - Market price
   * @param {Object} details - Additional details
   */
  const logDecision = (action, regime, price, details) => {
    const entry = {
      timestamp: Date.now(),
      action,
      regime,
      price,
      details,
    };
    decisionLog.push(entry);

    // Keep log size manageable (last 1000 entries)
    if (decisionLog.length > 1000) {
      decisionLog.shift();
    }
  };

  /**
   * Place entry bid (simulated)
   * @param {number} sizeUsdc - Order size in USDC
   * @param {number} currentBid - Current best bid
   * @param {number} currentAsk - Current best ask
   * @param {number} [retryCount=0] - Current retry attempt (unused in dry-run, for API compatibility)
   * @param {number} [effectiveOffsetBps] - Optional dynamic offset (defaults to config.entryOffsetBps)
   * @param {number} [staleMs] - Optional per-order adaptive stale timeout (matches live executor)
   * @param {Object} [options]
   * @param {() => boolean} [options.isAdmitted] - Entry admission (matches live executor, #1009)
   * @returns {Promise<{success: boolean, notAdmitted?: boolean, orderId?: string, price?: number, assetQty?: number, errorMessage?: string}>}
   */
  const placeEntryBid = async (sizeUsdc, currentBid, currentAsk, retryCount = 0, effectiveOffsetBps = null, staleMs = null, options = {}) => {
    if (options.isAdmitted && !options.isAdmitted()) {
      return { success: false, notAdmitted: true, errorMessage: ENTRY_NOT_ADMITTED };
    }
    const offsetBps = effectiveOffsetBps ?? config.entryOffsetBps;
    const entry = computeEntryBid({ bestBid: currentBid, bestAsk: currentAsk, offsetBps, priceIncrement });
    if ('rejected' in entry) {
      logDecision('entry_blocked', 'N/A', currentBid, { reason: entry.rejected });
      return { success: false, errorMessage: entry.rejected };
    }

    const bidPrice = entry.price;
    const assetQty = roundAsset(sizeUsdc / bidPrice);

    const orderId = generateOrderId();

    const order = {
      orderId,
      type: 'entry',
      side: 'buy',
      price: bidPrice,
      size: assetQty,
      sizeUsdc,
      placedAt: Date.now(),
      status: 'open',
      filledAt: null,
      fillPrice: null,
      staleMs: staleMs ?? null,
    };

    pendingOrders.set(orderId, order);

    logDecision('entry_placed', 'N/A', currentBid, {
      orderId,
      bidPrice,
      assetQty,
      sizeUsdc,
      offsetBps,
    });

    logger.info(
      `🧪 [${exchange}] [DRY-RUN] Entry bid placed: ${assetQty} ${baseCurrency} @ ${fmtPrice(bidPrice)} (size $${sizeUsdc}) offset=${offsetBps}bps stale=${Math.round((staleMs ?? config.orderStaleMs) / 1000)}s`,
      { orderId, orderType: 'entry', side: 'buy', assetQty, sizeUsdc, price: bidPrice, offsetBps, staleMs: staleMs ?? config.orderStaleMs }
    );

    // Entry fills are checked continuously via checkEntryFills() called from regime engine

    return {
      success: true,
      orderId,
      price: bidPrice,
      assetQty,
    };
  };

  /**
   * Check all pending entry orders for fills based on current price
   * Also cancels stale entries that haven't filled within orderStaleMs
   * Called periodically from regime engine alongside checkTpFills
   * @param {number} currentPrice - Current market price
   */
  const checkEntryFills = (currentPrice) => {
    if (!currentPrice) return;

    const now = Date.now();

    for (const [orderId, order] of pendingOrders) {
      if ((order.type === 'entry' || order.type === 'ladder_entry') && order.side === 'buy' && order.status === 'open') {
        // Entry fills only if the market trades at or below our bid level — a real
        // maker buy limit never fills above the limit price. Matches the exact,
        // tolerance-free TP-side check in checkTpFills (currentPrice >= order.price)
        // so dry-run fills are not asymmetrically optimistic about entries. (#154)
        if (currentPrice <= order.price) {
          simulateFill(orderId, order.price);
        } else if (order.type === 'entry' && now - order.placedAt > (order.staleMs ?? config.orderStaleMs)) {
          // Cancel stale entries that haven't filled (ladder entries are persistent)
          order.status = 'cancelled';
          pendingOrders.delete(orderId);
          logDecision('entry_cancelled', 'N/A', currentPrice, {
            orderId,
            reason: 'stale_order',
            ageMs: now - order.placedAt,
          });
          logger.info(
            `🧪 [${exchange}] [DRY-RUN] Entry cancelled (stale after ${Math.round((now - order.placedAt) / 1000)}s): ${orderId}`,
            { orderId, orderType: 'entry', reason: 'stale_order', ageMs: now - order.placedAt, currentPrice }
          );
        }
      }
    }
  };

  /**
   * Check if any body TP orders should fill based on current price
   * Called periodically from regime engine
   * @param {number} currentPrice - Current market price
   */
  const checkTpFills = (currentPrice) => {
    for (const [orderId, order] of pendingOrders) {
      if (order.type === 'body_tp' && order.status === 'open') {
        // TP fills if price reaches or exceeds our ask
        if (currentPrice >= order.price) {
          simulateFill(orderId, order.price);
        }
      }
    }
  };

  /**
   * Simulate a fill
   * @param {string} orderId - Order ID
   * @param {number} fillPrice - Fill price
   */
  const simulateFill = (orderId, fillPrice) => {
    const order = pendingOrders.get(orderId);
    if (!order) return;

    order.status = 'filled';
    order.filledAt = Date.now();
    order.fillPrice = fillPrice;

    // Note: Don't push to filledOrders yet - we need to add P&L data first for body TP orders
    pendingOrders.delete(orderId);

    if (order.type === 'entry' || order.type === 'ladder_entry') {
      simulatedTotalBought += order.size;

      // Apply the configured per-side fee rate (matches live cost-basis math).
      // Hardcoding 0 (assuming free maker fills) systematically inflated dry-run
      // P&L vs live and was wrong for Gemini/Crypto.com, which charge maker fees
      // — the dry-run executor is shared across exchanges (#109).
      const feeRate = config.feeRate ?? DEFAULT_FEE_RATE_PER_SIDE; // ?? so an explicit 0 (zero-fee dry run) is honored, not replaced
      const estimatedFee = order.size * fillPrice * feeRate;
      const costBasis = (order.size * fillPrice) + estimatedFee;

      // Store cost basis on order for UI display
      order.costBasis = costBasis;

      logDecision('entry_filled', 'N/A', fillPrice, {
        orderId,
        assetQty: order.size,
        fillPrice,
        costBasis,
        totalBought: simulatedTotalBought,
      });
      logger.info(
        `🧪 [${exchange}] [DRY-RUN] ${order.type === 'ladder_entry' ? 'Ladder entry' : 'Entry'} FILLED: ${order.size} ${baseCurrency} @ ${fmtPrice(fillPrice)}`,
        { orderId, orderType: order.type, assetQty: order.size, fillPrice, costBasis, totalBought: simulatedTotalBought }
      );

      // Push to filled orders after all data is populated
      recordFilledOrder({ ...order });

      // Notify callback for position update
      if (callbacks.onBuyFill) {
        callbacks.onBuyFill(orderId, order.size, fillPrice, costBasis);
      }
    } else if (order.type === 'body_tp') {
      simulatedTotalSold += order.size;

      // Look up body tracking info for cost basis. bodyInfo.costBasis is now the
      // body's real fee-inclusive ENTRY cost (set in placeBodyTpOrder, #133), so
      // avgBuyPrice already carries the buy-side fee. We can therefore fee-adjust
      // the sell proceeds too — mirroring live's `proceeds = quoteAmount - netFee`
      // — for full round-trip fee parity (both legs accounted).
      const feeRate = config.feeRate ?? DEFAULT_FEE_RATE_PER_SIDE; // ?? honors an explicit 0 (zero-fee dry run)
      const bodyInfo = getBodyByTpOrderId(orderId);
      const avgBuyPrice = bodyInfo ? (bodyInfo.costBasis / bodyInfo.assetQty) : getAverageEntryPrice();
      const costBasis = order.size * avgBuyPrice;
      const grossProceeds = order.size * fillPrice;
      const proceeds = grossProceeds - (grossProceeds * feeRate);
      const pnl = proceeds - costBasis;
      simulatedBodyRealizedPnL += pnl;

      // Holdback is the asset the body kept beyond the TP size (body.assetQty -
      // sellQty), which already reflects tier holdbackScale. Only bodies tracked
      // without their full qty (legacy restored state) fall back to the global
      // holdbackRatio estimate.
      let holdbackAsset;
      if (Number.isFinite(bodyInfo?.bodyAssetQty)) {
        holdbackAsset = roundAsset(Math.max(0, bodyInfo.bodyAssetQty - order.size));
      } else {
        const holdbackRatio = config.holdbackRatio ?? 0.5;
        const profitPerAsset = fillPrice - avgBuyPrice;
        const denominator = fillPrice * (1 - holdbackRatio) + avgBuyPrice * holdbackRatio;
        holdbackAsset = denominator > 0 ? order.size * profitPerAsset * holdbackRatio / denominator : 0;
      }
      simulatedBodyRealizedBtcPnL += holdbackAsset;

      order.pnl = pnl;
      order.holdbackAsset = holdbackAsset;
      order.avgCostBasis = avgBuyPrice;
      order.isBody = true;

      recordFilledOrder({ ...order });

      logDecision('tp_filled', 'N/A', fillPrice, {
        orderId,
        assetQty: order.size,
        fillPrice,
        pnl,
        isBody: true,
      });
      logger.info(
        `🧪 [${exchange}] [DRY-RUN] Body TP FILLED: ${order.size} ${baseCurrency} @ ${fmtPrice(fillPrice)}, PnL=$${pnl.toFixed(2)}`,
        { orderId, bodyId: bodyInfo?.bodyId, orderType: 'body_tp', assetQty: order.size, fillPrice, pnl, holdbackAsset }
      );

      // Remove body tracking
      removeBodyTracking(orderId);

      // Notify callback for position update
      if (callbacks.onSellFill) {
        callbacks.onSellFill(orderId, order.size, fillPrice, proceeds, pnl);
      }
    }
  };

  /**
   * Get average entry price from filled buy orders
   * @returns {number}
   */
  // Average gross fill PRICE (not fee-inclusive) over the retained buy fills.
  // Used for the state-export avgEntryPrice display and as the body-TP cost-basis
  // fallback when the caller supplies no per-body avgBuyPrice.
  const getAverageEntryPrice = () => {
    const buyFills = filledOrders.filter(o => (o.type === 'entry' || o.type === 'ladder_entry') && o.side === 'buy');
    if (buyFills.length === 0) return 0;

    const totalValue = buyFills.reduce((sum, o) => sum + (o.fillPrice * o.size), 0);
    const totalSize = buyFills.reduce((sum, o) => sum + o.size, 0);
    return totalSize > 0 ? totalValue / totalSize : 0;
  };

  /**
   * Cancel all entry orders (for SAFE mode)
   * @returns {Promise<number>}
   */
  const cancelAllEntries = async () => {
    let cancelled = 0;

    for (const [orderId, order] of pendingOrders) {
      if (order.type === 'entry') {
        order.status = 'cancelled';
        pendingOrders.delete(orderId);
        cancelled++;
      }
    }

    logger.info(`🧪 [${exchange}] [DRY-RUN] Cancelled ${cancelled} entry orders`, {
      orderType: 'entry',
      cancelledCount: cancelled,
    });
    return cancelled;
  };

  // Body TP Functions
  // ============================================================================

  /**
   * Place a body TP sell order (simulated, celestial hierarchy)
   * @param {number} assetQty - BTC quantity to sell
   * @param {number} tpPrice - Take-profit price
   * @param {string} bodyId - Celestial body ID
   * @param {number} [avgBuyPrice] - The body's real average buy price (caller's
   *   body.avgPrice), if known. Preferred over getAverageEntryPrice()'s
   *   cross-body running average, which never resets in a celestial-hierarchy
   *   engine (no legacy single-cycle TP ever fills to reset it) and drifts
   *   arbitrarily far from this specific body's actual entries in a trending
   *   market (issue #213E follow-up).
   * @param {{bodyAssetQty?: number, bodyCostBasis?: number}} [options] - The
   *   body's full asset qty and fee-inclusive cost basis. When given, the
   *   tracked cost basis is the body's own cost prorated to the TP size (fees
   *   counted once — body.avgPrice already bakes in fees for merged bodies) and
   *   the holdback is body.assetQty - sellQty.
   * @returns {Promise<{success: boolean, orderId?: string, errorMessage?: string}>}
   */
  const placeBodyTpOrder = async (assetQty, tpPrice, bodyId, avgBuyPrice, { bodyAssetQty, bodyCostBasis } = {}) => {
    const roundedPrice = roundPrice(tpPrice, priceIncrement);
    const roundedQty = roundAsset(assetQty);
    const orderId = generateOrderId();

    const order = {
      orderId,
      type: 'body_tp',
      side: 'sell',
      price: roundedPrice,
      size: roundedQty,
      sizeUsdc: roundedQty * roundedPrice,
      placedAt: Date.now(),
      status: 'open',
      filledAt: null,
      fillPrice: null,
    };

    pendingOrders.set(orderId, order);
    // Cost basis must reflect the body's real ENTRY cost (gross of fees was the
    // bug in #133). Mirror the live engine's `body.costBasis = quoteAmount +
    // netFee`: derive entry notional from the average filled-buy price and fold
    // in the per-side entry fee. Falls back to the TP price only when no buy
    // fills exist yet (e.g. core migration), since there's no entry to price.
    const feeRate = config.feeRate ?? DEFAULT_FEE_RATE_PER_SIDE; // ?? honors an explicit 0 (zero-fee dry run)
    const avgEntryPrice = avgBuyPrice || getAverageEntryPrice() || roundedPrice;
    const entryNotional = roundedQty * avgEntryPrice;
    const hasBodyBasis = bodyAssetQty > 0 && Number.isFinite(bodyCostBasis);
    const costBasis = hasBodyBasis
      ? bodyCostBasis * (roundedQty / bodyAssetQty)
      : entryNotional + (entryNotional * feeRate);
    orderState.trackBodyTp(bodyId, {
      tpOrderId: orderId,
      assetQty: roundedQty,
      tpPrice: roundedPrice,
      costBasis,
      ...(hasBodyBasis ? { bodyAssetQty } : {}),
    });

    logger.info(
      `🧪 [${exchange}] [DRY-RUN] Body TP placed: ${roundedQty} ${baseCurrency} @ ${fmtPrice(roundedPrice)} (body=${bodyId.slice(-8)})`,
      { orderId, bodyId, orderType: 'body_tp', side: 'sell', assetQty: roundedQty, price: roundedPrice, costBasis }
    );
    return { success: true, orderId };
  };

  /**
   * Cancel a specific body TP order (simulated)
   * @param {string} bodyId - Celestial body ID
   * @returns {Promise<{cancelled: boolean, filled: boolean}>}
   */
  const cancelBodyTpOrder = async (bodyId) => {
    const body = bodyTpOrders.get(bodyId);
    if (!body) return { cancelled: true, filled: false };
    pendingOrders.delete(body.tpOrderId);
    bodyTpOrders.delete(bodyId);
    return { cancelled: true, filled: false };
  };

  /**
   * Restore body TP order tracking (for state recovery)
   * @param {string} bodyId - Body ID
   * @param {string} tpOrderId - Sell order ID
   * @param {number} assetQty - BTC quantity
   * @param {number} tpPrice - TP price
   * @param {number} [placedAt] - Original placement timestamp (ms), defaults to now
   */
  const restoreBodyTpOrder = (bodyId, tpOrderId, assetQty, tpPrice, placedAt) => {
    orderState.trackBodyTp(bodyId, { tpOrderId, assetQty, tpPrice, costBasis: assetQty * tpPrice });
    pendingOrders.set(tpOrderId, {
      orderId: tpOrderId,
      type: 'body_tp',
      side: 'sell',
      price: tpPrice,
      size: assetQty,
      sizeUsdc: assetQty * tpPrice,
      placedAt: placedAt || Date.now(),
      status: 'open',
      filledAt: null,
      fillPrice: null,
    });
  };

  // ============================================================================
  // Ladder Mode Functions
  // ============================================================================

  /**
   * Place liquidity ladder orders (simulated)
   * @param {Array<{index: number, price: number, assetQty: number, sizeUsdc: number}>} levels - Ladder levels to place
   * @param {Object} [options]
   * @param {() => boolean} [options.isAdmitted] - Entry admission (matches live executor, #1009)
   * @returns {Promise<{orders: Array<{orderId: string, ladderIndex: number, price: number, sizeUsdc: number, assetQty: number}>, failedCount: number, notAdmitted?: boolean}>}
   */
  const placeLadderOrders = async (levels, options = {}) => {
    const results = [];
    let failedCount = 0;

    for (const level of levels) {
      if (options.isAdmitted && !options.isAdmitted()) {
        return { orders: results, failedCount, notAdmitted: true };
      }
      if (!level || !level.price || !level.assetQty) {
        failedCount++;
        continue;
      }

      const orderId = generateOrderId();
      const order = {
        orderId,
        type: /** @type {any} */ ('ladder_entry'),
        side: 'buy',
        price: level.price,
        size: level.assetQty,
        sizeUsdc: level.sizeUsdc,
        ladderIndex: level.index,
        placedAt: Date.now(),
        status: 'open',
        filledAt: null,
        fillPrice: null,
        staleMs: null,
      };

      pendingOrders.set(orderId, order);

      results.push({
        orderId,
        ladderIndex: level.index,
        price: level.price,
        sizeUsdc: level.sizeUsdc,
        assetQty: level.assetQty,
      });

      logDecision('entry_placed', 'N/A', level.price, {
        orderId,
        bidPrice: level.price,
        assetQty: level.assetQty,
        sizeUsdc: level.sizeUsdc,
        ladderIndex: level.index,
        isLadder: true,
      });

      logger.info(
        `🧪 [${exchange}] [DRY-RUN] Ladder order placed [rung ${level.index}]: ${level.assetQty} ${baseCurrency} @ ${fmtPrice(level.price)} ($${level.sizeUsdc})`,
        { orderId, orderType: 'ladder_entry', side: 'buy', assetQty: level.assetQty, sizeUsdc: level.sizeUsdc, price: level.price, ladderIndex: level.index }
      );
    }

    return { orders: results, failedCount };
  };

  /**
   * Cancel all unfilled ladder orders
   * Simulated rungs never fill mid-cancel, so the partial-fill fields are
   * always empty — present for return-shape parity with the live executor.
   * @returns {Promise<{cancelled: number, remainingTracked: number, partialFills: number, partialFillOrderIds: string[], partialFillsCost: number, unbookedFills: Array<{orderId: string, filledSize: number, unitCost: number, cost: number}>}>} Cancel results
   */
  const cancelAllLadderOrders = async () => {
    let cancelled = 0;
    for (const [orderId, order] of pendingOrders) {
      if (order.type === 'ladder_entry') {
        order.status = 'cancelled';
        pendingOrders.delete(orderId);
        cancelled++;
        logDecision('entry_cancelled', 'N/A', order.price, {
          orderId,
          reason: 'ladder_cancelled',
          ladderIndex: order.ladderIndex,
        });
        logger.info(
          `🧪 [${exchange}] [DRY-RUN] Ladder order cancelled: ${orderId}`,
          { orderId, orderType: 'ladder_entry', reason: 'ladder_cancelled' }
        );
      }
    }
    const remainingTracked = Array.from(pendingOrders.values())
      .filter(o => o.type === 'ladder_entry').length;
    return { cancelled, remainingTracked, partialFills: 0, partialFillOrderIds: [], partialFillsCost: 0, unbookedFills: [] };
  };

  /**
   * Restore pending order (for recovery - no-op in dry-run)
   * @param {string} orderId - Order ID
   * @param {PendingOrder} order - Order details
   */
  const restorePendingOrder = (orderId, order) => {
    // No-op in dry-run mode - we don't recover simulated orders
  };

  /**
   * Clear all timers (no-op in dry-run mode)
   */
  const clearTimers = () => {
    // No-op in dry-run mode
  };

  /**
   * Get decision log
   * @param {number} [limit] - Maximum entries to return
   * @returns {DecisionLogEntry[]}
   */
  const getDecisionLog = (limit = 100) => {
    return decisionLog.slice(-limit);
  };

  /**
   * Get filled orders
   * @returns {SimulatedOrder[]}
   */
  const getFilledOrders = () => [...filledOrders];

  /**
   * Get the asset quantity currently on open sell orders
   * @returns {number}
   */
  const getAssetOnOrder = () => {
    let total = 0;
    for (const order of pendingOrders.values()) {
      if (order.type === 'body_tp' && order.status === 'open') {
        total += order.size;
      }
    }
    return total;
  };

  /**
   * Get simulated P&L summary
   * @returns {Object}
   */
  const getSimulatedPnL = () => ({
    // The celestial-body TP flow is the PRIMARY take-profit path; its fills
    // accumulate into simulatedBodyRealizedPnL/…BtcPnL. Omitting them (the old
    // behavior) made a body-trading dry-run report realizedPnL: 0 no matter how
    // many profitable cycles completed (#213D). Fold both legacy and body
    // counters into the headline figures, and expose the components too.
    realizedPnL: simulatedRealizedPnL + simulatedBodyRealizedPnL,
    realizedAssetPnL: simulatedRealizedAssetPnL + simulatedBodyRealizedBtcPnL,
    legacyRealizedPnL: simulatedRealizedPnL,
    legacyRealizedAssetPnL: simulatedRealizedAssetPnL,
    bodyRealizedPnL: simulatedBodyRealizedPnL,
    bodyRealizedAssetPnL: simulatedBodyRealizedBtcPnL,
    assetOnOrder: getAssetOnOrder(),
    totalBought: simulatedTotalBought,
    totalSold: simulatedTotalSold,
    avgEntryPrice: getAverageEntryPrice(),
    filledOrderCount: filledOrders.length,
  });

  /**
   * Get dry-run state for API/UI
   * @returns {Object}
   */
  const getDryRunState = () => ({
    isDryRun: true,
    pendingOrders: Array.from(pendingOrders.values()),
    filledOrders: [...filledOrders],
    decisionLog: decisionLog.slice(-50),
    pnl: getSimulatedPnL(),
  });

  /**
   * Reset all dry-run state
   */
  const resetDryRunState = () => {
    pendingOrders.clear();
    bodyTpOrders.clear();
    decisionLog.length = 0;
    filledOrders.length = 0;
    simulatedRealizedPnL = 0;
    simulatedRealizedAssetPnL = 0;
    simulatedBodyRealizedPnL = 0;
    simulatedBodyRealizedBtcPnL = 0;
    simulatedTotalBought = 0;
    simulatedTotalSold = 0;
    logger.info(`🧪 [${exchange}] [DRY-RUN] State reset`, { action: 'state_reset' });
  };

  /**
   * Export executor state for persistence
   */
  const exportState = () => ({
    pendingOrders: Array.from(pendingOrders.values()),
    filledOrders: [...filledOrders],
    simulatedRealizedPnL,
    simulatedRealizedAssetPnL,
    simulatedBodyRealizedPnL,
    simulatedBodyRealizedBtcPnL,
    simulatedTotalBought,
    simulatedTotalSold,
    orderIdCounter: getOrderIdCounter(),
    bodyTpOrders: Array.from(bodyTpOrders.entries()).map(([bodyId, body]) => ({
      bodyId, ...body,
    })),
  });

  /**
   * Import executor state from persistence
   * @param {Object} state - State to restore
   */
  const importState = (state) => {
    if (!state) return;

    // Restore pending orders
    pendingOrders.clear();
    if (state.pendingOrders) {
      for (const order of state.pendingOrders) {
        // A pre-upgrade save may carry an open legacy single take-profit; nothing
        // fills or cancels it any more, so drop it. The old single-TP and
        // optimal-TP analytics keys in such a save are simply never read.
        if (order.type === 'take_profit') continue;
        pendingOrders.set(order.orderId, order);
      }
    }

    // Restore filled orders (bounded — trim a legacy oversized history on load
    // so it can't perpetuate the unbounded-growth save cost, #213E)
    filledOrders.length = 0;
    if (state.filledOrders) {
      const restored = state.filledOrders.slice(-MAX_FILLED_ORDERS);
      filledOrders.push(...restored);
    }

    // Restore P&L tracking
    simulatedRealizedPnL = state.simulatedRealizedPnL || 0;
    simulatedRealizedAssetPnL = state.simulatedRealizedAssetPnL || 0;
    simulatedBodyRealizedPnL = state.simulatedBodyRealizedPnL || state.simulatedSatelliteRealizedPnL || 0;
    simulatedBodyRealizedBtcPnL = state.simulatedBodyRealizedBtcPnL || state.simulatedSatelliteRealizedBtcPnL || 0;
    simulatedTotalBought = state.simulatedTotalBought || 0;
    simulatedTotalSold = state.simulatedTotalSold || 0;

    // Restore body TP tracking (supports legacy satelliteTpOrders key)
    bodyTpOrders.clear();
    const tpOrdersData = state.bodyTpOrders || state.satelliteTpOrders;
    if (tpOrdersData) {
      for (const entry of tpOrdersData) {
        const id = entry.bodyId || entry.buyOrderId;
        bodyTpOrders.set(id, {
          tpOrderId: entry.tpOrderId,
          assetQty: entry.assetQty,
          tpPrice: entry.tpPrice,
          costBasis: entry.costBasis || (entry.assetQty * entry.tpPrice),
          ...(Number.isFinite(entry.bodyAssetQty) ? { bodyAssetQty: entry.bodyAssetQty } : {}),
        });
      }
    }

    // Restore order ID counter
    if (state.orderIdCounter) {
      setOrderIdCounter(state.orderIdCounter);
    }

    logger.info(
      `🧪 [${exchange}] [DRY-RUN] State restored: ${filledOrders.length} filled, ${pendingOrders.size} pending, ${bodyTpOrders.size} bodies, PnL=$${simulatedRealizedPnL.toFixed(2)}`,
      { action: 'state_restored', filledCount: filledOrders.length, pendingCount: pendingOrders.size, bodyCount: bodyTpOrders.size, realizedPnL: simulatedRealizedPnL }
    );
  };

  return {
    capabilities: {
      liveReconciliation: false,
    },
    // Standard executor interface
    placeEntryBid,
    cancelAllEntries,
    handleOrderFill,
    handleOrderCancel,
    markSettled,
    ...orderLookups,
    getPendingCounts,
    getPendingEntries,
    clearTimers,
    restorePendingOrder,

    // Ladder mode functions
    placeLadderOrders,
    cancelAllLadderOrders,
    getPendingLadderOrders,

    // Body TP functions
    placeBodyTpOrder,
    cancelBodyTpOrder,
    isBodyTpOrder,
    restoreBodyTpOrder,
    removeBodyTracking,

    // Test-only observability (issue #1611): no production caller
    _test: { getBodyByTpOrderId },

    // Dry-run specific methods
    checkTpFills,
    checkEntryFills,
    getDecisionLog,
    getFilledOrders,
    getSimulatedPnL,
    getDryRunState,
    resetDryRunState,

    // State persistence methods
    exportState,
    importState,

    // Price precision
    setPriceIncrement: (inc) => { priceIncrement = inc; },

    // Flag to identify dry-run executor
    isDryRun: true,
  };
};

module.exports = {
  createDryRunExecutor,
};
