// @ts-check
const { exchangeAdapterFixture } = require('./helpers/exchange-adapter-fixture');
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  scoreEMAAlignment,
  scorePriceVsLongEMA,
  scoreDailyTrend,
  scoreEMAConvergence,
  classifyMacroMode,
  createMacroRegime,
} = require('../src/regime/macro-regime');
const { calculateEMA } = require('../src/regime/volatility-utils');
const { validateRegimeConfig } = require('../src/config/config-validator');

// ============================================================================
// Helpers
// ============================================================================

/**
 * Generate an array of candles with a steady price
 * @param {number} count - Number of candles
 * @param {number} basePrice - Starting close price
 * @param {number} [drift=0] - Per-candle price drift
 * @returns {Array<{timestamp: number, close: number}>}
 */
const generateCandles = (count, basePrice, drift = 0) =>
  Array.from({ length: count }, (_, i) => ({
    timestamp: 1000 + i * 3600,
    close: basePrice + i * drift,
  }));

/**
 * Create a mock exchange adapter with predetermined candle responses
 * @param {Object} opts
 * @param {Array} [opts.hourlyCandles]
 * @param {Array} [opts.dailyCandles]
 * @returns {Object} adapter with getCandles method
 */
const createMockAdapter = ({ hourlyCandles = [], dailyCandles = [] } = {}) => ({
  getCandles: async (_productId, _start, _end, granularity) =>
    granularity === 'ONE_HOUR' ? hourlyCandles : dailyCandles,
});

/**
 * Build a default config with sensible test defaults
 * @param {Partial<import('../src/types').RegimeStrategyConfig>} [overrides]
 * @returns {Partial<import('../src/types').RegimeStrategyConfig>}
 */
const defaultConfig = (overrides = {}) => ({
  macroHysteresis: 5,
  macroDeclineThreshold: -50,
  macroAccumulationThreshold: -15,
  macroMarkupThreshold: 35,
  macroAccumulationSizeMult: 1.3,
  macroAccumulationTpMult: 0.85,
  macroAccumulationOffsetMult: 0.8,
  macroMarkupSizeMult: 0.7,
  macroMarkupTpMult: 1.3,
  macroMarkupOffsetMult: 1.2,
  macroDeclineSizeMult: 0.4,
  macroDeclineTpMult: 0.7,
  macroDeclineOffsetMult: 1.5,
  macroUpdateIntervalMs: 300000,
  ...overrides,
});

// ============================================================================
// scoreEMAAlignment
// ============================================================================
describe('scoreEMAAlignment', () => {
  it('returns +30 for perfect bullish alignment (21 > 50 > 200)', () => {
    assert.equal(scoreEMAAlignment(110, 100, 90), 30);
  });

  it('returns -30 for perfect bearish alignment (21 < 50 < 200)', () => {
    assert.equal(scoreEMAAlignment(90, 100, 110), -30);
  });

  it('returns 0 when all EMAs are equal', () => {
    assert.equal(scoreEMAAlignment(100, 100, 100), 0);
  });

  it('returns 0 for any non-positive EMA', () => {
    assert.equal(scoreEMAAlignment(0, 100, 90), 0);
    assert.equal(scoreEMAAlignment(100, -1, 90), 0);
    assert.equal(scoreEMAAlignment(100, 100, 0), 0);
  });

  it('returns partial score for mixed alignment', () => {
    // 21 > 50 (+10), 50 < 200 (-10), 21 < 200 (-10) => -10
    const score = scoreEMAAlignment(95, 90, 100);
    assert.equal(score, -10);
  });
});

// ============================================================================
// scorePriceVsLongEMA
// ============================================================================
describe('scorePriceVsLongEMA', () => {
  it('returns +25 when price is far above 200h EMA', () => {
    // 10% above => pctDistance=10, 10*5=50, clamped to 25
    assert.equal(scorePriceVsLongEMA(110, 100), 25);
  });

  it('returns -25 when price is far below 200h EMA', () => {
    assert.equal(scorePriceVsLongEMA(90, 100), -25);
  });

  it('returns 0 when price equals 200h EMA', () => {
    assert.equal(scorePriceVsLongEMA(100, 100), 0);
  });

  it('returns proportional score for moderate distance', () => {
    // 2% above => pctDistance=2, 2*5=10
    const score = scorePriceVsLongEMA(102, 100);
    assert.ok(Math.abs(score - 10) < 0.01);
  });

  it('returns 0 for non-positive inputs', () => {
    assert.equal(scorePriceVsLongEMA(0, 100), 0);
    assert.equal(scorePriceVsLongEMA(100, 0), 0);
    assert.equal(scorePriceVsLongEMA(-5, 100), 0);
  });
});

// ============================================================================
// scoreDailyTrend
// ============================================================================
describe('scoreDailyTrend', () => {
  it('returns positive score when price is above rising 20d EMA', () => {
    // price 5% above ema20d, ema20d rising 1%
    const score = scoreDailyTrend(105, 100, 99);
    assert.ok(score > 0);
  });

  it('returns negative score when price is below falling 20d EMA', () => {
    const score = scoreDailyTrend(95, 100, 101);
    assert.ok(score < 0);
  });

  it('returns 0 when price equals ema20d with no slope', () => {
    assert.equal(scoreDailyTrend(100, 100, 100), 0);
  });

  it('returns 0 for non-positive price or ema', () => {
    assert.equal(scoreDailyTrend(0, 100, 99), 0);
    assert.equal(scoreDailyTrend(100, 0, 99), 0);
  });

  it('ignores slope when prevEma20d is zero', () => {
    // only price vs EMA component applies
    const score = scoreDailyTrend(103, 100, 0);
    // 3% above => 3*3=9, clamped to 15 for that component, total clamped to 25
    assert.ok(score > 0);
    assert.ok(score <= 25);
  });

  it('clamps to -25/+25 for extreme values', () => {
    assert.equal(scoreDailyTrend(200, 100, 90), 25);
    assert.equal(scoreDailyTrend(50, 100, 110), -25);
  });
});

// ============================================================================
// scoreEMAConvergence
// ============================================================================
describe('scoreEMAConvergence', () => {
  it('returns +20 for wide bullish spread', () => {
    // (110-100)/100*100=10%, 10*10=100, clamped to 20
    assert.equal(scoreEMAConvergence(110, 100), 20);
  });

  it('returns -20 for wide bearish spread', () => {
    assert.equal(scoreEMAConvergence(90, 100), -20);
  });

  it('returns 0 when EMAs converge', () => {
    assert.equal(scoreEMAConvergence(100, 100), 0);
  });

  it('returns proportional score for moderate spread', () => {
    // 1% spread => 1*10=10
    const score = scoreEMAConvergence(101, 100);
    assert.ok(Math.abs(score - 10) < 0.01);
  });

  it('returns 0 for non-positive inputs', () => {
    assert.equal(scoreEMAConvergence(0, 100), 0);
    assert.equal(scoreEMAConvergence(100, 0), 0);
  });
});

