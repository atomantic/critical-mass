// @ts-check
/**
 * #424 — tpAutoManaged writes tpMinPercent/tpMaxPercent/holdbackRatio straight
 * into live config.json (src/regime/regime-engine.js:776-795), and nothing guarded
 * that write-back: the safety bounds (tpAbsoluteMin/tpAbsoluteMax), the
 * minimum-spread rule (tpMax >= tpMin * 1.5), the per-adjustment rate limiter
 * (tpMaxChangePercent), and the empty-histogram/no-op refusal all lived in
 * src/regime/tp-optimizer.js:calculateAdjustment with zero test coverage. This pins
 * the exact clamp boundaries and the refuse-to-write cases.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createTpOptimizer } = require('../src/regime/tp-optimizer');
const { createRegimeEngine } = require('../src/regime/regime-engine');

// ============================================================================
// Helpers
// ============================================================================

/**
 * Baseline config mirroring src/regime/tp-optimizer.js's defaults. `tpAutoManaged`
 * is off by default so recordBodyFill()'s internal evaluate() never fires
 * mid-loop while feeding synthetic data — clamp behavior is asserted via the
 * exposed `_calculateAdjustment` test hook instead, so it isn't entangled
 * with the (separately tested) evaluation-trigger/sample-size gating.
 */
const defaultConfig = () => ({
  tpAutoManaged: false,
  tpMinPercent: 0.1,
  tpMaxPercent: 1.0,
  holdbackRatio: 0.5,
  tpAbsoluteMin: 0.05,
  tpAbsoluteMax: 5.0,
  tpMaxChangePercent: 100000, // disabled unless a test overrides it — isolates other clamps from rate limiting
});

const makeOptimizer = (overrides = {}) =>
  createTpOptimizer('test-exchange', { ...defaultConfig(), ...overrides }, {}, 'BTC-USDC');

/**
 * Feed `count` completed cycles with the same ATR-implied excursion, driven
 * by explicit increasing completedAt timestamps (no real sleeping).
 */
const feedCycles = (optimizer, impliedTpPct, count, startMs = Date.now() - count * 60_000) => {
  for (let i = 0; i < count; i++) {
    optimizer.recordBodyFill({
      atr5m: impliedTpPct,
      lastPrice: 800,
      actualTpPct: 1,
      closesCycle: true,
      completedAt: startMs + i * 60_000,
      volBaseline: 0,
    });
  }
};

// ============================================================================
// Absolute bounds: tpAbsoluteMin / tpAbsoluteMax
// ============================================================================
describe('tp-optimizer absolute bounds (tpAbsoluteMin / tpAbsoluteMax)', () => {
  it('clamps a proposal pushed far above tpAbsoluteMax down to the bound', () => {
    const optimizer = makeOptimizer();
    // All samples land in the top histogram bucket [4.75, 5.0] -> p25=4.8125, p75=4.9375
    feedCycles(optimizer, 4.9, 15);

    const adjustment = optimizer._calculateAdjustment();

    assert.ok(adjustment, 'expected an adjustment to be proposed');
    assert.ok(adjustment.tpMinPercent >= 0.05, `tpMinPercent ${adjustment.tpMinPercent} must be >= tpAbsoluteMin`);
    assert.ok(adjustment.tpMaxPercent <= 5.0, `tpMaxPercent ${adjustment.tpMaxPercent} must be <= tpAbsoluteMax`);
    // Pin the exact clamp math (src/regime/tp-optimizer.js:453-455): min is capped
    // at half of tpAbsoluteMax, max is capped at tpAbsoluteMax itself.
    assert.equal(adjustment.tpMinPercent, 2.5);
    assert.equal(adjustment.tpMaxPercent, 5.0);
  });

  it('clamps a proposal pushed far below tpAbsoluteMin up to the bound', () => {
    const optimizer = makeOptimizer();
    // All samples land in the bottom histogram bucket [0, 0.25] -> p25=0.0625, p75=0.1875
    feedCycles(optimizer, 0.01, 15);

    const adjustment = optimizer._calculateAdjustment();

    assert.ok(adjustment);
    assert.ok(adjustment.tpMinPercent >= 0.05, `tpMinPercent ${adjustment.tpMinPercent} must be >= tpAbsoluteMin`);
    assert.equal(adjustment.tpMinPercent, 0.05);
    assert.equal(adjustment.tpMaxPercent, 0.225);
  });
});

