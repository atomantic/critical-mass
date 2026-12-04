// @ts-check
/**
 * APY Calculator
 *
 * Pure calculation module for APY metrics and tracking initialization.
 * Extracted from regime-engine.js for modularity.
 */

const { roundAsset, roundUSDC } = require('./volatility-utils');
const { createContextLogger } = require('./logger');
const { DEFAULT_MAX_USDC_DEPLOYED } = require('./fund-defaults');
const { resolveDepositedCapital } = require('./deposited-capital');

/**
 * Value the held position at a price — the one formula every surface uses.
 *
 * The held position is Σ body.assetQty and Σ body.costBasis (the values
 * syncPositionState keeps in totalAsset/totalCostBasis). A position with no
 * bodies (legacy core state) stores its quantity and cost directly in
 * totalAsset/totalCostBasis. Reserves (realizedAssetPnL) are not part of it:
 * they are zero-cost and valued separately.
 *
 * @param {{celestialBodies?: Array<{assetQty?: number, costBasis?: number}>, totalAsset?: number, totalCostBasis?: number}|null|undefined} position
 * @param {number|null|undefined} price
 * @returns {{qty: number, cost: number, unrealizedPnL: number}}
 */
const valueHeldPosition = (position, price) => {
  const bodies = position?.celestialBodies || [];
  const qty = bodies.length > 0
    ? bodies.reduce((sum, b) => sum + (b.assetQty || 0), 0)
    : (position?.totalAsset || 0);
  const cost = bodies.length > 0
    ? bodies.reduce((sum, b) => sum + (b.costBasis || 0), 0)
    : (position?.totalCostBasis || 0);
  const mark = Number(price) || 0;
  const unrealizedPnL = qty > 0 && mark > 0 ? roundUSDC(qty * mark - cost) : 0;
  return { qty, cost, unrealizedPnL };
};

/**
 * Calculate APY and return metrics.
 *
 * Glossary (capital fields are unfortunately overloaded — fixing names
 * elsewhere is a bigger refactor, so each is documented here):
 *   - depositedCapital: USD the user actually moved into the bot. The
 *     denominator for ALL return percentages — this is your principal.
 *   - maxUsdcDeployed: budget cap the bot can deploy at any time. May exceed
 *     depositedCapital if the user has authorized leveraging realized profits.
 *   - initialCapital, originalCapital, currentCapital: legacy aliases kept
 *     for compatibility; do not use for new computations.
 *
 * Return decomposition:
 *   - realizedReturn (USD): position.realizedPnL — proceeds − cost on sells
 *     already executed. Locked in.
 *   - unrealizedReturn (USD): the held position's unrealized P&L
 *     (valueHeldPosition: Σ body qty × price − Σ body cost) plus reserves ×
 *     price (reserves are zero-cost). Moves with the market; not yet locked in.
 *   - totalReturn = realizedReturn + unrealizedReturn — the user's true
 *     economic gain over the principal.
 *
 * Old totalLiquidValue (= realizedPnL + reserves_value_at_current_price)
 * double-counted reserves: it treated the full market value of held BTC as
 * "return" instead of subtracting the cost the bot paid for that BTC.
 *
 * APY math: time-weighted compounding. Given a total return r over t years,
 * APY = (1 + r)^(1/t) − 1. The old form (1 + r/t/365)^365 conflated
 * "extrapolate daily return" with "compound it daily" — and could only be
 * tamed by a 10%/day clamp and a 99,999% APY ceiling.
 *
 * @param {Object} positionState - Current position state
 * @param {Object} config - Regime config
 * @param {Object} marketState - Current market state
 * @returns {Object} APY metrics
 */
