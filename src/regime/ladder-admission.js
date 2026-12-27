// @ts-check
'use strict';

/**
 * Shared ladder admission, risk-cap planning, and post-cancel state sync used
 * by both automatic ladder entry (`src/regime/regime-entry.js`), manual ladder
 * rebuild/cancel (`src/regime/regime-operator-actions.js`), and cycle resets
 * (`src/regime/regime-engine.js`) so the entry and operator paths cannot diverge.
 */

const { applyCycleBuysAutoReset } = require('../ledger/cycle-buys-baseline');
const { fmtCurrency: fmtPrice } = require('../shared-utils');
const { trimLadderToLimits } = require('./ladder-calculator');

/**
 * True when the macro regime allows new entries (multiplier > 0, or macro disabled).
 * @param {(() => {getMultipliers?: () => {sizeMult?: number}|null|undefined}|null|undefined)|null|undefined} getMacroRegime
 * @returns {boolean}
 */
const allowsMacroLadderEntries = (getMacroRegime) => {
  const macro = typeof getMacroRegime === 'function' ? getMacroRegime() : null;
  return (macro?.getMultipliers?.()?.sizeMult ?? 1) > 0;
};

/**
 * True once the ATH has been read from the full daily history. `ath` alone is
 * not enough: a failed page leaves the high of only part of it.
 * @param {Pick<import('../types').MarketState, 'ath'|'athLastUpdate'>} marketState
 * @returns {boolean}
 */
const isAthKnown = ({ ath = 0, athLastUpdate = 0 }) => ath > 0 && athLastUpdate > 0;

/**
 * True once the price history an automatic ladder is planned from has loaded:
 * the ATH (floor) and the candle metrics (first rung). A flat or thinly traded
 * market has a real ATR of 0, so VWAP, set from the same candles and never 0,
 * also shows they loaded; such a ladder uses the calculator's fallback offset.
 * @param {Pick<import('../types').MarketState, 'ath'|'athLastUpdate'|'atr1m'|'vwap'>} marketState
 * @returns {boolean}
 */
const isLadderHistoryLoaded = (marketState) => isAthKnown(marketState)
  && (marketState.atr1m > 0 || marketState.vwap > 0);

/**
 * Check macro admission and the cycle-buys cap before placing (or cancelling
 * ahead of rebuilding) a ladder. Applies the time-based cycle-buys auto-reset
 * when eligible and `allowAutoReset` is true.
 *
 * @param {object} options
 * @param {string} options.exchange
 * @param {import('../types').RegimeStrategyConfig} options.config
 * @param {import('../types').RegimePositionState} options.positionState
 * @param {ReturnType<typeof import('./risk-manager').createRiskManager>} options.riskManager
 * @param {any} options.fillLedger
 * @param {{info: Function, warn: Function}} options.logger
 * @param {() => boolean} options.allowsMacroEntries
 * @param {boolean} [options.allowAutoReset=true]
 * @returns {{allowed: boolean, remainingRungs?: number, reason?: 'macro_paused'|'cycle_buys_limit', riskCheck?: {allowed: boolean, reason: string|null}, message?: string}}
 */
const checkLadderCycleAndMacro = ({
  exchange,
  config,
  positionState,
  riskManager,
  fillLedger,
  logger,
  allowsMacroEntries,
  allowAutoReset = true,
}) => {
  if (!allowsMacroEntries()) {
    return {
      allowed: false,
      reason: 'macro_paused',
      message: 'Macro regime has paused new entries (size multiplier is 0)',
    };
  }

  const cycleCheck = riskManager.checkCycleBuysLimit(positionState.cycleBuys, { allowAutoReset });
  if (allowAutoReset && cycleCheck.shouldReset) {
    logger.info(`🔄 [${exchange}] Cycle buys auto-reset triggered, resetting buys ${positionState.cycleBuys} -> 0`);
    applyCycleBuysAutoReset(positionState, fillLedger);
  }
  if (!cycleCheck.allowed) {
    return {
      allowed: false,
      reason: 'cycle_buys_limit',
      riskCheck: cycleCheck,
      message: `Cycle buys limit reached (${positionState.cycleBuys}/${config.maxCycleBuys}) — reset cycle or wait for take-profit before placing a ladder`,
    };
  }

  const remainingRungs = Number.isFinite(config.maxCycleBuys)
    ? Math.max(0, config.maxCycleBuys - positionState.cycleBuys)
    : Infinity;
  return { allowed: true, remainingRungs };
};