// ============================================================================
// Minimum spread: tpMaxPercent >= tpMinPercent * 1.5
// ============================================================================
describe('tp-optimizer minimum spread (tpMaxPercent >= tpMinPercent * 1.5)', () => {
  it('holds for a normal wide-spread proposal', () => {
    const optimizer = makeOptimizer();
    feedCycles(optimizer, 4.9, 15);

    const adjustment = optimizer._calculateAdjustment();

    assert.ok(adjustment.tpMaxPercent >= adjustment.tpMinPercent * 1.5);
  });

  it('is force-corrected when the tpAbsoluteMin floor pushes tpMin above what the raw percentiles would otherwise leave for tpMax', () => {
    // Raw percentiles for these cycles give proposedTpMin=0.05, proposedTpMax=0.225
    // (a healthy 4.5x natural ratio). But an operator-configured tpAbsoluteMin
    // of 0.2 floors tpMin to 0.2, which would leave tpMax (still 0.225) BELOW
    // 1.5x the floored tpMin (0.3) — this is the "raw percentiles invert"
    // case the code's explicit re-check (src/regime/tp-optimizer.js:457-460) guards
    // against.
    const optimizer = makeOptimizer({ tpAbsoluteMin: 0.2 });
    feedCycles(optimizer, 0.01, 15);

    const adjustment = optimizer._calculateAdjustment();

    assert.equal(adjustment.tpMinPercent, 0.2);
    assert.equal(adjustment.tpMaxPercent, adjustment.tpMinPercent * 1.5);
  });
});

// ============================================================================
// Rate limiting: tpMaxChangePercent
// ============================================================================
describe('tp-optimizer rate limiting (tpMaxChangePercent)', () => {
  it('bounds an upward move to tpMaxChangePercent of the current value and reports rate_limited', () => {
    const optimizer = makeOptimizer({ tpMaxChangePercent: 25, tpMinPercent: 0.1, tpMaxPercent: 1.0 });
    feedCycles(optimizer, 4.9, 15); // natural proposal (2.5, 5.0) is far above current (0.1, 1.0)

    const adjustment = optimizer._calculateAdjustment();

    assert.ok(adjustment);
    // maxMinChange = 0.1 * 25% = 0.025; maxMaxChange = 1.0 * 25% = 0.25
    assert.equal(adjustment.tpMinPercent, 0.125);
    assert.equal(adjustment.tpMaxPercent, 1.25);
    assert.match(adjustment.reason, /^rate_limited/);
  });

  it('bounds a downward move to tpMaxChangePercent of the current value and reports rate_limited', () => {
    const optimizer = makeOptimizer({ tpMaxChangePercent: 25, tpMinPercent: 1.0, tpMaxPercent: 2.0 });
    feedCycles(optimizer, 0.01, 15); // natural proposal (0.05, 0.225) is far below current (1.0, 2.0)

    const adjustment = optimizer._calculateAdjustment();

    assert.ok(adjustment);
    // maxMinChange = 1.0 * 25% = 0.25; maxMaxChange = 2.0 * 25% = 0.5
    assert.equal(adjustment.tpMinPercent, 0.75);
    assert.equal(adjustment.tpMaxPercent, 1.5);
    assert.match(adjustment.reason, /^rate_limited/);
  });

  it('never triggers rate_limited for a move that stays within the allowed change', () => {
    // Same cycles as the first bounds test, but tpMinPercent/tpMaxPercent
    // start close enough to the natural (2.5, 5.0) proposal that 25% of the
    // current values comfortably covers the gap.
    const optimizer = makeOptimizer({ tpMaxChangePercent: 25, tpMinPercent: 2.3, tpMaxPercent: 4.6 });
    feedCycles(optimizer, 4.9, 15);

    const adjustment = optimizer._calculateAdjustment();

    assert.ok(adjustment);
    assert.equal(adjustment.tpMinPercent, 2.5);
    assert.equal(adjustment.tpMaxPercent, 5.0);
    assert.match(adjustment.reason, /^percentile_based/);
  });

  it('restores the spread after rate limiting values from a narrow configured range', () => {
    const optimizer = makeOptimizer({ tpMaxChangePercent: 25, tpMinPercent: 0.17, tpMaxPercent: 0.2 });
    feedCycles(optimizer, 4.9, 15);
    const adjustment = optimizer._calculateAdjustment();
    assert.equal(adjustment.tpMinPercent, 0.2125);
    assert.ok(adjustment.tpMaxPercent >= adjustment.tpMinPercent * 1.5);
  });

  it('clamps a stale configuration back within the absolute bounds', () => {
    const optimizer = makeOptimizer({
      tpMaxChangePercent: 25, tpAbsoluteMin: 0.2, tpAbsoluteMax: 1.0,
      tpMinPercent: 0.02, tpMaxPercent: 4,
    });
    feedCycles(optimizer, 1.0, 15);
    const adjustment = optimizer._calculateAdjustment();
    assert.equal(adjustment.tpMinPercent, 0.2);
    assert.equal(adjustment.tpMaxPercent, 1.0);
  });
});