const calculateApyMetrics = (positionState, config, marketState) => {
  const now = Date.now();
  const startTime = positionState.engineStartTime;
  const maxUsdcDeployed = config.maxUsdcDeployed || DEFAULT_MAX_USDC_DEPLOYED;
  const realizedReturn = positionState.realizedPnL || 0;

  const autoDerivedCapital = Math.max(0, roundUSDC(maxUsdcDeployed - realizedReturn));
  const depositedCapital = resolveDepositedCapital(positionState, config) || autoDerivedCapital;

  const initialCapital = positionState.initialCapital || config.maxUsdcDeployed || DEFAULT_MAX_USDC_DEPLOYED;

  // Cost basis of currently-held position (bodies + reserves).
  const bodyCost = (positionState.celestialBodies || [])
    .reduce((sum, b) => sum + (b.costBasis || 0), 0);
  const pendingEntryCost = (positionState.pendingEntryOrders || [])
    .reduce((sum, o) => sum + (o.sizeUsdc || 0), 0);
  const pendingLadderCost = (positionState.pendingLadderOrders || [])
    .reduce((sum, o) => sum + (o.sizeUsdc || 0), 0);
  const additionalCycleCost = Math.max(0, (positionState.totalCostBasis || 0) - bodyCost);
  const deployedInPosition = bodyCost + pendingEntryCost + pendingLadderCost + additionalCycleCost;
  const availableCapital = Math.max(0, maxUsdcDeployed - deployedInPosition);
  const currentPrice = marketState.lastPrice || 0;

  // Legacy aliases
  const currentCapital = maxUsdcDeployed;
  const deployedCapital = deployedInPosition;
  const originalCapital = depositedCapital;

  // Asset breakdown: position split into "held in bodies" vs "reserves".
  // Reserves are zero-cost (their cost is implicitly written off,
  // docs/pnl-architecture.md), so their whole market value is return.
  const reservesQty = positionState.realizedAssetPnL || 0;
  const held = valueHeldPosition(positionState, currentPrice);
  const activeQty = held.qty;
  const totalHeldQty = reservesQty + activeQty;
  const assetValueUsd = reservesQty * currentPrice;  // legacy field — "what reserves are worth now"

  // Without a usable price, open inventory marks to $0 and the whole cost basis
  // would read as a loss (-100% return / APY). Report no unrealized P&L instead.
  const priceAvailable = currentPrice > 0;
  const priceUnknown = !priceAvailable && (totalHeldQty > 0 || held.cost > 0);
  // The held position is valued exactly as the engine tick values it, so APY,
  // Overview, Cost Basis and the position card all agree.
  const unrealizedReturn = priceUnknown ? 0 : held.unrealizedPnL + assetValueUsd;

  // Total economic return over principal: realized + unrealized.
  const totalReturn = realizedReturn + unrealizedReturn;
  // Legacy "totalLiquidValue" — kept for compatibility with consumers that
  // expect realized USD + market value of reserves. Marked deprecated.
  const totalLiquidValue = realizedReturn + assetValueUsd;

  const denom = depositedCapital || initialCapital || 1;

  const hasEnoughData = Boolean(startTime && now - startTime >= 24 * 60 * 60 * 1000);
  // Projections need both enough history and a price to value open inventory.
  const canProject = hasEnoughData && !priceUnknown;

  // Zero return template
  const zeroMetrics = {
    engineStartTime: startTime,
    depositedCapital, maxUsdcDeployed, deployedInPosition, availableCapital,
    originalCapital, initialCapital, currentCapital, deployedCapital,
    elapsedMs: startTime ? now - startTime : 0,
    elapsedDays: 0,
    totalUsdcReturn: 0, totalUsdcReturnPercent: 0, estimatedDailyUsdc: 0,
    totalAssetReturn: 0, assetValueUsd: 0, estimatedDailyAsset: 0,
    totalLiquidValue: 0, totalLiquidValuePercent: 0,
    realizedReturn: 0, realizedReturnPercent: 0,
    unrealizedReturn: 0, unrealizedReturnPercent: 0,
    totalReturn: 0, totalReturnPercent: 0,
    dailyReturnPercent: 0, estimatedAnnualReturn: 0, estimatedApy: 0,
    cyclesPerDay: 0, avgPnlPerCycle: 0,
    isApyClamped: false,
    priceAvailable,
    projectionReady: hasEnoughData,
  };

  if (!startTime || (realizedReturn === 0 && reservesQty === 0 && activeQty === 0)) {
    return zeroMetrics;
  }

  const elapsedMs = now - startTime;
  const elapsedDays = elapsedMs / (1000 * 60 * 60 * 24);

  const realizedReturnPercent = (realizedReturn / denom) * 100;
  const unrealizedReturnPercent = (unrealizedReturn / denom) * 100;
  const totalReturnPercent = (totalReturn / denom) * 100;
  const totalLiquidValuePercent = (totalLiquidValue / denom) * 100;
  const totalUsdcReturnPercent = realizedReturnPercent; // legacy alias

  // Time-weighted APY: if return r over y years, APY = (1+r)^(1/y) − 1.
  // Uses totalReturnPercent (realized + unrealized) as the basis since that's
  // the economically meaningful return rate.
  let estimatedApy = 0;
  let isApyClamped = false;
  if (canProject && elapsedDays > 0) {
    const yearsFraction = elapsedDays / 365;
    const totalReturnFraction = totalReturnPercent / 100;
    // Loss case: -100% return floors at -100% APY (can't lose more than principal).
    if (totalReturnFraction <= -1) {
      estimatedApy = -100;
    } else {
      const rawApy = (Math.pow(1 + totalReturnFraction, 1 / yearsFraction) - 1) * 100;
      isApyClamped = rawApy > 99999;
      estimatedApy = Math.min(Math.max(rawApy, -100), 99999);
    }
  }

  // Linear daily/annual extrapolation — useful as a "current run rate" but
  // doesn't compound. Always shown alongside estimatedApy for context.
  const dailyReturnPercent = canProject && elapsedDays > 0
    ? totalReturnPercent / elapsedDays
    : 0;
  const estimatedAnnualReturn = canProject ? dailyReturnPercent * 365 : 0;

  const cyclesPerDay = hasEnoughData && elapsedDays > 0
    ? positionState.cyclesCompleted / elapsedDays
    : 0;

  const avgPnlPerCycle = positionState.cyclesCompleted > 0
    ? realizedReturn / positionState.cyclesCompleted
    : 0;

  const estimatedDailyUsdc = hasEnoughData && elapsedDays > 0 ? realizedReturn / elapsedDays : 0;
  const estimatedDailyAsset = hasEnoughData && elapsedDays > 0 ? reservesQty / elapsedDays : 0;
  const estimatedDailyLiquid = canProject && elapsedDays > 0 ? totalReturn / elapsedDays : 0;

  return {
    engineStartTime: startTime,
    depositedCapital: roundUSDC(depositedCapital),
    maxUsdcDeployed: roundUSDC(maxUsdcDeployed),
    deployedInPosition: roundUSDC(deployedInPosition),
    availableCapital: roundUSDC(availableCapital),
    originalCapital: roundUSDC(originalCapital),
    initialCapital: roundUSDC(initialCapital),
    currentCapital: roundUSDC(currentCapital),
    deployedCapital: roundUSDC(deployedCapital),
    elapsedMs,
    elapsedDays: roundUSDC(elapsedDays * 100) / 100,
    // Realized: locked-in USD profit (paired sells in the ledger).
    realizedReturn: roundUSDC(realizedReturn),
    realizedReturnPercent: roundUSDC(realizedReturnPercent * 100) / 100,
    // Unrealized: market value − cost basis of currently-held BTC.
    unrealizedReturn: roundUSDC(unrealizedReturn),
    unrealizedReturnPercent: roundUSDC(unrealizedReturnPercent * 100) / 100,
    // Total economic return: realized + unrealized.
    totalReturn: roundUSDC(totalReturn),
    totalReturnPercent: roundUSDC(totalReturnPercent * 100) / 100,
    // Legacy aliases (do not use for new code — see top-of-file comment).
    totalUsdcReturn: roundUSDC(realizedReturn),
    totalUsdcReturnPercent: roundUSDC(realizedReturnPercent * 100) / 100,
    totalAssetReturn: roundAsset(reservesQty),
    assetValueUsd: roundUSDC(assetValueUsd),
    totalLiquidValue: roundUSDC(totalLiquidValue),
    totalLiquidValuePercent: roundUSDC(totalLiquidValuePercent * 100) / 100,
    estimatedDailyUsdc: roundUSDC(estimatedDailyUsdc),
    estimatedDailyAsset: roundAsset(estimatedDailyAsset),
    estimatedDailyLiquid: roundUSDC(estimatedDailyLiquid),
    dailyReturnPercent: roundUSDC(dailyReturnPercent * 100) / 100,
    estimatedAnnualReturn: roundUSDC(estimatedAnnualReturn * 100) / 100,
    estimatedApy: roundUSDC(estimatedApy * 100) / 100,
    isApyClamped,
    priceAvailable,
    projectionReady: canProject,
    cyclesPerDay: roundUSDC(cyclesPerDay * 100) / 100,
    avgPnlPerCycle: roundUSDC(avgPnlPerCycle),
  };
};

