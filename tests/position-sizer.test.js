// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createPositionSizer } = require('../src/regime/position-sizer');

// ============================================================================
// Helpers
// ============================================================================

/** Standard config for most tests */
const defaultConfig = () => ({
  ...require('../shared/regime-fields.mjs').REGIME_DEFAULTS,
  baseSizeUsdc: 100,
  maxUsdcDeployed: 5000,
  harvestScale: 0.5,
  cautionScale: 0.75,
  trendScale: 1.5,
  liquidityFactorCap: 3.0,
  divergenceScalePct: 5,
  holdbackRatio: 0.5,
});

/** Convenience: create a sizer with default config */
const makeSizer = (overrides = {}) =>
  createPositionSizer('test-exchange', { ...defaultConfig(), ...overrides });

// ============================================================================
// getRegimeScale
// ============================================================================
describe('getRegimeScale', () => {
  const sizer = makeSizer();

  it('returns harvestScale for HARVEST regime', () => {
    assert.equal(sizer.getRegimeScale('HARVEST'), 0.5);
  });

  it('returns cautionScale for CAUTION regime', () => {
    assert.equal(sizer.getRegimeScale('CAUTION'), 0.75);
  });

  it('returns trendScale for TREND regime', () => {
    assert.equal(sizer.getRegimeScale('TREND'), 1.5);
  });

  it('returns 1.0 for unknown regime', () => {
    assert.equal(sizer.getRegimeScale('UNKNOWN'), 1.0);
  });
});

// ============================================================================
// calculateLiquidityFactor
// ============================================================================
describe('calculateLiquidityFactor', () => {
  const sizer = makeSizer();

  it('returns 1.0 for first entry (cycleBuys=0)', () => {
    const factor = sizer.calculateLiquidityFactor(0, 100000, 100000);
    assert.equal(factor, 1.0);
  });

  it('returns 1.0 when no avgCostBasis provided', () => {
    const factor = sizer.calculateLiquidityFactor(3, 100000, undefined);
    assert.equal(factor, 1.0);
  });

  it('returns 1.0 when price is at avg cost basis', () => {
    const factor = sizer.calculateLiquidityFactor(3, 100000, 100000);
    assert.equal(factor, 1.0);
  });

  it('scales proportionally when price is below avg cost', () => {
    // avgCost=100000, price=97500 => divergence=2.5%, scalePct=5
    // factor = 1 + (2.5/5) * (3.0-1) = 1 + 0.5 * 2 = 2.0
    const factor = sizer.calculateLiquidityFactor(3, 97500, 100000);
    assert.equal(factor, 2.0);
  });

  it('caps at liquidityFactorCap when divergence exceeds scale', () => {
    // avgCost=100000, price=90000 => divergence=10%, scalePct=5
    // factor = 1 + (10/5) * (3.0-1) = 1 + 2 * 2 = 5.0 => capped at 3.0
    const factor = sizer.calculateLiquidityFactor(3, 90000, 100000);
    assert.equal(factor, 3.0);
  });

  it('returns 1.0 when price is above avg cost (no negative divergence)', () => {
    const factor = sizer.calculateLiquidityFactor(3, 105000, 100000);
    assert.equal(factor, 1.0);
  });
});

