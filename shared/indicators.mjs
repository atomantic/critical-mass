// @ts-check
/**
 * Canonical technical indicator math primitives shared by the Node signal
 * engine (via src/updown/indicators.js) and the Vite admin chart dashboard
 * (via admin/src/utils/computeIndicatorSeries.js).
 *
 * Pure ESM with zero external dependencies:
 * - EMA (exponential moving average)
 * - RSI (Wilder-smoothed single value and full series)
 * - Stochastic Oscillator (%K, %D single point and full series)
 * - MACD (EMA-based full series and aligned histogram series)
 * - Bollinger Bands (single point with %B/bandwidth and full series)
 */

/**
 * Calculate EMA over a plain number array.
 * Preserves exact `(values[i] - ema) * multiplier + ema` arithmetic.
 * @param {number[]|null|undefined} values - Array of numbers (oldest first)
 * @param {number} period - EMA period
 * @returns {number[]} Full EMA series (same length as input, first `period-1` values are 0)
 */
export const emaFromValues = (values, period) => {
  const result = new Array(values?.length ?? 0).fill(0);
  if (!values || values.length < period) return result;

  const multiplier = 2 / (period + 1);

  // Seed with SMA of first `period` values
  let ema = 0;
  for (let i = 0; i < period; i++) {
    ema += values[i];
  }
  ema /= period;
  result[period - 1] = ema;

  for (let i = period; i < values.length; i++) {
    ema = (values[i] - ema) * multiplier + ema;
    result[i] = ema;
  }

  return result;
};

/**
 * Calculate RSI series (full array) using Wilder's smoothing method.
 * Flat windows (avgGain === 0 && avgLoss === 0) return neutral 50 (issue #212A),
 * while genuine all-gain windows (avgLoss === 0 && avgGain > 0) return 100.
 * @param {number[]|null|undefined} closes - Array of closing prices (oldest first)
 * @param {number} [period=14] - RSI period
 * @returns {(number|null)[]} Array of RSI values (first `period` warmup values are null)
 */
export const calculateRSISeries = (closes, period = 14) => {
  /** @type {(number|null)[]} */
  const result = new Array(closes?.length ?? 0).fill(null);
  if (!closes || closes.length < period + 1) return result;

  let avgGain = 0;
  let avgLoss = 0;

  for (let i = 1; i <= period; i++) {
    const change = closes[i] - closes[i - 1];
    if (change > 0) avgGain += change;
    else avgLoss += Math.abs(change);
  }
  avgGain /= period;
  avgLoss /= period;

  // Flat window (no gains AND no losses) → neutral 50, not 100 (issue #212A).
  result[period] = (avgGain === 0 && avgLoss === 0) ? 50 : avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));

  for (let i = period + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? Math.abs(change) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    result[i] = (avgGain === 0 && avgLoss === 0) ? 50 : avgLoss === 0 ? 100 : 100 - (100 / (1 + avgGain / avgLoss));
  }

  return result;
};

/**
 * Calculate latest RSI using Wilder's smoothing method.
 * Delegates to calculateRSISeries so the Wilder smoothing loop exists in one place.
 * @param {number[]|null|undefined} closes - Array of closing prices (oldest first)
 * @param {number} [period=14] - RSI period
 * @returns {number|null} RSI value 0-100, or null if insufficient data (issue #212B —
 *   callers must NOT treat null as 0; a bare 0 reads as extreme-oversold to the scorers)
 */
export const calculateRSI = (closes, period = 14) => {
  if (!closes || closes.length < period + 1) return null;
  const series = calculateRSISeries(closes, period);
  return series[series.length - 1];
};

/**
 * Compute raw Stochastic %K at a single candle index over `kPeriod` bars.
 * @param {Array<{high: number, low: number, close: number}>} candles - Candle data (oldest first)
 * @param {number} index - Target candle index (must be >= kPeriod - 1)
 * @param {number} kPeriod - %K lookback period
 * @returns {number} Raw %K value in 0-100 (50 when range is 0)
 */
