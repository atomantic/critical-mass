// @ts-check
/**
 * Position Sizer
 *
 * Calculates entry sizes based on:
 * - Current regime (HARVEST/CAUTION/TREND scale factors)
 * - Liquidity factor based on the price divergence from average cost
 * - Remaining budget cap
 */

const { roundUSDC, roundAsset } = require('./volatility-utils');

/**
 * @typedef {import('../types').RegimeMode} RegimeMode
 * @typedef {import('../types').RegimeStrategyConfig} RegimeStrategyConfig
 * @typedef {import('../types').RegimePositionState} RegimePositionState
 */

/**
 * Create position sizer instance
 * @param {string} exchange - Exchange name
 * @param {RegimeStrategyConfig} config - Configuration
 * @returns {Object} Position sizer instance
 */
const createPositionSizer = (exchange, config) => {
  /**
   * Calculate entry size in USDC
   * @param {Object} params - Sizing parameters
   * @param {RegimeMode} params.regime - Current regime mode
   * @param {number} params.cycleBuys - Current cycle buy count (0-indexed)
   * @param {number} params.totalCostBasis - Current cost basis
   * @param {number} [params.currentPrice] - Current asset price
   * @param {number} [params.avgCostBasis] - Average cost per unit
   * @returns {{sizeUsdc: number, factors: Object}}
   */
  const calculateEntrySize = (params) => {
    const { regime, cycleBuys, totalCostBasis, currentPrice, avgCostBasis } = params;

    // Get regime scale factor
    const regimeScale = getRegimeScale(regime);

    // Get liquidity factor
    const liquidityFactor = calculateLiquidityFactor(cycleBuys, currentPrice, avgCostBasis);

    // Calculate raw size
    let sizeUsdc = config.baseSizeUsdc * regimeScale * liquidityFactor;

    // Check remaining budget (cap at 0 to prevent negative sizes)
    const remainingBudget = Math.max(0, config.maxUsdcDeployed - totalCostBasis);
    sizeUsdc = Math.min(sizeUsdc, remainingBudget);

    // Round to 2 decimals
    sizeUsdc = roundUSDC(sizeUsdc);

    return {
      sizeUsdc,
      factors: {
        base: config.baseSizeUsdc,
        regimeScale,
        liquidityFactor,
        remainingBudget,
        regime,
        cycleBuys,
        currentPrice,
        avgCostBasis,
      },
    };
  };

  /**
   * Get regime scale factor
   * @param {RegimeMode} regime - Current regime
   * @returns {number} Scale factor
   */
  const getRegimeScale = (regime) => {
    switch (regime) {
      case 'HARVEST':
        return config.harvestScale;
      case 'CAUTION':
        return config.cautionScale;
      case 'TREND':
        return config.trendScale;
      default:
        return 1.0;
    }
  };

  /**
   * Calculate liquidity factor
   * @param {number} cycleBuys - Current cycle buy count
   * @param {number} [currentPrice] - Current market price
   * @param {number} [avgCostBasis] - Average cost basis per unit
   * @returns {number} Liquidity factor
   */
  const calculateLiquidityFactor = (cycleBuys, currentPrice, avgCostBasis) => {
    // Divergence-based scaling: scale up when price drops below avg cost
    if (cycleBuys === 0 || !avgCostBasis || !currentPrice || avgCostBasis <= 0 || currentPrice <= 0) {
      return 1.0;
    }

    const divergenceScalePct = config.divergenceScalePct || 5;
    const divergencePct = Math.max(0, (avgCostBasis - currentPrice) / avgCostBasis) * 100;
    const factor = 1 + (divergencePct / divergenceScalePct) * (config.liquidityFactorCap - 1);
    return Math.min(Math.max(factor, 1.0), config.liquidityFactorCap);
  };

  /**
   * Calculate BTC quantity from USDC size and price
   * @param {number} sizeUsdc - Size in USDC
   * @param {number} price - Price per BTC
   * @returns {number} BTC quantity
   */
  const calculateBTCQuantity = (sizeUsdc, price) => {
    if (price <= 0) return 0;
    return roundAsset(sizeUsdc / price);
  };

  /**
   * Calculate take-profit size based on profit-based holdback
   * Recovers full cost basis + (1-holdbackRatio) of profit as USDC
   * Keeps holdbackRatio of profit as BTC appreciation
   *
   * @param {number} totalAsset - Total BTC position
   * @param {number} avgCostBasis - Average cost per BTC
   * @param {number} sellPrice - Target sell price
   * @param {number} [tierHoldbackScale=1.0] - Tier-specific holdback multiplier (higher tiers hold more)
   * @returns {{sellQty: number, holdbackQty: number, profitUsdc: number, profitAssetValue: number}}
   */
  const calculateTakeProfitSize = (totalAsset, avgCostBasis, sellPrice, tierHoldbackScale = 1.0) => {
    const baseHoldback = config.holdbackRatio ?? 0.5;
    const holdbackRatio = Math.min(baseHoldback * tierHoldbackScale, 0.95); // Cap at 95%

    // Calculate profit per BTC and total profit
    const profitPerAsset = sellPrice - avgCostBasis;
    const totalProfit = totalAsset * profitPerAsset;

    // Calculate how much profit to keep as BTC value
    const profitToHoldAsBtcValue = totalProfit * holdbackRatio;

    // Convert that profit value to BTC quantity at sell price
    // A zero ratio is cash-only profit: sell the whole quantity, or a 1e-8
    // holdback would floor a whole baseIncrement off the sell (#2991).
    // Otherwise enforce minimum 1 satoshi holdback — if we can't hold back at
    // least 1 sat, the TP price isn't high enough (caller should raise minTpPct)
    const MIN_HOLDBACK = 0.00000001; // 1 satoshi
    const rawHoldback = profitToHoldAsBtcValue / sellPrice;
    const holdbackQty = holdbackRatio > 0 ? Math.max(roundAsset(rawHoldback), MIN_HOLDBACK) : 0;
    const sellQty = roundAsset(totalAsset - holdbackQty);

    // Calculate actual profit split
    // Cash gained: the sale pays back the whole position cost, so the
    // held-back quantity is zero-cost (matches classifyTpFill's booked pnl).
    const profitUsdc = sellQty * sellPrice - totalAsset * avgCostBasis;
    const profitAssetValue = holdbackQty * sellPrice;  // BTC profit value kept

    return {
      sellQty,
      holdbackQty,
      profitUsdc,
      profitAssetValue,
    };
  };

  return {
    calculateEntrySize,
    calculateBTCQuantity,
    calculateTakeProfitSize,
    getRegimeScale,
    calculateLiquidityFactor,
  };
};

module.exports = {
  createPositionSizer,
};