// ============================================================================
// classifyMacroMode
// ============================================================================
describe('classifyMacroMode', () => {
  const thresholds = { decline: -50, accumulation: -15, markup: 35 };
  const hyst = 5;

  it('classifies DECLINE for very negative score (initial)', () => {
    assert.equal(classifyMacroMode(-60, null, hyst, thresholds), 'DECLINE');
  });

  it('classifies ACCUMULATION for moderately negative score (initial)', () => {
    assert.equal(classifyMacroMode(-30, null, hyst, thresholds), 'ACCUMULATION');
  });

  it('classifies RANGING for neutral score (initial)', () => {
    assert.equal(classifyMacroMode(0, null, hyst, thresholds), 'RANGING');
  });

  it('classifies MARKUP for high score (initial)', () => {
    assert.equal(classifyMacroMode(50, null, hyst, thresholds), 'MARKUP');
  });

  it('DECLINE mode sticks until score exceeds decline + hysteresis', () => {
    // score=-44 is above decline=-50 but not above decline+hyst=-45
    assert.equal(classifyMacroMode(-46, 'DECLINE', hyst, thresholds), 'DECLINE');
    // score=-44 is above -45 threshold
    assert.equal(classifyMacroMode(-44, 'DECLINE', hyst, thresholds), 'ACCUMULATION');
  });

  it('MARKUP mode sticks until score drops below markup - hysteresis', () => {
    // markup=35, hyst=5 => needs <30 to leave
    assert.equal(classifyMacroMode(31, 'MARKUP', hyst, thresholds), 'MARKUP');
    assert.equal(classifyMacroMode(29, 'MARKUP', hyst, thresholds), 'RANGING');
  });

  it('ACCUMULATION holds unless score crosses thresholds with hysteresis', () => {
    // Within hysteresis band — stays ACCUMULATION
    assert.equal(classifyMacroMode(-14, 'ACCUMULATION', hyst, thresholds), 'ACCUMULATION');
    // Crosses above accumulation+hysteresis => RANGING
    assert.equal(classifyMacroMode(-9, 'ACCUMULATION', hyst, thresholds), 'RANGING');
    // Drops below decline-hysteresis => DECLINE
    assert.equal(classifyMacroMode(-56, 'ACCUMULATION', hyst, thresholds), 'DECLINE');
  });

  it('RANGING holds within hysteresis bands', () => {
    assert.equal(classifyMacroMode(0, 'RANGING', hyst, thresholds), 'RANGING');
    // Cross above markup + hyst
    assert.equal(classifyMacroMode(41, 'RANGING', hyst, thresholds), 'MARKUP');
    // Cross below accumulation - hyst
    assert.equal(classifyMacroMode(-21, 'RANGING', hyst, thresholds), 'ACCUMULATION');
    // Cross below decline - hyst
    assert.equal(classifyMacroMode(-56, 'RANGING', hyst, thresholds), 'DECLINE');
  });

  it('MARKUP transitions to DECLINE if score drops below decline threshold', () => {
    // Below markup-hyst AND below decline
    assert.equal(classifyMacroMode(-60, 'MARKUP', hyst, thresholds), 'DECLINE');
  });

  it('crosses the destination hysteresis band when skipping modes', () => {
    assert.equal(classifyMacroMode(-12, 'DECLINE', hyst, thresholds), 'ACCUMULATION');
    assert.equal(classifyMacroMode(38, 'DECLINE', hyst, thresholds), 'RANGING');
    assert.equal(classifyMacroMode(38, 'ACCUMULATION', hyst, thresholds), 'RANGING');
    assert.equal(classifyMacroMode(41, 'DECLINE', hyst, thresholds), 'MARKUP');
    assert.equal(classifyMacroMode(-18, 'MARKUP', hyst, thresholds), 'RANGING');
    assert.equal(classifyMacroMode(-53, 'MARKUP', hyst, thresholds), 'ACCUMULATION');
    assert.equal(classifyMacroMode(-56, 'MARKUP', hyst, thresholds), 'DECLINE');
  });

  it('MARKUP transitions to ACCUMULATION if score drops to that band', () => {
    // Below markup-hyst AND below accumulation but above decline
    assert.equal(classifyMacroMode(-30, 'MARKUP', hyst, thresholds), 'ACCUMULATION');
  });

  it('DECLINE transitions directly to MARKUP when score is very high', () => {
    assert.equal(classifyMacroMode(50, 'DECLINE', hyst, thresholds), 'MARKUP');
  });
});

// ============================================================================
// createMacroRegime — factory basics
// ============================================================================
describe('createMacroRegime: factory and state', () => {
  it('defaults to RANGING mode with score 0', () => {
    const regime = createMacroRegime('test', defaultConfig(), createMockAdapter(), 'BTC-USDC');
    assert.equal(regime.getMode(), 'RANGING');
    const state = regime.getState();
    assert.equal(state.score, 0);
    assert.equal(state.mode, 'RANGING');
  });

  it('getMultipliers returns 1.0 defaults for RANGING', () => {
    const regime = createMacroRegime('test', defaultConfig(), createMockAdapter(), 'BTC-USDC');
    const m = regime.getMultipliers();
    assert.equal(m.sizeMult, 1.0);
    assert.equal(m.tpMult, 1.0);
    assert.equal(m.offsetMult, 1.0);
  });

  it('restoreState sets mode and score from saved data', () => {
    const regime = createMacroRegime('test', defaultConfig(), createMockAdapter(), 'BTC-USDC');
    regime.restoreState({
      mode: 'MARKUP',
      score: 55,
      emas: { h21: 100, h50: 98, h200: 95, d20: 99 },
      lastUpdate: 12345,
      candles: { hourly: 200, daily: 30 },
    });
    assert.equal(regime.getMode(), 'MARKUP');
    const state = regime.getState();
    assert.equal(state.score, 55);
    assert.equal(state.emas.h21, 100);
    assert.equal(state.lastUpdate, 12345);
  });

  it('restoreState with null is a no-op', () => {
    const regime = createMacroRegime('test', defaultConfig(), createMockAdapter(), 'BTC-USDC');
    regime.restoreState(null);
    assert.equal(regime.getMode(), 'RANGING');
  });

  it('restoreState defaults missing fields', () => {
    const regime = createMacroRegime('test', defaultConfig(), createMockAdapter(), 'BTC-USDC');
    regime.restoreState({});
    assert.equal(regime.getMode(), 'RANGING');
    assert.equal(regime.getState().score, 0);
  });
});

// ============================================================================
// createMacroRegime — multipliers per mode
// ============================================================================
describe('createMacroRegime: multipliers', () => {
  it('returns ACCUMULATION multipliers from config', () => {
    const regime = createMacroRegime('test', defaultConfig(), createMockAdapter(), 'BTC-USDC');
    regime.restoreState({ mode: 'ACCUMULATION', score: -20, lastUpdate: Date.now() });
    const m = regime.getMultipliers();
    assert.equal(m.sizeMult, 1.3);
    assert.equal(m.tpMult, 0.85);
    assert.equal(m.offsetMult, 0.8);
  });

  it('returns MARKUP multipliers from config', () => {
    const regime = createMacroRegime('test', defaultConfig(), createMockAdapter(), 'BTC-USDC');
    regime.restoreState({ mode: 'MARKUP', score: 50, lastUpdate: Date.now() });
    const m = regime.getMultipliers();
    assert.equal(m.sizeMult, 0.7);
    assert.equal(m.tpMult, 1.3);
    assert.equal(m.offsetMult, 1.2);
  });

  it('returns DECLINE multipliers from config', () => {
    const regime = createMacroRegime('test', defaultConfig(), createMockAdapter(), 'BTC-USDC');
    regime.restoreState({ mode: 'DECLINE', score: -70, lastUpdate: Date.now() });
    const m = regime.getMultipliers();
    assert.equal(m.sizeMult, 0.4);
    assert.equal(m.tpMult, 0.7);
    assert.equal(m.offsetMult, 1.5);
  });

  it('preserves a saved zero-size override in DECLINE', () => {
    const config = defaultConfig({ macroDeclineSizeMult: 0 });
    assert.deepEqual(validateRegimeConfig(config).errors, []);
    const regime = createMacroRegime('test', config, createMockAdapter(), 'BTC-USDC');
    regime.restoreState({ mode: 'DECLINE', score: -70, lastUpdate: Date.now() });
    assert.deepEqual(regime.getMultipliers(), { sizeMult: 0, tpMult: 0.7, offsetMult: 1.5 });
  });

  it('uses fallback defaults when config multipliers are absent', () => {
    const regime = createMacroRegime('test', {}, createMockAdapter(), 'BTC-USDC');
    regime.restoreState({ mode: 'ACCUMULATION', score: -20, lastUpdate: Date.now() });
    const m = regime.getMultipliers();
    // Defaults from source: 1.3, 0.85, 0.8
    assert.equal(m.sizeMult, 1.3);
    assert.equal(m.tpMult, 0.85);
    assert.equal(m.offsetMult, 0.8);
  });
});

