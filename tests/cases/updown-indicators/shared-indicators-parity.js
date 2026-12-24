// @ts-check
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const shared = require('../../../shared/indicators.mjs');
const backend = require('../../../src/updown/indicators');

const ADMIN_SERIES_URL = pathToFileURL(
  path.resolve(__dirname, '../../../admin/src/utils/computeIndicatorSeries.js'),
).href;

/**
 * Deterministic volatile candle fixture with realistic OHLC spreads.
 * @param {number} count
 * @returns {Array<{open: number, high: number, low: number, close: number, volume: number}>}
 */
function makeVolatileCandles(count) {
  return Array.from({ length: count }, (_, i) => {
    const close = 100 + Math.sin(i * 0.45) * 6 + Math.cos(i * 0.17) * 3 + i * 0.12;
    const open = i === 0 ? close - 0.5 : close + Math.sin(i) * 0.8;
    const high = Math.max(open, close) + 1.5 + (i % 4) * 0.4;
    const low = Math.min(open, close) - 1.2 - (i % 3) * 0.3;
    return { open, high, low, close, volume: 10 + (i % 5) * 3 };
  });
}

describe('shared/indicators.mjs delegation and primitives', () => {
  it('delegates all five shared indicators in src/updown/indicators.js to shared/indicators.mjs', () => {
    assert.equal(backend.emaFromValues, shared.emaFromValues);
    assert.equal(backend.calculateRSI, shared.calculateRSI);
    assert.equal(backend.calculateRSISeries, shared.calculateRSISeries);
    assert.equal(backend.calculateStochastic, shared.calculateStochastic);
    assert.equal(backend.calculateMACDWithHistogramSeries, shared.calculateMACDWithHistogramSeries);
    assert.equal(backend.calculateBollingerBands, shared.calculateBollingerBands);
  });

  it('handles insufficient data and null inputs safely across all shared primitives', () => {
    assert.deepEqual(shared.emaFromValues(null, 5), []);
    assert.deepEqual(shared.emaFromValues([10, 20], 5), [0, 0]);

    assert.equal(shared.calculateRSI(null, 14), null);
    assert.equal(shared.calculateRSI([100, 101], 14), null);
    assert.deepEqual(shared.calculateRSISeries(null, 14), []);
    assert.deepEqual(shared.calculateRSISeries([100, 101], 14), [null, null]);

    assert.equal(shared.calculateStochastic(null, 14, 3), null);
    assert.deepEqual(shared.calculateStochasticSeries(null, 14, 3), []);
    assert.deepEqual(shared.calculateStochasticSeries([{ high: 10, low: 9, close: 9.5 }], 14, 3), [null]);

    assert.deepEqual(shared.calculateMACDSeries(null, 12, 26, 9), []);
    assert.deepEqual(shared.calculateMACDSeries([100, 101, 102], 3, 5, 2), [null, null, null]);
    assert.deepEqual(shared.calculateMACDWithHistogramSeries(null, 12, 26, 9), {
      macd: 0,
      signal: 0,
      histogram: 0,
      histogramSeries: [],
    });

    assert.deepEqual(shared.calculateBollingerBands(null, 20, 2), {
      upper: 0,
      middle: 0,
      lower: 0,
      percentB: null,
      bandwidth: 0,
    });
    assert.deepEqual(shared.calculateBollingerSeries(null, 20, 2), []);
    assert.deepEqual(shared.calculateBollingerSeries([100, 101], 5, 2), [null, null]);
  });

  it('keeps calculateRSI identical to the final element of calculateRSISeries', () => {
    const closes = makeVolatileCandles(40).map(c => c.close);
    for (let len = 1; len <= closes.length; len++) {
      const slice = closes.slice(0, len);
      const series = shared.calculateRSISeries(slice, 14);
      assert.equal(shared.calculateRSI(slice, 14), series[series.length - 1]);
    }
  });
});