/**
 * Build and trim a ladder against every entry risk limit (`allowsMacroEntries`,
 * `maxCycleBuys`, `maxAssetExposure`, and `maxOpenOrders`). Shared verbatim by
 * `evaluateLadderEntry()` and `rebuildLadderLocked()`.
 *
 * @param {object} options
 * @param {string} options.exchange
 * @param {import('../types').RegimeStrategyConfig} options.config
 * @param {import('../types').RegimePositionState} options.positionState
 * @param {import('../types').MarketState} options.marketState
 * @param {number} options.priceIncrement
 * @param {number} options.remainingBudget
 * @param {number} [options.unbookedBuyCount=0]
 * @param {number} [options.unbookedAsset=0]
 * @param {ReturnType<typeof import('./risk-manager').createRiskManager>} options.riskManager
 * @param {any} options.fillLedger
 * @param {{getPendingCounts: () => {total?: number, entries?: number, ladderEntries?: number, bodies?: number}}} options.orderExecutor
 * @param {{info: Function, warn: Function}} options.logger
 * @param {(market: import('../types').MarketState, budget: number, priceIncrement: number) => import('./ladder-calculator').LadderResult} options.buildLadderFromMarket
 * @param {() => boolean} options.allowsMacroEntries
 * @param {boolean} [options.preCheckedCycle=false]
 * @returns {{admitted: boolean, ladder?: import('./ladder-calculator').LadderResult, reason?: 'macro_paused'|'cycle_buys_limit'|'asset_cap'|'empty_ladder'|'open_orders_limit', riskCheck?: {allowed: boolean, reason: string|null}, message?: string}}
 */
const planAdmittedLadder = ({
  exchange,
  config,
  positionState,
  marketState,
  priceIncrement,
  remainingBudget,
  unbookedBuyCount = 0,
  unbookedAsset = 0,
  riskManager,
  fillLedger,
  orderExecutor,
  logger,
  buildLadderFromMarket,
  allowsMacroEntries,
  preCheckedCycle = false,
}) => {
  if (!allowsMacroEntries()) {
    return {
      admitted: false,
      reason: 'macro_paused',
      message: 'Macro regime has paused new entries (size multiplier is 0)',
    };
  }

  let baseRemainingRungs;
  if (preCheckedCycle) {
    baseRemainingRungs = Number.isFinite(config.maxCycleBuys)
      ? Math.max(0, config.maxCycleBuys - positionState.cycleBuys)
      : Infinity;
  } else {
    const gate = checkLadderCycleAndMacro({
      exchange,
      config,
      positionState,
      riskManager,
      fillLedger,
      logger,
      allowsMacroEntries,
      allowAutoReset: true,
    });
    if (!gate.allowed) {
      return {
        admitted: false,
        reason: gate.reason,
        ...(gate.riskCheck ? { riskCheck: gate.riskCheck } : {}),
        message: gate.message,
      };
    }
    baseRemainingRungs = gate.remainingRungs;
  }

  const remainingRungs = Number.isFinite(baseRemainingRungs)
    ? Math.max(0, baseRemainingRungs - unbookedBuyCount)
    : Infinity;
  if (remainingRungs <= 0) {
    const effectiveCycleBuys = positionState.cycleBuys + unbookedBuyCount;
    const cycleCheck = riskManager.checkCycleBuysLimit(effectiveCycleBuys, { allowAutoReset: false });
    return {
      admitted: false,
      reason: 'cycle_buys_limit',
      riskCheck: cycleCheck,
      message: `Cycle buys limit reached (${effectiveCycleBuys}/${config.maxCycleBuys}) — reset cycle or wait for take-profit before placing a ladder`,
    };
  }

  const builtLadder = buildLadderFromMarket(marketState, remainingBudget, priceIncrement);

  const effectiveTotalAsset = (positionState.totalAsset || 0) + unbookedAsset;
  const ladder = trimLadderToLimits(builtLadder, {
    maxRungs: remainingRungs,
    fitsAssetCap: (cumulativeAsset) => riskManager.checkAssetCap(effectiveTotalAsset, cumulativeAsset).allowed,
  });

  if (ladder.levels.length < builtLadder.levels.length) {
    logger.info(`✂️ [${exchange}] Ladder trimmed ${builtLadder.levels.length} -> ${ladder.levels.length} rungs (maxCycleBuys=${config.maxCycleBuys}, cycleBuys=${positionState.cycleBuys}, maxAssetExposure=${config.maxAssetExposure || 'off'})`);
  }

  if (ladder.levels.length === 0 && builtLadder.levels.length > 0) {
    const assetCheck = riskManager.checkAssetCap(effectiveTotalAsset, builtLadder.levels[0].assetQty);
    return {
      admitted: false,
      reason: 'asset_cap',
      riskCheck: assetCheck,
      message: `Asset exposure cap reached (${assetCheck.reason || `maxAssetExposure=${config.maxAssetExposure}`}) — cannot place ladder rungs`,
    };
  }

  if (ladder.levels.length === 0) {
    return {
      admitted: false,
      reason: 'empty_ladder',
      message: 'Ladder build produced 0 levels — price may be at or below floor',
    };
  }

  const pendingCounts = orderExecutor.getPendingCounts();
  const currentOpen = pendingCounts.total || 0;
  const requiredSlots = ladder.levels.length + 1; // +1 for TP order
  if (Number.isFinite(config.maxOpenOrders) && currentOpen + requiredSlots > config.maxOpenOrders) {
    logger.warn(`⚠️ [${exchange}] Insufficient order slots for ladder: need ${requiredSlots}, max=${config.maxOpenOrders}, current=${currentOpen}`);
    return {
      admitted: false,
      reason: 'open_orders_limit',
      message: `Insufficient order slots for ladder: need ${requiredSlots}, max=${config.maxOpenOrders}, current=${currentOpen}`,
    };
  }

  return { admitted: true, ladder };
};

