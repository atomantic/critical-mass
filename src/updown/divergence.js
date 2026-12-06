// @ts-check
/**
 * Divergence Detection
 *
 * Identifies bullish and bearish divergences between price action
 * and an indicator series by comparing swing highs/lows in both.
 */

const SWING_ORDER = 3;
/** Default RSI warmup length (indices 0..13) used to detect legacy zero-padded RSI series. */
const RSI_WARMUP_BARS = 14;

/**
 * Find swing highs and lows in a value series
 * A swing high at index i means values[i] > all values in [i-order, i+order]
 * A swing low at index i means values[i] < all values in [i-order, i+order]
 * Any bar whose value or confirmation neighbours are null/non-finite is skipped.
 * @param {Array<number|null>} values - Array of values
 * @param {number} [order=3] - Number of bars on each side to confirm swing
 * @returns {{highs: Array<{index: number, value: number}>, lows: Array<{index: number, value: number}>}}
 */
const findSwings = (values, order = SWING_ORDER) => {
  const highs = [];
  const lows = [];

  if (!values || values.length < order * 2 + 1) return { highs, lows };

  for (let i = order; i < values.length - order; i++) {
    const center = values[i];
    if (!Number.isFinite(center)) continue;
    let isHigh = true;
    let isLow = true;

    for (let j = 1; j <= order; j++) {
      const left = values[i - j];
      const right = values[i + j];
      if (!Number.isFinite(left) || !Number.isFinite(right)) {
        isHigh = false;
        isLow = false;
        break;
      }
      if (center <= /** @type {number} */ (left) || center <= /** @type {number} */ (right)) isHigh = false;
      if (center >= /** @type {number} */ (left) || center >= /** @type {number} */ (right)) isLow = false;
      if (!isHigh && !isLow) break;
    }

    if (isHigh) highs.push({ index: i, value: /** @type {number} */ (center) });
    if (isLow) lows.push({ index: i, value: /** @type {number} */ (center) });
  }

  return { highs, lows };
};

/**
 * Compare the latest two swings of the same kind. Each oscillator pivot must
 * be within the price pivot's confirmation window.
 * @param {Array<{index: number, value: number}>} prices
 * @param {Array<{index: number, value: number}>} oscillator
 * @param {'bearish'|'bullish'} type
 * @param {number|null} [indScale=null] - Optional fixed scale denominator for signed oscillators (MACD histogram)
 */
const alignedDivergence = (prices, oscillator, type, indScale = null) => {
  if (prices.length < 2 || oscillator.length < 2) return null;
  const [p1, p2] = prices.slice(-2);
  const [i1, i2] = oscillator.slice(-2);
  if (Math.abs(p1.index - i1.index) > SWING_ORDER || Math.abs(p2.index - i2.index) > SWING_ORDER) return null;

  const sign = type === 'bearish' ? 1 : -1;
  const priceMove = sign * (p2.value - p1.value);
  const indicatorMove = sign * (i1.value - i2.value);
  if (priceMove <= 0 || indicatorMove <= 0) return null;
  const priceDelta = Math.abs(p1.value) > 1e-8 ? priceMove / Math.abs(p1.value) : 0;
  const denom = indScale != null ? indScale : Math.abs(i1.value);
  const indDelta = denom > 1e-8 ? indicatorMove / denom : 0;
  return { index: Math.max(p2.index, i2.index), type, strength: Math.min(1, (priceDelta + indDelta) * 5) };
};

/**
 * Core swing divergence detection between a price series and any indicator series.
 * @param {number[]} recentCloses - Already-sliced price window
 * @param {Array<number|null>} recentIndicator - Already-sliced indicator window (same length)
 * @param {((arr: Array<number|null>) => boolean)|null} [preFilter=null] - Optional guard on indicator values
 * @param {number|null} [indScale=null] - Optional scale denominator for signed indicators
 * @returns {{type: 'bullish'|'bearish'|'none', strength: number}}
 */
