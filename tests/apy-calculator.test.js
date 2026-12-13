// @ts-check
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { calculateApyMetrics, decomposeReturns, initializeApyTracking, backfillEngineStart, valueHeldPosition } = require('../src/ledger/apy-calculator');

// Helpers
const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

const basePositionState = () => ({
  engineStartTime: null,
  realizedPnL: 0,
  realizedAssetPnL: 0,
  totalCostBasis: 0,
  initialCapital: 0,
  depositedCapital: 0,
  originalCapital: 0,
  cyclesCompleted: 0,
});

const baseConfig = () => ({
  maxUsdcDeployed: 10000,
  depositedCapital: 0,
});

const baseMarketState = () => ({
  lastPrice: 100000,
});

// Keep the APY and return status fields identical in both metrics paths.
const APY_KEYS = [
  'apyBasis', 'availableCapital', 'capitalBasis', 'cyclesPerDay', 'depositedCapital', 'deployedInPosition',
  'elapsedDays', 'engineStartTime', 'estimatedApy', 'estimatedDailyAsset',
  'estimatedDailyUsdc', 'initialCapital', 'isApyClamped', 'maxUsdcDeployed',
  'priceUnknown', 'projectionReady', 'realizedReturn', 'reservesValue', 'totalReturn', 'unattributedReturn', 'unrealizedReturn',
].sort();