describe('TP evaluation intervals', () => {
  it('decays compressed volatility samples once per interval when no adjustment is needed', (t) => {
    const start = 1_700_000_000_000;
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const optimizer = makeOptimizer({
      tpAutoManaged: true, tpMinPercent: 0.85, tpMaxPercent: 1.425,
    });
    const sample = { atr5m: 1, lastPrice: 800, realizedVol: 1, volBaseline: 1 }; // 1% implied TP
    for (let i = 0; i < 52; i++) optimizer.recordVolatilitySample(sample);
    const weight = () => optimizer.exportState().volHistogram.reduce((total, bucket) => total + bucket.weight, 0);
    assert.equal(weight(), 2);

    t.mock.timers.tick(30 * 60_000);
    assert.equal(optimizer.evaluateVol(), null);
    assert.equal(optimizer.getStatus().lastVolEvaluationTime, start + 30 * 60_000);
    assert.equal(weight(), 1.9);
    t.mock.timers.tick(60_000);
    assert.equal(optimizer.recordVolatilitySample(sample), null);
    assert.equal(weight(), 2.9);
    assert.equal(optimizer.getStatus().lastVolEvaluationTime, start + 30 * 60_000);
  });
});

// ============================================================================
// Refuse-to-write cases: empty histogram and sub-threshold change
// ============================================================================
describe('tp-optimizer refuses to propose an adjustment', () => {
  it('returns null for an empty histogram (p50 === 0)', () => {
    const optimizer = makeOptimizer();
    assert.equal(optimizer._calculateAdjustment(), null);
  });

  it('returns null when the proposal is within 5% of the current values', () => {
    // Cycles at 1.0% give natural proposedTpMin=0.85, proposedTpMax=1.425
    // with no clamping active (defaults leave plenty of headroom).
    const optimizer = makeOptimizer({ tpMinPercent: 0.85, tpMaxPercent: 1.425 });
    feedCycles(optimizer, 1.0, 15);

    assert.equal(optimizer._calculateAdjustment(), null, 'an exact match to the current config must not re-write it');
  });

  it('returns a real adjustment once the change clears 5% of the current value', () => {
    const optimizer = makeOptimizer({ tpMinPercent: 0.8, tpMaxPercent: 1.425 }); // 0.85 is 6.25% above 0.8
    feedCycles(optimizer, 1.0, 15);

    assert.notEqual(optimizer._calculateAdjustment(), null);
  });

  it('treats a proposal exactly 5% away as unchanged', () => {
    // Proposal is (0.85, 1.425): exactly 5% above current tpMin
    const optimizer = makeOptimizer({ tpMinPercent: 0.85 / 1.05, tpMaxPercent: 1.425 });
    feedCycles(optimizer, 1.0, 15);

    assert.equal(optimizer._calculateAdjustment(), null);
  });

  it('does not rewrite the current values when the limited step rounds away', () => {
    const optimizer = makeOptimizer({ tpMaxChangePercent: 0.001 });
    feedCycles(optimizer, 4.9, 15);

    assert.equal(optimizer._calculateAdjustment(), null);
  });

  it('still adjusts when the rate limit equals the 5% noise threshold', () => {
    const optimizer = makeOptimizer({ tpMaxChangePercent: 5, tpMinPercent: 0.1, tpMaxPercent: 1.0 });
    feedCycles(optimizer, 4.9, 15);

    assert.equal(optimizer._calculateAdjustment().tpMinPercent, 0.105);
  });
});

