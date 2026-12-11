// @ts-check
/**
 * Volatility Utilities
 *
 * Technical indicator calculations for regime detection:
 * - ATR (Average True Range)
 * - Realized Volatility
 * - VWAP (Volume-Weighted Average Price)
 * - Swing Range
 * - EMA Baseline
 * - Momentum calculation
 */

/**
 * @typedef {import('../types').Candle} Candle
 * @typedef {import('../types').VolatilityMetrics} VolatilityMetrics
 */

/**
 * Calculate True Range for a single candle
 * @param {Candle} candle - Current candle
 * @param {number} [prevClose] - Previous candle's close price
 * @returns {number} True Range value
 */
const calculateTrueRange = (candle, prevClose) => {
  const highLow = candle.high - candle.low;

  if (prevClose === undefined) {
    return highLow;
  }

  const highPrevClose = Math.abs(candle.high - prevClose);
  const lowPrevClose = Math.abs(candle.low - prevClose);

  return Math.max(highLow, highPrevClose, lowPrevClose);
};

/**
 * Calculate Average True Range (ATR)
 * @param {Candle[]} candles - Array of candles (oldest first)
 * @param {number} period - ATR period (default: 14)
 * @returns {number} ATR value
 */
const calculateATR = (candles, period = 14) => {
  if (!candles || candles.length < 2) {
    return 0;
  }

  // Calculate True Range for each candle
  const trueRanges = [];
  for (let i = 0; i < candles.length; i++) {
    const prevClose = i > 0 ? candles[i - 1].close : undefined;
    trueRanges.push(calculateTrueRange(candles[i], prevClose));
  }

  // Use Wilder's smoothing method (EMA with alpha = 1/period)
  if (trueRanges.length < period) {
    // Not enough data, use simple average
    const sum = trueRanges.reduce((acc, tr) => acc + tr, 0);
    return sum / trueRanges.length;
  }

  // Initial ATR is simple average of first 'period' true ranges
  let atr = trueRanges.slice(0, period).reduce((acc, tr) => acc + tr, 0) / period;

  // Apply Wilder's smoothing for remaining candles
  for (let i = period; i < trueRanges.length; i++) {
    atr = ((atr * (period - 1)) + trueRanges[i]) / period;
  }

  return atr;
};

/**
 * Calculate realized volatility from returns
 * Standard deviation of log returns over window, expressed as percentage
 * @param {Candle[]} candles - Array of candles
 * @param {number} window - Rolling window size (default: 30)
 * @returns {number} Realized volatility as percentage (not annualized)
 */
const calculateRealizedVol = (candles, window = 30) => {
  if (!candles || candles.length < 2) {
    return 0;
  }

  // Calculate log returns. Guard against non-finite/≤0 closes (adapters do a
  // bare parseFloat on API strings, so a missing/zero close would yield NaN or
  // -Infinity and permanently poison the EMA volBaseline — issue #211-C). Skip
  // any pair whose closes aren't both finite positive numbers.
  const returns = [];
  for (let i = 1; i < candles.length; i++) {
    const close = candles[i].close;
    const prevClose = candles[i - 1].close;
    if (!Number.isFinite(close) || close <= 0 || !Number.isFinite(prevClose) || prevClose <= 0) {
      continue;
    }
    returns.push(Math.log(close / prevClose));
  }

  // Use last 'window' returns
  const windowReturns = returns.slice(-window);
  if (windowReturns.length < 2) {
    return 0;
  }

  // Calculate standard deviation
  const mean = windowReturns.reduce((acc, r) => acc + r, 0) / windowReturns.length;
  const squaredDiffs = windowReturns.map(r => Math.pow(r - mean, 2));
  const variance = squaredDiffs.reduce((acc, d) => acc + d, 0) / (windowReturns.length - 1);
  const stdDev = Math.sqrt(variance);

  // Return raw standard deviation as percentage (not annualized)
  // This represents short-term volatility over the window period
  return stdDev * 100;
};