// ============================================================================
// calculateApyMetrics
// ============================================================================
describe('calculateApyMetrics', () => {

  it('returns exactly the keys the admin reads, for the zero template and a funded state', () => {
    const zero = calculateApyMetrics(basePositionState(), baseConfig(), baseMarketState());
    assert.deepEqual(Object.keys(zero).sort(), APY_KEYS);

    const funded = basePositionState();
    funded.engineStartTime = Date.now() - 5 * MS_PER_DAY;
    funded.realizedPnL = 50;
    funded.cyclesCompleted = 10;
    assert.deepEqual(Object.keys(calculateApyMetrics(funded, baseConfig(), baseMarketState())).sort(), APY_KEYS);
  });

  it('reports cash-basis realized and the part no single sale accounts for', () => {
    const pos = basePositionState();
    pos.realizedPnL = 30;
    pos.ledgerCash = { netCash: -90, trackedAsset: 1, boughtAsset: 2 };
    pos.celestialBodies = [{ assetQty: 1, costBasis: 100 }];
    const market = baseMarketState();
    market.lastPrice = 120;
    const decomposed = decomposeReturns(pos, baseConfig(), market);
    assert.equal(decomposed.realizedReturn, 10);
    assert.equal(decomposed.unattributedReturn, -20);
    // Sold 1 for 110, hold 1 worth 120, spent 200.
    assert.equal(decomposed.totalReturn, 30);

    const booked = basePositionState();
    booked.realizedPnL = 30;
    assert.equal(decomposeReturns(booked, baseConfig(), market).realizedReturn, 30);
    assert.equal(decomposeReturns(booked, baseConfig(), market).unattributedReturn, 0);
  });

  // --------------------------------------------------------------------------
  // Zero-return scenarios
  // --------------------------------------------------------------------------
  it('returns zero metrics when no engineStartTime', () => {
    const pos = basePositionState();
    const result = calculateApyMetrics(pos, baseConfig(), baseMarketState());

    assert.equal(result.engineStartTime, null);
    assert.equal(result.elapsedDays, 0);
    assert.equal(result.estimatedApy, 0);
    assert.equal(result.estimatedDailyUsdc, 0);
    assert.equal(result.estimatedDailyAsset, 0);
    assert.equal(result.cyclesPerDay, 0);
  });

  it('returns zero metrics when engineStartTime set but no PnL', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - 2 * MS_PER_DAY;
    const result = calculateApyMetrics(pos, baseConfig(), baseMarketState());

    assert.equal(result.engineStartTime, pos.engineStartTime);
    assert.equal(result.elapsedDays, 0);
    assert.equal(result.estimatedDailyUsdc, 0);
    assert.equal(result.estimatedApy, 0);
  });

  it('returns zero metrics when only BTC PnL is zero and USDC PnL is zero', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - MS_PER_DAY;
    pos.realizedPnL = 0;
    pos.realizedAssetPnL = 0;
    const result = calculateApyMetrics(pos, baseConfig(), baseMarketState());

    assert.equal(result.estimatedApy, 0);
  });

  // --------------------------------------------------------------------------
  // Basic APY calculation with known elapsed time and returns
  // --------------------------------------------------------------------------
  it('calculates basic APY with USDC returns over known elapsed time', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - 10 * MS_PER_DAY;
    pos.realizedPnL = 100; // $100 profit
    pos.initialCapital = 10000;
    pos.cyclesCompleted = 20;

    const result = calculateApyMetrics(pos, baseConfig(), baseMarketState());

    assert.ok(result.elapsedDays >= 9.9 && result.elapsedDays <= 10.1, `elapsedDays ~10: ${result.elapsedDays}`);
    assert.equal(result.estimatedDailyUsdc, 10);
    assert.ok(result.estimatedApy > 0, 'APY should be positive');
  });

  // --------------------------------------------------------------------------
  // Both USDC and BTC returns combined into total liquid value
  // --------------------------------------------------------------------------
  it('combines USDC and BTC returns into the total return', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - 5 * MS_PER_DAY;
    pos.realizedPnL = 50;        // $50 USDC
    pos.realizedAssetPnL = 0.001;  // 0.001 BTC
    pos.depositedCapital = 10000;  // explicit principal so denom is deterministic
    pos.cyclesCompleted = 10;

    const market = baseMarketState();
    market.lastPrice = 100000;    // BTC @ $100k

    const result = calculateApyMetrics(pos, baseConfig(), market);

    // BTC value in USD: 0.001 * 100000 = $100; total $50 + $100 = $150 (1.5% of principal)
    const decomposed = decomposeReturns(pos, baseConfig(), market);
    assert.equal(decomposed.totalReturn, 150);
    assert.equal(decomposed.totalReturnPercent, 1.5);
    assert.equal(result.estimatedDailyAsset, 0.0002);
    assert.ok(result.estimatedApy > 0);
  });

  it('handles BTC returns with zero USDC returns', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - 3 * MS_PER_DAY;
    pos.realizedPnL = 0;
    pos.realizedAssetPnL = 0.0005;
    pos.initialCapital = 10000;
    pos.cyclesCompleted = 5;

    const market = baseMarketState();
    market.lastPrice = 100000;

    const result = calculateApyMetrics(pos, baseConfig(), market);

    // BTC value: 0.0005 * 100000 = $50
    assert.equal(decomposeReturns(pos, baseConfig(), market).totalReturn, 50);
    assert.equal(result.estimatedDailyUsdc, 0);
    assert.ok(result.estimatedApy > 0, 'APY should be positive from BTC returns');
  });

  // --------------------------------------------------------------------------
  // Deposited capital fallback chain
  // --------------------------------------------------------------------------
  it('uses config.depositedCapital when > 0', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - MS_PER_DAY;
    pos.realizedPnL = 10;
    pos.initialCapital = 10000;

    const config = baseConfig();
    config.depositedCapital = 8000;

    const result = calculateApyMetrics(pos, config, baseMarketState());
    assert.equal(result.depositedCapital, 8000);
  });

  it('falls back to positionState.depositedCapital when config.depositedCapital is 0', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - MS_PER_DAY;
    pos.realizedPnL = 10;
    pos.initialCapital = 10000;
    pos.depositedCapital = 7500;

    const config = baseConfig();
    config.depositedCapital = 0;

    const result = calculateApyMetrics(pos, config, baseMarketState());
    assert.equal(result.depositedCapital, 7500);
  });

  it('falls back to legacy positionState.originalCapital only when depositedCapital is absent', () => {
    const pos = basePositionState();
    delete pos.depositedCapital;
    pos.engineStartTime = Date.now() - MS_PER_DAY;
    pos.realizedPnL = 10;
    pos.initialCapital = 10000;
    pos.originalCapital = 9000;

    const config = { maxUsdcDeployed: 10000 };

    const result = calculateApyMetrics(pos, config, baseMarketState());
    assert.equal(result.depositedCapital, 9000);
  });

  it('auto-derives when depositedCapital is explicitly 0 instead of falling back to stale originalCapital (#2838)', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - MS_PER_DAY;
    pos.realizedPnL = 10;
    pos.initialCapital = 10000;
    pos.depositedCapital = 0;
    pos.originalCapital = 9000;

    const config = baseConfig();
    config.depositedCapital = 0;

    const result = calculateApyMetrics(pos, config, baseMarketState());
    assert.equal(result.depositedCapital, 9990);
  });

  it('derives depositedCapital from maxUsdcDeployed - realizedPnL when all fallbacks are 0', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - MS_PER_DAY;
    pos.realizedPnL = 200;
    pos.initialCapital = 10000;
    pos.depositedCapital = 0;
    pos.originalCapital = 0;

    const config = baseConfig();
    config.depositedCapital = 0;
    config.maxUsdcDeployed = 10000;

    const result = calculateApyMetrics(pos, config, baseMarketState());
    // autoDerived = max(0, round(10000 - 200)) = 9800
    assert.equal(result.depositedCapital, 9800);
  });

  // --------------------------------------------------------------------------
  // Elapsed days calculation
  // --------------------------------------------------------------------------
  it('calculates elapsedDays correctly for multi-day period', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - 7 * MS_PER_DAY;
    pos.realizedPnL = 50;
    pos.initialCapital = 10000;
    pos.cyclesCompleted = 14;

    const result = calculateApyMetrics(pos, baseConfig(), baseMarketState());
    assert.ok(result.elapsedDays >= 6.99 && result.elapsedDays <= 7.01, `elapsedDays ~7: ${result.elapsedDays}`);
  });

  // --------------------------------------------------------------------------
  // Wait for a full day before annualizing
  // --------------------------------------------------------------------------
  it('returns zero projections when elapsed time < 24 hours', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - 30 * 60 * 1000; // 30 minutes ago
    pos.realizedPnL = 5;
    pos.initialCapital = 10000;
    pos.cyclesCompleted = 2;

    const result = calculateApyMetrics(pos, baseConfig(), baseMarketState());

    assert.equal(result.estimatedApy, 0, 'APY should be 0 under 24 hours');
    assert.equal(result.estimatedDailyUsdc, 0, 'Daily USDC should be 0 under 24 hours');
    assert.equal(result.cyclesPerDay, 0, 'Cycles per day should be 0 under 24 hours');
  });

  it('calculates projections after a full day', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - MS_PER_DAY;
    pos.realizedPnL = 5;
    pos.initialCapital = 10000;
    pos.cyclesCompleted = 4;

    const result = calculateApyMetrics(pos, baseConfig(), baseMarketState());

    assert.ok(result.estimatedApy > 0, 'APY should be positive after a full day');
    assert.ok(result.estimatedDailyUsdc > 0, 'Daily USDC should be positive after a full day');
    assert.ok(result.cyclesPerDay > 0, 'Cycles per day should be positive after a full day');
  });

  // --------------------------------------------------------------------------
  // Compound APY calculation
  // --------------------------------------------------------------------------
  it('calculates compound APY correctly for known total return', () => {
    // 10% total return over 30 days on $10000 principal
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - 30 * MS_PER_DAY;
    pos.realizedPnL = 1000;
    pos.depositedCapital = 10000;  // explicit principal so denom is deterministic
    pos.cyclesCompleted = 100;

    const result = calculateApyMetrics(pos, baseConfig(), baseMarketState());

    // Period-compound: APY = (1 + r)^(1/t) − 1 = (1.10)^(365/30) − 1 ≈ 219%
    assert.equal(result.apyBasis, 'compound');
    assert.ok(Math.abs(result.estimatedApy - (Math.pow(1.1, 365 / 30) - 1) * 100) < 0.1, `${result.estimatedApy}`);
  });

  it('annualises linearly below 30 days', (t) => {
    const now = 1_800_000_000_000;
    t.mock.method(Date, 'now', () => now);
    const at = (days, pnl) => calculateApyMetrics(
      { ...basePositionState(), engineStartTime: now - days * MS_PER_DAY, realizedPnL: pnl, depositedCapital: 10000 },
      baseConfig(), baseMarketState(),
    );
    assert.equal(at(2, 100).estimatedApy, 182.5);
    assert.equal(at(2, 100).apyBasis, 'simple');
    assert.equal(at(2, -300).estimatedApy, -547.5);
    assert.equal(at(29, 100).apyBasis, 'simple');
    assert.equal(at(30, 100).apyBasis, 'compound');
  });

  it("freezes a closed fund's APY and run rate at the close time", (t) => {
    const closedAt = 1_800_000_000_000;
    let now = closedAt;
    t.mock.method(Date, 'now', () => now);
    for (const days of [2, 56]) {
      now = closedAt;
      const position = {
        ...basePositionState(), engineStartTime: closedAt - days * MS_PER_DAY, realizedPnL: 755,
        depositedCapital: 10000, cyclesCompleted: 8, lifecycle: 'closed', lifecycleChangedAt: closedAt,
        capitalHistory: [
          { at: closedAt - days * MS_PER_DAY, depositedCapital: 5000 },
          { at: closedAt - MS_PER_DAY, depositedCapital: 10000 },
        ],
      };
      const atClose = calculateApyMetrics(position, baseConfig(), baseMarketState());
      now = closedAt + 200 * MS_PER_DAY;
      assert.deepEqual(calculateApyMetrics(position, baseConfig(), baseMarketState()), atClose);
      assert.ok(atClose.estimatedApy > 0);
    }
  });

  it('caps an extreme APY at 99999%', () => {
    // 200% return in 30 days: 3^(365/30) dwarfs the cap
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - 30 * MS_PER_DAY;
    pos.realizedPnL = 20000;
    pos.depositedCapital = 10000;
    pos.cyclesCompleted = 10;

    const result = calculateApyMetrics(pos, baseConfig(), baseMarketState());

    assert.equal(result.isApyClamped, true);
    assert.equal(result.estimatedApy, 99999);
  });

  // --------------------------------------------------------------------------
  // Cycles per day and avg PnL per cycle
  // --------------------------------------------------------------------------
  it('calculates cyclesPerDay', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - 5 * MS_PER_DAY;
    pos.realizedPnL = 250;
    pos.initialCapital = 10000;
    pos.cyclesCompleted = 50;

    const result = calculateApyMetrics(pos, baseConfig(), baseMarketState());

    // cyclesPerDay = 50 / 5 = 10
    assert.ok(result.cyclesPerDay >= 9.9 && result.cyclesPerDay <= 10.1, `cyclesPerDay ~10: ${result.cyclesPerDay}`);
  });

  it('returns cyclesPerDay as 0 when no cycles completed', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - 2 * MS_PER_DAY;
    pos.realizedPnL = 0;
    pos.realizedAssetPnL = 0.001; // non-zero BTC to avoid zero-return short-circuit
    pos.initialCapital = 10000;
    pos.cyclesCompleted = 0;

    const result = calculateApyMetrics(pos, baseConfig(), baseMarketState());

    assert.equal(result.cyclesPerDay, 0);
  });

  // --------------------------------------------------------------------------
  // Capital and position fields
  // --------------------------------------------------------------------------
  it('calculates availableCapital from maxUsdcDeployed minus totalCostBasis', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - 3 * MS_PER_DAY;
    pos.realizedPnL = 30;
    pos.initialCapital = 10000;
    pos.totalCostBasis = 3000;
    pos.cyclesCompleted = 6;

    const config = baseConfig();
    config.maxUsdcDeployed = 10000;

    const result = calculateApyMetrics(pos, config, baseMarketState());

    assert.equal(result.maxUsdcDeployed, 10000);
    assert.equal(result.deployedInPosition, 3000);
    assert.equal(result.availableCapital, 7000);
  });

  it('defaults maxUsdcDeployed to 10000 when not in config', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - MS_PER_DAY;
    pos.realizedPnL = 5;
    pos.initialCapital = 10000;

    const config = {};
    const result = calculateApyMetrics(pos, config, baseMarketState());

    assert.equal(result.maxUsdcDeployed, 10000);
  });

  // --------------------------------------------------------------------------
  // Edge cases
  // --------------------------------------------------------------------------
  it('handles very large returns without overflow', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - 365 * MS_PER_DAY;
    pos.realizedPnL = 500000;
    pos.realizedAssetPnL = 5.0;
    pos.initialCapital = 10000;
    pos.cyclesCompleted = 10000;

    const market = baseMarketState();
    market.lastPrice = 100000;

    const result = calculateApyMetrics(pos, baseConfig(), market);

    assert.ok(Number.isFinite(result.estimatedApy), 'APY should be finite');
    // total return = 500000 + 5.0 * 100000 = 1000000
    assert.equal(decomposeReturns(pos, baseConfig(), market).totalReturn, 1000000);
    assert.ok(result.estimatedApy <= 99999, 'APY should be capped at 99999');
  });

  it('handles very short elapsed time just above 1 hour', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - (MS_PER_HOUR + 1000); // 1 hour + 1 second
    pos.realizedPnL = 1;
    pos.initialCapital = 10000;
    pos.cyclesCompleted = 1;

    const result = calculateApyMetrics(pos, baseConfig(), baseMarketState());

    assert.equal(result.estimatedApy, 0);
    assert.equal(result.projectionReady, false);
  });

  it('prices a legacy core holding and avoids counting a modern body snapshot twice', () => {
    /** @type {ReturnType<typeof basePositionState> & {totalAsset: number, totalCostBasis: number, depositedCapital: number, celestialBodies?: {assetQty: number, costBasis: number}[]}} */
    const position = { ...basePositionState(), engineStartTime: Date.now() - MS_PER_DAY,
      totalAsset: 2, totalCostBasis: 180, depositedCapital: 200 };
    const metrics = () => calculateApyMetrics(position, baseConfig(), { lastPrice: 100 });
    const unrealized = () => decomposeReturns(position, baseConfig(), { lastPrice: 100 }).unrealizedReturn;
    assert.equal(unrealized(), 20);
    assert.equal(metrics().estimatedApy, 3650);  // 10% in one day, annualised linearly
    position.celestialBodies = [{ assetQty: 2, costBasis: 180 }];
    assert.equal(unrealized(), 20);
  });

  it('handles negative USDC PnL with positive BTC PnL', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - 5 * MS_PER_DAY;
    pos.realizedPnL = -50;       // lost $50 USDC
    pos.realizedAssetPnL = 0.002;  // gained BTC
    pos.initialCapital = 10000;
    pos.cyclesCompleted = 10;

    const market = baseMarketState();
    market.lastPrice = 100000;

    const result = calculateApyMetrics(pos, baseConfig(), market);

    // total = -50 + 0.002 * 100000 = -50 + 200 = 150
    const decomposed = decomposeReturns(pos, baseConfig(), market);
    assert.equal(decomposed.totalReturn, 150);
    assert.equal(decomposed.realizedReturn, -50);
    assert.equal(result.estimatedDailyUsdc, -10);
  });

  it('clamps availableCapital to zero when totalCostBasis exceeds maxUsdcDeployed', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - MS_PER_DAY;
    pos.realizedPnL = 5;
    pos.initialCapital = 10000;
    pos.totalCostBasis = 15000; // over-deployed
    pos.cyclesCompleted = 2;

    const result = calculateApyMetrics(pos, baseConfig(), baseMarketState());

    assert.equal(result.availableCapital, 0, 'availableCapital should clamp to 0');
  });
});