/**
 * Synchronize `positionState.pendingLadderOrders` and ladder metadata from the
 * executor after a `cancelAllLadderOrders()` sweep so rungs that failed to
 * cancel (or filled during cancel and await polling) are never dropped.
 *
 * @param {import('../types').RegimePositionState} positionState
 * @param {{getPendingLadderOrders?: () => Array<any>}|null|undefined} orderExecutor
 * @param {{remainingTracked?: number, unbookedFills?: Array<{orderId: string}>}|null|undefined} [cancelResult]
 * @returns {{
 *   remainingOrders: Array<any>,
 *   remainingTracked: number,
 *   unbookedFillIds: Set<string>,
 *   unbookedCount: number,
 *   uncancelledOrders: Array<any>,
 *   uncancelledCount: number,
 *   hasRemaining: boolean,
 *   retainedCount: number,
 * }}
 */
const syncLadderStateAfterCancel = (positionState, orderExecutor, cancelResult = null) => {
  const unbookedFillIds = new Set(
    Array.isArray(cancelResult?.unbookedFills)
      ? cancelResult.unbookedFills.map((u) => u?.orderId).filter(Boolean)
      : []
  );
  const executorRemaining = typeof orderExecutor?.getPendingLadderOrders === 'function'
    ? orderExecutor.getPendingLadderOrders()
    : [];
  const remainingTracked = cancelResult?.remainingTracked != null
    ? Math.max(0, Number(cancelResult.remainingTracked) || 0)
    : executorRemaining.length;

  const existingPending = Array.isArray(positionState.pendingLadderOrders)
    ? positionState.pendingLadderOrders
    : [];
  const existingById = new Map(existingPending.map((o) => [o.orderId, o]));

  /** @type {Map<string, any>} */
  const syncedById = new Map();
  for (const order of executorRemaining) {
    if (!order?.orderId) continue;
    const prev = existingById.get(order.orderId);
    const price = order.price ?? prev?.price ?? 0;
    const sizeUsdc = order.sizeUsdc ?? prev?.sizeUsdc ?? 0;
    const assetQty = order.assetQty ?? order.size ?? prev?.assetQty ?? (price > 0 ? sizeUsdc / price : 0);
    const placedAt = order.placedAt ?? prev?.placedAt;
    syncedById.set(order.orderId, {
      ...(prev || {}),
      orderId: order.orderId,
      price,
      sizeUsdc,
      assetQty,
      ladderIndex: order.ladderIndex ?? prev?.ladderIndex ?? 0,
      ...(placedAt != null ? { placedAt } : {}),
    });
  }

  // Preserve any saved rung carrying an unbooked known partial fill even if
  // the executor already dropped tracking on a cancelled/terminal status.
  for (const prev of existingPending) {
    if (prev?.orderId && !syncedById.has(prev.orderId) && (prev.knownFilledSize || 0) > 0) {
      syncedById.set(prev.orderId, prev);
    }
  }

  const uncancelledOrders = executorRemaining.filter((o) => o?.orderId && !unbookedFillIds.has(o.orderId));
  const uncancelledCount = Math.max(
    uncancelledOrders.length,
    Math.max(0, remainingTracked - unbookedFillIds.size),
  );

  // If a partial/stub executor reported uncancelled remainingTracked > 0
  // without returning rows from getPendingLadderOrders(), preserve prior
  // saved rungs rather than wiping them.
  if (syncedById.size === 0 && uncancelledCount > 0 && existingPending.length > 0) {
    for (const prev of existingPending) {
      if (prev?.orderId) syncedById.set(prev.orderId, prev);
    }
  }

  const nextPending = Array.from(syncedById.values());
  positionState.pendingLadderOrders = nextPending;

  const unbookedCount = unbookedFillIds.size;
  const hasRemaining = remainingTracked > 0 || nextPending.length > 0;
  const retainedCount = Math.max(remainingTracked, nextPending.length);

  if (!hasRemaining) {
    positionState.ladderActive = false;
    positionState.ladderPlacedAt = null;
    positionState.ladderLowerBound = 0;
  } else {
    positionState.ladderActive = true;
    const prices = nextPending.map((o) => o.price).filter((p) => Number.isFinite(p) && p > 0);
    if (prices.length > 0) {
      positionState.ladderLowerBound = Math.min(...prices);
    }
  }

  return {
    remainingOrders: nextPending,
    remainingTracked,
    unbookedFillIds,
    unbookedCount,
    uncancelledOrders,
    uncancelledCount,
    hasRemaining,
    retainedCount,
  };
};