// ============================================================================
// Churn (#3059): noise must not rewrite config, a real shift must
// ============================================================================
describe('tp-optimizer adjustment churn', () => {
  // Deterministic ±3% noise around a level
  const noisy = (level, i) => level * (1 + 0.03 * Math.sin(i * 2.399));

  const run = (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
    const config = { ...defaultConfig(), tpAutoManaged: true, tpMaxChangePercent: 25 };
    const optimizer = createTpOptimizer('test-exchange', config, {}, 'BTC-USDC');
    let sample = 0;
    // Each evaluation window holds 30 one-minute samples
    return (level, evaluations) => {
      const adjustments = [];
      for (let e = 0; e < evaluations; e++) {
        for (let m = 0; m < 30; m++) {
          t.mock.timers.tick(60_000);
          const adjustment = optimizer.recordVolatilitySample({ atr5m: noisy(level, sample++), lastPrice: 800 });
          if (adjustment) {
            Object.assign(config, adjustment);
            adjustments.push(adjustment);
          }
        }
      }
      return adjustments;
    };
  };

  // 1.0 puts the implied TP (1%) on a histogram bucket edge, the noisiest case
  for (const level of [1.0, 1.1]) {
    it(`makes at most 2 adjustments over 48 stationary evaluations at atr5m ${level}`, (t) => {
      const feed = run(t);
      // Settle from the arbitrary starting config first
      feed(level, 48);
      assert.ok(feed(level, 48).length <= 2);
    });
  }

  it('still adjusts after the movement scale doubles', (t) => {
    const feed = run(t);
    feed(1.0, 48);
    assert.ok(feed(2.0, 48).length > 0);
  });
});

describe('tp-optimizer cycle age decay', () => {
  it('lets fresh cycles outweigh old ones, including after compression', () => {
    const optimizer = makeOptimizer();
    const monthMs = 30 * 24 * 60 * 60_000;
    feedCycles(optimizer, 4.0, 60, Date.now() - 10 * monthMs);
    feedCycles(optimizer, 1.0, 10);

    assert.ok(optimizer.getStatus().percentiles.p75 < 1.25);
    assert.ok(optimizer._getHistogram().reduce((sum, b) => sum + b.weight, 0) < 0.1);
  });
});

// ============================================================================
// tpAutoManaged master switch
// ============================================================================
describe('tp-optimizer tpAutoManaged off-switch', () => {
  it('evaluate()/evaluateVol()/recordBodyFill() only ever propose an adjustment when tpAutoManaged is true', () => {
    const cycleData = { atr5m: 4.9, lastPrice: 800, actualTpPct: 2, closesCycle: true, volBaseline: 0 };
    const enabled = makeOptimizer({ tpAutoManaged: true, tpMinSampleSize: 1, tpEvaluationCycles: 1 });
    const disabled = makeOptimizer({ tpAutoManaged: false, tpMinSampleSize: 1, tpEvaluationCycles: 1 });

    assert.notEqual(enabled.recordBodyFill(cycleData), null, 'tpAutoManaged:true must be able to produce an adjustment');
    assert.equal(disabled.recordBodyFill(cycleData), null, 'tpAutoManaged:false must never write an adjustment');
    assert.equal(disabled.evaluate(), null);
    assert.equal(disabled.evaluateVol(), null);
  });
});

