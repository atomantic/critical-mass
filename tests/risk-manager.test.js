// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createRiskManager, computeFundEquity, resolveDrawdownCapitalBase } = require('../src/regime/risk-manager');
const { initializeApyTracking } = require('../src/ledger/apy-calculator');
const { heldBody } = require('./helpers/held-body');

const HOUR_MS = 60 * 60 * 1000;

/** Base config with every field the risk manager reads. Override per-test. */
const makeConfig = (overrides = {}) => ({
  maxAssetExposure: 2,
  maxUsdcDeployed: 1000,
  maxCycleBuys: 3,
  cycleResetHours: 1,
  maxDrawdownPercent: 10,
  drawdownResetHours: 2,
  ...overrides,
});

const makePosition = (overrides = {}) => ({
  totalAsset: 0,
  totalCostBasis: 0,
  cycleBuys: 0,
  ...overrides,
});

/** Enable mocked Date.now() on the test context and return a risk manager. */
const setup = (t, configOverrides = {}, now = 1_000_000) => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const riskManager = createRiskManager('coinbase', makeConfig(configOverrides), 'BTC-USDC');
  return riskManager;
};

describe('risk-manager checkAssetCap', () => {
  it('allows an entry that stays under the asset cap', (t) => {
    const riskManager = setup(t, { maxAssetExposure: 2 });
    const result = riskManager.checkAssetCap(0.5, 0.3);
    assert.equal(result.allowed, true);
    assert.equal(result.reason, null);
    assert.equal(result.maxAsset, 2);
  });

  it('rejects an entry that would push total asset over the cap', (t) => {
    const riskManager = setup(t, { maxAssetExposure: 2 });
    const result = riskManager.checkAssetCap(1.5, 1);
    assert.equal(result.allowed, false);
    assert.equal(result.reason, 'asset_cap_exceeded:2.5>2');
  });

  it('allows an entry exactly at the cap boundary', (t) => {
    const riskManager = setup(t, { maxAssetExposure: 2 });
    const result = riskManager.checkAssetCap(1.5, 0.5);
    assert.equal(result.allowed, true);
  });

  it('bypasses the check entirely when maxAssetExposure is 0 (uncapped)', (t) => {
    const riskManager = setup(t, { maxAssetExposure: 0 });
    const result = riskManager.checkAssetCap(1_000_000, 1_000_000);
    assert.equal(result.allowed, true);
    assert.equal(result.reason, null);
    assert.equal(result.maxAsset, 0);
  });
});

describe('risk-manager checkUSDCCap', () => {
  it('allows an entry that stays under the USDC cap', (t) => {
    const riskManager = setup(t, { maxUsdcDeployed: 1000 });
    const result = riskManager.checkUSDCCap(500, 200);
    assert.equal(result.allowed, true);
    assert.equal(result.reason, null);
    assert.equal(result.maxUsdc, 1000);
  });

  it('rejects an entry that would push total USDC deployed over the cap', (t) => {
    const riskManager = setup(t, { maxUsdcDeployed: 1000 });
    const result = riskManager.checkUSDCCap(900, 200);
    assert.equal(result.allowed, false);
    assert.equal(result.reason, 'usdc_cap_exceeded:1100>1000');
  });

  it('allows an entry exactly at the cap boundary', (t) => {
    const riskManager = setup(t, { maxUsdcDeployed: 1000 });
    const result = riskManager.checkUSDCCap(800, 200);
    assert.equal(result.allowed, true);
  });
});

describe('risk-manager checkCycleBuysLimit', () => {
  it('allows entries while below the cycle buys limit', (t) => {
    const riskManager = setup(t, { maxCycleBuys: 3 });
    const result = riskManager.checkCycleBuysLimit(2);
    assert.equal(result.allowed, true);
    assert.equal(result.shouldReset, false);
  });

  it('rejects with cycle_buys_limit_reached once at the limit', (t) => {
    const riskManager = setup(t, { maxCycleBuys: 3 });
    const result = riskManager.checkCycleBuysLimit(3);
    assert.equal(result.allowed, false);
    assert.equal(result.reason, 'cycle_buys_limit_reached:3>=3');
    assert.equal(result.shouldReset, false);
  });

  it('keeps rejecting immediately after hitting the limit (no time elapsed)', (t) => {
    const riskManager = setup(t, { maxCycleBuys: 3, cycleResetHours: 1 });
    riskManager.checkCycleBuysLimit(3); // first hit, starts the reset clock
    const result = riskManager.checkCycleBuysLimit(3);
    assert.equal(result.allowed, false);
  });

  it('auto-resets and signals shouldReset once cycleResetHours has elapsed at the limit', (t) => {
    const riskManager = setup(t, { maxCycleBuys: 3, cycleResetHours: 1 }, 1_000_000);
    riskManager.checkCycleBuysLimit(3); // starts the reset clock at t=1_000_000

    t.mock.timers.setTime(1_000_000 + HOUR_MS - 1); // just under the threshold
    const stillBlocked = riskManager.checkCycleBuysLimit(3);
    assert.equal(stillBlocked.allowed, false);
    assert.equal(stillBlocked.shouldReset, false);

    t.mock.timers.setTime(1_000_000 + HOUR_MS); // reached the threshold
    const reset = riskManager.checkCycleBuysLimit(3);
    assert.equal(reset.allowed, true);
    assert.equal(reset.shouldReset, true);
  });

  it('re-arms the reset clock if the caller has not actually lowered cycleBuys after an auto-reset signal', (t) => {
    const riskManager = setup(t, { maxCycleBuys: 3, cycleResetHours: 1 }, 1_000_000);
    riskManager.checkCycleBuysLimit(3);
    t.mock.timers.setTime(1_000_000 + HOUR_MS);
    const reset = riskManager.checkCycleBuysLimit(3);
    assert.equal(reset.shouldReset, true);

    // Caller ignored the reset signal (still passing currentStep=3 immediately after) —
    // the limiter should re-block rather than keep signalling reset.
    const again = riskManager.checkCycleBuysLimit(3);
    assert.equal(again.allowed, false);
    assert.equal(again.shouldReset, false);
  });

  it('clears the reached-at timestamp once the step count drops back below the limit', (t) => {
    const riskManager = setup(t, { maxCycleBuys: 3, cycleResetHours: 1 }, 1_000_000);
    riskManager.checkCycleBuysLimit(3); // hits limit, starts clock
    riskManager.checkCycleBuysLimit(1); // caller reset cycleBuys down (e.g. after a TP)

    // Advancing well past cycleResetHours should NOT trigger an auto-reset signal,
    // because the clock was cleared when the step count dropped.
    t.mock.timers.setTime(1_000_000 + HOUR_MS * 5);
    const result = riskManager.checkCycleBuysLimit(3);
    assert.equal(result.allowed, false);
    assert.equal(result.shouldReset, false);
  });
});