// ============================================================================
// initializeApyTracking
// ============================================================================
describe('calculateApyMetrics without a usable price', () => {
  const openPosition = () => ({
    ...basePositionState(),
    engineStartTime: Date.now() - 3 * MS_PER_DAY,
    realizedPnL: 50,
    cyclesCompleted: 4,
    celestialBodies: [{ assetQty: 0.001, costBasis: 100 }],
    heldAssetCostBasis: 100,
    totalCostBasis: 100,
  });

  it('does not report a -100% unrealized loss or APY when lastPrice is 0 with open bodies', () => {
    const result = calculateApyMetrics(openPosition(), baseConfig(), { lastPrice: 0 });

    const decomposed = decomposeReturns(openPosition(), baseConfig(), { lastPrice: 0 });
    assert.equal(decomposed.priceUnknown, true);
    assert.equal(decomposed.unrealizedReturn, 0);
    assert.equal(decomposed.unrealizedReturnPercent, 0);
    assert.equal(decomposed.totalReturn, 50);
    assert.equal(result.estimatedApy, 0);
    assert.equal(result.projectionReady, false);
  });

  it('treats an omitted lastPrice the same as zero', () => {
    const result = calculateApyMetrics(openPosition(), baseConfig(), {});

    assert.equal(decomposeReturns(openPosition(), baseConfig(), {}).unrealizedReturn, 0);
    assert.notEqual(result.estimatedApy, -100);
  });

  it('handles open reserves (realizedAssetPnL) without a price', () => {
    const pos = { ...openPosition(), celestialBodies: [], heldAssetCostBasis: 0, totalCostBasis: 0, realizedAssetPnL: 0.002 };
    const result = calculateApyMetrics(pos, baseConfig(), { lastPrice: undefined });

    const decomposed = decomposeReturns(pos, baseConfig(), { lastPrice: undefined });
    assert.equal(decomposed.priceUnknown, true);
    assert.equal(decomposed.unrealizedReturn, 0);
    assert.equal(result.projectionReady, false);
  });

  it('marks negative reserve inventory as unpriced without a market mark', () => {
    const pos = { ...basePositionState(), realizedPnL: 25, realizedAssetPnL: -0.002 };
    const result = calculateApyMetrics(pos, baseConfig(), { lastPrice: 0 });
    assert.partialDeepStrictEqual(result, {
      realizedReturn: 25, unrealizedReturn: 0, totalReturn: 25, reservesValue: 0, priceUnknown: true,
    });
  });

  it('publishes returns and the legacy capital fallback before tracking starts', () => {
    const pos = { ...basePositionState(), engineStartTime: undefined, realizedPnL: 1000,
      realizedAssetPnL: 0.5, initialCapital: 750, originalCapital: 0, depositedCapital: 0 };
    const result = calculateApyMetrics(pos, { maxUsdcDeployed: 1000 }, { lastPrice: 100 });
    assert.partialDeepStrictEqual(result, {
      realizedReturn: 1000, unrealizedReturn: 50, totalReturn: 1050, reservesValue: 50,
      priceUnknown: false, capitalBasis: 750,
    });
  });

  it('keeps the existing unrealized math and projections when lastPrice > 0', () => {
    const result = calculateApyMetrics(openPosition(), baseConfig(), { lastPrice: 200000 });

    // 0.001 BTC at 200000 = 200 market value, minus 100 cost basis.
    const decomposed = decomposeReturns(openPosition(), baseConfig(), { lastPrice: 200000 });
    assert.equal(decomposed.priceUnknown, false);
    assert.equal(decomposed.unrealizedReturn, 100);
    assert.equal(result.projectionReady, true);
    assert.notEqual(result.estimatedApy, 0);
  });

  it('reports zero unrealized P&L when nothing is held and the price is 0', () => {
    const pos = { ...basePositionState(), engineStartTime: Date.now() - 3 * MS_PER_DAY, realizedPnL: 25, cyclesCompleted: 1 };
    const result = calculateApyMetrics(pos, baseConfig(), { lastPrice: 0 });

    const decomposed = decomposeReturns(pos, baseConfig(), { lastPrice: 0 });
    assert.equal(decomposed.priceUnknown, false);
    assert.equal(decomposed.unrealizedReturn, 0);
    assert.equal(decomposed.totalReturn, 25);
    assert.equal(result.estimatedApy > 0, true);
  });
});