// ============================================================================
// exportState / importState round trip
// ============================================================================
describe('tp-optimizer exportState / importState round trip', () => {
  it('restores sampleCount, recentCycleCount, volSampleCount, and percentiles exactly', (t) => {
    // Cycle weights depend on age, so compare both optimizers at one instant
    t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
    const source = makeOptimizer();
    feedCycles(source, 2.0, 8);
    source.recordVolatilitySample({ atr5m: 50, lastPrice: 60000, realizedVol: 0.02, volBaseline: 0.02 });
    source.recordVolatilitySample({ atr5m: 60, lastPrice: 60000, realizedVol: 0.02, volBaseline: 0.02 });

    const exported = source.exportState();
    const target = makeOptimizer();
    target.importState(exported);

    const sourceStatus = source.getStatus();
    const targetStatus = target.getStatus();

    assert.equal(targetStatus.sampleCount, sourceStatus.sampleCount);
    assert.equal(targetStatus.sampleCount, 8);
    assert.equal(targetStatus.recentCycleCount, sourceStatus.recentCycleCount);
    assert.equal(targetStatus.recentCycleCount, 8);
    assert.equal(targetStatus.volSampleCount, sourceStatus.volSampleCount);
    assert.equal(targetStatus.volSampleCount, 2);
    assert.deepEqual(targetStatus.percentiles, sourceStatus.percentiles);
    assert.equal(targetStatus.histogramShapeMismatch, false);
  });

  it('imports saved state that still carries the removed volatility baselines', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
    const source = makeOptimizer();
    feedCycles(source, 2.0, 8);
    const saved = source.exportState();
    Object.assign(saved.stats, { avgVolBaseline: 1.2, historicalVolBaseline: 0.9 });
    saved.recentCycles.forEach(cycle => Object.assign(cycle, { volBaseline: 1.1 }));

    const target = makeOptimizer();
    target.importState(saved);

    assert.equal(target.getStatus().sampleCount, 8);
    assert.deepEqual(target.getStatus().percentiles, source.getStatus().percentiles);
    assert.equal('avgVolBaseline' in target.exportState().stats, false);
  });

  it('discards a persisted histogram with the wrong bucket count, warns, and surfaces it via getStatus()', () => {
    const optimizer = makeOptimizer();
    const before = optimizer._getHistogram().map(b => ({ ...b }));

    const lines = [];
    const original = { log: console.log, warn: console.warn, error: console.error };
    console.log = (line) => lines.push(line);
    console.warn = (line) => lines.push(line);
    console.error = (line) => lines.push(line);
    try {
      // BUCKET_COUNT is 20; a length-1 histogram simulates a stale/incompatible persisted state.
      optimizer.importState({ histogram: [{ min: 0, max: 1, weight: 5, count: 5 }] });
    } finally {
      console.log = original.log;
      console.warn = original.warn;
      console.error = original.error;
    }

    assert.deepEqual(optimizer._getHistogram(), before, 'a mismatched histogram must be discarded, not applied');
    assert.equal(optimizer.getStatus().histogramShapeMismatch, true);
    assert.ok(
      lines.some(line => line.includes('histogram shape mismatch')),
      'expected a warn log naming the discarded histogram'
    );
  });

  it('clears histogramShapeMismatch after a subsequent successful import', () => {
    const optimizer = makeOptimizer();
    optimizer.importState({ histogram: [{ min: 0, max: 1, weight: 5, count: 5 }] });
    assert.equal(optimizer.getStatus().histogramShapeMismatch, true);

    optimizer.importState(makeOptimizer().exportState());

    assert.equal(optimizer.getStatus().histogramShapeMismatch, false);
  });
});