/**
 * Single writer for the APY start-of-tracking fields. Moves engineStartTime back
 * to `earliestTime` when the engine has no start or started later, and seeds
 * initialCapital/originalCapital. Never touches depositedCapital (callers finish
 * that with ensureDepositedCapital) and never overwrites an existing originalCapital.
 * @param {Object} positionState - Position state (mutated in place)
 * @param {Object} config - Regime config
 * @param {number} earliestTime - Earliest fill/order timestamp (ms)
 * @returns {boolean} true when the start time was moved back
 */
const backfillEngineStart = (positionState, config, earliestTime) => {
  if (positionState.engineStartTime && positionState.engineStartTime <= earliestTime) return false;
  positionState.engineStartTime = earliestTime;
  positionState.initialCapital = config.maxUsdcDeployed || DEFAULT_MAX_USDC_DEPLOYED;
  // Only set originalCapital if not already set (preserve true starting value)
  if (!positionState.originalCapital) {
    positionState.originalCapital = positionState.initialCapital;
  }
  return true;
};

/**
 * Initialize APY tracking if not already set
 * Backfills start time from existing filled orders if available
 * @param {Object} positionState - Position state (mutated in place)
 * @param {Object} config - Regime config
 * @param {string} exchange - Exchange name
 * @param {Function} [getFilledOrders] - Function to get filled orders from executor
 * @param {string} [productId] - Trading pair ID
 */