describe('risk-manager updateDrawdown', () => {
  it('initializes peak equity on the first observed position', (t) => {
    const riskManager = setup(t);
    const result = riskManager.updateDrawdown(100);
    assert.equal(result.peakEquity, 100);
    assert.equal(result.drawdownPercent, 0);
    assert.equal(result.isPaused, false);
  });

  it('tracks a rising peak as price rises', (t) => {
    const riskManager = setup(t);
    riskManager.updateDrawdown(100);
    const result = riskManager.updateDrawdown(110);
    assert.equal(result.peakEquity, 110);
    assert.equal(result.drawdownPercent, 0);
  });

  it('activates the pause once drawdown reaches maxDrawdownPercent', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10 });
    riskManager.updateDrawdown(100); // peak = 100
    riskManager.updateDrawdown(110); // peak = 110
    const result = riskManager.updateDrawdown(99); // (110-99)/110*100 = 10%
    assert.equal(result.drawdownPercent, 10);
    assert.equal(result.isPaused, true);
  });

  it('does not pause while drawdown stays under the threshold', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10 });
    riskManager.updateDrawdown(100);
    const result = riskManager.updateDrawdown(95); // 5% drawdown
    assert.equal(result.isPaused, false);
  });

  it('resumes automatically once drawdown recovers to <= 50% of the threshold', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10 });
    riskManager.updateDrawdown(100); // peak = 100
    const paused = riskManager.updateDrawdown(89); // 11% drawdown -> paused
    assert.equal(paused.isPaused, true);

    const stillPaused = riskManager.updateDrawdown(96); // 4% drawdown, below 5% (50% of 10) -> resume
    assert.equal(stillPaused.isPaused, false);
    assert.equal(stillPaused.drawdownPercent, 4);
  });

  it('stays paused while drawdown recovery has not yet crossed the 50% threshold', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10 });
    riskManager.updateDrawdown(100);
    riskManager.updateDrawdown(89); // paused, 11% drawdown
    const result = riskManager.updateDrawdown(94); // 6% drawdown, still >= 5%
    assert.equal(result.isPaused, true);
  });

  it('auto-resets the peak after drawdownResetHours of being paused', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10, drawdownResetHours: 2 }, 1_000_000);
    riskManager.updateDrawdown(100); // peak = 100
    const paused = riskManager.updateDrawdown(89); // paused at t=1_000_000
    assert.equal(paused.isPaused, true);

    t.mock.timers.setTime(1_000_000 + HOUR_MS * 2);
    const result = riskManager.updateDrawdown(89); // still depressed price
    assert.equal(result.isPaused, false);
    assert.equal(result.peakEquity, 89); // peak reset to current equity
    assert.equal(result.drawdownPercent, 0);
  });

  it('does not auto-reset before drawdownResetHours has elapsed', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10, drawdownResetHours: 2 }, 1_000_000);
    riskManager.updateDrawdown(100);
    riskManager.updateDrawdown(89); // paused

    t.mock.timers.setTime(1_000_000 + HOUR_MS * 2 - 1);
    const result = riskManager.updateDrawdown(89);
    assert.equal(result.isPaused, true);
  });

  it('reports why a pause ended, only on the sample that ends it (#3734)', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10, drawdownResetHours: 2 }, 1_000_000);
    assert.equal(riskManager.updateDrawdown(100).pauseEndedBy, null);
    assert.equal(riskManager.updateDrawdown(85).pauseEndedBy, null);
    assert.equal(riskManager.updateDrawdown(96).pauseEndedBy, 'recovered');
    assert.equal(riskManager.updateDrawdown(96).pauseEndedBy, null);
    riskManager.updateDrawdown(85);
    t.mock.method(Date, 'now', () => 1_000_000 + 2 * 60 * 60 * 1000);
    assert.equal(riskManager.updateDrawdown(85).pauseEndedBy, 'timed_reset');
    assert.equal(riskManager.updateDrawdown(0).pauseEndedBy, null);
  });

  it('reports no ended pause when the timed reset pauses again on the same sample (#3734)', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 0, drawdownResetHours: 2 }, 1_000_000);
    riskManager.updateDrawdown(100);
    t.mock.method(Date, 'now', () => 1_000_000 + 2 * 60 * 60 * 1000);
    const result = riskManager.updateDrawdown(100);
    assert.equal(result.isPaused, true);
    assert.equal(result.pauseEndedBy, null);
  });

  it('skips drawdown tracking entirely when equity is not positive', (t) => {
    const riskManager = setup(t);
    const result = riskManager.updateDrawdown(0);
    assert.equal(result.drawdownPercent, 0);
    assert.equal(result.isPaused, false);
    assert.equal(result.peakEquity, 0);
  });
});