// ============================================================================
// calculateEntrySize
// ============================================================================
describe('calculateEntrySize', () => {
  it('computes basic size from base * regimeScale * liquidityFactor', () => {
    const sizer = makeSizer();
    const result = sizer.calculateEntrySize({
      regime: 'TREND',
      cycleBuys: 0,
      totalCostBasis: 0,
    });
    // 100 * 1.5 * 1.0 = 150
    assert.equal(result.sizeUsdc, 150);
    assert.equal(result.factors.regimeScale, 1.5);
    assert.equal(result.factors.liquidityFactor, 1.0);
  });

  it('caps size at remaining budget', () => {
    const sizer = makeSizer({ maxUsdcDeployed: 200 });
    const result = sizer.calculateEntrySize({
      regime: 'TREND',
      cycleBuys: 0,
      totalCostBasis: 100,
    });
    // remaining = 200 - 100 = 100, raw = 100 * 1.5 = 150 => capped at 100
    assert.equal(result.sizeUsdc, 100);
    assert.equal(result.factors.remainingBudget, 100);
  });

  it('returns zero when budget is fully exhausted', () => {
    const sizer = makeSizer({ maxUsdcDeployed: 500 });
    const result = sizer.calculateEntrySize({
      regime: 'TREND',
      cycleBuys: 0,
      totalCostBasis: 500,
    });
    assert.equal(result.sizeUsdc, 0);
  });

  it('returns zero when totalCostBasis exceeds maxUsdcDeployed', () => {
    const sizer = makeSizer({ maxUsdcDeployed: 500 });
    const result = sizer.calculateEntrySize({
      regime: 'TREND',
      cycleBuys: 0,
      totalCostBasis: 600,
    });
    // remaining = max(0, 500-600) = 0
    assert.equal(result.sizeUsdc, 0);
  });

  it('rounds sizeUsdc to 2 decimal places', () => {
    // Without avgCostBasis, divergence factor is 1.0
    // 33.33 * 0.75 * 1.0 = 24.9975 => roundUSDC => 25.00
    const sizer = makeSizer({ baseSizeUsdc: 33.33, cautionScale: 0.75 });
    const result = sizer.calculateEntrySize({
      regime: 'CAUTION',
      cycleBuys: 3,
      totalCostBasis: 0,
    });
    assert.equal(result.sizeUsdc, 25);
  });
});

// ============================================================================
// calculateBTCQuantity
// ============================================================================
describe('calculateBTCQuantity', () => {
  const sizer = makeSizer();

  it('calculates correct BTC quantity at a given price', () => {
    // 100 USDC / 100000 price = 0.001 BTC
    assert.equal(sizer.calculateBTCQuantity(100, 100000), 0.001);
  });

  it('returns 0 when price is zero', () => {
    assert.equal(sizer.calculateBTCQuantity(100, 0), 0);
  });

  it('returns 0 when price is negative', () => {
    assert.equal(sizer.calculateBTCQuantity(100, -50000), 0);
  });

  it('rounds to 8 decimal places (satoshi precision)', () => {
    // 1 / 3 = 0.33333333... => 0.33333333
    const qty = sizer.calculateBTCQuantity(1, 3);
    const decimals = qty.toString().split('.')[1]?.length ?? 0;
    assert.ok(decimals <= 8, `Expected at most 8 decimals, got ${decimals}`);
  });

  it('handles very small USDC amounts', () => {
    // 0.01 / 100000 = 0.0000001 BTC = 10 sats
    assert.equal(sizer.calculateBTCQuantity(0.01, 100000), 0.0000001);
  });
});