/**
 * Calculate VWAP (Volume-Weighted Average Price)
 * @param {Candle[]} candles - Array of candles
 * @param {number} periodHours - Period in hours (default: 4)
 * @param {number} [minBars] - Minimum trailing bars in the window; extends the time window on
 *   coarse timeframes (1h-1w) where `periodHours` would cover only 1-5 bars (default: 0)
 * @returns {number} VWAP value
 */
const calculateVWAP = (candles, periodHours = 4, minBars = 0) => {
  if (!candles || candles.length === 0) {
    return 0;
  }

  const periodMs = periodHours * 60 * 60 * 1000;
  const cutoff = candles[candles.length - 1].timestamp - periodMs;

  // Filter candles within period
  let periodCandles = candles.filter(c => c.timestamp >= cutoff);
  if (minBars > 0 && periodCandles.length < minBars) {
    periodCandles = candles.slice(-minBars);
  }

  if (periodCandles.length === 0) {
    // Keep a price fallback for input without usable timestamps.
    return candles[candles.length - 1].close;
  }

  // VWAP = sum(typical_price * volume) / sum(volume). Zero-volume bars weigh 0.
  let sumPV = 0;
  let sumV = 0;
  let sumTP = 0;

  for (const candle of periodCandles) {
    const typicalPrice = (candle.high + candle.low + candle.close) / 3;
    const volume = candle.volume > 0 ? candle.volume : 0;
    sumPV += typicalPrice * volume;
    sumV += volume;
    sumTP += typicalPrice;
  }

  // No volume anywhere in the window: unweighted mean of typical prices.
  return sumV > 0 ? sumPV / sumV : sumTP / periodCandles.length;
};

/**
 * Calculate recent swing range (high - low over window)
 * @param {Candle[]} candles - Array of candles
 * @param {number} periods - Number of periods to look back (default: 3)
 * @returns {number} Swing range
 */
const calculateSwingRange = (candles, periods = 3) => {
  if (!candles || candles.length === 0) {
    return 0;
  }

  const recentCandles = candles.slice(-periods);

  let high = -Infinity;
  let low = Infinity;

  for (const candle of recentCandles) {
    if (candle.high > high) high = candle.high;
    if (candle.low < low) low = candle.low;
  }

  return high - low;
};

/** 1-minute returns in the realized-volatility reading that volExpansion compares. */
const REALIZED_VOL_WINDOW = 30;
/** 1-minute returns in the volatility baseline: 4 h, eight times the reading's window. */
const VOL_BASELINE_WINDOW = 240;

/**
 * Volatility baseline: the realized-volatility statistic over the last 4 h of
 * 1-minute returns, so `realizedVol / volBaseline` compares the last 30 minutes
 * with the last 4 hours on the same scale (issue #2913). An EMA of the
 * 30-minute reading caught up before the ratio could rise; 5-minute returns
 * understate 1-minute volatility on low-priced pairs (tick-size bounce).
 * Stateless, so a restart is warm at once; keeps the previous baseline when
 * the window yields no reading.
 * @param {Candle[]} candles1m - 1-minute candles, oldest first
 * @param {number} [prevBaseline] - Baseline from the previous tick
 * @returns {number} Baseline in the same units as calculateRealizedVol
 */
const calculateVolBaseline = (candles1m, prevBaseline) => {
  const baseline = calculateRealizedVol(candles1m, VOL_BASELINE_WINDOW);
  if (Number.isFinite(baseline) && baseline > 0) return baseline;
  return typeof prevBaseline === 'number' && Number.isFinite(prevBaseline) && prevBaseline > 0 ? prevBaseline : 0;
};

/**
 * Calculate momentum from price series
 * Returns magnitude of momentum (always positive) and direction
 * @param {Candle[]} candles - Array of candles
 * @param {number} shortPeriod - Short lookback (default: 1 for 1m)
 * @param {number} longPeriod - Long lookback (default: 5 for 5m)
 * @returns {{magnitude: number, direction: 'up' | 'down' | 'neutral'}}
 */