// ============================================================================
// valueHeldPosition — the held position is valued once (#2642)
// ============================================================================
describe('valueHeldPosition and APY held cost (#2642 worked example)', () => {
  // Bodies 2.0 @ $100 + 1.0 @ $60; reserves 0.5; realized $40. The ledger's
  // open buys hold 3.6 coins and $190, of which 0.6 coins / $30 belong to no
  // body — that stale ledger cost (heldAssetCostBasis) must not reach APY.
  const workedPosition = () => ({
    ...basePositionState(),
    realizedPnL: 40,
    realizedAssetPnL: 0.5,
    depositedCapital: 1000,
    totalAsset: 3,
    totalCostBasis: 160,
    celestialBodies: [{ assetQty: 2, costBasis: 100 }, { assetQty: 1, costBasis: 60 }],
    heldAssetCostBasis: 190,
  });

  it('values Σ body qty against Σ body cost', () => {
    assert.deepEqual(valueHeldPosition(workedPosition(), 70), { qty: 3, cost: 160, unrealizedPnL: 50 });
  });

  it('values a legacy position with no bodies from totalAsset/totalCostBasis', () => {
    assert.deepEqual(
      valueHeldPosition({ celestialBodies: [], totalAsset: 1.5, totalCostBasis: 90 }, 70),
      { qty: 1.5, cost: 90, unrealizedPnL: 15 },
    );
  });

  // Issue #3080: the celestial tooltip values one body with the same formula.
  it('shares its formula with the per-body tooltip figure', async () => {
    const { unrealizedAt } = await import('../shared/mark-to-market.mjs');
    const bodies = workedPosition().celestialBodies;
    const perBody = bodies.reduce((sum, b) => sum + unrealizedAt(b.assetQty, b.costBasis, 70), 0);
    assert.equal(perBody, valueHeldPosition(workedPosition(), 70).unrealizedPnL);
    assert.equal(unrealizedAt(2, 100, 0), null);
    assert.equal(unrealizedAt(0, 100, 70), null);
  });

  it('reports 0 unrealized P&L with a zero or missing price', () => {
    for (const price of [0, undefined, null, NaN]) {
      assert.equal(valueHeldPosition(workedPosition(), price).unrealizedPnL, 0, String(price));
    }
    assert.deepEqual(valueHeldPosition(null, 70), { qty: 0, cost: 0, unrealizedPnL: 0 });
  });

  it('charges APY the body cost, not the ledger open-buy cost, over exactly one year', (t) => {
    const now = 1_800_000_000_000;
    t.mock.method(Date, 'now', () => now);
    const pos = { ...workedPosition(), engineStartTime: now - 365 * MS_PER_DAY };
    const result = calculateApyMetrics(pos, { maxUsdcDeployed: 1000 }, { lastPrice: 70 });

    assert.equal(result.depositedCapital, 1000);
    assert.equal(result.elapsedDays, 365);
    const decomposed = decomposeReturns(pos, { maxUsdcDeployed: 1000 }, { lastPrice: 70 });
    assert.equal(decomposed.unrealizedReturn, 85);  // 50 + 0.5 × 70
    assert.equal(decomposed.totalReturn, 125);      // 40 + 85 (was 95 against the $190 ledger cost)
    assert.equal(result.estimatedApy, 12.5);
    // Same figure as the Dashboard Position card's Total Return: realized + unrealized + reserves × price.
    assert.equal(decomposed.totalReturn, 40 + valueHeldPosition(pos, 70).unrealizedPnL + 0.5 * 70);
  });

  it('keeps the unknown-price guard (#2519): no price gives zero unrealized and no projection', (t) => {
    const now = 1_800_000_000_000;
    t.mock.method(Date, 'now', () => now);
    const pos = { ...workedPosition(), engineStartTime: now - 365 * MS_PER_DAY };
    for (const lastPrice of [0, undefined]) {
      const result = calculateApyMetrics(pos, { maxUsdcDeployed: 1000 }, { lastPrice });
      const decomposed = decomposeReturns(pos, { maxUsdcDeployed: 1000 }, { lastPrice });
      assert.equal(decomposed.unrealizedReturn, 0);
      assert.equal(decomposed.totalReturn, 40);
      assert.equal(result.estimatedApy, 0);
      assert.equal(result.projectionReady, false);
    }
  });
});