// ============================================================================
// calculateTakeProfitSize
// ============================================================================
describe('calculateTakeProfitSize', () => {
  it('splits profit between sell and holdback with default holdbackRatio', () => {
    const sizer = makeSizer({ holdbackRatio: 0.5 });
    const result = sizer.calculateTakeProfitSize(0.01, 100000, 110000);

    // profitPerBTC = 10000, totalProfit = 100
    // profitToHoldAsBtcValue = 100 * 0.5 = 50
    // holdbackQty = 50 / 110000 = 0.00045454... => roundBTC => 0.00045455
    // sellQty = 0.01 - 0.00045455 = 0.00954545
    assert.ok(result.sellQty > 0);
    assert.ok(result.holdbackQty > 0);
    assert.ok(result.profitUsdc > 0);
    assert.equal(result.profitAssetValue, result.holdbackQty * 110000);
    assert.ok(Math.abs(result.profitAssetValue - 50) < 0.01);
    // sellQty + holdbackQty should approximate totalBTC (rounding may cause tiny diff)
    const total = result.sellQty + result.holdbackQty;
    assert.ok(Math.abs(total - 0.01) < 0.000001, `sellQty + holdbackQty ~ 0.01: ${total}`);
  });

  it('respects tierHoldbackScale multiplier', () => {
    const sizer = makeSizer({ holdbackRatio: 0.5 });
    const base = sizer.calculateTakeProfitSize(0.01, 100000, 120000, 1.0);
    const scaled = sizer.calculateTakeProfitSize(0.01, 100000, 120000, 1.5);

    // Higher tierHoldbackScale => more holdback => less sell
    assert.ok(scaled.holdbackQty > base.holdbackQty,
      `scaled holdback ${scaled.holdbackQty} > base ${base.holdbackQty}`);
    assert.ok(scaled.sellQty < base.sellQty,
      `scaled sellQty ${scaled.sellQty} < base ${base.sellQty}`);
  });

  it('caps effective holdback ratio at 95%', () => {
    const sizer = makeSizer({ holdbackRatio: 0.8 });
    // tierHoldbackScale=2.0 => 0.8 * 2.0 = 1.6 => capped at 0.95
    const result = sizer.calculateTakeProfitSize(0.01, 100000, 120000, 2.0);
    // Even at 95%, sellQty should still be positive
    assert.ok(result.sellQty > 0, `sellQty should be > 0: ${result.sellQty}`);
    assert.ok(result.holdbackQty > 0, `holdbackQty should be > 0: ${result.holdbackQty}`);
  });

  it('enforces minimum 1 satoshi holdback', () => {
    // Create conditions where raw holdback would round to 0
    // Very low profit, very high sell price => profitToHoldAsBtcValue is tiny
    const sizer = makeSizer({ holdbackRatio: 0.01 });
    const result = sizer.calculateTakeProfitSize(0.00000100, 100000, 100001, 1.0);
    // holdbackQty should be at least 1 satoshi
    assert.ok(result.holdbackQty >= 0.00000001,
      `holdbackQty >= 1 sat: ${result.holdbackQty}`);
  });

  it('holds back nothing when holdbackRatio is 0, whatever the tier scale', () => {
    const sizer = makeSizer({ holdbackRatio: 0 });
    const result = sizer.calculateTakeProfitSize(100, 0.1, 0.11, 1.5);
    assert.equal(result.holdbackQty, 0);
    assert.equal(result.sellQty, 100);
  });

  it('handles zero profit (sell price equals cost basis)', () => {
    const sizer = makeSizer({ holdbackRatio: 0.5 });
    const result = sizer.calculateTakeProfitSize(0.01, 100000, 100000);
    // profitPerBTC = 0, so holdback of profit=0 but min 1 sat holdback applies
    assert.ok(result.holdbackQty >= 0.00000001);
  });
});

// ============================================================================
// Integration / cross-function tests
// ============================================================================
describe('Integration: full sizing workflow', () => {
  it('converts the calculated entry size to BTC', () => {
    const sizer = makeSizer();
    const entry = sizer.calculateEntrySize({
      regime: 'TREND',
      cycleBuys: 0,
      totalCostBasis: 0,
    });
    const btcQty = sizer.calculateBTCQuantity(entry.sizeUsdc, 100000);
    // 150 USDC / 100000 = 0.0015 BTC
    assert.equal(btcQty, 0.0015);
  });

  it('sizes up when price drops below avg cost basis', () => {
    const sizer = makeSizer({ liquidityFactorCap: 2.0, divergenceScalePct: 5 });
    // First entry: no avg cost, factor=1.0
    const first = sizer.calculateEntrySize({
      regime: 'HARVEST',
      cycleBuys: 0,
      totalCostBasis: 0,
    });
    assert.equal(first.factors.liquidityFactor, 1.0);

    // Second entry: price at avg cost, factor=1.0
    const atCost = sizer.calculateEntrySize({
      regime: 'HARVEST',
      cycleBuys: 1,
      totalCostBasis: 50,
      currentPrice: 100000,
      avgCostBasis: 100000,
    });
    assert.equal(atCost.factors.liquidityFactor, 1.0);

    // Third entry: price 5% below avg, factor=2.0 (capped)
    const belowCost = sizer.calculateEntrySize({
      regime: 'HARVEST',
      cycleBuys: 2,
      totalCostBasis: 100,
      currentPrice: 95000,
      avgCostBasis: 100000,
    });
    assert.equal(belowCost.factors.liquidityFactor, 2.0);
    assert.ok(belowCost.sizeUsdc > atCost.sizeUsdc,
      `Below-cost size ${belowCost.sizeUsdc} > at-cost size ${atCost.sizeUsdc}`);
  });
});