const calculateMomentum = (candles, shortPeriod = 1, longPeriod = 5) => {
  if (!candles || candles.length < longPeriod + 1) {
    return { magnitude: 0, direction: 'neutral' };
  }

  const current = candles[candles.length - 1].close;
  const shortAgo = candles[candles.length - 1 - shortPeriod]?.close || current;
  const longAgo = candles[candles.length - 1 - longPeriod]?.close || current;

  const shortReturn = (current - shortAgo) / shortAgo;
  const longReturn = (current - longAgo) / longAgo;

  // Require both periods to move strictly in the same direction. A flat
  // return is not evidence of either an uptrend or a downtrend.
  if ((shortReturn > 0 && longReturn > 0) || (shortReturn < 0 && longReturn < 0)) {
    const direction = shortReturn > 0 ? 'up' : 'down';
    const magnitude = Math.abs(longReturn * current);
    return { magnitude, direction };
  } else {
    return { magnitude: 0, direction: 'neutral' };
  }
};

/**
 * Calculate all volatility metrics at once
 * @param {Candle[]} candles1m - 1-minute candles
 * @param {Candle[]} candles5m - 5-minute candles
 * @param {number} prevBaseline - Previous volatility baseline
 * @param {Object} config - Configuration parameters
 * @param {number} [config.atrPeriod] - ATR period
 * @param {number} [config.vwapPeriodHours] - VWAP period in hours
 * @returns {{atr1m: number, atr5m: number, realizedVol: number, volBaseline: number, vwap: number, recentSwing: number, momentum: {magnitude: number, direction: string}}}
 */
const calculateAllMetrics = (candles1m, candles5m, prevBaseline, config = {}) => {
  const atrPeriod = config.atrPeriod || 14;
  const vwapPeriodHours = config.vwapPeriodHours || 4;

  const atr1m = calculateATR(candles1m, atrPeriod);
  const atr5m = calculateATR(candles5m, atrPeriod);
  const realizedVol = calculateRealizedVol(candles1m, REALIZED_VOL_WINDOW);
  const volBaseline = calculateVolBaseline(candles1m, prevBaseline);
  const vwap = calculateVWAP(candles5m, vwapPeriodHours);
  const recentSwing = calculateSwingRange(candles5m, 3);
  const momentum = calculateMomentum(candles1m);

  return {
    atr1m,
    atr5m,
    realizedVol,
    volBaseline,
    vwap,
    recentSwing,
    momentum,
  };
};

/**
 * Apply volatility and market metrics to marketState from candle windows.
 * Single owner for candle sorting, calculateAllMetrics, and marketState assignment.
 * Returns false without mutating when either array is empty or not an array.
 * Note: Candle arrays are sorted in-place oldest-first if valid.
 *
 * @param {Object} marketState - Mutable market state object
 * @param {Candle[]} candles1m - 1-minute candles (sorted in-place oldest-first)
 * @param {Candle[]} candles5m - 5-minute candles (sorted in-place oldest-first)
 * @param {Object} [config] - Regime / metrics configuration
 * @returns {boolean} True if metrics were applied, false if skipped
 */
const applyMarketMetrics = (marketState, candles1m, candles5m, config = {}) => {
  if (!marketState || typeof marketState !== 'object' ||
      !Array.isArray(candles1m) || candles1m.length === 0 ||
      !Array.isArray(candles5m) || candles5m.length === 0) {
    return false;
  }

  // Adapters return exchange-native order — Coinbase/Gemini are newest-first
  // while volatility-utils assumes oldest-first (issue #203). Sort here so the
  // hot metrics path never feeds inverted momentum/swing/vol windows.
  candles1m.sort((a, b) => a.timestamp - b.timestamp);
  candles5m.sort((a, b) => a.timestamp - b.timestamp);

  const metrics = calculateAllMetrics(candles1m, candles5m, marketState.volBaseline, config);

  marketState.atr1m = metrics.atr1m;
  marketState.atr5m = metrics.atr5m;
  marketState.realizedVol = metrics.realizedVol;
  marketState.volBaseline = metrics.volBaseline;
  marketState.vwap = metrics.vwap;
  marketState.recentSwing = metrics.recentSwing;
  marketState.momentum = metrics.momentum;

  // Calculate VWAP distance
  if (marketState.lastPrice > 0 && marketState.atr1m > 0) {
    marketState.vwapDistance = (marketState.lastPrice - marketState.vwap) / marketState.atr1m;
  }

  return true;
};