describe('initializeApyTracking', () => {

  it('records an auto-derived principal in capitalHistory, but not one already in effect (#3053)', () => {
    const derived = basePositionState();
    derived.depositedCapital = 0;
    derived.capitalHistory = [{ at: 1, depositedCapital: 0 }];
    initializeApyTracking(derived, { ...baseConfig(), maxUsdcDeployed: 5000, depositedCapital: 0 }, 'test-exchange', () => []);
    assert.equal(derived.capitalHistory.length, 2);
    assert.equal(derived.capitalHistory.at(-1).depositedCapital, derived.depositedCapital);

    const configured = basePositionState();
    delete configured.depositedCapital;
    initializeApyTracking(configured, { ...baseConfig(), depositedCapital: 7000 }, 'test-exchange', () => []);
    assert.equal(configured.depositedCapital, 7000);
    assert.equal(configured.capitalHistory, undefined);
  });

  it('starts fresh tracking when no filled orders and no existing start time', () => {
    const pos = basePositionState();
    const config = baseConfig();
    config.maxUsdcDeployed = 5000;

    const before = Date.now();
    initializeApyTracking(pos, config, 'test-exchange', () => []);
    const after = Date.now();

    assert.ok(pos.engineStartTime >= before && pos.engineStartTime <= after, 'engineStartTime should be ~now');
    assert.equal(pos.initialCapital, 5000);
    assert.equal(pos.originalCapital, 5000);
    assert.equal(pos.depositedCapital, 5000);
  });

  it('backfills start time from filled orders when earlier than current', () => {
    const pos = basePositionState();
    const config = baseConfig();
    config.maxUsdcDeployed = 10000;

    const orderTime = Date.now() - 10 * MS_PER_DAY;
    const filledOrders = [
      { placedAt: orderTime, filledAt: orderTime + 1000 },
      { placedAt: orderTime + MS_PER_DAY, filledAt: orderTime + MS_PER_DAY + 500 },
    ];

    initializeApyTracking(pos, config, 'test-exchange', () => filledOrders);

    assert.equal(pos.engineStartTime, orderTime, 'Should use earliest placedAt');
    assert.equal(pos.initialCapital, 10000);
    assert.equal(pos.originalCapital, 0);
    assert.equal(pos.depositedCapital, 10000);
  });

  it('uses filledAt when placedAt is not available', () => {
    const pos = basePositionState();
    const config = baseConfig();
    config.maxUsdcDeployed = 10000;

    const fillTime = Date.now() - 5 * MS_PER_DAY;
    const filledOrders = [
      { filledAt: fillTime },
      { filledAt: fillTime + MS_PER_HOUR },
    ];

    initializeApyTracking(pos, config, 'test-exchange', () => filledOrders);

    assert.equal(pos.engineStartTime, fillTime, 'Should use earliest filledAt');
  });

  it('does not overwrite engineStartTime when it is already older than filled orders', () => {
    const pos = basePositionState();
    const existingStart = Date.now() - 20 * MS_PER_DAY;
    pos.engineStartTime = existingStart;
    pos.initialCapital = 10000;

    const config = baseConfig();
    config.maxUsdcDeployed = 10000;

    const orderTime = Date.now() - 5 * MS_PER_DAY;
    const filledOrders = [{ placedAt: orderTime }];

    initializeApyTracking(pos, config, 'test-exchange', () => filledOrders);

    assert.equal(pos.engineStartTime, existingStart, 'Should keep older existing start time');
  });

  it('overwrites engineStartTime when filled orders are earlier', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - 2 * MS_PER_DAY;
    pos.initialCapital = 10000;

    const config = baseConfig();
    config.maxUsdcDeployed = 10000;

    const orderTime = Date.now() - 15 * MS_PER_DAY;
    const filledOrders = [{ placedAt: orderTime }];

    initializeApyTracking(pos, config, 'test-exchange', () => filledOrders);

    assert.equal(pos.engineStartTime, orderTime, 'Should backfill to earlier order time');
  });

  it('restores tracking when engineStartTime already set and no filled orders', () => {
    const pos = basePositionState();
    const existingStart = Date.now() - 7 * MS_PER_DAY;
    pos.engineStartTime = existingStart;
    pos.initialCapital = 10000;

    const config = baseConfig();
    config.maxUsdcDeployed = 10000;

    initializeApyTracking(pos, config, 'test-exchange', () => []);

    assert.equal(pos.engineStartTime, existingStart, 'Should preserve existing start time');
    assert.equal(pos.originalCapital, 0);
    assert.equal(pos.depositedCapital, 10000);
  });

  it('prefers an explicit config deposit to the legacy original capital on restore', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - 3 * MS_PER_DAY;
    pos.originalCapital = 9000;

    const config = baseConfig();
    config.depositedCapital = 8000;

    initializeApyTracking(pos, config, 'test-exchange', () => []);

    assert.equal(pos.depositedCapital, 8000);
    assert.equal(config.depositedCapital, 8000);
    assert.equal(pos.originalCapital, 9000);
  });

  it('derives depositedCapital from maxUsdcDeployed - profits when not set', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - 3 * MS_PER_DAY;
    pos.initialCapital = 10000;
    pos.originalCapital = 0;
    pos.depositedCapital = 0;
    pos.realizedPnL = 500;

    const config = baseConfig();
    config.maxUsdcDeployed = 10000;

    initializeApyTracking(pos, config, 'test-exchange', () => []);

    assert.equal(pos.depositedCapital, 9500);
    assert.equal(pos.originalCapital, 0);
  });

  it('uses the config deposit when starting fresh', () => {
    const pos = basePositionState();
    const config = { ...baseConfig(), depositedCapital: 8000 };

    initializeApyTracking(pos, config, 'test-exchange');

    assert.equal(pos.depositedCapital, 8000);
    assert.equal(config.depositedCapital, 8000);
  });

  it('floors the inferred deposit at zero', () => {
    const pos = { ...basePositionState(), engineStartTime: 1000, realizedPnL: 12000 };

    initializeApyTracking(pos, baseConfig(), 'test-exchange');

    assert.equal(pos.depositedCapital, 0);
    assert.equal(pos.originalCapital, 0);
  });

  it('handles getFilledOrders being undefined', () => {
    const pos = basePositionState();
    const config = baseConfig();
    config.maxUsdcDeployed = 5000;

    const before = Date.now();
    initializeApyTracking(pos, config, 'test-exchange');
    const after = Date.now();

    assert.ok(pos.engineStartTime >= before && pos.engineStartTime <= after, 'Should start fresh when no getter');
    assert.equal(pos.initialCapital, 5000);
  });

  it('preserves existing depositedCapital when already set', () => {
    const pos = basePositionState();
    pos.engineStartTime = Date.now() - 5 * MS_PER_DAY;
    pos.initialCapital = 10000;
    pos.originalCapital = 10000;
    pos.depositedCapital = 7777;

    const config = baseConfig();
    config.maxUsdcDeployed = 10000;

    initializeApyTracking(pos, config, 'test-exchange', () => []);

    assert.equal(pos.depositedCapital, 7777, 'Should not overwrite existing depositedCapital');
  });

  it('defaults maxUsdcDeployed to 10000 when not in config (fresh start)', () => {
    const pos = basePositionState();
    const config = {};

    initializeApyTracking(pos, config, 'test-exchange', () => []);

    assert.equal(pos.initialCapital, 10000);
    assert.equal(pos.originalCapital, 10000);
    assert.equal(pos.depositedCapital, 10000);
  });

  it('subtracts realized profits when initializing from historical fills', () => {
    const pos = basePositionState();
    pos.realizedPnL = 2000;

    const config = baseConfig();
    config.maxUsdcDeployed = 12000;

    const orderTime = Date.now() - 10 * MS_PER_DAY;
    initializeApyTracking(pos, config, 'test-exchange', () => [{ placedAt: orderTime }]);

    assert.equal(pos.originalCapital, 0);
    assert.equal(pos.depositedCapital, 10000);
    assert.equal(pos.initialCapital, 12000);
  });

  it('preserves legacy originalCapital on backfill when depositedCapital is absent', () => {
    const pos = basePositionState();
    delete pos.depositedCapital;
    pos.originalCapital = 9500;

    const config = { maxUsdcDeployed: 10000 };

    const orderTime = Date.now() - 10 * MS_PER_DAY;
    initializeApyTracking(pos, config, 'test-exchange', () => [{ placedAt: orderTime }]);

    assert.equal(pos.originalCapital, 9500, 'Should preserve existing originalCapital on backfill');
    assert.equal(pos.depositedCapital, 9500);
  });

  it('ignores stale originalCapital on backfill when depositedCapital is explicitly 0 (#2838)', () => {
    const pos = basePositionState();
    pos.depositedCapital = 0;
    pos.originalCapital = 7000;
    pos.realizedPnL = 500;

    const config = baseConfig();
    config.maxUsdcDeployed = 10000;
    config.depositedCapital = 0;

    const orderTime = Date.now() - 10 * MS_PER_DAY;
    initializeApyTracking(pos, config, 'test-exchange', () => [{ placedAt: orderTime }]);

    assert.equal(pos.depositedCapital, 9500); // auto-derived: 10000 - 500, not stale 7000

    const houseMoney = basePositionState();
    houseMoney.depositedCapital = 0;
    houseMoney.originalCapital = 1000;
    houseMoney.realizedPnL = 1500;
    initializeApyTracking(houseMoney, { maxUsdcDeployed: 1500, depositedCapital: 0 }, 'test-exchange', () => []);
    assert.equal(houseMoney.depositedCapital, 0);
  });
});

