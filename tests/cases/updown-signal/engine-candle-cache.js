const { it } = require('node:test');
const assert = require('node:assert/strict');
const { createSignalEngine } = require('../../../src/updown/signal-engine');
const { calculateRSI } = require('../../../src/updown/indicators');

const toCandles = (closes) => closes.map((close, i) => ({
  open: close, high: close + 1, low: close - 1, close, volume: 10, timestamp: i * 300_000,
}));

it('caches unchanged completed bars and reruns clock-dependent decisions', () => {
  const timeframes = {
    '1m': toCandles(Array(20).fill(100)),
    '5m': toCandles(Array(55).fill(100)),
    '1h': toCandles(Array(210).fill(100)),
    '1d': toCandles(Array(55).fill(100)),
    '1w': toCandles(Array(10).fill(100)),
  };
  let now = Date.UTC(2020, 0, 1, 1);
  const expiry = now + 7 * 3_600_000;
  const engine = createSignalEngine({ getCandles: tf => [...(timeframes[tf] ?? [])] }, { now: () => now });
  const first = engine.computeSignals(expiry);
  now += 2 * 3_600_000;
  const later = engine.computeSignals(expiry);
  for (const tf of Object.keys(first.timeframes)) {
    assert.equal(later.timeframes[tf].indicators, first.timeframes[tf].indicators);
  }
  for (const key of ['trendFilter', 'weeklyTrend', 'dailySMA', 'volatility']) {
    assert.equal(later[key], first[key]);
  }
  assert.equal(first.noTradeZone, false);
  assert.equal(later.noTradeZone, true);
  assert.equal(later.timestamp, now);

  timeframes['1m'].push({ ...timeframes['1m'].at(-1) });
  const moreBars = engine.computeSignals();
  assert.equal(moreBars.timeframes['1m'].candleCount, 21);
  assert.notEqual(moreBars.timeframes['1m'].indicators, later.timeframes['1m'].indicators);
  assert.equal(moreBars.timeframes['5m'].indicators, later.timeframes['5m'].indicators);

  // A same-close correction still affects ATR and stochastic inputs.
  timeframes['5m'].at(-1).high += 20;
  const corrected = engine.computeSignals();
  assert.ok(corrected.volatility.atr > moreBars.volatility.atr);
  assert.notEqual(corrected.timeframes['5m'].indicators, moreBars.timeframes['5m'].indicators);
  assert.equal(corrected.weeklyTrend, moreBars.weeklyTrend);
  assert.equal(corrected.trendFilter, moreBars.trendFilter);

  timeframes['1w'].at(-1).close = 120;
  const weekly = engine.computeSignals();
  assert.equal(weekly.weeklyTrend.weeklyBias, 'bullish');
  assert.equal(weekly.volatility, corrected.volatility);
  assert.equal(weekly.timeframes['5m'].indicators, corrected.timeframes['5m'].indicators);

  timeframes['1h'] = toCandles(Array.from({ length: 210 }, (_, i) => 100 + i));
  const trending = engine.computeSignals();
  assert.equal(trending.trendFilter.trendBias, 'bullish');
  assert.notEqual(trending.timeframes['5m'].indicators, weekly.timeframes['5m'].indicators);
  assert.equal(trending.volatility, weekly.volatility);
});

it('scores with the fixed indicator weights, independent of scorecard metrics and the hour (#3069)', () => {
  const closes = Array.from({ length: 60 }, (_, i) => 100 + i * 0.5 + (i % 3));
  const candles = { '1m': toCandles(closes), '5m': toCandles(closes), '15m': toCandles(closes), '1h': toCandles(closes) };
  // A good hour and a bad hour under the removed time-of-day multiplier.
  const run = (hour) => {
    const engine = createSignalEngine({ getCandles: tf => [...(candles[tf] ?? [])] }, { now: () => Date.UTC(2020, 0, 1, hour) });
    assert.equal('setIndicatorWeights' in engine, false);
    return engine.computeSignals();
  };
  const early = run(1);
  const late = run(3);
  assert.notEqual(early.score, 0);
  assert.equal(late.score, early.score);
  assert.deepEqual(late.timeframes['5m'].scores, early.timeframes['5m'].scores);
  assert.equal(late.timeframes['5m'].score, early.timeframes['5m'].score);
  for (const removed of ['todMultiplier', 'horizonPrediction']) assert.equal(removed in early, false, removed);
});

it('does not reuse cached histories from a different candle source with identical tails', () => {
  const first = toCandles(Array(55).fill(100));
  const second = toCandles([...Array(54).fill(110), 100]);
  let source = 'coinbase';
  const engine = createSignalEngine({
    getCandles: (tf) => ['5m', '1d'].includes(tf) ? (source === 'coinbase' ? first : second) : [],
    getSourceKey: () => source,
  });
  const coinbase = engine.computeSignals();
  source = 'cryptocom';
  const index = engine.computeSignals();
  assert.equal(coinbase.timeframes['5m'].indicators.rsi, 50);
  assert.equal(index.timeframes['5m'].indicators.rsi, 0);
  assert.equal(coinbase.dailySMA.sma50, 100);
  assert.equal(index.dailySMA.sma50, 109.8);
});

it('keeps the latest scalar RSI through warmup and on flat and mixed closes', () => {
  const mixed = Array.from({ length: 80 }, (_, i) => 100 + i % 9 - i % 4);
  for (const closes of [mixed.slice(0, 14), mixed.slice(0, 15), Array(50).fill(100), mixed]) {
    const candles = toCandles(closes);
    const engine = createSignalEngine({ getCandles: tf => tf === '5m' ? candles : [] });
    assert.equal(engine.computeSignals().timeframes['5m'].indicators.rsi, calculateRSI(closes));
  }
});

it('recomputes daily pivots when the candle source changes behind the same day timestamp (#2525)', () => {
  const venue = (close) => ({
    '5m': toCandles(Array(55).fill(close)),
    '1d': toCandles(Array(55).fill(close)),
  });
  const sources = { coinbase: venue(100), cryptocom: venue(200) };
  let source = 'coinbase';
  const engine = createSignalEngine({
    getCandles: tf => [...(sources[source][tf] ?? [])],
    getSourceKey: () => source,
  });
  const before = engine.computeSignals();
  assert.equal(before.pivotPoints.pivots.P, 100);
  source = 'cryptocom';
  const after = engine.computeSignals();
  assert.equal(sources.cryptocom['1d'].at(-1).timestamp, sources.coinbase['1d'].at(-1).timestamp);
  assert.equal(after.pivotPoints.pivots.P, 200);
});