const initializeApyTracking = (positionState, config, exchange, getFilledOrders, productId) => {
  const logger = createContextLogger({ exchange, pair: productId });
  const filledOrders = getFilledOrders ? getFilledOrders() : [];
  let earliestOrderTime = Infinity;

  if (filledOrders.length > 0) {
    earliestOrderTime = filledOrders.reduce((earliest, order) => {
      const orderTime = order.placedAt || order.filledAt;
      return orderTime < earliest ? orderTime : earliest;
    }, Infinity);
  }

  const ensureDepositedCapital = () => {
    if (!positionState.depositedCapital || positionState.depositedCapital === 0) {
      const maxUsdc = config.maxUsdcDeployed || DEFAULT_MAX_USDC_DEPLOYED;
      const profits = positionState.realizedPnL || 0;
      positionState.depositedCapital = resolveDepositedCapital(positionState, config)
        || roundUSDC(Math.max(0, maxUsdc - profits));
    }
  };

  const logTrackingState = (trackingMode, message) => {
    logger.info(message, {
      trackingMode,
      depositedCapital: positionState.depositedCapital,
      maxUsdcDeployed: config.maxUsdcDeployed,
      engineStartTime: positionState.engineStartTime,
    });
  };

  if (earliestOrderTime !== Infinity && backfillEngineStart(positionState, config, earliestOrderTime)) {
    ensureDepositedCapital();
    logTrackingState(
      'backfilled',
      `📊 [${exchange}] APY tracking backfilled: deposited=$${Number(positionState.depositedCapital).toFixed(2)} max=$${Number(config.maxUsdcDeployed).toFixed(2)}`
    );
    return;
  }

  if (earliestOrderTime !== Infinity || positionState.engineStartTime) {
    if (!positionState.originalCapital) {
      positionState.originalCapital = positionState.initialCapital || config.maxUsdcDeployed || DEFAULT_MAX_USDC_DEPLOYED;
    }
    ensureDepositedCapital();
    logTrackingState(
      'restored',
      `📊 [${exchange}] APY tracking restored: deposited=$${Number(positionState.depositedCapital).toFixed(2)} max=$${Number(config.maxUsdcDeployed).toFixed(2)}`
    );
    return;
  }

  positionState.engineStartTime = Date.now();
  positionState.initialCapital = config.maxUsdcDeployed || DEFAULT_MAX_USDC_DEPLOYED;
  positionState.originalCapital = positionState.initialCapital;
  positionState.depositedCapital = positionState.initialCapital;
  logTrackingState(
    'fresh',
    `📊 [${exchange}] APY tracking started fresh: deposited=$${Number(positionState.depositedCapital).toFixed(2)}`
  );
};

module.exports = { valueHeldPosition, calculateApyMetrics, initializeApyTracking, backfillEngineStart };