const rawStochasticKAt = (candles, index, kPeriod) => {
  let highest = -Infinity;
  let lowest = Infinity;
  for (let j = index - kPeriod + 1; j <= index; j++) {
    const c = candles[j];
    if (c.high > highest) highest = c.high;
    if (c.low < lowest) lowest = c.low;
  }
  const range = highest - lowest;
  return range === 0 ? 50 : ((candles[index].close - lowest) / range) * 100;
};

/**
 * Calculate Stochastic Oscillator (%K and %D) at a single point in O(dPeriod * kPeriod) time.
 * @param {Array<{high: number, low: number, close: number}>|null|undefined} candles - Candle data (oldest first)
 * @param {number} [kPeriod=14] - %K lookback period
 * @param {number} [dPeriod=3] - %D smoothing period (SMA of %K)
 * @param {number} [endOffset=0] - Completed bars to skip at the end
 * @returns {{k: number, d: number}|null} Both 0-100 once the full %D window is available
 */
export const calculateStochastic = (candles, kPeriod = 14, dPeriod = 3, endOffset = 0) => {
  if (!candles) return null;
  const end = candles.length - endOffset;
  if (end < kPeriod + dPeriod - 1) return null;

  let dSum = 0;
  let currentK = 50;
  const startIdx = end - dPeriod;

  for (let i = startIdx; i < end; i++) {
    const k = rawStochasticKAt(candles, i, kPeriod);
    dSum += k;
    currentK = k;
  }

  return { k: currentK, d: dSum / dPeriod };
};

/**
 * Calculate Stochastic Oscillator (%K and %D) full series.
 * @param {Array<{high: number, low: number, close: number}>|null|undefined} candles - Candle data (oldest first)
 * @param {number} [kPeriod=14] - %K lookback period
 * @param {number} [dPeriod=3] - %D smoothing period (SMA of %K)
 * @returns {Array<{k: number, d: number}|null>} Aligned series with null warmup entries
 */
export const calculateStochasticSeries = (candles, kPeriod = 14, dPeriod = 3) => {
  /** @type {Array<{k: number, d: number}|null>} */
  const result = new Array(candles?.length ?? 0).fill(null);
  if (!candles || candles.length < kPeriod + dPeriod - 1) return result;

  /** @type {number[]} */
  const kValues = new Array(candles.length).fill(0);
  for (let i = kPeriod - 1; i < candles.length; i++) {
    kValues[i] = rawStochasticKAt(candles, i, kPeriod);
  }

  for (let i = kPeriod + dPeriod - 2; i < candles.length; i++) {
    let sum = 0;
    for (let j = i - dPeriod + 1; j <= i; j++) sum += kValues[j];
    result[i] = { k: kValues[i], d: sum / dPeriod };
  }

  return result;
};

/**
 * Calculate MACD full series aligned by index with the input closes array.
 * Warmup entries prior to index `Math.max(fast, slow) - 1 + signalPeriod - 1` are null.
 * @param {number[]|null|undefined} closes - Array of closing prices (oldest first)
 * @param {number} [fast=12] - Fast EMA period
 * @param {number} [slow=26] - Slow EMA period
 * @param {number} [signalPeriod=9] - Signal line EMA period
 * @returns {Array<{macd: number, signal: number, histogram: number}|null>}
 */
export const calculateMACDSeries = (closes, fast = 12, slow = 26, signalPeriod = 9) => {
  /** @type {Array<{macd: number, signal: number, histogram: number}|null>} */
  const result = new Array(closes?.length ?? 0).fill(null);
  const offset = Math.max(fast, slow) - 1;
  if (!closes || closes.length < offset + signalPeriod) return result;

  const fastEMA = emaFromValues(closes, fast);
  const slowEMA = emaFromValues(closes, slow);

  /** @type {number[]} */
  const macdLine = [];
  for (let i = offset; i < closes.length; i++) {
    macdLine.push(fastEMA[i] - slowEMA[i]);
  }

  const signalLine = emaFromValues(macdLine, signalPeriod);
  for (let i = signalPeriod - 1; i < macdLine.length; i++) {
    const macd = macdLine[i];
    const signal = signalLine[i];
    result[offset + i] = { macd, signal, histogram: macd - signal };
  }

  return result;
};

