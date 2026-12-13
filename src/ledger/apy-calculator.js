// @ts-check
/**
 * APY Calculator
 *
 * Pure calculation module for APY metrics and tracking initialization.
 * Extracted from regime-engine.js for modularity.
 */

const { roundAsset, roundUSDC } = require('../regime/volatility-utils');
const { createContextLogger } = require('../logger');
const { DEFAULT_MAX_USDC_DEPLOYED } = require('../config/config-schema');
const { resolveDepositedCapital, averageDepositedCapital, recordCapitalChange } = require('./deposited-capital');
const { cashRealizedPnL } = require('./fill-ledger-realized');
const { unrealizedAt } = require('../../shared/mark-to-market.mjs');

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
  const marked = unrealizedAt(qty, cost, price);
  const unrealizedPnL = marked == null ? 0 : roundUSDC(marked);
  return { qty, cost, unrealizedPnL };
};

/**
 * Capital figures every return percentage is measured against.
 *
 * @param {Object} positionState
 * @param {Object} config
 * @returns {{maxUsdcDeployed: number, depositedCapital: number, initialCapital: number}}
 */
const resolveCapitalBasis = (positionState, config) => {
  const maxUsdcDeployed = config.maxUsdcDeployed || DEFAULT_MAX_USDC_DEPLOYED;
  const autoDerivedCapital = Math.max(0, roundUSDC(maxUsdcDeployed - (positionState.realizedPnL || 0)));
  const depositedCapital = resolveDepositedCapital(positionState, config) || autoDerivedCapital;
  const initialCapital = positionState.initialCapital || config.maxUsdcDeployed || DEFAULT_MAX_USDC_DEPLOYED;
  return { maxUsdcDeployed, depositedCapital, initialCapital };
};

/** Below this many days the APY is annualised linearly; compounding short windows is noise (#3054). */
const COMPOUND_MIN_DAYS = 30;

/**
 * End of the window every time-based figure is measured over: the close time of
 * a closed fund (so its figures stop moving), otherwise now.
 *
 * @param {{lifecycle?: string, lifecycleChangedAt?: number|null}} positionState
 * @returns {number}
 */
const resolveWindowEnd = (positionState) =>
  (positionState.lifecycle === 'closed' && positionState.lifecycleChangedAt) || Date.now();

/**
 * Return decomposition (pure, unrounded):
 *   - realizedReturn (USD): cash gained on sells already executed — net
 *     proceeds − what was spent on buys + the open bodies' cost
 *     (cashRealizedPnL). Locked in.
 *   - unattributedReturn (USD): realizedReturn − position.realizedPnL, the
 *     part no single sale accounts for because older buy links were lost.
 *   - unrealizedReturn (USD): the held position's unrealized P&L
 *     (valueHeldPosition: Σ body qty × price − Σ body cost) plus reserves ×
 *     price (reserves are zero-cost). Moves with the market; not yet locked in.
 *   - totalReturn = realizedReturn + unrealizedReturn — the user's true
 *     economic gain over the principal.
 *   - Percentages are over depositedCapital (falling back to initialCapital).
 *     When the fund recorded deposit/withdrawal changes (capitalHistory, #2920)
 *     they are over the time-weighted average principal since engineStartTime
 *     instead, reported as averageCapital; without history the key is absent
 *     and nothing differs.
 *   - priceUnknown: there is open inventory but no usable price. Open inventory
 *     would mark to $0 and the whole cost basis would read as a loss, so
 *     unrealizedReturn is reported as 0 instead.
 *
 * @param {Object} positionState
 * @param {Object} config
 * @param {Object} marketState
 * @returns {{realizedReturn: number, unattributedReturn: number, unrealizedReturn: number, totalReturn: number,
 *   realizedReturnPercent: number, unrealizedReturnPercent: number,
 *   totalReturnPercent: number, reservesValue: number, priceUnknown: boolean, capitalBasis: number,
 *   averageCapital?: number}}
 */
