// @ts-check
/**
 * UpDown Dashboard Technical Indicators
 *
 * Pure functions for signal generation:
 * - RSI (Wilder-smoothed)
 * - Stochastic Oscillator (%K, %D)
 * - MACD (EMA-based with signal line and histogram)
 * - Bollinger Bands (with %B and bandwidth)
 *
 * Canonical implementations of EMA, RSI, Stochastic, MACD, and Bollinger Bands
 * live in shared/indicators.mjs so the backend signal engine and Vite admin
 * charts stay mathematically identical.
 */

const {
  emaFromValues,
  calculateRSI,
  calculateRSISeries,
  calculateStochastic,
  calculateMACDWithHistogramSeries,
  calculateBollingerBands,
} = require('../../shared/indicators.mjs');

/**
 * Calculate On-Balance Volume (OBV)
 * @param {Array<{close: number, volume: number}>} candles - Candle data (oldest first)
 * @param {number} [lookback=14] - Lookback period for slope normalization
 * @returns {{obv: number, slope: number, direction: 'up'|'down'|'neutral'}}
 */
const calculateOBV = (candles, lookback = 14) => {
  if (!candles || candles.length < 2) return { obv: 0, slope: 0, direction: 'neutral' };

  // Compute cumulative OBV
  const obvSeries = [0];
  for (let i = 1; i < candles.length; i++) {
    const prev = obvSeries[i - 1];
    if (candles[i].close > candles[i - 1].close) {
      obvSeries.push(prev + (candles[i].volume || 0));
    } else if (candles[i].close < candles[i - 1].close) {
      obvSeries.push(prev - (candles[i].volume || 0));
    } else {
      obvSeries.push(prev);
    }
  }

  const obv = obvSeries[obvSeries.length - 1];

  // Compute normalized slope over lookback period using linear regression
  const slice = obvSeries.slice(-lookback);
  if (slice.length < 3) return { obv, slope: 0, direction: 'neutral' };

  const n = slice.length;
  let sumX = 0, sumY = 0, sumXY = 0, sumX2 = 0;
  for (let i = 0; i < n; i++) {
    sumX += i;
    sumY += slice[i];
    sumXY += i * slice[i];
    sumX2 += i * i;
  }
  const rawSlope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX);

  // Normalize slope by recent average volume (NOT by the cumulative OBV level — issue
  // #696). Normalizing by avgAbsOBV made the score depend on where the rolling candle
  // buffer happened to start (and how much trend the now-discarded older history
  // contained): a long prior uptrend inflates the OBV level and crushes the slope
  // toward 0, while a level that has drifted near 0 saturates the slope to ±1, even
  // when the last `lookback` candles carry identical recent volume flow. Average
  // volume over the same window is local to the lookback and carries no such
  // history dependency, so the same recent volume always produces the same slope.
  const windowCandles = candles.slice(-n);
  const avgVolume = windowCandles.reduce((s, c) => s + Math.abs(c.volume || 0), 0) / n;
  const slope = avgVolume > 0 ? Math.max(-1, Math.min(1, rawSlope / avgVolume)) : 0;

  /** @type {'neutral'|'up'|'down'} */
  let direction = 'neutral';
  if (slope > 0.1) direction = 'up';
  else if (slope < -0.1) direction = 'down';

  return { obv, slope, direction };
};

/**
 * Calculate Average Directional Index (ADX) using Wilder's method
 * @param {Array<{high: number, low: number, close: number}>} candles - Candle data (oldest first)
 * @param {number} [period=14] - ADX smoothing period
 * @returns {{adx: number, plusDI: number, minusDI: number, trending: boolean}}
 */