/**
 * Place a planned ladder, run reset/drain guards, and commit state, cash pacing, logs, telemetry, and persistence.
 * @param {{
 *   exchange: string, ctx: {positionState: import('../types').RegimePositionState, marketState: Pick<import('../types').MarketState, 'lastPrice'>, cycleResetGeneration: number},
 *   ladder: import('./ladder-calculator').LadderResult, ladderCalculator: {getSummary: (ladder: import('./ladder-calculator').LadderResult) => string},
 *   orderExecutor: Pick<import('../types').OrderExecutor, 'placeLadderOrders'>,
 *   cashPacing: {noteCommitted: (amount: number) => void}, logger: {info: Function}, tradeEvents: {emitTradeEvent: Function},
 *   isAdmitted: () => boolean, abandonLadderPlacedAcrossReset: (generation: number, label: string) => Promise<boolean>,
 *   abandonLadderPlacedDuringDrain: (placedOrders: Array<any>, label: string) => Promise<boolean>, saveLiveState: () => void, saveCancellation?: (source: string) => boolean,
 *   label: string, logPrefix: string, placedPrefix: string, retainPendingOrders?: boolean, entryModeOverride?: 'ladder'|'reactive'|null, manual?: boolean, isDryRun?: boolean,
 * }} options
 * @returns {Promise<{status: 'placed'|'abandoned_reset'|'abandoned_drain'|'not_admitted'|'empty_orders', result: {orders: Array<any>, failedCount: number, notAdmitted?: boolean, pending?: boolean}, message?: string}>}
 */