/**
 * Calculate volatility expansion ratio
 * @param {number} realizedVol - Current realized volatility
 * @param {number} baseline - Volatility baseline
 * @returns {number} Expansion ratio (>1 means expanding)
 */
const calculateVolExpansion = (realizedVol, baseline) => {
  if (baseline <= 0) return 1;
  return realizedVol / baseline;
};

/**
 * Calculate VWAP distance in ATR units
 * @param {number} price - Current price
 * @param {number} vwap - VWAP value
 * @param {number} atr - ATR value
 * @returns {number} Distance in ATR units (can be negative)
 */
const calculateVWAPDistance = (price, vwap, atr) => {
  if (atr <= 0) return 0;
  return (price - vwap) / atr;
};

/**
 * Calculate EMA from a candle array and return the final value
 * Uses standard EMA: multiplier = 2/(period+1), seeded with SMA of first `period` values
 * @param {Array<Pick<Candle, 'close'>>} candles - Array of candles (oldest first); only `close` is read
 * @param {number} period - EMA period
 * @returns {number} Final EMA value (0 if insufficient data)
 */
const calculateEMA = (candles, period) => {
  if (!candles || candles.length < period) return 0;

  const multiplier = 2 / (period + 1);

  // Seed with SMA of first `period` values
  let ema = 0;
  for (let i = 0; i < period; i++) {
    ema += candles[i].close;
  }
  ema /= period;

  // Apply EMA formula for remaining candles
  for (let i = period; i < candles.length; i++) {
    ema = (candles[i].close - ema) * multiplier + ema;
  }

  return ema;
};

/**
 * Calculate momentum acceleration using dual ROC (Rate of Change)
 * Compares short-term and long-term ROC to detect acceleration/fading
 * @param {Candle[]} candles - Array of candles (oldest first)
 * @param {number} [shortPeriod=3] - Short ROC lookback
 * @param {number} [longPeriod=10] - Long ROC lookback
 * @returns {{roc3: number, roc10: number, acceleration: 'accelerating'|'fading'|'neutral', magnitude: number, direction: 'up'|'down'|'neutral'}}
 */
const calculateMomentumAcceleration = (candles, shortPeriod = 3, longPeriod = 10) => {
  if (!candles || candles.length < longPeriod + 1) {
    return { roc3: 0, roc10: 0, acceleration: 'neutral', magnitude: 0, direction: 'neutral' };
  }

  const current = candles[candles.length - 1].close;
  const shortAgo = candles[candles.length - 1 - shortPeriod]?.close;
  const longAgo = candles[candles.length - 1 - longPeriod]?.close;

  if (!shortAgo || !longAgo) {
    return { roc3: 0, roc10: 0, acceleration: 'neutral', magnitude: 0, direction: 'neutral' };
  }

  const roc3 = (current - shortAgo) / shortAgo * 100;
  const roc10 = (current - longAgo) / longAgo * 100;

  /** @type {'neutral'|'accelerating'|'fading'} */
  let acceleration = 'neutral';
  /** @type {'neutral'|'up'|'down'} */
  let direction = 'neutral';

  const bothPositive = roc3 > 0 && roc10 > 0;
  const bothNegative = roc3 < 0 && roc10 < 0;

  if (bothPositive || bothNegative) {
    direction = bothPositive ? 'up' : 'down';
    // Equal absolute steps are a steady linear trend. The ROC percentages
    // alone can differ here because their windows start at different prices.
    const shortStep = (current - shortAgo) / shortPeriod;
    const longStep = (current - longAgo) / longPeriod;
    if (Math.abs(shortStep - longStep) > Number.EPSILON * Math.abs(current)) {
      const shortRate = Math.abs(roc3) / shortPeriod;
      const longRate = Math.abs(roc10) / longPeriod;
      if (shortRate > longRate) acceleration = 'accelerating';
      if (shortRate < longRate) acceleration = 'fading';
    }
  }

  const magnitude = Math.abs(roc3);

  return { roc3, roc10, acceleration, magnitude, direction };
};