describe('risk-manager canPlaceEntry / checkAllCaps', () => {
  it('aggregates every violated cap into the reasons list', (t) => {
    const riskManager = setup(t, {
      maxAssetExposure: 1,
      maxUsdcDeployed: 100,
      maxCycleBuys: 2,
      cycleResetHours: 1,
      maxDrawdownPercent: 10,
      drawdownResetHours: 1,
    });

    // Trigger a drawdown pause first.
    riskManager.updateDrawdown(100);
    riskManager.updateDrawdown(85); // 15% drawdown -> paused

    const position = makePosition({ totalAsset: 0.9, totalCostBasis: 90, cycleBuys: 2 });
    const result = riskManager.canPlaceEntry(position, 0.5, 50);

    assert.equal(result.allowed, false);
    assert.match(result.reason, /asset_cap_exceeded/);
    assert.match(result.reason, /usdc_cap_exceeded/);
    assert.match(result.reason, /cycle_buys_limit_reached/);
    assert.match(result.reason, /drawdown_paused/);
    assert.equal(result.reason.split(', ').length, 4);
  });

  it('allows entry when every cap is satisfied', (t) => {
    const riskManager = setup(t, { maxAssetExposure: 2, maxUsdcDeployed: 1000, maxCycleBuys: 3 });
    const position = makePosition({ totalAsset: 0.5, totalCostBasis: 500, cycleBuys: 1 });
    const result = riskManager.canPlaceEntry(position, 0.2, 100);
    assert.equal(result.allowed, true);
    assert.equal(result.reason, null);
  });

  it('propagates shouldResetCycleBuys through canPlaceEntry once the cycle reset window elapses', (t) => {
    const riskManager = setup(t, { maxCycleBuys: 2, cycleResetHours: 1 }, 1_000_000);
    const position = makePosition({ totalAsset: 0, totalCostBasis: 0, cycleBuys: 2 });
    riskManager.canPlaceEntry(position, 0, 0); // starts the reset clock

    t.mock.timers.setTime(1_000_000 + HOUR_MS);
    const result = riskManager.canPlaceEntry(position, 0, 0);
    assert.equal(result.shouldResetCycleBuys, true);
    assert.equal(result.allowed, true);
  });
});

describe('risk-manager Daily Buy Limit', () => {
  const NOW = 1_700_000_000_000;
  const DAY_MS = 24 * HOUR_MS;
  /** @param {number} usdc */
  const bought = (usdc) => [heldBody(usdc, NOW)];

  it('refuses an order larger than what the limit still allows, counting resting bids', (t) => {
    const riskManager = setup(t, { dailyBuyLimitUsdc: 100 }, NOW);
    const position = makePosition({ celestialBodies: bought(60), pendingEntryOrders: [{ sizeUsdc: 37 }] });
    assert.deepEqual(riskManager.canPlaceEntry(position, 0.01, 3), { allowed: true, reason: null, shouldResetCycleBuys: false });
    assert.deepEqual(riskManager.canPlaceEntry(position, 0.01, 3.01), {
      allowed: false, reason: 'daily_buy_limit_reached:97>=100', shouldResetCycleBuys: false,
    });
  });

  it('allows an order of exactly the room left when the total carries float dust', (t) => {
    const riskManager = setup(t, { dailyBuyLimitUsdc: 100 }, NOW);
    // 70.000000001 + 30 is above 100, but 30 is the room left to the cent.
    assert.equal(riskManager.canPlaceEntry(makePosition({ celestialBodies: bought(70.000000001) }), 0.01, 30).allowed, true);
  });

  it('is off at 0 and when the setting is missing', (t) => {
    const position = makePosition({ celestialBodies: bought(1_000_000) });
    assert.equal(setup(t, { dailyBuyLimitUsdc: 0 }, NOW).canPlaceEntry(position, 0.01, 500).allowed, true);
    assert.equal(createRiskManager('coinbase', makeConfig(), 'BTC-USDC').canPlaceEntry(position, 0.01, 500).allowed, true);
  });

  it('does not use up the cycle-buy reset while the limit is reached', (t) => {
    const riskManager = setup(t, { maxCycleBuys: 2, cycleResetHours: 1, dailyBuyLimitUsdc: 100 }, NOW);
    const position = makePosition({ cycleBuys: 2, celestialBodies: bought(97) });
    riskManager.canPlaceEntry(position, 0.01, 10); // starts the reset clock

    t.mock.timers.setTime(NOW + 2 * HOUR_MS);
    const blocked = riskManager.canPlaceEntry(position, 0.01, 10);
    assert.equal(blocked.shouldResetCycleBuys, false);
    assert.equal(blocked.reason, 'daily_buy_limit_reached:97>=100, cycle_buys_limit_reached:2>=2');

    t.mock.timers.setTime(NOW + DAY_MS);
    assert.deepEqual(riskManager.canPlaceEntry(position, 0.01, 10), { allowed: true, reason: null, shouldResetCycleBuys: true });
  });
});

describe('risk-manager forceResume', () => {
  it('clears the pause and resets peak equity to the supplied current equity', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10 });
    riskManager.updateDrawdown(100); // peak = 100
    riskManager.updateDrawdown(85); // paused
    assert.equal(riskManager.getState().isDrawdownPaused, true);

    riskManager.forceResume(120);

    const state = riskManager.getState();
    assert.equal(state.isDrawdownPaused, false);
    assert.equal(state.peakEquity, 120);
    assert.equal(state.drawdownPausedAt, null);
  });

  it('clears the pause without touching peak equity when called with no argument', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10 });
    riskManager.updateDrawdown(100); // peak = 100
    riskManager.updateDrawdown(85); // paused

    riskManager.forceResume();

    const state = riskManager.getState();
    assert.equal(state.isDrawdownPaused, false);
    assert.equal(state.peakEquity, 100);
  });

  it('is a no-op when not currently paused', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10 });
    riskManager.updateDrawdown(100); // peak = 100, not paused
    riskManager.forceResume(999);

    const state = riskManager.getState();
    assert.equal(state.isDrawdownPaused, false);
    assert.equal(state.peakEquity, 100); // unchanged, forceResume did nothing
  });
});