const decomposeReturns = (positionState, config, marketState) => {
  const { depositedCapital, initialCapital } = resolveCapitalBasis(positionState, config);
  const currentPrice = marketState?.lastPrice || 0;
  // Reserves are zero-cost (the sale that created them paid back their
  // cost, docs/pnl-architecture.md), so their whole market value is return.
  const reservesQty = positionState.realizedAssetPnL || 0;
  const held = valueHeldPosition(positionState, currentPrice);
  // Cash gained, read off the ledger and the open bodies' cost, so it is
  // right even where an older sale lost its buy links. The per-sale figures
  // sum to position.realizedPnL; the difference is unattributedReturn.
  const realizedReturn = cashRealizedPnL(positionState, held);
  const unattributedReturn = roundUSDC(realizedReturn - (positionState.realizedPnL || 0));
  const priceUnknown = !(currentPrice > 0) && (reservesQty !== 0 || held.qty > 0 || held.cost > 0);
  const reservesValue = priceUnknown ? 0 : reservesQty * currentPrice;
  // The held position is valued exactly as the engine tick values it, so APY,
  // Overview, Cost Basis and the position card all agree.
  const unrealizedReturn = priceUnknown ? 0 : held.unrealizedPnL + reservesValue;
  const totalReturn = realizedReturn + unrealizedReturn;
  const capitalBasis = depositedCapital || initialCapital;
  const averageCapital = averageDepositedCapital(
    positionState.capitalHistory, positionState.engineStartTime, resolveWindowEnd(positionState), depositedCapital
  );
  const denom = averageCapital || capitalBasis || 1;
  return {
    ...(averageCapital ? { averageCapital: roundUSDC(averageCapital) } : {}),
    realizedReturn,
    unattributedReturn,
    unrealizedReturn,
    totalReturn,
    reservesValue,
    capitalBasis,
    realizedReturnPercent: (realizedReturn / denom) * 100,
    unrealizedReturnPercent: (unrealizedReturn / denom) * 100,
    totalReturnPercent: (totalReturn / denom) * 100,
    priceUnknown,
  };
};

/**
 * Calculate APY and return metrics. Returns exactly the keys the admin reads.
 *
 * Glossary (capital fields are unfortunately overloaded — fixing names
 * elsewhere is a bigger refactor, so each is documented here):
 *   - depositedCapital: USD the user actually moved into the bot. The
 *     denominator for ALL return percentages — this is your principal.
 *   - maxUsdcDeployed: budget cap the bot can deploy at any time. May exceed
 *     depositedCapital if the user has authorized leveraging realized profits.
 *   - initialCapital: legacy starting capital; only a fallback denominator.
 *
 * APY math over decomposeReturns().totalReturnPercent. From COMPOUND_MIN_DAYS
 * (apyBasis 'compound'), total return r over t years gives APY = (1 + r)^(1/t) − 1.
 * Below it (apyBasis 'simple') the return is annualised linearly, r × 365 / days,
 * and is not floored at -100%. The window ends at close for a closed fund.
 *
 * @param {Object} positionState - Current position state
 * @param {Object} config - Regime config
 * @param {Object} marketState - Current market state
 * @returns {Object} APY metrics
 */
const calculateApyMetrics = (positionState, config, marketState) => {
  const windowEnd = resolveWindowEnd(positionState);
  const startTime = positionState.engineStartTime;
  const { maxUsdcDeployed, depositedCapital, initialCapital } = resolveCapitalBasis(positionState, config);
  const { realizedReturn, unattributedReturn, unrealizedReturn, totalReturn, reservesValue, priceUnknown, capitalBasis, totalReturnPercent, averageCapital } =
    decomposeReturns(positionState, config, marketState);
  /** @type {import('../types').StatusReturns} */
  const returns = {
    realizedReturn, unattributedReturn, unrealizedReturn, totalReturn, reservesValue, priceUnknown, capitalBasis,
    ...(averageCapital ? { averageCapital } : {}),
  };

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

  const reservesQty = positionState.realizedAssetPnL || 0;
  const activeQty = valueHeldPosition(positionState, marketState?.lastPrice || 0).qty;

  const hasEnoughData = Boolean(startTime && windowEnd - startTime >= 24 * 60 * 60 * 1000);
  // Projections need both enough history and a price to value open inventory.
  const canProject = hasEnoughData && !priceUnknown;

  // Zero return template
  const zeroMetrics = {
    ...returns,
    engineStartTime: startTime,
    depositedCapital, maxUsdcDeployed, deployedInPosition, availableCapital,
    initialCapital,
    elapsedDays: 0,
    estimatedDailyUsdc: 0,
    estimatedDailyAsset: 0,
    estimatedApy: 0,
    apyBasis: 'compound',
    cyclesPerDay: 0,
    isApyClamped: false,
    projectionReady: hasEnoughData,
  };

  if (!startTime || (realizedReturn === 0 && reservesQty === 0 && activeQty === 0)) {
    return zeroMetrics;
  }

  const elapsedDays = (windowEnd - startTime) / (1000 * 60 * 60 * 24);
  const apyBasis = elapsedDays < COMPOUND_MIN_DAYS ? 'simple' : 'compound';

  // totalReturnPercent (realized + unrealized) is the economically meaningful
  // return rate.
  let estimatedApy = 0;
  let isApyClamped = false;
  if (canProject && elapsedDays > 0) {
    let rawApy;
    if (apyBasis === 'simple') {
      rawApy = totalReturnPercent * 365 / elapsedDays;
    } else {
      // A loss of the whole principal or more cannot compound: -100% APY.
      const growth = Math.max(0, 1 + totalReturnPercent / 100);
      rawApy = (Math.pow(growth, 365 / elapsedDays) - 1) * 100;
    }
    isApyClamped = rawApy > 99999;
    estimatedApy = Math.min(rawApy, 99999);
  }

  const cyclesPerDay = hasEnoughData && elapsedDays > 0
    ? positionState.cyclesCompleted / elapsedDays
    : 0;

  const estimatedDailyUsdc = hasEnoughData && elapsedDays > 0 ? realizedReturn / elapsedDays : 0;
  const estimatedDailyAsset = hasEnoughData && elapsedDays > 0 ? reservesQty / elapsedDays : 0;

  return {
    ...returns,
    engineStartTime: startTime,
    depositedCapital: roundUSDC(depositedCapital),
    maxUsdcDeployed: roundUSDC(maxUsdcDeployed),
    deployedInPosition: roundUSDC(deployedInPosition),
    availableCapital: roundUSDC(availableCapital),
    initialCapital: roundUSDC(initialCapital),
    elapsedDays: roundUSDC(elapsedDays * 100) / 100,
    estimatedDailyUsdc: roundUSDC(estimatedDailyUsdc),
    estimatedDailyAsset: roundAsset(estimatedDailyAsset),
    estimatedApy: roundUSDC(estimatedApy * 100) / 100,
    isApyClamped,
    apyBasis,
    projectionReady: canProject,
    cyclesPerDay: roundUSDC(cyclesPerDay * 100) / 100,
  };
};