/**
 * Clamp a value between min and max
 * @param {number} value - Value to clamp
 * @param {number} min - Minimum value
 * @param {number} max - Maximum value
 * @returns {number} Clamped value
 */
const clamp = (value, min, max) => {
  return Math.max(min, Math.min(max, value));
};

// Empirically calibrated on 30 days of BTC-USDC 1m candles (2026-06→07,
// median 1m TR ≈ 6bps): a bid offset ≈ 1×ATR below mid reaches ~50-60% fill
// probability in ~4 minutes, and touch time scales quadratically with
// offset/ATR (validated 5→25bps). See docs/adaptive-stale-timeout.md.
const TOUCH_TIME_BASE_MS = 4 * 60000;

/**
 * Compute an adaptive stale timeout for a reactive entry bid.
 *
 * A resting bid `offsetBps` below mid needs time proportional to
 * (offsetBps / ATRbps)² for price to plausibly reach it — a deep
 * momentum-down bid (e.g. 15-18bps) cancelled on the same fixed timer as a
 * tight 5bps bid gets pulled long before price can touch it (~8% fill at
 * 120s vs ~50% given its full window), defeating the catch-the-dip intent.
 *
 * Floor: config.orderStaleMs (the operator's configured repricing cadence —
 * high volatility can only shorten toward it, never below). Cap:
 * config.maxIntervalMs, because a resting entry blocks new reactive entries
 * (pending-entry guard), so a longer timeout would starve the buy cadence.
 * The regime stale multiplier (TREND 0.5x etc.) must NOT be applied on top:
 * regime speed is already encoded in the ATR term.
 *
 * @param {number} offsetBps - Entry offset in basis points actually used for the bid
 * @param {number} atr - 1-minute ATR in price units (e.g. marketState.atr1m)
 * @param {number} price - Current price (converts ATR to bps)
 * @param {{orderStaleMs?: number, maxIntervalMs?: number}} config - Regime config
 * @returns {number} Stale timeout in ms
 */
const computeAdaptiveStaleMs = (offsetBps, atr, price, config = {}) => {
  const base = config.orderStaleMs || 30000;
  if (!Number.isFinite(offsetBps) || offsetBps <= 0 ||
      !Number.isFinite(atr) || atr <= 0 ||
      !Number.isFinite(price) || price <= 0) {
    return base;
  }
  const cap = Math.max(base, config.maxIntervalMs || base);
  const atrBps = (atr / price) * 10000;
  const expectedMs = TOUCH_TIME_BASE_MS * Math.pow(offsetBps / atrBps, 2);
  return Math.round(clamp(expectedMs, base, cap));
};

/**
 * Round to BTC precision (8 decimals)
 * @param {number} amount - Amount to round
 * @returns {number} Rounded amount
 */
const roundAsset = (amount) => {
  return Math.round(amount * 1e8) / 1e8;
};

/**
 * Round to USDC precision (2 decimals)
 * @param {number} amount - Amount to round
 * @returns {number} Rounded amount
 */
const roundUSDC = (amount) => {
  return Math.round(amount * 100) / 100;
};

/**
 * Round to price precision
 * @param {number} price - Price to round
 * @param {number} [increment] - Price increment (default: 0.01)
 * @returns {number} Rounded price
 */
const roundPrice = (price, increment = 0.01) => {
  return Math.round(price / increment) * increment;
};

module.exports = {
  calculateTrueRange,
  calculateATR,
  calculateRealizedVol,
  calculateVWAP,
  calculateSwingRange,
  calculateVolBaseline,
  VOL_BASELINE_WINDOW,
  calculateMomentum,
  calculateMomentumAcceleration,
  calculateAllMetrics,
  applyMarketMetrics,
  calculateVolExpansion,
  calculateVWAPDistance,
  calculateEMA,
  computeAdaptiveStaleMs,
  clamp,
  roundAsset,
  roundUSDC,
  roundPrice,
};