describe('risk-manager resetCycleTracking', () => {
  // Fund equity is continuous across a TP / cycle reset (issue #693), so the
  // cycle boundary no longer wipes the drawdown baseline.
  it('keeps the peak and an active pause across a cycle reset', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10 });
    riskManager.updateDrawdown(100);
    riskManager.updateDrawdown(85); // paused, peak = 100

    riskManager.resetCycleTracking();

    const stateAfterReset = riskManager.getState();
    assert.equal(stateAfterReset.peakEquity, 100);
    assert.equal(stateAfterReset.isDrawdownPaused, true);

    const result = riskManager.updateDrawdown(88);
    assert.equal(result.peakEquity, 100);
    assert.equal(result.isPaused, true);
  });
});

it('rejected regime updates cannot replace the drawdown safety threshold (#495)', () => {
  const { validateAndSanitizeRegimeConfig } = require('../src/config/config-validator');
  const config = makeConfig({ maxDrawdownPercent: 20 });
  const risk = createRiskManager('coinbase', config, 'BTC-USDC');
  assert.equal(risk.updateDrawdown(100).isPaused, false);
  for (const maxDrawdownPercent of ['oops', '20', {}, [], true, null, NaN, Infinity]) {
    const result = validateAndSanitizeRegimeConfig({ maxDrawdownPercent }, config);
    if (result.valid) Object.assign(config, result.value);
    assert.equal(result.valid, false);
    assert.equal(config.maxDrawdownPercent, 20);
  }
  const drawdown = risk.updateDrawdown(50);
  assert.equal(drawdown.drawdownPercent, 50);
  assert.equal(drawdown.isPaused, true);
});

describe('risk-manager fund equity (issue #693)', () => {
  it('counts credited profit once when measuring drawdown after recovery (#2792)', (t) => {
    const config = { maxUsdcDeployed: 10000, maxDrawdownPercent: 10 };
    const riskManager = setup(t, config);
    const position = {
      engineStartTime: 1000, initialCapital: 10000, realizedPnL: 500,
      totalAsset: 1, totalCostBasis: 2000,
    };

    initializeApyTracking(position, config, 'test-exchange');

    const atCost = computeFundEquity(position, config, 2000);
    assert.deepEqual(atCost, { capitalBase: 9500, equity: 10000 });
    riskManager.updateDrawdown(atCost.equity, atCost.capitalBase);

    const afterLoss = computeFundEquity(position, config, 1000);
    const result = riskManager.updateDrawdown(afterLoss.equity, afterLoss.capitalBase);
    assert.equal(result.drawdownPercent, 10);
    assert.equal(result.isPaused, true);
  });

  it('equity = capital − open cost + realized + (body asset + reserves) × price', () => {
    const { equity, capitalBase } = computeFundEquity(
      { depositedCapital: 1000, totalCostBasis: 300, realizedPnL: 20, totalAsset: 3, realizedAssetPnL: 0.5 },
      { maxUsdcDeployed: 5000 },
      100,
    );
    assert.equal(capitalBase, 1000);
    assert.equal(equity, 1000 - 300 + 20 + 3.5 * 100);
  });

  it('capital base prefers explicit deposits and otherwise derives maxUsdcDeployed − realizedPnL', () => {
    // engine-tracked deposit (kept current by updateConfig) beats the config value
    assert.equal(resolveDrawdownCapitalBase({ depositedCapital: 500 }, { depositedCapital: 800, maxUsdcDeployed: 1000 }), 500);
    assert.equal(resolveDrawdownCapitalBase({}, { depositedCapital: 800, maxUsdcDeployed: 1000 }), 800);
    assert.equal(resolveDrawdownCapitalBase({ depositedCapital: 500 }, { maxUsdcDeployed: 1000 }), 500);
    assert.equal(resolveDrawdownCapitalBase({ originalCapital: 400 }, { maxUsdcDeployed: 1000 }), 400);
    // creditCapitalGrowth() embeds realizedPnL in maxUsdcDeployed, so subtracting it recovers principal
    assert.equal(resolveDrawdownCapitalBase({ realizedPnL: 100 }, { maxUsdcDeployed: 1000 }), 900);
    assert.equal(resolveDrawdownCapitalBase({ realizedPnL: -200 }, { maxUsdcDeployed: 800 }), 1000);
    assert.equal(resolveDrawdownCapitalBase({ realizedPnL: -1000 }, { maxUsdcDeployed: 0 }), 1000);
    // Profit withdrawn past principal yields a negative net base so flat equity still equals maxUsdcDeployed
    assert.equal(resolveDrawdownCapitalBase({ realizedPnL: 1500 }, { maxUsdcDeployed: 1000 }), -500);
    assert.deepEqual(
      computeFundEquity({ realizedPnL: 1500, totalAsset: 0, totalCostBasis: 0 }, { maxUsdcDeployed: 1000 }, 100),
      { capitalBase: -500, equity: 1000 },
    );
    assert.equal(resolveDrawdownCapitalBase({ realizedPnL: -100 }, {}), 0);
  });

  it('does not drop when a body TP converts asset to quote (holdback retained)', () => {
    // One body: 1 asset bought for $100. Mark = $110.
    const before = computeFundEquity(
      { totalAsset: 1, totalCostBasis: 100, realizedPnL: 0, realizedAssetPnL: 0 },
      { maxUsdcDeployed: 1000 },
      110,
    ).equity;
    // TP sells 0.95 @ 110 (proceeds 104.5), keeps 0.05 holdback. Prorated cost
    // = 100 × 0.95 = 95 → bodyPnl 9.5. creditCapitalGrowth() credits +9.5 to
    // maxUsdcDeployed (1000 → 1009.5); body closes: cost + qty leave the body.
    const after = computeFundEquity(
      { totalAsset: 0, totalCostBasis: 0, realizedPnL: 9.5, realizedAssetPnL: 0.05 },
      { maxUsdcDeployed: 1009.5 },
      110,
    ).equity;
    assert.ok(after >= before, `equity fell across a TP: ${before} -> ${after}`);
    // The difference is exactly the holdback's prorated cost (booked zero-cost),
    // with realizedPnL counted once (not double-counted via maxUsdcDeployed).
    assert.ok(Math.abs(after - before - 5) < 1e-9);
  });

  it('a TP does not trip the guard even when it is most of the position', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10 });
    const pre = computeFundEquity({ totalAsset: 1, totalCostBasis: 100 }, { maxUsdcDeployed: 100 }, 110);
    riskManager.updateDrawdown(pre.equity, pre.capitalBase);
    // creditCapitalGrowth() updates maxUsdcDeployed 100 → 109.5 on the +9.5 TP.
    const post = computeFundEquity(
      { totalAsset: 0, totalCostBasis: 0, realizedPnL: 9.5, realizedAssetPnL: 0.05 },
      { maxUsdcDeployed: 109.5 },
      110,
    );
    assert.equal(post.capitalBase, 100);
    assert.equal(post.equity, 115);
    const result = riskManager.updateDrawdown(post.equity, post.capitalBase);
    assert.equal(result.drawdownPercent, 0);
    assert.equal(result.isPaused, false);
  });

  it('does not double-count realizedPnL on funds without explicit depositedCapital (#2837)', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10 });
    // Principal $1000, earned $500 realized profit → creditCapitalGrowth grew
    // maxUsdcDeployed to $1500. Now fully deployed: 1 asset @ $1500.
    const config = { maxUsdcDeployed: 1500, maxDrawdownPercent: 10 };
    const pos = { realizedPnL: 500, realizedAssetPnL: 0, totalAsset: 1, totalCostBasis: 1500 };

    const peak = computeFundEquity(pos, config, 1500);
    assert.deepEqual(peak, { capitalBase: 1000, equity: 1500 });
    riskManager.updateDrawdown(peak.equity, peak.capitalBase);

    // Real 10% drop ($1500 → $1350) must halt at 10% (not diluted to 7.5% by double-counting).
    const drop = computeFundEquity(pos, config, 1350);
    assert.deepEqual(drop, { capitalBase: 1000, equity: 1350 });
    const paused = riskManager.updateDrawdown(drop.equity, drop.capitalBase);
    assert.equal(paused.drawdownPercent, 10);
    assert.equal(paused.isPaused, true);

    // Losing fund without explicit depositedCapital: realized loss -$200 reduces
    // maxUsdcDeployed 1000 → 800; equity must be $800, not $600.
    const loss = computeFundEquity(
      { realizedPnL: -200, realizedAssetPnL: 0, totalAsset: 0, totalCostBasis: 0 },
      { maxUsdcDeployed: 800 },
      100,
    );
    assert.deepEqual(loss, { capitalBase: 1000, equity: 800 });

    // Profit-withdrawn fund (realizedPnL > maxUsdcDeployed, depositedCapital=0):
    // remaining $100 bankroll losing 10% must still trip the 10% guard, and a
    // first depleted sample with a negative net capital base must fail closed.
    const profitWithdrawnRm = createRiskManager('coinbase', makeConfig({ maxDrawdownPercent: 10 }), 'BTC-USDC');
    const pwPos = { realizedPnL: 1500, realizedAssetPnL: 0, totalAsset: 1, totalCostBasis: 100 };
    const pwConfig = { maxUsdcDeployed: 100, maxDrawdownPercent: 10 };
    const pwPeak = computeFundEquity(pwPos, pwConfig, 100);
    assert.deepEqual(pwPeak, { capitalBase: -1400, equity: 100 });
    profitWithdrawnRm.updateDrawdown(pwPeak.equity, pwPeak.capitalBase);
    const pwDrop = computeFundEquity(pwPos, pwConfig, 90);
    assert.deepEqual(pwDrop, { capitalBase: -1400, equity: 90 });
    const pwPaused = profitWithdrawnRm.updateDrawdown(pwDrop.equity, pwDrop.capitalBase);
    assert.equal(pwPaused.drawdownPercent, 10);
    assert.equal(pwPaused.isPaused, true);

    const firstDepletedRm = createRiskManager('coinbase', makeConfig({ maxDrawdownPercent: 10 }), 'BTC-USDC');
    const firstDepleted = firstDepletedRm.updateDrawdown(-5, -1400);
    assert.equal(firstDepleted.isPaused, true);
    assert.equal(firstDepleted.drawdownPercent, 100);
    assert.equal(firstDepleted.peakEquity, 1400);
  });
});