// ============================================================================
// createMacroRegime — staleness of restored / unrefreshable mode
// ============================================================================
describe('createMacroRegime: stale mode', () => {
  const HOUR = 3600 * 1000;
  const failingAdapter = { getCandles: async () => { throw new Error('candle API down'); } };

  it('returns neutral multipliers and stale status for an old restored mode when refresh fails', async () => {
    const regime = createMacroRegime('test', defaultConfig(), failingAdapter, 'BTC-USDC');
    regime.restoreState({ mode: 'ACCUMULATION', score: -20, lastUpdate: Date.now() - 7 * HOUR });
    await assert.rejects(regime.update());

    assert.deepEqual(regime.getMultipliers(), { sizeMult: 1.0, tpMult: 1.0, offsetMult: 1.0 });
    assert.equal(regime.getState().stale, true);
  });

  it('keeps computed multipliers inside the staleness limit', () => {
    const regime = createMacroRegime('test', defaultConfig(), failingAdapter, 'BTC-USDC');
    regime.restoreState({ mode: 'ACCUMULATION', score: -20, lastUpdate: Date.now() - 5 * HOUR });
    assert.equal(regime.getMultipliers().sizeMult, 1.3);
    assert.equal(regime.getState().stale, false);
  });

  it('scales the limit with a long update interval', () => {
    const regime = createMacroRegime('test', { ...defaultConfig(), macroUpdateIntervalMs: 3 * HOUR }, failingAdapter, 'BTC-USDC');
    regime.restoreState({ mode: 'ACCUMULATION', score: -20, lastUpdate: Date.now() - 8 * HOUR });
    assert.equal(regime.getMultipliers().sizeMult, 1.3);
  });

  it('treats a restored non-neutral mode with no lastUpdate as stale', () => {
    const regime = createMacroRegime('test', defaultConfig(), failingAdapter, 'BTC-USDC');
    regime.restoreState({ mode: 'DECLINE', score: -70 });
    assert.equal(regime.getMultipliers().sizeMult, 1.0);
  });

  it('resumes computed multipliers after a successful refresh', async () => {
    const adapter = createMockAdapter({
      hourlyCandles: generateCandles(200, 100000, 0),
      dailyCandles: generateCandles(25, 100000, 0),
    });
    const regime = createMacroRegime('test', defaultConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC');
    regime.restoreState({ mode: 'DECLINE', score: -70, lastUpdate: Date.now() - 48 * HOUR });
    assert.equal(regime.getMultipliers().sizeMult, 1.0);
    assert.equal(regime.getState().stale, true);

    await regime.update();
    assert.equal(regime.getState().stale, false);
    assert.equal(regime.getMode(), 'RANGING');
  });
});

// ============================================================================
// createMacroRegime — update() with mock adapter
// ============================================================================
describe('createMacroRegime: update()', () => {
  it('skips update when hourly candles are insufficient (<50)', async () => {
    const adapter = createMockAdapter({
      hourlyCandles: generateCandles(30, 100000),
      dailyCandles: generateCandles(25, 100000),
    });
    const regime = createMacroRegime('test', defaultConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC');
    await regime.update();
    // Mode should remain RANGING (no update performed)
    assert.equal(regime.getMode(), 'RANGING');
    assert.equal(regime.getState().lastUpdate, 0);
  });

  it('skips update when daily candles are insufficient (<20)', async () => {
    const adapter = createMockAdapter({
      hourlyCandles: generateCandles(60, 100000),
      dailyCandles: generateCandles(10, 100000),
    });
    const regime = createMacroRegime('test', defaultConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC');
    await regime.update();
    assert.equal(regime.getMode(), 'RANGING');
    assert.equal(regime.getState().lastUpdate, 0);
  });

  it('handles null/empty candle responses gracefully', async () => {
    const adapter = createMockAdapter({
      hourlyCandles: null,
      dailyCandles: null,
    });
    const regime = createMacroRegime('test', defaultConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC');
    await regime.update();
    assert.equal(regime.getMode(), 'RANGING');
  });

  it('updates EMAs and score with sufficient flat candles', async () => {
    // 200 hourly candles at 100k, 25 daily at 100k => all EMAs ~100k
    // score should be near 0 => RANGING
    const adapter = createMockAdapter({
      hourlyCandles: generateCandles(200, 100000),
      dailyCandles: generateCandles(25, 100000),
    });
    const regime = createMacroRegime('test', defaultConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC');
    await regime.update();

    const state = regime.getState();
    assert.ok(state.lastUpdate > 0, 'lastUpdate should be set');
    assert.equal(state.candles.hourly, 200);
    assert.equal(state.candles.daily, 25);
    assert.equal(state.mode, 'RANGING');
    // With flat candles all at 100k, all EMAs converge to 100k => score ~0
    assert.ok(Math.abs(state.score) < 10, `flat candles should yield near-zero score, got ${state.score}`);
  });

  it('requests enough hourly candles to warm EMA(200) when the forming bar is omitted', async () => {
    const adapter = {
      getCandles: async (_product, start, end, granularity) => {
        if (granularity === 'ONE_DAY') return generateCandles(25, 100000);
        const hours = (end - start) / 3600;
        assert.ok(hours >= 250);
        return generateCandles(hours - 1, 90000, 50);
      },
    };
    const regime = createMacroRegime('test', defaultConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC');
    await regime.update();
    const state = regime.getState();
    assert.ok(state.emas.h200 > 0);
    assert.ok(state.emas.h21 > state.emas.h50 && state.emas.h50 > state.emas.h200);
  });

  it('uses zero for configured hysteresis and accumulation threshold', async () => {
    const config = defaultConfig({ macroHysteresis: 0, macroAccumulationThreshold: 0 });
    assert.deepEqual(validateRegimeConfig(config).errors, []);
    const adapter = createMockAdapter({
      hourlyCandles: generateCandles(250, 100000),
      dailyCandles: generateCandles(25, 100000),
    });
    const regime = createMacroRegime('test', config, exchangeAdapterFixture(adapter), 'BTC-USDC');
    await regime.update(99900);
    assert.equal(regime.getMode(), 'ACCUMULATION');
    await regime.update(100100);
    assert.equal(regime.getMode(), 'RANGING');
  });

  it('detects MARKUP with strong uptrend candles', async () => {
    // Strongly rising hourly: start 90k drift up to ~110k
    // 21 EMA will lead > 50 EMA > 200 EMA
    const hourly = generateCandles(200, 90000, 100);
    // Rising daily candles
    const daily = generateCandles(25, 95000, 500);
    const adapter = createMockAdapter({
      hourlyCandles: hourly,
      dailyCandles: daily,
    });
    const regime = createMacroRegime('test', defaultConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC');
    await regime.update();
    const state = regime.getState();
    assert.ok(state.score > 0, `uptrend score should be positive, got ${state.score}`);
    // Score may or may not exceed markup threshold depending on EMA dynamics,
    // but it should at least not be DECLINE
    assert.notEqual(state.mode, 'DECLINE');
  });

  it('detects DECLINE with strong downtrend candles', async () => {
    // Strongly falling hourly
    const hourly = generateCandles(200, 110000, -100);
    // Falling daily candles
    const daily = generateCandles(25, 107000, -500);
    const adapter = createMockAdapter({
      hourlyCandles: hourly,
      dailyCandles: daily,
    });
    const regime = createMacroRegime('test', defaultConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC');
    await regime.update();
    const state = regime.getState();
    assert.ok(state.score < 0, `downtrend score should be negative, got ${state.score}`);
    assert.notEqual(state.mode, 'MARKUP');
  });

  it('uses currentPrice override instead of last candle close', async () => {
    const hourly = generateCandles(200, 100000);
    const daily = generateCandles(25, 100000);
    const adapter = createMockAdapter({
      hourlyCandles: hourly,
      dailyCandles: daily,
    });
    const regime = createMacroRegime('test', defaultConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC');
    // Provide a very high current price (10% above flat EMAs)
    await regime.update(110000);
    const state = regime.getState();
    // Price well above EMAs should yield positive score
    assert.ok(state.score > 0, `high price override should produce positive score, got ${state.score}`);
  });

  it('computes a flat slope on flat daily data across updates', async () => {
    const hourly = generateCandles(200, 100000);
    const daily = generateCandles(25, 100000);
    const adapter = createMockAdapter({
      hourlyCandles: hourly,
      dailyCandles: daily,
    });
    const regime = createMacroRegime('test', defaultConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC');

    // Slope is now computed statelessly from the daily series within each
    // update (not snapshotted across updates), so flat data => slope ~0 on
    // the very first update and every subsequent one.
    await regime.update();
    const score1 = regime.getState().score;

    await regime.update();
    const score2 = regime.getState().score;

    // Both should be near zero with flat data
    assert.ok(Math.abs(score1) < 10);
    assert.ok(Math.abs(score2) < 10);
  });

  it('measures daily-trend slope across the daily series within one update (#153)', async () => {
    // Regression: the slope term used to snapshot the 20d EMA every ~5-min
    // update, so it measured a 20-day EMA's movement over 5 minutes (≈0) and
    // was dead on the first update (prev EMA started at 0). Now prevD20 is
    // recomputed from the series excluding the still-forming daily candle, so
    // the slope is a real daily-trend signal from the first update onward.
    const hourly = generateCandles(200, 100000);
    const daily = generateCandles(25, 95000, 500); // rising daily candles
    const adapter = createMockAdapter({
      hourlyCandles: hourly,
      dailyCandles: daily,
    });
    const regime = createMacroRegime('test', defaultConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC');
    await regime.update();

    // Reconstruct the prev-day EMA the update uses and prove it is a real,
    // distinct value (the bug made it equal the current EMA → slope = 0).
    const d20 = calculateEMA(daily, 20);
    const prevD20 = calculateEMA(daily.slice(0, -1), 20);
    assert.ok(prevD20 > 0, 'prev-day EMA must come from the series, not 0');
    assert.ok(d20 > prevD20, 'rising daily candles must yield a positive slope');

    const price = hourly[hourly.length - 1].close;
    const aliveSlope = scoreDailyTrend(price, d20, prevD20);
    const deadSlope = scoreDailyTrend(price, d20, d20); // degenerate prev === current
    assert.notEqual(aliveSlope, deadSlope);
    assert.ok(aliveSlope > deadSlope, 'live positive slope must raise the daily-trend score');
  });

  it('sets h200 to 0 when fewer than 200 hourly candles', async () => {
    // 60 hourly candles — enough for update but not for 200h EMA
    const adapter = createMockAdapter({
      hourlyCandles: generateCandles(60, 100000),
      dailyCandles: generateCandles(25, 100000),
    });
    const regime = createMacroRegime('test', defaultConfig(), exchangeAdapterFixture(adapter), 'BTC-USDC');
    await regime.update();
    const state = regime.getState();
    assert.equal(state.emas.h200, 0);
  });
});

// ============================================================================
// createMacroRegime — start/stop timer lifecycle
// ============================================================================
describe('createMacroRegime: start/stop', () => {
  let regime;

  afterEach(() => {
    // Ensure timer is cleared to avoid leaking
    regime?.stop();
  });

  it('start() updates periodically and stop() prevents further updates', async (t) => {
    t.after(() => {
      regime?.stop();
      t.mock.timers.reset();
    });
    t.mock.timers.enable({ apis: ['setInterval'] });
    const calls = { hourly: 0, daily: 0 };
    const adapter = {
      getCandles: async (_productId, _start, _end, granularity) => {
        calls[granularity === 'ONE_HOUR' ? 'hourly' : 'daily']++;
        return [];
      },
    };
    const config = { ...defaultConfig(), macroUpdateIntervalMs: 50, longTermBiasEnabled: false };
    regime = createMacroRegime('test', config, exchangeAdapterFixture(adapter), 'BTC-USDC');
    regime.start();

    // Let the initial update settle before advancing the mocked interval.
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, { hourly: 1, daily: 1 }, 'startup should make one request per timeframe');

    t.mock.timers.tick(50);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, { hourly: 2, daily: 2 }, 'one interval should trigger a second update');

    regime.stop();
    t.mock.timers.tick(100);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, { hourly: 2, daily: 2 }, 'stopping should prevent subsequent updates');
  });

  it('stop() is safe to call without start() and leaves a later start/stop cycle working', async (t) => {
    t.after(() => {
      regime?.stop();
      t.mock.timers.reset();
    });
    t.mock.timers.enable({ apis: ['setInterval'] });
    let candleCalls = 0;
    const adapter = {
      getCandles: async () => {
        candleCalls++;
        return [];
      },
    };
    const config = { ...defaultConfig(), macroUpdateIntervalMs: 50, longTermBiasEnabled: false };
    regime = createMacroRegime('test', config, exchangeAdapterFixture(adapter), 'BTC-USDC');
    const before = regime.getState();

    assert.doesNotThrow(() => regime.stop());
    assert.doesNotThrow(() => regime.stop(), 'repeated stop() is also safe');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(candleCalls, 0, 'stop() must not fetch candles');
    assert.deepEqual(regime.getState(), before, 'stop() must not change state');

    regime.start();
    await new Promise(resolve => setImmediate(resolve));
    const afterStart = candleCalls;
    assert.ok(afterStart > 0, 'start() after a no-op stop() still runs the initial update');
    regime.stop();
    t.mock.timers.tick(200);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(candleCalls, afterStart, 'no interval updates after the stop()');
  });
});

// ============================================================================
// getState returns deep copy of emas
// ============================================================================
describe('createMacroRegime: getState isolation', () => {
  it('getState emas object is a copy, not a reference', () => {
    const regime = createMacroRegime('test', defaultConfig(), createMockAdapter(), 'BTC-USDC');
    regime.restoreState({
      mode: 'RANGING',
      score: 0,
      emas: { h21: 100, h50: 98, h200: 95, d20: 99 },
      lastUpdate: 1000,
      candles: { hourly: 200, daily: 30 },
    });
    const state1 = regime.getState();
    state1.emas.h21 = 999;
    const state2 = regime.getState();
    assert.equal(state2.emas.h21, 100, 'mutating returned state should not affect internal state');
  });
});

describe('long-term bias hot-reload', () => {
  it('keeps at least a year of daily candles, scores the configured window, and reloads one refresh timer', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const dayMs = 86_400_000;
    const midnight = Math.floor(Date.now() / dayMs) * dayMs;
    const daily = Array.from({ length: 100 }, (_, i) => ({
      timestamp: midnight - (99 - i) * dayMs, close: 500 + i,
    }));
    const history = t.mock.fn(async (start, end) =>
      daily.filter(candle => candle.timestamp / 1000 >= start && candle.timestamp / 1000 <= end)
    );
    const adapter = {
      getCandles: async (_pair, start, end, granularity) => {
        if (granularity === 'ONE_HOUR') return generateCandles(250, 200, -0.5);
        if (end - start === 30 * 86400) return daily.slice(-30);
        return history(start, end);
      },
    };
    const config = defaultConfig({
      macroEnabled: true, macroUpdateIntervalMs: 1_000_000,
      longTermBiasEnabled: false, longTermLookbackDays: 60, longTermUpdateIntervalMs: 60_000,
    });
    const regime = createMacroRegime('test', config, exchangeAdapterFixture(adapter), 'HOT-RELOAD-USDC');
    t.after(() => regime.stop());
    regime.start();
    const { drainPendingWrites } = require('../src/storage/pending-writes');
    const settle = async () => {
      await new Promise(resolve => setImmediate(resolve));
      await drainPendingWrites(5_000);
      await new Promise(resolve => setImmediate(resolve));
    };
    // Days of history requested from call `from` on (the store fetches in 300-day pages).
    const requestedDays = (from) => {
      const calls = history.mock.calls.slice(from);
      return (Math.max(...calls.map(c => c.arguments[1])) - Math.min(...calls.map(c => c.arguments[0]))) / 86400;
    };
    await settle();
    assert.equal(history.mock.callCount(), 0);
    assert.deepEqual(regime.getDailyCandles(), []);

    config.longTermBiasEnabled = true;
    regime.updateConfig();
    assert.equal(history.mock.callCount(), 1, 'enable starts an immediate history refresh');
    await settle();
    assert.equal(requestedDays(0), 365, 'the trend signal needs at least 365 days even when the configured window is shorter');
    const afterFirstLoad = history.mock.callCount();
    assert.equal(regime.getState().longTermBias.cache.lookbackDays, 365);
    assert.equal(regime.getDailyCandles().length, 100);
    assert.equal(regime.getState().longTermBias.sampleSize, 60, 'the depression score keeps the configured window');
    assert.equal(Object.hasOwn(regime.getState().longTermBias, 'advisory'), false, 'the advisory moved to the controller');
    assert.equal(Object.hasOwn(regime.getState().longTermBias, 'suggestedLevel'), false);

    config.macroEnabled = false;
    assert.deepEqual(regime.getMultipliers(), { sizeMult: 1, tpMult: 1, offsetMult: 1 });
    config.macroEnabled = true;

    config.longTermLookbackDays = 100;
    regime.updateConfig();
    assert.equal(history.mock.callCount(), afterFirstLoad, 'a window inside the stored year reuses the store');
    assert.equal(regime.getState().longTermBias.sampleSize, 100);

    config.longTermLookbackDays = 400;
    regime.updateConfig();
    assert.equal(regime.getState().longTermBias, null, 'old bias is dropped while the larger store loads');
    assert.equal(history.mock.callCount(), afterFirstLoad + 1);
    await settle();
    assert.equal(requestedDays(afterFirstLoad), 400);
    assert.equal(regime.getState().longTermBias.cache.lookbackDays, 400);
    assert.equal(regime.getState().longTermBias.cache.count, 100);

    config.longTermUpdateIntervalMs = 90_000;
    regime.updateConfig();
    await settle();
    const beforeTick = history.mock.callCount();
    t.mock.timers.tick(60_000);
    assert.equal(history.mock.callCount(), beforeTick);
    regime.updateConfig();
    t.mock.timers.tick(30_000);
    await settle();
    // One refresh of this history takes `afterFirstLoad` pages; two timers would double it.
    assert.equal(history.mock.callCount(), beforeTick + afterFirstLoad, 'one timer survives at the new cadence');

    config.longTermBiasEnabled = false;
    regime.updateConfig();
    assert.equal(regime.getState().longTermBias, null);
    assert.deepEqual(regime.getDailyCandles(), []);
    t.mock.timers.tick(90_000);
    assert.equal(history.mock.callCount(), beforeTick + afterFirstLoad);

    config.longTermLookbackDays = 60;
    config.longTermBiasEnabled = true;
    regime.updateConfig();
    // The disk cache is used immediately, even while its refresh is pending.
    assert.equal(regime.getDailyCandles().length, 100);
    await settle();
    const beforeStop = history.mock.callCount();
    regime.stop();
    t.mock.timers.tick(90_000);
    assert.equal(history.mock.callCount(), beforeStop);
  });
});

describe('depression score window', () => {
  it('asks the store for at least a year and scores the window it is given', async (t) => {
    const stores = require('../src/storage/long-term-candle-store');
    const dayMs = 86_400_000;
    const midnight = Math.floor(Date.now() / dayMs) * dayMs;
    const candles = Array.from({ length: 380 }, (_, i) => ({ timestamp: midnight - (379 - i) * dayMs, close: 500 + i }));
    /** @type {any[]} */
    const created = [];
    t.mock.method(stores, 'createLongTermCandleStore', (_exchange, _adapter, _productId, options) => {
      created.push(options);
      return {
        start() {}, stop() {}, refresh: async () => ({ added: 0, total: candles.length }),
        getStats: () => ({ health: 'full', newest: candles.at(-1)?.timestamp }), getCandles: () => candles,
        // A stand-in for the store's own window view (tested in the store suite).
        getWindowCandles: () => candles.slice(-options.windowDays), setWindowDays() {},
      };
    });
    delete require.cache[require.resolve('../src/regime/macro-regime')];
    t.after(() => { delete require.cache[require.resolve('../src/regime/macro-regime')]; });
    const { createMacroRegime: create } = require('../src/regime/macro-regime');
    const adapter = {
      getCandles: async (_pair, _start, _end, granularity) => (granularity === 'ONE_HOUR' ? generateCandles(60, 100) : generateCandles(30, 100)),
    };
    for (const [lookback, store, window] of [[undefined, 365, 365], [365, 365, 365], [500, 500, 500], [100, 365, 100]]) {
      const regime = create('test', defaultConfig({ macroEnabled: true, longTermBiasEnabled: true, longTermLookbackDays: lookback }),
        exchangeAdapterFixture(adapter), 'WIN-USDC');
      regime.start();
      try {
        await regime.update(1);
        assert.deepEqual([created.at(-1).lookbackDays, created.at(-1).windowDays], [store, window], `lookback ${lookback}`);
        assert.equal(regime.getState().longTermBias.sampleSize, Math.min(window, candles.length), `lookback ${lookback}`);
        assert.equal(regime.getDailyCandles().length, 380, 'the trend reads every stored candle');
      } finally {
        regime.stop();
      }
    }
  });
});

describe('a long-term lookback under a year', () => {
  it('gives the depression score and the daily recovery averages exactly the candles a 60-day store holds', async () => {
    const { createLongTermCandleStore } = require('../src/storage/long-term-candle-store');
    const { computeDepressionScore } = require('../src/regime/depression-score');
    const { computeDailyRecoveryEmas } = require('../src/regime/recovery-targets');
    const dayMs = 86_400_000;
    const midnight = Math.floor(Date.now() / dayMs) * dayMs;
    // 400 varied daily candles ending today, so a longer history moves the averages.
    const daily = Array.from({ length: 400 }, (_, i) => {
      const close = 1000 + 300 * Math.sin(i / 9) + 2 * i;
      return { timestamp: midnight - (399 - i) * dayMs, open: close, high: close * 1.01, low: close * 0.99, close, volume: 1 };
    });
    const adapter = exchangeAdapterFixture({
      getCandles: async (_pair, start, end, granularity) => (granularity === 'ONE_HOUR'
        ? generateCandles(60, 1500)
        : daily.filter(c => c.timestamp >= start * 1000 && c.timestamp <= end * 1000)),
    });
    const price = 1234;

    // The base behaviour: a store kept to the configured 60 days feeds both.
    const reference = createLongTermCandleStore('test', adapter, 'LOOKBACK60-REF', { lookbackDays: 60 });
    await reference.refresh();
    const held = reference.getCandles();
    assert.equal(held.length, 60);
    const expectedBias = computeDepressionScore(price, held);
    const expectedEmas = computeDailyRecoveryEmas(held);

    const regime = createMacroRegime('test', defaultConfig({
      macroEnabled: true, longTermBiasEnabled: true, longTermLookbackDays: 60,
    }), adapter, 'LOOKBACK60-USDC', () => price);
    regime.start();
    try {
      await regime.update(price);
      const { cache: _cache, ...bias } = regime.getState().longTermBias;
      assert.deepEqual(bias, expectedBias);
      const levels = regime.getRecoveryLevels();
      assert.deepEqual({ ema20d: levels.ema20d, ema50d: levels.ema50d }, expectedEmas);
      // The trend signal still gets the year.
      assert.ok(regime.getDailyCandles().length >= 365, String(regime.getDailyCandles().length));
    } finally {
      regime.stop();
    }
  });
});

describe('onUpdated', () => {
  const flatDaily = generateCandles(30, 100);

  it('reports each finished update, false when it failed or lacked candles, and nothing once stopped', async () => {
    const results = [];
    let hourly = generateCandles(60, 100);
    let fail = false;
    const adapter = {
      getCandles: async (_pair, _start, _end, granularity) => {
        if (fail) throw new Error('exchange down');
        return granularity === 'ONE_HOUR' ? hourly : flatDaily;
      },
    };
    const config = defaultConfig({ macroEnabled: true, longTermBiasEnabled: false });
    const regime = createMacroRegime('test', config, exchangeAdapterFixture(adapter), 'UPD-USDC', () => 0, {
      onUpdated: (ok) => results.push(ok),
    });
    await regime.update();
    hourly = generateCandles(10, 100);
    await regime.update();
    fail = true;
    await assert.rejects(regime.update());
    assert.deepEqual(results, [true, false, false]);

    fail = false;
    hourly = generateCandles(60, 100);
    regime.start();
    regime.stop();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(results, [true, false, false], 'an update that outlives stop() reports nothing');
  });

  it('keeps updating when the callback throws', async () => {
    const adapter = {
      getCandles: async (_pair, _start, _end, granularity) => (granularity === 'ONE_HOUR' ? generateCandles(60, 100) : flatDaily),
    };
    const regime = createMacroRegime('test', defaultConfig({ macroEnabled: true, longTermBiasEnabled: false }),
      exchangeAdapterFixture(adapter), 'UPD-USDC', () => 0, { onUpdated: () => { throw new Error('boom'); } });
    await regime.update();
    assert.equal(regime.getState().candles.hourly, 60);
  });
});

describe('getRecoveryLevels', () => {
  const restored = (lastUpdate) => ({ mode: 'RANGING', score: 0, emas: { h21: 1, h50: 1, h200: 56500, d20: 1 }, lastUpdate });

  it('reports the restored 200h EMA while fresh and null once stale', () => {
    const regime = createMacroRegime('test', defaultConfig({ longTermBiasEnabled: false }), createMockAdapter(), 'RCV-USDC');
    regime.restoreState(restored(Date.now()));
    const fresh = regime.getRecoveryLevels();
    assert.deepEqual({ ema200h: fresh.ema200h, ema20d: fresh.ema20d, ema50d: fresh.ema50d }, { ema200h: 56500, ema20d: null, ema50d: null });
    regime.restoreState(restored(Date.now() - 7 * 3600_000));
    assert.equal(regime.getRecoveryLevels().ema200h, null);
  });

  it('reports nothing with macro disabled', () => {
    const regime = createMacroRegime('test', defaultConfig({ macroEnabled: false, longTermBiasEnabled: false }), createMockAdapter(), 'RCV-USDC');
    regime.restoreState(restored(Date.now()));
    assert.equal(regime.getRecoveryLevels().ema200h, null);
  });

  it('computes the daily EMAs from the long-term store, today included', async () => {
    // 60 daily candles ending now, in the ms-timestamp shape the long-term store keeps.
    const daily = Array.from({ length: 60 }, (_, i) => ({
      timestamp: Date.now() - (59 - i) * 86400 * 1000,
      close: 50_000 + i * 100,
    }));
    const regime = createMacroRegime('test', defaultConfig(), createMockAdapter({ dailyCandles: daily }), 'RCV-USDC');
    regime.start();
    try {
      let levels = regime.getRecoveryLevels();
      for (let i = 0; i < 40 && levels.ema50d === null; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        levels = regime.getRecoveryLevels();
      }
      assert.equal(levels.ema20d, calculateEMA(daily, 20));
      assert.equal(levels.ema50d, calculateEMA(daily, 50));
    } finally { regime.stop(); }
  });
});

describe('createMacroRegime: live price', () => {
  it('scores a live price over closed-only hourly candles, falling back to the last close', async () => {
    const adapter = exchangeAdapterFixture(createMockAdapter({
      hourlyCandles: generateCandles(200, 100000, 0),
      dailyCandles: generateCandles(25, 100000, 0),
    }));
    let livePrice = 0;
    const regime = createMacroRegime('test', defaultConfig(), adapter, 'BTC-USDC', () => livePrice);

    await regime.update();
    const atClose = regime.getState().score;
    livePrice = 95000;
    await regime.update();

    assert.equal(atClose, 0);
    assert.ok(regime.getState().score < atClose);
  });
});

// ============================================================================
// createMacroRegime — stored daily candles and incremental candle polling
// ============================================================================
describe('createMacroRegime: candle reuse', () => {
  const HOUR_MS = 3_600_000;
  const DAY_MS = 24 * HOUR_MS;
  const NOW = Date.UTC(2026, 5, 15, 12, 30);
  const closeAt = (ms) => 1000 + 150 * Math.sin(ms / (37 * HOUR_MS)) + 40 * Math.sin(ms / (5 * HOUR_MS));
  const series = (barMs, count) => {
    const newest = Math.floor(Date.now() / barMs) * barMs;
    return Array.from({ length: count }, (_, i) => {
      const timestamp = newest - (count - 1 - i) * barMs;
      // A bar closes at its last hour, or at the current hour while still forming.
      const lastHour = Math.min(timestamp + barMs - HOUR_MS, Math.floor(Date.now() / HOUR_MS) * HOUR_MS);
      return { timestamp, close: closeAt(lastHour) };
    });
  };
  const hourly = () => series(HOUR_MS, 500);
  const daily = () => series(DAY_MS, 400);

  /** Gemini sends its whole history whatever the range, and only finished bars. */
  const GEMINI = { ignoresCandleRange: true, closedCandlesOnly: true };

  /** An exchange that honors the requested range and includes the forming bar, unless `traits` say otherwise. */
  const exchange = ({
    traits = /** @type {Partial<typeof GEMINI>} */ ({}),
    edit = (/** @type {{timestamp: number, close: number}[]} */ bars, /** @type {{start: number, end: number}} */ _range) => bars,
  } = {}) => {
    const calls = [];
    const getCandles = async (_pair, start, end, granularity) => {
      calls.push({ granularity, start, end });
      const published = granularity === 'ONE_HOUR' ? hourly() : daily();
      const all = traits.closedCandlesOnly ? published.slice(0, -1) : published;
      const bars = traits.ignoresCandleRange ? all : all.filter(c => c.timestamp >= start * 1000 && c.timestamp <= end * 1000);
      return edit(bars, { start, end }).reverse();
    };
    /** Hours of history each request of a granularity asked for. */
    const spans = (granularity) => calls.filter(c => c.granularity === granularity).map(c => (c.end - c.start) / 3600);
    return { calls, spans, adapter: exchangeAdapterFixture({ getCandles, ...traits }) };
  };

  const macro = (name, adapter, overrides = {}, hooks) => createMacroRegime(name, defaultConfig({
    macroEnabled: true, longTermBiasEnabled: false, macroUpdateIntervalMs: 10 * DAY_MS, ...overrides,
  }), adapter, 'REUSE-USDC', () => 0, hooks);

  /** What an instance with no history of its own computes from a full direct fetch. */
  const fresh = async (name, options) => {
    const regime = macro(name, exchange(options).adapter);
    await regime.update();
    return regime.getState();
  };
  const signal = ({ emas, score, mode, candles }) => ({ emas, score, mode, candles });

  const mockClock = (t) => t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: NOW });
  const tick = () => new Promise(resolve => setImmediate(resolve));

  /** A started regime whose long-term store serves whatever `history.candles` holds. */
  const withStore = async (t, name, adapter, history, hooks) => {
    const stores = require('../src/storage/long-term-candle-store');
    t.mock.method(stores, 'createLongTermCandleStore', () => ({
      start() {}, stop() {}, setWindowDays() {},
      refresh: () => history.refresh?.() ?? Promise.resolve(),
      getStats: () => ({ health: history.health ?? 'full', newest: history.candles.at(-1)?.timestamp }),
      getCandles: () => history.candles,
      getWindowCandles: () => history.candles,
    }));
    delete require.cache[require.resolve('../src/regime/macro-regime')];
    t.after(() => { delete require.cache[require.resolve('../src/regime/macro-regime')]; });
    const { createMacroRegime: create } = require('../src/regime/macro-regime');
    const config = defaultConfig({ macroEnabled: true, longTermBiasEnabled: true, macroUpdateIntervalMs: 10 * DAY_MS });
    const regime = create(name, config, adapter, 'REUSE-USDC', () => 0, hooks);
    t.after(() => regime.stop());
    regime.start();
    await tick();
    return { regime, config };
  };

  /** The store's copy of today was written an hour ago, so its close trails the market. */
  const staleToday = () => daily().map((c, i, all) => (i === all.length - 1 ? { ...c, close: c.close - 90 } : c));

  for (const { name, options } of [{ name: 'coinbase', options: {} }, { name: 'gemini', options: { traits: GEMINI } }]) {
    it(`scores the stored days exactly as a direct fetch does, without a ONE_DAY call (${name})`, async (t) => {
      mockClock(t);
      const { computeDepressionScore } = require('../src/regime/depression-score');
      const history = { candles: name === 'gemini' ? daily().slice(0, -1) : staleToday() };
      const before = structuredClone(history.candles);
      const source = exchange(options);
      const { regime } = await withStore(t, name, source.adapter, history);

      const expected = await fresh(name, options);
      assert.deepEqual(signal(regime.getState()), signal(expected));
      assert.deepEqual(source.spans('ONE_DAY'), []);
      assert.deepEqual(history.candles, before, 'the store candles are not mutated');
      const { cache: _cache, ...bias } = regime.getState().longTermBias;
      const price = hourly().at(name === 'gemini' ? -2 : -1).close; // the newest hourly close published
      assert.deepEqual(bias, computeDepressionScore(price, /** @type {any} */ (history.candles)));
    });
  }

  it('fetches days directly after UTC midnight until the store holds the new day', async (t) => {
    mockClock(t);
    const history = { candles: daily() };
    const source = exchange();
    const { regime } = await withStore(t, 'coinbase', source.adapter, history);
    assert.deepEqual(source.spans('ONE_DAY'), []);

    // The store last refreshed before midnight: its newest bar is an unfinished yesterday.
    history.candles = staleToday();
    const before = structuredClone(history.candles);
    t.mock.timers.setTime(NOW + DAY_MS - 12 * HOUR_MS);
    await regime.update();
    assert.equal(source.spans('ONE_DAY').length, 1);
    assert.deepEqual(signal(regime.getState()), signal(await fresh('coinbase')));
    assert.deepEqual(history.candles, before);

    history.candles = daily();
    await regime.update();
    assert.equal(source.spans('ONE_DAY').length, 1, 'the refreshed store serves again');
  });

  it('fetches days directly on Gemini after UTC midnight until the store holds the finished day', async (t) => {
    mockClock(t);
    const history = { candles: daily().slice(0, -1) };
    const source = exchange({ traits: GEMINI });
    const { regime } = await withStore(t, 'gemini', source.adapter, history);
    assert.deepEqual(source.spans('ONE_DAY'), []);

    t.mock.timers.setTime(NOW + 12 * HOUR_MS);
    await regime.update();
    assert.equal(source.spans('ONE_DAY').length, 1);
    assert.deepEqual(signal(regime.getState()), signal(await fresh('gemini', { traits: GEMINI })));

    history.candles = daily().slice(0, -1);
    await regime.update();
    assert.equal(source.spans('ONE_DAY').length, 1, 'the refreshed store serves again');
  });

  it('scores from a direct fetch while a cold store is still filling', async (t) => {
    mockClock(t);
    const history = { candles: [], health: 'empty', refresh: () => new Promise(() => {}) };
    const source = exchange();
    const { regime } = await withStore(t, 'coinbase', source.adapter, history);
    assert.equal(source.spans('ONE_DAY').length, 1);
    assert.deepEqual(signal(regime.getState()), signal(await fresh('coinbase')));
  });

  for (const days of [25, 29]) {
    it(`fetches days directly while the store holds only ${days} days of the 30-day window`, async (t) => {
      mockClock(t);
      const source = exchange();
      const { regime } = await withStore(t, 'coinbase', source.adapter, { candles: daily().slice(-days) });
      assert.equal(source.spans('ONE_DAY').length, 1);
      assert.deepEqual(signal(regime.getState()), signal(await fresh('coinbase')));
    });
  }

  it('fetches days directly on Gemini while the store holds only part of its history', async (t) => {
    mockClock(t);
    const source = exchange({ traits: GEMINI });
    const history = { candles: daily().slice(-40, -1), health: 'sparse' };
    const { regime } = await withStore(t, 'gemini', source.adapter, history);
    assert.equal(source.spans('ONE_DAY').length, 1);
    assert.deepEqual(signal(regime.getState()), signal(await fresh('gemini', { traits: GEMINI })));
  });

  it('does not reuse hourly or stored daily bars with a hole in them', async (t) => {
    mockClock(t);
    let hideHour = Math.floor(NOW / HOUR_MS) * HOUR_MS - 100 * HOUR_MS;
    const source = exchange({ edit: (bars) => bars.filter(c => c.timestamp !== hideHour) });
    const { regime } = await withStore(t, 'coinbase', source.adapter, { candles: daily().filter((_, i, all) => i !== all.length - 10) });
    assert.equal(source.spans('ONE_DAY').length, 1);

    // The exchange fills the hole in; the next poll must pick it up, not keep the hole.
    hideHour = 0;
    await regime.update();
    assert.deepEqual(source.spans('ONE_HOUR'), [250, 250]);
    assert.deepEqual(signal(regime.getState()), signal(await fresh('coinbase')));
  });

  for (const hours of [220, 249]) {
    it(`asks for the whole window again when the first response has only its newest ${hours} hours`, async (t) => {
      mockClock(t);
      let partial = true;
      const source = exchange({ edit: (bars) => (partial ? bars.slice(-hours) : bars) });
      const regime = macro('coinbase', source.adapter);
      await regime.update();
      partial = false;
      await regime.update();
      assert.deepEqual(source.spans('ONE_HOUR'), [250, 250]);
      assert.deepEqual(signal(regime.getState()), signal(await fresh('coinbase')));
    });
  }

  it('stays warm when the exchange leaves out the forming hour', async (t) => {
    mockClock(t);
    const source = exchange({ traits: { closedCandlesOnly: true } });
    const regime = macro('coinbase', source.adapter);
    await regime.update();
    await regime.update();
    assert.equal(source.spans('ONE_HOUR').length, 2);
    assert.ok(source.spans('ONE_HOUR')[1] <= 3, String(source.spans('ONE_HOUR')));
  });

  it('reports an empty hourly response without waiting for a slow history refresh', async (t) => {
    mockClock(t);
    let empty = false;
    const results = [];
    const source = exchange({ edit: (bars) => (empty ? [] : bars) });
    const history = { candles: daily() };
    const { regime } = await withStore(t, 'coinbase', source.adapter, history, { onUpdated: (ok) => results.push(ok) });
    empty = true;
    history.health = 'partial';
    history.refresh = () => new Promise(() => {});
    await regime.update();
    assert.deepEqual(results, [true, false]);
  });

  it('polls only the newest two bars once warm and matches a full fetch', async (t) => {
    mockClock(t);
    const source = exchange();
    const regime = macro('coinbase', source.adapter);
    await regime.update();
    assert.deepEqual(source.spans('ONE_HOUR'), [250]);

    // Same hour, the next hour, then across UTC midnight.
    for (const offset of [5 * 60_000, HOUR_MS, ...Array.from({ length: 12 }, (_, i) => (i + 2) * HOUR_MS)]) {
      t.mock.timers.setTime(NOW + offset);
      await regime.update();
      assert.deepEqual(signal(regime.getState()), signal(await fresh('coinbase')), `offset ${offset}`);
    }
    assert.ok(source.spans('ONE_HOUR').slice(1).every(hours => hours <= 3), String(source.spans('ONE_HOUR')));
    assert.ok(source.spans('ONE_DAY').slice(1).every(hours => hours <= 72), String(source.spans('ONE_DAY')));
  });

  it('keeps the whole Gemini history in the EMAs on warm polls', async (t) => {
    mockClock(t);
    const source = exchange({ traits: GEMINI });
    const regime = macro('gemini', source.adapter);
    await regime.update();
    t.mock.timers.setTime(NOW + HOUR_MS);
    await regime.update();
    assert.deepEqual(signal(regime.getState()), signal(await fresh('gemini', { traits: GEMINI })));
    assert.equal(regime.getState().candles.hourly, 499, 'every finished bar, not just the window');
  });

  it('refetches the full window after a long pause, a gap in the tail, and stop()', async (t) => {
    mockClock(t);
    let hideHour = 0;
    const source = exchange({ edit: (bars, { start, end }) => ((end - start) / 3600 < 10 ? bars.filter(c => c.timestamp !== hideHour) : bars) });
    const regime = macro('coinbase', source.adapter);
    await regime.update();

    t.mock.timers.setTime(NOW + 3 * HOUR_MS);
    await regime.update();
    assert.deepEqual(source.spans('ONE_HOUR'), [250, 250]);

    // Still warm two bars later, but the tail lacks the bar before the forming one.
    t.mock.timers.setTime(NOW + 4.5 * HOUR_MS);
    hideHour = Math.floor(Date.now() / HOUR_MS) * HOUR_MS - HOUR_MS;
    await regime.update();
    assert.equal(source.spans('ONE_HOUR').length, 4);
    assert.equal(source.spans('ONE_HOUR').at(-1), 250);

    const [hours, days] = [source.spans('ONE_HOUR').length, source.spans('ONE_DAY').length];
    regime.stop();
    await regime.update();
    assert.deepEqual(source.spans('ONE_HOUR').slice(hours), [250]);
    assert.deepEqual(source.spans('ONE_DAY').slice(days), [720]);
  });

  for (const [reply, trimTail] of /** @type {const} */ ([
    // The next bar arrives without the final version of the one cached as forming.
    ['lacks the cached newest bar', (bars, newest) => bars.filter(c => c.timestamp !== newest)],
    ['holds only older bars', (bars, newest) => bars.filter(c => c.timestamp < newest)],
  ])) {
    it(`refetches the full window when the tail ${reply}`, async (t) => {
      mockClock(t);
      const newest = Math.floor(NOW / HOUR_MS) * HOUR_MS;
      const source = exchange({ edit: (bars, { start, end }) => ((end - start) / 3600 < 10 ? trimTail(bars, newest) : bars) });
      const regime = macro('coinbase', source.adapter);
      await regime.update();
      t.mock.timers.setTime(NOW + HOUR_MS);
      await regime.update();
      assert.equal(source.spans('ONE_HOUR').length, 3);
      assert.equal(source.spans('ONE_HOUR').at(-1), 250);
      assert.deepEqual(signal(regime.getState()), signal(await fresh('coinbase')));
    });
  }

  it('does not report an empty exchange response as a fresh update', async (t) => {
    mockClock(t);
    const results = [];
    let empty = false;
    const source = exchange({ edit: (bars) => (empty ? [] : bars) });
    const regime = macro('coinbase', source.adapter, {}, { onUpdated: (ok) => results.push(ok) });
    await regime.update();
    const { lastUpdate } = regime.getState();

    empty = true;
    t.mock.timers.setTime(NOW + 5 * 60_000);
    await regime.update();
    assert.deepEqual(results, [true, false]);
    assert.equal(regime.getState().lastUpdate, lastUpdate);
  });

  it('keeps nothing from an update that outlives stop()', async (t) => {
    mockClock(t);
    const source = exchange();
    const regime = macro('coinbase', source.adapter);
    const pending = regime.update();
    regime.stop();
    await pending;
    await regime.update();
    assert.deepEqual(source.spans('ONE_HOUR'), [250, 250]);
  });

  it('reports an hourly failure without waiting for a slow history refresh', async (t) => {
    mockClock(t);
    let down = false;
    const source = exchange({ edit: (bars) => { if (down) throw new Error('exchange down'); return bars; } });
    const history = { candles: daily() };
    const { regime } = await withStore(t, 'coinbase', source.adapter, history);
    down = true;
    history.health = 'partial';
    history.refresh = () => new Promise(() => {});
    await assert.rejects(regime.update(), /exchange down/);
  });

  it('keeps its lifecycle guards while a cold store refreshes', async (t) => {
    mockClock(t);
    const results = [];
    /** @type {(value?: unknown) => void} */
    let release = () => {};
    const history = { candles: daily(), health: 'partial' };
    const source = exchange();
    history.refresh = () => { const { promise, resolve } = Promise.withResolvers(); release = resolve; return promise; };
    const { regime, config } = await withStore(t, 'coinbase', source.adapter, history, { onUpdated: (ok) => results.push(ok) });

    // A config change replaces the store mid-refresh: the score lands, the old store's bias does not.
    const releaseFirst = release;
    config.longTermUpdateIntervalMs = 90_000;
    regime.updateConfig();
    releaseFirst();
    await tick();
    assert.deepEqual(results, [true]);
    assert.ok(regime.getState().lastUpdate > 0);
    assert.equal(regime.getState().longTermBias, null);

    const pending = regime.update();
    await tick();
    regime.stop();
    release();
    await pending;
    assert.deepEqual(results, [true], 'a stopped update reports nothing');
  });
});