// ---------------------------------------------------------------------------
// backfillEngineStart (single writer shared by initializeApyTracking and
// regime-engine's ledger backfill)
// ---------------------------------------------------------------------------
describe('backfillEngineStart', () => {
  it('moves engineStartTime back and sets initialCapital when no start is set', () => {
    const pos = {};
    const moved = backfillEngineStart(pos, { maxUsdcDeployed: 500 }, 1000);
    assert.equal(moved, true);
    assert.equal(pos.engineStartTime, 1000);
    assert.equal(pos.initialCapital, 500);
    assert.equal(pos.originalCapital, undefined);
    assert.equal(pos.depositedCapital, undefined, 'does not touch depositedCapital');
  });

  it('is a no-op when the existing start is at or before the candidate time', () => {
    const pos = { engineStartTime: 500, initialCapital: 7, originalCapital: 7 };
    assert.equal(backfillEngineStart(pos, { maxUsdcDeployed: 500 }, 1000), false);
    assert.equal(pos.engineStartTime, 500);
    assert.equal(pos.initialCapital, 7);
  });

  it('preserves an existing originalCapital while moving the start earlier', () => {
    const pos = { engineStartTime: 2000, originalCapital: 123 };
    assert.equal(backfillEngineStart(pos, { maxUsdcDeployed: 500 }, 1000), true);
    assert.equal(pos.engineStartTime, 1000);
    assert.equal(pos.originalCapital, 123);
  });
});