/**
 * Moves engineStartTime back to `earliestTime` when the engine has no start or
 * started later. The current deployment budget is only a legacy APY fallback
 * because it can already include profits from historical fills.
 * @param {Object} positionState - Position state (mutated in place)
 * @param {Object} config - Regime config
 * @param {number} earliestTime - Earliest fill/order timestamp (ms)
 * @returns {boolean} true when the start time was moved back
 */
const backfillEngineStart = (positionState, config, earliestTime) => {
  if (positionState.engineStartTime && positionState.engineStartTime <= earliestTime) return false;
  positionState.engineStartTime = earliestTime;
  positionState.initialCapital = config.maxUsdcDeployed || DEFAULT_MAX_USDC_DEPLOYED;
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

  if (!positionState.depositedCapital) {
    const prevPrincipal = resolveDepositedCapital(positionState, config);
    positionState.depositedCapital = resolveCapitalBasis(positionState, config).depositedCapital;
    // Only an auto-derived value changes the principal in effect (#3053).
    recordCapitalChange(positionState, prevPrincipal, positionState.depositedCapital);
  }

  const logTrackingState = (trackingMode, message) => {
    logger.info(message, {
      trackingMode,
      depositedCapital: positionState.depositedCapital,
      maxUsdcDeployed: config.maxUsdcDeployed,
      engineStartTime: positionState.engineStartTime,
    });
  };

  if (earliestOrderTime !== Infinity && backfillEngineStart(positionState, config, earliestOrderTime)) {
    logTrackingState(
      'backfilled',
      `📊 [${exchange}] APY tracking backfilled: deposited=$${Number(positionState.depositedCapital).toFixed(2)} max=$${Number(config.maxUsdcDeployed).toFixed(2)}`
    );
    return;
  }

  if (earliestOrderTime !== Infinity || positionState.engineStartTime) {
    logTrackingState(
      'restored',
      `📊 [${exchange}] APY tracking restored: deposited=$${Number(positionState.depositedCapital).toFixed(2)} max=$${Number(config.maxUsdcDeployed).toFixed(2)}`
    );
    return;
  }

  positionState.engineStartTime = Date.now();
  positionState.initialCapital = config.maxUsdcDeployed || DEFAULT_MAX_USDC_DEPLOYED;
  if (!positionState.originalCapital && !positionState.realizedPnL) {
    positionState.originalCapital = positionState.depositedCapital;
  }
  logTrackingState(
    'fresh',
    `📊 [${exchange}] APY tracking started fresh: deposited=$${Number(positionState.depositedCapital).toFixed(2)}`
  );
};

module.exports = { valueHeldPosition, decomposeReturns, calculateApyMetrics, initializeApyTracking, backfillEngineStart };