describe('risk-manager drawdown capital re-basing / persistence (issue #693)', () => {
  it('a withdrawal re-bases the peak instead of reading as a drawdown', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10 });
    riskManager.updateDrawdown(1000, 1000);
    const result = riskManager.updateDrawdown(500, 500); // operator withdrew $500
    assert.equal(result.peakEquity, 500);
    assert.equal(result.drawdownPercent, 0);
    assert.equal(result.isPaused, false);
  });

  it('a deposit re-bases the peak so later losses are measured against the new capital', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10 });
    riskManager.updateDrawdown(1000, 1000);
    riskManager.updateDrawdown(1500, 1500); // +$500 deposit
    const result = riskManager.updateDrawdown(1350, 1500); // −$150 = 10% of 1500
    assert.equal(result.peakEquity, 1500);
    assert.equal(result.drawdownPercent, 10);
    assert.equal(result.isPaused, true);
  });

  it('depleted equity against a known peak pauses (100% drawdown) instead of being skipped', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10 });
    riskManager.updateDrawdown(1000, 1000);
    const result = riskManager.updateDrawdown(-5, 1000);
    assert.equal(result.isPaused, true);
    assert.equal(result.drawdownPercent, 100);
    assert.match(riskManager.canPlaceEntry(makePosition(), 0, 0).reason, /drawdown_paused/);
  });

  it('a depleted first sample with a funded capital base fails closed', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10 });
    const result = riskManager.updateDrawdown(-5, 1000);
    assert.equal(result.isPaused, true);
    assert.equal(result.peakEquity, 1000);
  });

  it('forceResume records the capital base so a deposit is not re-applied on the next tick', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10 });
    riskManager.updateDrawdown(1000, 1000);
    riskManager.updateDrawdown(850, 1000); // paused
    // Operator deposits $500 and resumes before the next metrics tick.
    riskManager.forceResume(1350, 1500);
    const result = riskManager.updateDrawdown(1350, 1500);
    assert.equal(result.peakEquity, 1350);
    assert.equal(result.drawdownPercent, 0);
    assert.equal(result.isPaused, false);
    assert.equal(riskManager.getState().currentDrawdownPercent, 0);
  });

  it('round-trips an active pause and the peak through getPersistedState / restoreState', (t) => {
    const a = setup(t, { maxDrawdownPercent: 10 });
    a.updateDrawdown(1000, 1000);
    a.updateDrawdown(850, 1000); // 15% → paused
    const snapshot = JSON.parse(JSON.stringify(a.getPersistedState()));

    const b = createRiskManager('coinbase', makeConfig({ maxDrawdownPercent: 10 }), 'BTC-USDC');
    b.restoreState(snapshot);
    const state = b.getState();
    assert.equal(state.isDrawdownPaused, true);
    assert.equal(state.peakEquity, 1000);
    assert.equal(state.maxDrawdownSeen, 15);
    assert.match(b.canPlaceEntry(makePosition(), 0, 0).reason, /drawdown_paused/);
  });

  it('restoreState ignores missing / malformed snapshots', () => {
    const rm = createRiskManager('coinbase', makeConfig(), 'BTC-USDC');
    rm.restoreState(null);
    rm.restoreState({ peakEquity: 'x', maxDrawdownSeen: NaN, isDrawdownPaused: 'yes' });
    const state = rm.getState();
    assert.equal(state.peakEquity, null);
    assert.equal(state.maxDrawdownSeen, 0);
    assert.equal(state.isDrawdownPaused, false);
  });
});