const detectSwingDivergence = (recentCloses, recentIndicator, preFilter = null, indScale = null) => {
  if (preFilter && !preFilter(recentIndicator)) return { type: 'none', strength: 0 };

  const priceSwings = findSwings(recentCloses);
  const indSwings = findSwings(recentIndicator);

  const bearish = alignedDivergence(priceSwings.highs, indSwings.highs, 'bearish', indScale);
  const bullish = alignedDivergence(priceSwings.lows, indSwings.lows, 'bullish', indScale);
  const latest = bullish && (!bearish || bullish.index > bearish.index) ? bullish : bearish;
  return latest ? { type: latest.type, strength: latest.strength } : { type: 'none', strength: 0 };
};

/**
 * Index of the first warmed-up RSI bar: skips leading null/non-finite entries
 * and legacy zero-padded warmup prefixes (`0..period-1`).
 * @param {Array<number|null>} rsiValues
 * @returns {number}
 */
const firstWarmedRsiIndex = (rsiValues) => {
  let idx = 0;
  while (idx < rsiValues.length && !Number.isFinite(rsiValues[idx])) idx++;
  if (idx > 0) return idx;
  let leadingZeros = 0;
  while (leadingZeros < rsiValues.length && rsiValues[leadingZeros] === 0) leadingZeros++;
  return leadingZeros >= RSI_WARMUP_BARS ? leadingZeros : 0;
};

/**
 * Detect price/RSI divergence
 * Bearish: price makes higher highs while RSI makes lower highs
 * Bullish: price makes lower lows while RSI makes higher lows
 * @param {number[]} closes - Array of closing prices
 * @param {Array<number|null>} rsiValues - Array of RSI values (same length as closes)
 * @param {number} [lookback=20] - Number of bars to analyze
 * @returns {{type: 'bullish'|'bearish'|'none', strength: number}}
 */
const detectDivergence = (closes, rsiValues, lookback = 20) => {
  if (!closes || !rsiValues || closes.length < lookback || rsiValues.length < lookback) {
    return { type: 'none', strength: 0 };
  }
  const warmupStart = firstWarmedRsiIndex(rsiValues);
  const start = Math.max(closes.length - lookback, warmupStart);
  return detectSwingDivergence(closes.slice(start), rsiValues.slice(start));
};

// Guard for MACD: require enough warmed-up (non-zero) histogram bars in the lookback window
const macdPreFilter = (arr) => arr.filter(v => Number.isFinite(v) && v !== 0).length >= arr.length / 2;

/**
 * Histogram normalization scale for signed MACD divergence: max of the window's
 * peak-to-trough range and largest absolute value, so tiny pivots near zero do not
 * blow up `indDelta` to saturation.
 * @param {number[]} arr
 * @returns {number}
 */
const histogramScale = (arr) => {
  let min = Infinity;
  let max = -Infinity;
  for (const v of arr) {
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return 0;
  return Math.max(max - min, Math.abs(min), Math.abs(max));
};

/**
 * Detect MACD histogram divergence
 * Bearish: price makes higher highs while histogram makes lower highs
 * Bullish: price makes lower lows while histogram makes higher lows (less negative)
 * @param {number[]} closes - Array of closing prices
 * @param {number[]} macdHistogram - Full histogram series (zeros at start, same length as closes)
 * @param {number} [lookback=20]
 * @returns {{type: 'bullish'|'bearish'|'none', strength: number}}
 */
const detectMACDDivergence = (closes, macdHistogram, lookback = 20) => {
  if (!closes || !macdHistogram || closes.length < lookback || macdHistogram.length < lookback) {
    return { type: 'none', strength: 0 };
  }
  const recentCloses = closes.slice(-lookback);
  const recentHist = macdHistogram.slice(-lookback);
  return detectSwingDivergence(recentCloses, recentHist, macdPreFilter, histogramScale(recentHist));
};

module.exports = { findSwings, detectDivergence, detectMACDDivergence };