describe('cross-stack parity between backend indicators and admin computeIndicatorSeries', () => {
  it('matches RSI on normal, flat, all-gain, and insufficient-data windows', async () => {
    const admin = await import(ADMIN_SERIES_URL);

    // Normal volatile series
    const candles = makeVolatileCandles(45);
    const closes = candles.map(c => c.close);
    const adminRsi = admin.computeRSISeries(candles, 14);
    const backendRsiSeries = backend.calculateRSISeries(closes, 14);
    assert.deepEqual(adminRsi, backendRsiSeries);
    assert.equal(adminRsi[adminRsi.length - 1], backend.calculateRSI(closes, 14));

    // Flat window: both backend and admin must return neutral 50 (not 100)
    const flatCandles = Array.from({ length: 20 }, () => ({ open: 100, high: 100, low: 100, close: 100 }));
    const flatCloses = flatCandles.map(c => c.close);
    const adminFlatRsi = admin.computeRSISeries(flatCandles, 14);
    assert.deepEqual(adminFlatRsi, backend.calculateRSISeries(flatCloses, 14));
    for (let i = 0; i < 14; i++) assert.equal(adminFlatRsi[i], null);
    for (let i = 14; i < flatCandles.length; i++) assert.equal(adminFlatRsi[i], 50);
    assert.equal(backend.calculateRSI(flatCloses, 14), 50);

    // All-gain window: both backend and admin must return 100
    const gainCandles = Array.from({ length: 20 }, (_, i) => ({
      open: 100 + i,
      high: 101 + i,
      low: 99 + i,
      close: 100 + i,
    }));
    const gainCloses = gainCandles.map(c => c.close);
    const adminGainRsi = admin.computeRSISeries(gainCandles, 14);
    assert.deepEqual(adminGainRsi, backend.calculateRSISeries(gainCloses, 14));
    assert.equal(adminGainRsi[14], 100);
    assert.equal(backend.calculateRSI(gainCloses, 14), 100);
  });

  it('matches Stochastic across every bar including warmup, endOffset, and flat ranges', async () => {
    const admin = await import(ADMIN_SERIES_URL);

    const candles = makeVolatileCandles(35);
    const adminStoch = admin.computeStochasticSeries(candles, 14, 3);
    for (let i = 0; i < candles.length; i++) {
      const endOffset = candles.length - 1 - i;
      assert.deepEqual(adminStoch[i], backend.calculateStochastic(candles, 14, 3, endOffset));
    }

    const flatCandles = Array.from({ length: 20 }, () => ({ open: 50, high: 50, low: 50, close: 50 }));
    const adminFlatStoch = admin.computeStochasticSeries(flatCandles, 14, 3);
    for (let i = 0; i < 15; i++) assert.equal(adminFlatStoch[i], null);
    assert.deepEqual(adminFlatStoch[15], { k: 50, d: 50 });
    assert.deepEqual(backend.calculateStochastic(flatCandles, 14, 3), { k: 50, d: 50 });
  });

  it('matches Bollinger Bands across warmup, flat, and normal series', async () => {
    const admin = await import(ADMIN_SERIES_URL);

    const candles = makeVolatileCandles(35);
    const closes = candles.map(c => c.close);
    const adminBB = admin.computeBollingerSeries(candles, 20, 2);

    for (let i = 0; i < 19; i++) assert.equal(adminBB[i], null);
    for (let i = 19; i < candles.length; i++) {
      const bb = backend.calculateBollingerBands(closes.slice(0, i + 1), 20, 2);
      assert.deepEqual(adminBB[i], { upper: bb.upper, middle: bb.middle, lower: bb.lower });
    }

    const flatCandles = Array.from({ length: 22 }, () => ({ open: 75, high: 75, low: 75, close: 75 }));
    const adminFlatBB = admin.computeBollingerSeries(flatCandles, 20, 2);
    assert.deepEqual(adminFlatBB[19], { upper: 75, middle: 75, lower: 75 });
  });

  it('matches MACD series and backend histogramSeries exactly', async () => {
    const admin = await import(ADMIN_SERIES_URL);

    const candles = makeVolatileCandles(60);
    const closes = candles.map(c => c.close);
    const adminMacd = admin.computeMACDSeries(candles, 12, 26, 9);
    const backendMacd = backend.calculateMACDWithHistogramSeries(closes, 12, 26, 9);

    for (let i = 0; i < 33; i++) assert.equal(adminMacd[i], null);
    for (let i = 0; i < candles.length; i++) {
      assert.equal(adminMacd[i] ? adminMacd[i].histogram : 0, backendMacd.histogramSeries[i]);
    }
    const last = adminMacd[adminMacd.length - 1];
    assert.deepEqual(last, {
      macd: backendMacd.macd,
      signal: backendMacd.signal,
      histogram: backendMacd.histogram,
    });
  });
});