describe('risk-manager equity-depleted fail-closed state (issue #742)', () => {
  it('flags equityDepleted on a depleted-equity pause and clears it on recovery', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10 });
    riskManager.updateDrawdown(1000, 1000);
    const depleted = riskManager.updateDrawdown(-5, 1000);
    assert.equal(depleted.isPaused, true);
    assert.equal(riskManager.getState().equityDepleted, true);

    // Equity recovers to positive but still below the resume threshold — no
    // longer "depleted", though the drawdown pause itself may still be active.
    const recovering = riskManager.updateDrawdown(500, 1000);
    assert.equal(recovering.isPaused, true);
    assert.equal(riskManager.getState().equityDepleted, false);
  });

  it('does not auto-reset a depleted-equity pause even after drawdownResetHours elapses (fail-closed by design)', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10, drawdownResetHours: 2 }, 1_000_000);
    riskManager.updateDrawdown(1000, 1000);
    riskManager.updateDrawdown(-5, 1000); // paused, depleted
    assert.equal(riskManager.getState().equityDepleted, true);

    t.mock.timers.setTime(1_000_000 + HOUR_MS * 24);
    const result = riskManager.updateDrawdown(-5, 1000);
    assert.equal(result.isPaused, true, 'depleted equity must stay paused — drawdownResetHours does not apply');
    assert.equal(riskManager.getState().equityDepleted, true);
  });

  it('forceResume clears equityDepleted along with the pause', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10 });
    riskManager.updateDrawdown(1000, 1000);
    riskManager.updateDrawdown(-5, 1000); // paused, depleted
    assert.equal(riskManager.getState().equityDepleted, true);

    riskManager.forceResume(1000, 1000);
    assert.equal(riskManager.getState().equityDepleted, false);
    assert.equal(riskManager.getState().isDrawdownPaused, false);
  });

  it('round-trips a depleted-equity pause through getPersistedState / restoreState (review finding)', (t) => {
    const a = setup(t, { maxDrawdownPercent: 10 });
    a.updateDrawdown(1000, 1000);
    a.updateDrawdown(-5, 1000); // paused, depleted
    assert.equal(a.getState().equityDepleted, true);
    const snapshot = JSON.parse(JSON.stringify(a.getPersistedState()));

    // A restarted engine must see the depleted notice immediately, before its
    // first post-restart updateDrawdown call re-derives it.
    const b = createRiskManager('coinbase', makeConfig({ maxDrawdownPercent: 10 }), 'BTC-USDC');
    b.restoreState(snapshot);
    const state = b.getState();
    assert.equal(state.isDrawdownPaused, true);
    assert.equal(state.equityDepleted, true);
  });

  it('does not restore equityDepleted for a non-depleted persisted pause', (t) => {
    const a = setup(t, { maxDrawdownPercent: 10 });
    a.updateDrawdown(1000, 1000);
    a.updateDrawdown(850, 1000); // paused, NOT depleted (equity still positive)
    assert.equal(a.getState().equityDepleted, false);
    const snapshot = JSON.parse(JSON.stringify(a.getPersistedState()));

    const b = createRiskManager('coinbase', makeConfig({ maxDrawdownPercent: 10 }), 'BTC-USDC');
    b.restoreState(snapshot);
    const state = b.getState();
    assert.equal(state.isDrawdownPaused, true);
    assert.equal(state.equityDepleted, false);
  });

  it('does not auto-resume after drawdownResetHours upon a $0.01 uptick from depleted equity (#2837)', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10, drawdownResetHours: 2 }, 1_000_000);
    riskManager.updateDrawdown(1000, 1000);
    const depleted = riskManager.updateDrawdown(-0.01, 1000);
    assert.equal(depleted.isPaused, true);
    assert.equal(depleted.drawdownPausedAt, null);

    // Wait well past drawdownResetHours while depleted, then tick up to +$0.01 (99.999% loss).
    t.mock.timers.setTime(1_000_000 + HOUR_MS * 24);
    const uptick = riskManager.updateDrawdown(0.01, 1000);
    assert.equal(uptick.isPaused, true, 'must stay paused on a $0.01 uptick after depletion');
    assert.equal(uptick.peakEquity, 1000, 'peak must not re-base to $0.01');
    assert.equal(uptick.drawdownPausedAt, null);

    // Waiting another drawdownResetHours at $0.01 still must not auto-resume.
    t.mock.timers.setTime(1_000_000 + HOUR_MS * 48);
    const later = riskManager.updateDrawdown(0.01, 1000);
    assert.equal(later.isPaused, true);
    assert.equal(later.peakEquity, 1000);

    // Restarting from persisted state (both depleted and post-depleted) also does not arm auto-reset.
    const snapshot = JSON.parse(JSON.stringify(riskManager.getPersistedState()));
    const restarted = createRiskManager('coinbase', makeConfig({ maxDrawdownPercent: 10, drawdownResetHours: 2 }), 'BTC-USDC');
    restarted.restoreState(snapshot);
    t.mock.timers.setTime(1_000_000 + HOUR_MS * 72);
    const afterRestart = restarted.updateDrawdown(0.01, 1000);
    assert.equal(afterRestart.isPaused, true);
    assert.equal(afterRestart.peakEquity, 1000);

    // Genuine recovery (< 50% of maxDrawdownPercent) or explicit forceResume still clears the pause.
    const recovered = restarted.updateDrawdown(960, 1000);
    assert.equal(recovered.isPaused, false);
    assert.equal(recovered.drawdownPercent, 4);
  });

  it('disarms auto-reset when a normal drawdown pause later depletes (#2837)', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10, drawdownResetHours: 2 }, 1_000_000);
    riskManager.updateDrawdown(1000, 1000);
    // Normal pause first (arms drawdownPausedAt).
    const normalPause = riskManager.updateDrawdown(850, 1000);
    assert.equal(normalPause.isPaused, true);
    assert.equal(normalPause.drawdownPausedAt, 1_000_000);

    // Then depletes — clears drawdownPausedAt so auto-reset cannot trigger on a tiny uptick.
    const depleted = riskManager.updateDrawdown(-1, 1000);
    assert.equal(depleted.drawdownPausedAt, null);

    t.mock.timers.setTime(1_000_000 + HOUR_MS * 10);
    const uptick = riskManager.updateDrawdown(0.01, 1000);
    assert.equal(uptick.isPaused, true);
    assert.equal(uptick.peakEquity, 1000);
  });

  it('tracks capitalBase changes while depleted so peakEquity stays accurate on recovery (#2837)', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10, drawdownResetHours: 2 }, 1_000_000);
    riskManager.updateDrawdown(1000, 1000);
    riskManager.updateDrawdown(-600, 1000); // depleted ($1600 below peak)

    // Operator deposits +$500 while still depleted (equity -600 -> -100, capitalBase 1000 -> 1500).
    const afterDeposit = riskManager.updateDrawdown(-100, 1500);
    assert.equal(afterDeposit.isPaused, true);
    assert.equal(afterDeposit.peakEquity, 1500);
    assert.equal(riskManager.getPersistedState().capitalBase, 1500);

    // Price recovers to +$300 equity with the same capitalBase=1500: peak must stay 1500, not shift again.
    const recovering = riskManager.updateDrawdown(300, 1500);
    assert.equal(recovering.isPaused, true);
    assert.equal(recovering.peakEquity, 1500);
    assert.equal(recovering.drawdownPercent, 80);

    // Withdrawal while depleted that would rebase peak <= 0 must keep the prior
    // positive peak (never jump to abs(capitalBase) or drop to 0 and auto-resume).
    const withdrawnRm = createRiskManager('coinbase', makeConfig({ maxDrawdownPercent: 10, drawdownResetHours: 2 }), 'BTC-USDC');
    withdrawnRm.updateDrawdown(1000, 1000);
    withdrawnRm.updateDrawdown(-50, 1000); // depleted
    const zeroBase = withdrawnRm.updateDrawdown(-1050, 0); // withdrew full $1000
    assert.equal(zeroBase.isPaused, true);
    assert.equal(zeroBase.peakEquity, 1000);
    assert.equal(withdrawnRm.getPersistedState().capitalBase, 0);
    const tinyUptick = withdrawnRm.updateDrawdown(0.01, 0);
    assert.equal(tinyUptick.isPaused, true, 'must not re-seed peak to $0.01 and auto-resume');
    assert.equal(tinyUptick.peakEquity, 1000);

    // Same for a profit-withdrawn fund with negative capitalBase: peak stays 200, not abs(-5000).
    const pwRm = createRiskManager('coinbase', makeConfig({ maxDrawdownPercent: 10, drawdownResetHours: 2 }), 'BTC-USDC');
    pwRm.updateDrawdown(200, -4800);
    pwRm.updateDrawdown(-10, -4800); // depleted
    const pwWithdrawn = pwRm.updateDrawdown(-210, -5000);
    assert.equal(pwWithdrawn.isPaused, true);
    assert.equal(pwWithdrawn.peakEquity, 200);
    assert.equal(pwRm.getPersistedState().capitalBase, -5000);
  });

  it('does not trigger or consume cycleBuys auto-reset in canPlaceEntry while drawdown-paused or cap-blocked (#2837)', (t) => {
    const riskManager = setup(t, {
      maxAssetExposure: 1, maxUsdcDeployed: 1000, maxCycleBuys: 2, cycleResetHours: 1,
      maxDrawdownPercent: 10, drawdownResetHours: 0,
    }, 1_000_000);
    const pos = makePosition({ totalAsset: 0, totalCostBasis: 0, cycleBuys: 2 });

    // Hit cycleBuys limit, starting the timer at t=1_000_000.
    assert.equal(riskManager.canPlaceEntry(pos, 0, 0).allowed, false);
    assert.equal(riskManager.getPersistedState().cycleBuysLimitReachedAt, 1_000_000);

    // Enter drawdown pause before cycleResetHours elapses.
    riskManager.updateDrawdown(1000, 1000);
    riskManager.updateDrawdown(850, 1000);
    assert.equal(riskManager.getState().isDrawdownPaused, true);

    // After cycleResetHours elapses while paused, canPlaceEntry must NOT signal reset or wipe the timer.
    t.mock.timers.setTime(1_000_000 + HOUR_MS);
    const whilePaused = riskManager.canPlaceEntry(pos, 0, 0);
    assert.equal(whilePaused.allowed, false);
    assert.equal(whilePaused.shouldResetCycleBuys, false);
    assert.match(whilePaused.reason, /drawdown_paused/);
    assert.match(whilePaused.reason, /cycle_buys_limit_reached/);
    assert.equal(riskManager.getPersistedState().cycleBuysLimitReachedAt, 1_000_000);

    // Also must not auto-reset when blocked by asset cap even after drawdown resumes.
    riskManager.forceResume(850, 1000);
    const capBlocked = riskManager.canPlaceEntry(pos, 2, 0);
    assert.equal(capBlocked.allowed, false);
    assert.equal(capBlocked.shouldResetCycleBuys, false);
    assert.equal(riskManager.getPersistedState().cycleBuysLimitReachedAt, 1_000_000);

    // Once unblocked, auto-reset fires cleanly.
    const unblocked = riskManager.canPlaceEntry(pos, 0, 0);
    assert.equal(unblocked.allowed, true);
    assert.equal(unblocked.shouldResetCycleBuys, true);
  });
});