const placeAndCommitLadder = async ({
  exchange, ctx, ladder, ladderCalculator, orderExecutor, cashPacing, logger, tradeEvents, isAdmitted,
  abandonLadderPlacedAcrossReset, abandonLadderPlacedDuringDrain, saveLiveState,
  label, logPrefix, placedPrefix, retainPendingOrders = false, entryModeOverride, manual = false, isDryRun = false, saveCancellation,
}) => {
  logger.info(`📊 [${exchange}] ${logPrefix}: ${ladderCalculator.getSummary(ladder)}`);
  const generationAtPlace = ctx.cycleResetGeneration;
  const { positionState } = ctx;
  const previousLadder = {
    ladderActive: positionState.ladderActive,
    ladderPlacedAt: positionState.ladderPlacedAt,
    ladderLowerBound: positionState.ladderLowerBound,
    entryModeOverride: positionState.entryModeOverride,
  };
  /** @type {Set<string>} */
  const batchOrderIds = new Set();
  let acceptedRungs = 0;
  let batchCommitted = false;
  const liveOwnership = {
    onAccepted: (/** @type {import('../types').AcceptedLadderRung} */ rung) => {
      batchOrderIds.add(rung.orderId);
      positionState.pendingLadderOrders = [
        ...(positionState.pendingLadderOrders ?? []).filter(order => order?.orderId && order.orderId !== rung.orderId),
        rung,
      ];
      // A late acceptance still needs an owner, even if its ladder has
      // already been superseded by a cycle reset.
      if (ctx.cycleResetGeneration === generationAtPlace) {
        positionState.ladderActive = true;
        positionState.ladderPlacedAt = rung.placedAt;
        positionState.ladderLowerBound = ladder.lowerBound;
        if (entryModeOverride !== undefined) positionState.entryModeOverride = entryModeOverride;
      }
      acceptedRungs++;
    },
    onEmptyCancel: (/** @type {string} */ orderId) => {
      batchOrderIds.delete(orderId);
      const remaining = (positionState.pendingLadderOrders ?? []).filter(order => order?.orderId && order.orderId !== orderId);
      positionState.pendingLadderOrders = remaining;
      acceptedRungs = Math.max(0, acceptedRungs - 1);
      if (acceptedRungs === 0 && ctx.cycleResetGeneration === generationAtPlace) {
        // All replacements were empty. Restore the retained ladder's
        // metadata, or the pre-placement inactive state.
        Object.assign(positionState, previousLadder);
      }
      // If the batch has already been committed, persist the removal; otherwise
      // the single post-verification batch commit will persist the final state.
      if (batchCommitted) {
        if (saveCancellation) saveCancellation('post-only-ladder-cancel');
        else saveLiveState();
      }
    },
    onBatchCommit: () => {
      try {
        saveLiveState();
        batchCommitted = true;
      } catch (err) {
        positionState.pendingLadderOrders = (positionState.pendingLadderOrders ?? [])
          .filter(order => order?.orderId && !batchOrderIds.has(order.orderId));
        if (ctx.cycleResetGeneration === generationAtPlace) {
          Object.assign(positionState, previousLadder);
        }
        acceptedRungs = 0;
        batchOrderIds.clear();
        throw err;
      }
    },
  };
  const result = await orderExecutor.placeLadderOrders(ladder.levels, { isAdmitted, ...(!isDryRun && liveOwnership) });
  if (await abandonLadderPlacedAcrossReset(generationAtPlace, label)) return { status: 'abandoned_reset', result };
  // A WebSocket fill or cancel can settle a live rung during verification.
  // Only still-owned rungs belong in the drain sweep.
  const pendingIds = new Set(positionState.pendingLadderOrders?.map(order => order?.orderId));
  const drainOrders = isDryRun ? result.orders : result.orders.filter(order => pendingIds.has(order.orderId));
  if (await abandonLadderPlacedDuringDrain(drainOrders, label)) return { status: 'abandoned_drain', result };
  if (result.notAdmitted && result.orders.length === 0) return { status: 'not_admitted', result };
  if (result.orders.length === 0) return { status: 'empty_orders', result };

  if (isDryRun) {
    const placedIds = new Set(result.orders.map(order => order.orderId));
    const retained = retainPendingOrders
      ? (positionState.pendingLadderOrders ?? []).filter(order => order?.orderId && !placedIds.has(order.orderId))
      : [];
    positionState.ladderActive = true;
    positionState.ladderPlacedAt = Date.now();
    positionState.ladderLowerBound = ladder.lowerBound;
    positionState.pendingLadderOrders = [...retained, ...result.orders];
  }
  cashPacing.noteCommitted(result.orders.reduce((sum, o) => sum + (o.sizeUsdc || 0), 0));
  if (isDryRun && entryModeOverride !== undefined) positionState.entryModeOverride = entryModeOverride;

  const message = `${placedPrefix}: ${result.orders.length} levels from ${fmtPrice(ctx.marketState.lastPrice)} to ${fmtPrice(ladder.lowerBound)}${result.failedCount > 0 ? ` (${result.failedCount} failed)` : ''}`;
  logger.info(`📊 [${exchange}] ${message}`);
  tradeEvents.emitTradeEvent('ladder_placed', exchange, `${result.orders.length} levels to ${fmtPrice(ladder.lowerBound)}`, {
    levels: result.orders.length, topPrice: ctx.marketState.lastPrice, bottomPrice: ladder.lowerBound,
    lowerBoundPct: ladder.lowerBoundPct, totalBudget: ladder.totalBudget, failedCount: result.failedCount,
    ...(manual ? { manual: true } : {}),
  });
  if (!batchCommitted) saveLiveState();
  return { status: 'placed', result, message };
};

module.exports = {
  allowsMacroLadderEntries,
  isAthKnown,
  isLadderHistoryLoaded,
  checkLadderCycleAndMacro,
  planAdmittedLadder,
  syncLadderStateAfterCancel,
  placeAndCommitLadder,
};