/**
 * Calculate MACD and its aligned histogram series with one set of EMA calculations.
 * Preserves the backend insufficient-data sentinel (`closes.length < slow + signalPeriod` → zeros)
 * and zero-filled warmup bars in `histogramSeries`.
 * @param {number[]|null|undefined} closes - Array of closing prices (oldest first)
 * @param {number} [fast=12] - Fast EMA period
 * @param {number} [slow=26] - Slow EMA period
 * @param {number} [signalPeriod=9] - Signal line EMA period
 * @returns {{macd: number, signal: number, histogram: number, histogramSeries: number[]}} Zeros if insufficient data
 */
export const calculateMACDWithHistogramSeries = (closes, fast = 12, slow = 26, signalPeriod = 9) => {
  const histogramSeries = new Array(closes?.length ?? 0).fill(0);
  if (!closes || closes.length < slow + signalPeriod) {
    return { macd: 0, signal: 0, histogram: 0, histogramSeries };
  }

  const series = calculateMACDSeries(closes, fast, slow, signalPeriod);
  for (let i = 0; i < series.length; i++) {
    const entry = series[i];
    if (entry) histogramSeries[i] = entry.histogram;
  }

  const last = series[series.length - 1];
  if (!last) {
    return { macd: 0, signal: 0, histogram: 0, histogramSeries };
  }

  return {
    macd: last.macd,
    signal: last.signal,
    histogram: last.histogram,
    histogramSeries,
  };
};

/**
 * Compute Bollinger Bands (upper, middle, lower) for the window ending at `endIndex`.
 * @param {number[]} closes - Array of closing prices (oldest first)
 * @param {number} endIndex - Inclusive end index (must be >= period - 1)
 * @param {number} period - SMA period
 * @param {number} mult - Standard deviation multiplier
 * @returns {{upper: number, middle: number, lower: number}}
 */
const bollingerWindowAt = (closes, endIndex, period, mult) => {
  let sum = 0;
  for (let j = endIndex - period + 1; j <= endIndex; j++) {
    sum += closes[j];
  }
  const middle = sum / period;

  let sqSum = 0;
  for (let j = endIndex - period + 1; j <= endIndex; j++) {
    sqSum += (closes[j] - middle) ** 2;
  }
  const stdDev = Math.sqrt(sqSum / period);

  return {
    upper: middle + mult * stdDev,
    middle,
    lower: middle - mult * stdDev,
  };
};

/**
 * Calculate Bollinger Bands at the latest close.
 * @param {number[]|null|undefined} closes - Array of closing prices (oldest first)
 * @param {number} [period=20] - SMA period
 * @param {number} [mult=2] - Standard deviation multiplier
 * @returns {{upper: number, middle: number, lower: number, percentB: number|null, bandwidth: number}}
 *   percentB is null if insufficient data (issue #212B — a bare 0 reads as
 *   extreme-oversold to scoreBollinger, indistinguishable from a real reading)
 */
export const calculateBollingerBands = (closes, period = 20, mult = 2) => {
  if (!closes || closes.length < period) {
    return { upper: 0, middle: 0, lower: 0, percentB: null, bandwidth: 0 };
  }

  const { upper, middle, lower } = bollingerWindowAt(closes, closes.length - 1, period, mult);
  const bandWidth = upper - lower;
  const currentPrice = closes[closes.length - 1];
  const percentB = bandWidth === 0 ? 0.5 : (currentPrice - lower) / bandWidth;
  const bandwidth = middle === 0 ? 0 : bandWidth / middle;

  return { upper, middle, lower, percentB, bandwidth };
};

/**
 * Calculate Bollinger Bands full series aligned by index with the input closes array.
 * @param {number[]|null|undefined} closes - Array of closing prices (oldest first)
 * @param {number} [period=20] - SMA period
 * @param {number} [mult=2] - Standard deviation multiplier
 * @returns {Array<{upper: number, middle: number, lower: number}|null>}
 */
export const calculateBollingerSeries = (closes, period = 20, mult = 2) => {
  /** @type {Array<{upper: number, middle: number, lower: number}|null>} */
  const result = new Array(closes?.length ?? 0).fill(null);
  if (!closes || closes.length < period) return result;

  for (let i = period - 1; i < closes.length; i++) {
    result[i] = bollingerWindowAt(closes, i, period, mult);
  }

  return result;
};