describe('risk-manager resetDrawdown (issue #742)', () => {
  it('clears peak, pause, max-seen, capital base and equityDepleted', (t) => {
    const riskManager = setup(t, { maxDrawdownPercent: 10 });
    riskManager.updateDrawdown(1000, 1000);
    riskManager.updateDrawdown(-5, 1000); // paused, depleted, maxDrawdownSeen = 100
    let state = riskManager.getState();
    assert.equal(state.isDrawdownPaused, true);
    assert.equal(state.equityDepleted, true);
    assert.equal(state.maxDrawdownSeen, 100);

    riskManager.resetDrawdown();
    state = riskManager.getState();
    assert.equal(state.peakEquity, null);
    assert.equal(state.maxDrawdownSeen, 0);
    assert.equal(state.isDrawdownPaused, false);
    assert.equal(state.drawdownPausedAt, null);
    assert.equal(state.equityDepleted, false);
    assert.equal(state.currentDrawdownPercent, 0);

    // Re-initializes cleanly from the next observation, as if brand new.
    const result = riskManager.updateDrawdown(200, 200);
    assert.equal(result.peakEquity, 200);
    assert.equal(result.isPaused, false);
  });

  it('is safe to call when never paused', (t) => {
    const riskManager = setup(t);
    riskManager.updateDrawdown(100);
    riskManager.resetDrawdown();
    const state = riskManager.getState();
    assert.equal(state.peakEquity, null);
    assert.equal(state.isDrawdownPaused, false);
  });
});