const calculateADX = (candles, period = 14) => {
  if (!candles || candles.length < period * 2) {
    return { adx: 0, plusDI: 0, minusDI: 0, trending: false };
  }

  // Compute True Range, +DM, -DM
  const trList = [];
  const plusDM = [];
  const minusDM = [];

  for (let i = 1; i < candles.length; i++) {
    const high = candles[i].high;
    const low = candles[i].low;
    const prevClose = candles[i - 1].close;

    // True Range
    const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
    trList.push(tr);

    // Directional Movement
    const upMove = high - candles[i - 1].high;
    const downMove = candles[i - 1].low - low;

    if (upMove > downMove && upMove > 0) {
      plusDM.push(upMove);
    } else {
      plusDM.push(0);
    }

    if (downMove > upMove && downMove > 0) {
      minusDM.push(downMove);
    } else {
      minusDM.push(0);
    }
  }

  // Wilder's smoothing for TR, +DM, -DM (first value = sum of first `period`)
  let smoothTR = 0, smoothPlusDM = 0, smoothMinusDM = 0;
  for (let i = 0; i < period; i++) {
    smoothTR += trList[i];
    smoothPlusDM += plusDM[i];
    smoothMinusDM += minusDM[i];
  }

  // Compute DI values and DX for Wilder's smoothing of ADX
  const dxValues = [];

  for (let i = period - 1; i < trList.length; i++) {
    if (i >= period) {
      smoothTR = smoothTR - smoothTR / period + trList[i];
      smoothPlusDM = smoothPlusDM - smoothPlusDM / period + plusDM[i];
      smoothMinusDM = smoothMinusDM - smoothMinusDM / period + minusDM[i];
    }

    const pDI = smoothTR > 0 ? (smoothPlusDM / smoothTR) * 100 : 0;
    const mDI = smoothTR > 0 ? (smoothMinusDM / smoothTR) * 100 : 0;
    const diSum = pDI + mDI;
    const dx = diSum > 0 ? (Math.abs(pDI - mDI) / diSum) * 100 : 0;
    dxValues.push({ dx, pDI, mDI });
  }

  // First ADX = average of first `period` DX values
  let adx = 0;
  for (let i = 0; i < period; i++) {
    adx += dxValues[i].dx;
  }
  adx /= period;

  // Wilder's smoothing for ADX
  for (let i = period; i < dxValues.length; i++) {
    adx = (adx * (period - 1) + dxValues[i].dx) / period;
  }

  const last = dxValues[dxValues.length - 1];

  return {
    adx: Math.round(adx * 100) / 100,
    plusDI: Math.round(last.pDI * 100) / 100,
    minusDI: Math.round(last.mDI * 100) / 100,
    trending: adx > 25,
  };
};

/**
 * Calculate Williams %R
 * Measures overbought/oversold levels, complementary to Stochastic
 * @param {Array<{high: number, low: number, close: number}>} candles - Candle data (oldest first)
 * @param {number} [period=14] - Lookback period
 * @returns {number|null} Williams %R value (-100 to 0), null if insufficient data
 */
const calculateWilliamsR = (candles, period = 14) => {
  if (!candles || candles.length < period) return null;

  const window = candles.slice(-period);
  let highest = -Infinity;
  let lowest = Infinity;
  for (const c of window) {
    if (c.high > highest) highest = c.high;
    if (c.low < lowest) lowest = c.low;
  }

  const range = highest - lowest;
  if (range === 0) return -50;

  return ((highest - candles[candles.length - 1].close) / range) * -100;
};

/**
 * Calculate Commodity Channel Index (CCI)
 * Measures deviation from the statistical mean, useful for mean-reversion timing
 * @param {Array<{high: number, low: number, close: number}>} candles - Candle data (oldest first)
 * @param {number} [period=20] - Lookback period
 * @returns {number|null} CCI value (unbounded, typically -200 to +200), null if insufficient data
 */
const calculateCCI = (candles, period = 20) => {
  if (!candles || candles.length < period) return null;

  const window = candles.slice(-period);
  const typicalPrices = window.map(c => (c.high + c.low + c.close) / 3);
  const mean = typicalPrices.reduce((s, v) => s + v, 0) / period;
  const meanDeviation = typicalPrices.reduce((s, v) => s + Math.abs(v - mean), 0) / period;

  if (meanDeviation === 0) return 0;

  const currentTP = typicalPrices[typicalPrices.length - 1];
  return (currentTP - mean) / (0.015 * meanDeviation);
};

/**
 * Calculate Simple Moving Average from candle closes
 * @param {Array<{close: number}>} candles - Candle data (oldest first)
 * @param {number} period - SMA period
 * @returns {number} SMA value (0 if insufficient data)
 */
const calculateSMA = (candles, period) => {
  if (!candles || candles.length < period) return 0;

  let sum = 0;
  for (let i = candles.length - period; i < candles.length; i++) {
    sum += candles[i].close;
  }
  return sum / period;
};

module.exports = {
  calculateRSI,
  calculateRSISeries,
  calculateStochastic,
  calculateMACDWithHistogramSeries,
  calculateBollingerBands,
  calculateOBV,
  calculateADX,
  calculateWilliamsR,
  calculateCCI,
  calculateSMA,
  emaFromValues,
};