// ---------------------------------------------------------------------------
// Capital history (#2920): a deposit or withdrawal must not rewrite the
// denominator of the whole history.
// ---------------------------------------------------------------------------
describe('capitalHistory time-weighting (#2920)', () => {
  const startedDaysAgo = (days, overrides = {}) => {
    const now = Date.now();
    return {
      ...basePositionState(),
      engineStartTime: now - days * MS_PER_DAY,
      realizedPnL: 150,
      depositedCapital: 10000,
      ...overrides,
    };
  };
  const config = () => ({ maxUsdcDeployed: 10000, depositedCapital: 10000 });

  it('keeps APY near its pre-deposit value after a late deposit', () => {
    const now = Date.now();
    const start = now - 301 * MS_PER_DAY;
    const history = [
      { at: start, depositedCapital: 1000 },
      { at: now - 1 * MS_PER_DAY, depositedCapital: 10000 },
    ];
    const withHistory = calculateApyMetrics(startedDaysAgo(301, { engineStartTime: start, capitalHistory: history }), config(), baseMarketState());
    const preDeposit = calculateApyMetrics(
      startedDaysAgo(300, { depositedCapital: 1000 }), { maxUsdcDeployed: 1000, depositedCapital: 1000 }, baseMarketState(),
    );
    const withoutHistory = calculateApyMetrics(startedDaysAgo(301), config(), baseMarketState());

    assert.ok(Math.abs(withHistory.estimatedApy - preDeposit.estimatedApy) < 1, `${withHistory.estimatedApy} vs ${preDeposit.estimatedApy}`);
    assert.ok(withoutHistory.estimatedApy < 3, 'today the whole history is divided by the new principal');
    assert.equal(withHistory.capitalBasis, 10000, 'the Deposited label stays the current principal');
    assert.ok(withHistory.averageCapital > 1000 && withHistory.averageCapital < 1100);
  });

  it('lifts APY after a withdrawal instead of crediting the remaining principal with all the profit', () => {
    const now = Date.now();
    const start = now - 301 * MS_PER_DAY;
    const history = [
      { at: start, depositedCapital: 10000 },
      { at: now - 1 * MS_PER_DAY, depositedCapital: 1000 },
    ];
    const pos = startedDaysAgo(301, { engineStartTime: start, depositedCapital: 1000, capitalHistory: history });
    const result = calculateApyMetrics(pos, { maxUsdcDeployed: 1000, depositedCapital: 1000 }, baseMarketState());
    assert.ok(result.estimatedApy < 3, `${result.estimatedApy}`);
  });

  it('adds no key and changes no output without history', () => {
    const pos = startedDaysAgo(100);
    const baseline = calculateApyMetrics(pos, config(), baseMarketState());
    assert.deepEqual(Object.keys(baseline).sort(), APY_KEYS);
    for (const capitalHistory of [undefined, []]) {
      const result = calculateApyMetrics({ ...pos, capitalHistory }, config(), baseMarketState());
      assert.deepEqual(result, baseline);
    }
    assert.equal('averageCapital' in decomposeReturns(pos, config(), baseMarketState()), false);
  });
});