describe('TP optimizer completed-body and market evidence', () => {
  it('records an intermediate live body and does not double count a repeated sell notification', async (t) => {
    const pair = '__test2815__';
    const engine = createRegimeEngine('coinbase', pair, { dryRun: false, productId: pair }, {});
    t.after(() => engine._test.clearTimers());
    const orderId = 'first-tp';
    Object.assign(engine._getConfig(), { tpAutoManaged: true });
    Object.assign(engine._getMarketState(), { atr5m: 250, lastPrice: 50000, volBaseline: 1 });
    Object.assign(engine._getPositionState(), {
      celestialBodies: [orderId, 'second-tp'].map(tpOrderId => ({
        id: tpOrderId, tier: 'satellite', assetQty: 0.01, costBasis: 500, avgPrice: 50000,
        tpOrderId, tpPrice: 51000, assetOnOrder: 0.009, sourceOrderIds: [], buyOrders: [],
      })),
      totalAsset: 0.02, totalCostBasis: 1000, avgCostBasis: 50000, cycleBuys: 2,
    });
    engine._test.setRunning(true);
    engine._test.setProductDetails({ baseMinSize: '0.0001', baseIncrement: '0.00000001' });
    engine._test.setAdapter({
      getOrderFills: async () => [{
        tradeId: 'first-sale', orderId, side: 'sell', price: '51000', size: '0.009',
        totalCommission: '0', rebate: '0', tradeTime: new Date().toISOString(),
      }],
    });
    engine._test.setOrderExecutor({
      ...engine._test.getOrderExecutor(),
      removeBodyTracking() {},
      handleOrderFill() {},
    });

    await engine._test.handleOrderFill({ orderId, side: 'sell', isPartialFill: false });
    await engine._test.handleOrderFill({ orderId, side: 'sell', isPartialFill: false });

    const { tpOptimizer } = engine.getStatus();
    assert.equal(engine._getPositionState().cyclesCompleted, 0);
    assert.equal(engine._getPositionState().celestialBodies.length, 1);
    assert.equal(tpOptimizer.sampleCount, 1);
    assert.ok(tpOptimizer.percentiles.p50 > 3.9 && tpOptimizer.percentiles.p50 < 4.3);
  });

  it('learns above 5% from recent and compressed samples, including across a range change', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
    const config = defaultConfig();
    const optimizer = createTpOptimizer('test-exchange', config, {}, 'BTC-USDC');
    const recordVol = atr5m => optimizer.recordVolatilitySample({ atr5m, lastPrice: 800, realizedVol: 1, volBaseline: 1 });
    for (let i = 0; i < 52; i++) recordVol(4);
    assert.equal(optimizer.exportState().volHistogram.at(-1).max, 5);

    config.tpAbsoluteMax = 10;
    for (let i = 0; i < 60; i++) recordVol(8);
    feedCycles(optimizer, 8, 55);
    const state = optimizer.exportState();
    assert.equal(state.histogram.at(-1).max, 10);
    assert.equal(state.volHistogram.at(-1).max, 10);
    assert.equal(state.histogram.find(b => b.min === 8).count, 5);
    assert.equal(state.volHistogram.find(b => b.min === 8).count, 10);
    assert.equal(state.volHistogram.reduce((sum, b) => sum + b.count, 0), 62);
    assert.ok(optimizer.getStatus().percentiles.p50 > 7.5);
    assert.ok(optimizer._calculateAdjustment().tpMaxPercent > 5);

    const restored = makeOptimizer({ tpAbsoluteMax: 10 });
    restored.importState(state);
    assert.deepEqual(restored.getStatus().percentiles, optimizer.getStatus().percentiles);
    const restoredNarrow = makeOptimizer();
    restoredNarrow.importState(state);
    assert.equal(restoredNarrow.exportState().histogram.at(-1).count, 5);
    assert.ok(restoredNarrow.getStatus().percentiles.p75 <= 5);
  });

  it('converges on stable market evidence when live adjustments feed back into achieved TP', () => {
    const config = {
      ...defaultConfig(), tpAutoManaged: true, tpMinSampleSize: 1, tpEvaluationCycles: 1,
      tpMaxChangePercent: 25, tpMinPercent: 2.0, tpMaxPercent: 4.0,
    };
    const optimizer = createTpOptimizer('test-exchange', config, {}, 'BTC-USDC');

    for (let i = 0; i < 120; i++) {
      const adjustment = optimizer.recordBodyFill({
        actualTpPct: config.tpMinPercent, closesCycle: i % 2 === 0, volBaseline: 1,
        atr5m: 2.1, lastPrice: 800,
      });
      if (adjustment) Object.assign(config, adjustment);
    }

    assert.equal(config.tpMinPercent, 1.65);
    assert.equal(config.tpMaxPercent, 2.625);
    assert.ok(optimizer.getStatus().percentiles.p50 > 2);
    assert.deepEqual(optimizer.exportState().recentCycles.slice(-2).map(fill => fill.closesCycle), [true, false]);
    assert.equal(optimizer._calculateAdjustment(), null);
  });

  it('retains legacy fill observations and volatility history without restoring achieved TP as evidence', () => {
    const optimizer = makeOptimizer();
    const legacy = optimizer.exportState();
    delete legacy.cycleSampleVersion;
    legacy.recentCycles = [{ optimalTpPct: 0.1, actualTpPct: 0.1, completedAt: 123, volBaseline: 0 }];
    Object.assign(legacy.histogram[0], { count: 100, weight: 100 });
    Object.assign(legacy.volHistogram[16], { count: 2, weight: 2 });
    legacy.stats.totalSampleCount = 101;
    optimizer.importState(legacy);

    assert.equal(optimizer.getStatus().sampleCount, 101);
    assert.ok(optimizer.getStatus().percentiles.p25 > 4);
    const migrated = optimizer.exportState();
    assert.equal(migrated.recentCycles[0].actualTpPct, 0.1);
    assert.equal(migrated.recentCycles[0].closesCycle, true);
    assert.equal(migrated.recentCycles[0].impliedTpPct, undefined);
    assert.equal(migrated.histogram[0].weight, 0);
    assert.equal(migrated.volHistogram[16].weight, 2);
  });

  it('records fills without market data without using their achieved TP for recommendations', () => {
    const optimizer = makeOptimizer();
    optimizer.recordBodyFill({ actualTpPct: 0.2, closesCycle: false, volBaseline: 0, atr5m: 0, lastPrice: 800 });

    assert.equal(optimizer.getStatus().sampleCount, 1);
    assert.equal(optimizer._calculateAdjustment(), null);
  });
});