describe('risk-manager restart-safe cycle limit episodes (#1297)', () => {
  it('retains the first limit time through replacements every 59 minutes, including epoch zero', (t) => {
    const config = makeConfig();
    let rm = setup(t, {}, 0);
    assert.equal(rm.checkCycleBuysLimit(3).allowed, false);
    const snapshot = JSON.parse(JSON.stringify(rm.getPersistedState()));
    assert.equal(snapshot.cycleBuysLimitReachedAt, 0);
    t.mock.timers.setTime(59 * 60 * 1000);
    rm = createRiskManager('coinbase', config, 'BTC-USDC');
    rm.restoreState(snapshot);
    assert.equal(rm.checkCycleBuysLimit(3).shouldReset, false);
    assert.equal(rm.getPersistedState().cycleBuysLimitReachedAt, 0);
    t.mock.timers.setTime(HOUR_MS);
    assert.equal(rm.checkCycleBuysLimit(3).shouldReset, true);
    assert.equal(rm.getPersistedState().cycleBuysLimitReachedAt, null);
  });

  it('keeps the earlier valid timestamp and ignores malformed timestamps', (t) => {
    const rm = setup(t);
    rm.checkCycleBuysLimit(3);
    rm.restoreState({ cycleBuysLimitReachedAt: 500_000 });
    rm.restoreState({ cycleBuysLimitReachedAt: 900_000 });
    for (const value of [null, undefined, '1', NaN, Infinity]) {
      rm.restoreState({ cycleBuysLimitReachedAt: value });
    }
    assert.equal(rm.getPersistedState().cycleBuysLimitReachedAt, 500_000);
  });

  for (const clear of ['below-limit', 'cycle-reset', 'auto-reset']) {
    it(`does not revive a finished ${clear} episode on repeated restore or restart`, (t) => {
      const rm = setup(t);
      rm.checkCycleBuysLimit(3);
      const stale = rm.getPersistedState();
      if (clear === 'below-limit') rm.checkCycleBuysLimit(0);
      if (clear === 'cycle-reset') rm.resetCycleTracking();
      if (clear === 'auto-reset') {
        t.mock.timers.setTime(1_000_000 + HOUR_MS);
        assert.equal(rm.checkCycleBuysLimit(3).shouldReset, true);
      }
      rm.restoreState(stale);
      assert.equal(rm.getPersistedState().cycleBuysLimitReachedAt, null);
      const replacement = createRiskManager('coinbase', makeConfig(), 'BTC-USDC');
      replacement.restoreState(JSON.parse(JSON.stringify(rm.getPersistedState())));
      t.mock.timers.setTime(1_000_000 + HOUR_MS * 5);
      assert.equal(replacement.checkCycleBuysLimit(0).shouldReset, false);
      assert.equal(replacement.checkCycleBuysLimit(3).shouldReset, false);
      // Even after recurrence, an old snapshot cannot shorten this new episode.
      rm.checkCycleBuysLimit(3);
      const newTime = rm.getPersistedState().cycleBuysLimitReachedAt;
      rm.restoreState(stale);
      assert.equal(rm.getPersistedState().cycleBuysLimitReachedAt, newTime);
    });
  }
});