describe('recordCapitalChange (#2920)', () => {
  const { recordCapitalChange, averageDepositedCapital, CAPITAL_HISTORY_LIMIT } = require('../src/ledger/deposited-capital');

  it('seeds the prior principal at engine start on the first change and appends only on a real change', () => {
    const pos = /** @type {any} */ ({ engineStartTime: 1000 });
    assert.equal(recordCapitalChange(pos, 500, 500, 5000), false);
    assert.equal(pos.capitalHistory, undefined);
    assert.equal(recordCapitalChange(pos, 500, 800, 5000), true);
    assert.deepEqual(pos.capitalHistory, [{ at: 1000, depositedCapital: 500 }, { at: 5000, depositedCapital: 800 }]);
    assert.equal(recordCapitalChange(pos, 800, 300, 6000), true);
    assert.equal(pos.capitalHistory.length, 3);
  });

  it('caps the history and keeps the weighted average intact', () => {
    const pos = /** @type {any} */ ({ engineStartTime: 0 });
    let capital = 100;
    for (let i = 1; i <= CAPITAL_HISTORY_LIMIT + 10; i++) {
      recordCapitalChange(pos, capital, capital + 10, i * 1000);
      capital += 10;
    }
    assert.equal(pos.capitalHistory.length, CAPITAL_HISTORY_LIMIT);
    const uncapped = /** @type {any} */ ({ engineStartTime: 0 });
    capital = 100;
    for (let i = 1; i <= CAPITAL_HISTORY_LIMIT + 10; i++) {
      uncapped.capitalHistory = [...(uncapped.capitalHistory || []), ...(i === 1 ? [{ at: 0, depositedCapital: 100 }] : []), { at: i * 1000, depositedCapital: capital + 10 }];
      capital += 10;
    }
    const end = (CAPITAL_HISTORY_LIMIT + 20) * 1000;
    assert.ok(Math.abs(averageDepositedCapital(pos.capitalHistory, 0, end) - averageDepositedCapital(uncapped.capitalHistory, 0, end)) < 0.5);
  });

  it('returns null for no history or a zero-length window', () => {
    assert.equal(averageDepositedCapital(undefined, 1, 10), null);
    assert.equal(averageDepositedCapital([{ at: 1, depositedCapital: 5 }], 10, 10), null);
  });
});

describe('capitalHistory that no longer describes the fund (second-pass review of #2920)', () => {
  const { averageDepositedCapital } = require('../src/ledger/deposited-capital');
  const start = Date.now() - 100 * MS_PER_DAY;
  const position = (overrides) => ({
    ...basePositionState(), engineStartTime: start, realizedPnL: 500, ...overrides,
  });

  it('falls back to the current principal once deposited capital was set to auto-derive', () => {
    const capitalHistory = [
      { at: start, depositedCapital: 10000 },
      { at: start + 50 * MS_PER_DAY, depositedCapital: 0 },
    ];
    const withHistory = calculateApyMetrics(position({ depositedCapital: 0, capitalHistory }), { maxUsdcDeployed: 2000 }, baseMarketState());
    const without = calculateApyMetrics(position({ depositedCapital: 0 }), { maxUsdcDeployed: 2000 }, baseMarketState());
    assert.equal('averageCapital' in withHistory, false);
    assert.equal(withHistory.estimatedApy, without.estimatedApy);
    assert.equal(withHistory.capitalBasis, without.capitalBasis);
  });

  it('falls back when the principal changed without a history entry (Convert DCA merge)', () => {
    const capitalHistory = [
      { at: start, depositedCapital: 4000 },
      { at: start + 50 * MS_PER_DAY, depositedCapital: 5000 },
    ];
    const config = { maxUsdcDeployed: 8000, depositedCapital: 8000 };
    const withHistory = calculateApyMetrics(position({ depositedCapital: 8000, capitalHistory }), config, baseMarketState());
    const without = calculateApyMetrics(position({ depositedCapital: 8000 }), config, baseMarketState());
    assert.equal('averageCapital' in withHistory, false);
    assert.equal(withHistory.estimatedApy, without.estimatedApy);
  });

  it('still weights the history when its newest entry is the current principal', () => {
    const capitalHistory = [
      { at: start, depositedCapital: 4000 },
      { at: start + 50 * MS_PER_DAY, depositedCapital: 8000 },
    ];
    const now = start + 100 * MS_PER_DAY;
    assert.ok(Math.abs(averageDepositedCapital(capitalHistory, start, now, 8000) - 6000) < 1e-6);
    assert.equal(averageDepositedCapital(capitalHistory, start, now, 8000.004) !== null, true);
    assert.equal(averageDepositedCapital(capitalHistory, start, now, 9000), null);
  });
});
