// @ts-check
/**
 * Macro Regime Detection
 *
 * Multi-timeframe trend analysis using hourly and daily EMAs.
 * Classifies market into 4 macro modes (ACCUMULATION/RANGING/MARKUP/DECLINE)
 * that modulate the micro-regime sizing, TP, and entry offset.
 *
 * Scoring system (-100 to +100):
 * - EMA alignment (±30): Bullish/bearish stacking of 21h/50h/200h
 * - Price vs 200h EMA (±25): Distance from long-term trend
 * - Daily trend (±25): Price vs 20d EMA + slope direction
 * - EMA convergence (±20): 21h/50h spread widening vs narrowing
 */

const { calculateEMA, clamp } = require('./volatility-utils');
const { createLongTermCandleStore } = require('../storage/long-term-candle-store');
const { upsertCandles, joinTail, isUnbroken, floorTimestamp } = require('../storage/candle-aggregator');
const { computeDailyRecoveryEmas } = require('./recovery-targets');
const { computeDepressionScore } = require('./depression-score');

/** Newest daily candle older than this (ms) drops the daily recovery levels: 3 days tolerates weekends and one missed refresh. */
const LONG_TERM_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
/** The trend signal needs a year of daily closes, whatever window the other readers use. */
const MIN_STORE_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;
/** 250 hours warm EMA(200) despite incomplete or missing bars. */
const HOURLY_SERIES = { granularity: 'ONE_HOUR', barSec: 3600, windowBars: 250 };
const DAILY_SERIES = { granularity: 'ONE_DAY', barSec: 86400, windowBars: 30 };
/**
 * Only bars that reach back to the window start without a hole may stand in for a fetch,
 * so missing history is asked for again. The caller checks that the newest bar is recent.
 * @param {{timestamp: number}[]} bars - Oldest first
 * @param {number} startMs - Window start
 * @param {{barSec: number}} series
 */
const coversWindow = (bars, startMs, { barSec }) => bars.length > 0
  && bars[0].timestamp < startMs + barSec * 1000 && isUnbroken(bars, barSec * 1000);
const { createContextLogger } = require('../logger');

/**
 * @typedef {import('../types').MacroRegimeMode} MacroRegimeMode
 * @typedef {import('../types').MacroRegimeState} MacroRegimeState
 * @typedef {import('../types').MacroMultipliers} MacroMultipliers
 * @typedef {import('../types').ExchangeAdapter} ExchangeAdapter
 * @typedef {import('../types').RegimeStrategyConfig} RegimeStrategyConfig
 */

/**
 * Score EMA alignment (±30)
 * Bullish: 21h > 50h > 200h → +30
 * Bearish: 21h < 50h < 200h → -30
 * Mixed: proportional score
 * @param {number} ema21 - 21-hour EMA
 * @param {number} ema50 - 50-hour EMA
 * @param {number} ema200 - 200-hour EMA
 * @returns {number} Score -30 to +30
 */
const scoreEMAAlignment = (ema21, ema50, ema200) => {
  if (ema21 <= 0 || ema50 <= 0 || ema200 <= 0) return 0;

  let score = 0;
  // Each pair contributes ±10
  if (ema21 > ema50) score += 10;
  else if (ema21 < ema50) score -= 10;

  if (ema50 > ema200) score += 10;
  else if (ema50 < ema200) score -= 10;

  if (ema21 > ema200) score += 10;
  else if (ema21 < ema200) score -= 10;

  return score;
};

/**
 * Score price vs 200h EMA (±25)
 * Positive when price is above, negative when below
 * Capped at ±25 based on % distance
 * @param {number} price - Current price
 * @param {number} ema200 - 200-hour EMA
 * @returns {number} Score -25 to +25
 */
const scorePriceVsLongEMA = (price, ema200) => {
  if (price <= 0 || ema200 <= 0) return 0;

  const pctDistance = ((price - ema200) / ema200) * 100;
  // Scale: ±5% distance maps to ±25 score
  return clamp(pctDistance * 5, -25, 25);
};

/**
 * Score daily trend (±25)
 * Based on price vs 20d EMA and whether the EMA is rising or falling
 * @param {number} price - Current price
 * @param {number} ema20d - Current 20-day EMA
 * @param {number} prevEma20d - Previous day's 20d EMA (for slope)
 * @returns {number} Score -25 to +25
 */
const scoreDailyTrend = (price, ema20d, prevEma20d) => {
  if (price <= 0 || ema20d <= 0) return 0;

  let score = 0;

  // Price vs 20d EMA (±15)
  const pctAbove = ((price - ema20d) / ema20d) * 100;
  score += clamp(pctAbove * 3, -15, 15);

  // EMA slope direction (±10)
  if (prevEma20d > 0) {
    const slopePct = ((ema20d - prevEma20d) / prevEma20d) * 100;
    score += clamp(slopePct * 20, -10, 10);
  }

  return clamp(score, -25, 25);
};

/**
 * Score EMA convergence (±20)
 * Widening 21h/50h spread → trending (positive if bullish, negative if bearish)
 * Narrowing spread → ranging (towards 0)
 * @param {number} ema21 - 21-hour EMA
 * @param {number} ema50 - 50-hour EMA
 * @returns {number} Score -20 to +20
 */
const scoreEMAConvergence = (ema21, ema50) => {
  if (ema21 <= 0 || ema50 <= 0) return 0;

  const spreadPct = ((ema21 - ema50) / ema50) * 100;
  // Wider spread = stronger trend signal
  // Scale: ±2% spread maps to ±20 score
  return clamp(spreadPct * 10, -20, 20);
};

/**
 * Classify macro mode from score with hysteresis
 * @param {number} score - Composite score (-100 to +100)
 * @param {MacroRegimeMode} currentMode - Current mode
 * @param {number} hysteresis - Hysteresis band width
 * @param {Object} thresholds - Score thresholds
 * @param {number} thresholds.decline - Below this → DECLINE
 * @param {number} thresholds.accumulation - Below this → ACCUMULATION
 * @param {number} thresholds.markup - Above this → MARKUP
 * @returns {MacroRegimeMode}
 */
const classifyMacroMode = (score, currentMode, hysteresis, thresholds) => {
  const { decline, accumulation, markup } = thresholds;

  // Apply hysteresis: require crossing boundary + hysteresis to transition out
  switch (currentMode) {
    case 'DECLINE':
      if (score > decline + hysteresis) {
        if (score > markup + hysteresis) return 'MARKUP';
        return score > accumulation + hysteresis ? 'RANGING' : 'ACCUMULATION';
      }
      return 'DECLINE';

    case 'ACCUMULATION':
      if (score < decline - hysteresis) return 'DECLINE';
      if (score > accumulation + hysteresis) {
        return score > markup + hysteresis ? 'MARKUP' : 'RANGING';
      }
      return 'ACCUMULATION';

    case 'RANGING':
      if (score < decline - hysteresis) return 'DECLINE';
      if (score < accumulation - hysteresis) return 'ACCUMULATION';
      if (score > markup + hysteresis) return 'MARKUP';
      return 'RANGING';

    case 'MARKUP':
      if (score < markup - hysteresis) {
        if (score < decline - hysteresis) return 'DECLINE';
        if (score < accumulation - hysteresis) return 'ACCUMULATION';
        return 'RANGING';
      }
      return 'MARKUP';

    default:
      // Initial classification (no hysteresis)
      if (score < decline) return 'DECLINE';
      if (score < accumulation) return 'ACCUMULATION';
      if (score > markup) return 'MARKUP';
      return 'RANGING';
  }
};

// Floor for the staleness limit (the limit is max of this and 3x update interval)
const MACRO_STALE_MIN_MS = 6 * 3600 * 1000;

/**
 * Create macro regime instance
 * @param {string} exchange - Exchange name
 * @param {Partial<RegimeStrategyConfig>} config - Mutable regime configuration; omitted macro settings use their defaults
 * @param {Pick<ExchangeAdapter, 'getCandles' | 'closedCandlesOnly' | 'ignoresCandleRange'>} adapter - Exchange candle reader
 * @param {string} productId - Trading pair ID (e.g., 'BTC-USDC')
 * @param {() => number} [getLivePrice] - Current market price, or 0 when none is fresh (falls back to the last hourly close)
 * @param {{onUpdated?: (ok: boolean) => void}} [hooks] - `onUpdated` runs after each update that
 *   still owns its lifecycle; `ok` is false when the update failed or lacked candles
 * @returns {Object} Macro regime instance
 */
const createMacroRegime = (exchange, config, adapter, productId, getLivePrice = () => 0, { onUpdated = () => {} } = {}) => {
  const logger = createContextLogger({ exchange, pair: productId });

  /** @type {MacroRegimeMode} */
  let mode = 'RANGING';
  let score = 0;
  let emas = { h21: 0, h50: 0, h200: 0, d20: 0 };
  let lastUpdate = 0;
  let lastObservedPrice = 0;
  let candleCounts = { hourly: 0, daily: 0 };
  /** @type {NodeJS.Timeout|null} */
  let updateTimer = null;
  let scheduledIntervalMs = 0;
  let lifecycle = 0;
  let staleLogged = false;

  // Long-term daily candles and the depression score. This is a separate
  // signal layered on top of the existing macro EMAs. The store fetches
  // multi-year daily candles on a slow cadence and caches them to disk; the
  // aggressiveness controller reads them for the trend signal. The score is
  // recomputed on each macro update cycle over the configured window.
  /** @type {ReturnType<typeof createLongTermCandleStore>|null} */
  let longTermStore = null;
  /** @type {{lookbackDays: number, refreshIntervalMs: number}|null} */
  let longTermOptions = null;
  /** @type {ReturnType<typeof computeDepressionScore>|null} */
  let longTermBias = null;

  /**
   * Depression score over the configured window, which may be shorter than the store.
   * @param {number} price
   * @param {NonNullable<typeof longTermStore>} store
   */
  const computeBias = (price, store) => computeDepressionScore(price, store.getWindowCandles());

  // Window bars from the last fetches, so later polls only re-request the newest two.
  /** @type {import('../types').Candle[]} */
  let cachedHourly = [];
  /** @type {import('../types').Candle[]} */
  let cachedDaily = [];

  /**
   * Candles for a trailing window, oldest first. A warm buffer re-requests only its
   * newest two bars; a cold, incomplete, old or disconnected one requests the whole window.
   * `bars` keeps everything the exchange returned (Gemini ignores the range and sends
   * its full history, which the EMAs have always used); `buffer` is cut to the window.
   * @param {import('../types').Candle[]} cached
   * @param {typeof HOURLY_SERIES} series
   * @returns {Promise<{bars: import('../types').Candle[], buffer: import('../types').Candle[]}>}
   */
  const fetchSeries = async (cached, series) => {
    const { granularity, barSec, windowBars } = series;
    const now = Math.floor(Date.now() / 1000);
    const start = now - windowBars * barSec;
    const inWindow = (/** @type {import('../types').Candle} */ c) => c.timestamp >= start * 1000;
    const request = async (/** @type {number} */ from) => (await adapter.getCandles(productId, from, now, granularity)) || [];
    const result = (/** @type {import('../types').Candle[]} */ bars) => ({ bars, buffer: bars.filter(inWindow) });

    const newest = cached[cached.length - 1]?.timestamp ?? 0;
    if (coversWindow(cached, start * 1000, series) && now * 1000 - newest <= 2 * barSec * 1000) {
      const tail = await request(Math.max(start, Math.floor(newest / 1000) - barSec));
      const bars = joinTail(cached.filter(inWindow), tail, barSec * 1000);
      if (bars) return result(bars);
    }
    return result(upsertCandles([], await request(start)));
  };

  /**
   * The daily series the long-term store can stand in for, or null. Its newest bar must be
   * the newest the exchange publishes: today's, or yesterday's on a closed-bars-only feed.
   * A store refreshed before UTC midnight may still hold yesterday's unfinished close.
   * @param {NonNullable<typeof longTermStore>} store
   * @returns {import('../types').Candle[]|null}
   */
  const storedDailyCandles = (store) => {
    const all = store.getCandles();
    const now = Date.now();
    const newestPublished = floorTimestamp(now, DAY_MS) - (adapter.closedCandlesOnly ? DAY_MS : 0);
    if ((all[all.length - 1]?.timestamp ?? 0) < newestPublished) return null;
    // Match what a direct fetch returns, since EMA(20) depends on the series length: a
    // range-ignoring exchange sends its whole history, so a part-filled store will not do.
    if (adapter.ignoresCandleRange && store.getStats().health !== 'full') return null;
    const start = now - DAILY_SERIES.windowBars * DAY_MS;
    const bars = adapter.ignoresCandleRange ? all : all.filter(c => c.timestamp >= start);
    return coversWindow(bars, start, DAILY_SERIES) ? bars : null;
  };

  /**
   * Daily candles from the long-term store when it can serve them, else the exchange.
   * It never waits for the store to fill: a cold store costs one direct fetch, and the
   * score does not depend on a multi-page history refresh.
   */
  const loadDaily = async () => {
    const stored = longTermStore && storedDailyCandles(longTermStore);
    return stored ? { bars: stored, buffer: null } : fetchSeries(cachedDaily, DAILY_SERIES);
  };

  /**
   * Update macro regime: fetch candles, compute EMAs, score, classify
   * @param {() => boolean} isCurrent - Whether this update still owns its lifecycle
   * @param {number} [currentPrice] - Optional current price override
   * @returns {Promise<boolean|undefined>}
   */
  const updateObserved = async (isCurrent, currentPrice) => {
    const [hourly, daily] = await Promise.all([
      fetchSeries(cachedHourly, HOURLY_SERIES),
      loadDaily(),
    ]);

    if (!isCurrent()) return;

    cachedHourly = hourly.buffer;
    if (daily.buffer) cachedDaily = daily.buffer;
    const hourlyCandles = hourly.bars;
    let dailyCandles = daily.bars;
    if (hourlyCandles.length < 50) {
      const candleCount = hourlyCandles.length;
      logger.info(`⏳ [${exchange}] Macro: insufficient hourly candles (${candleCount}/50 min)`, {
        timeframe: 'hourly', candleCount, minimumCandleCount: 50,
      });
      return;
    }
    if (dailyCandles.length < 20) {
      const candleCount = dailyCandles.length;
      logger.info(`⏳ [${exchange}] Macro: insufficient daily candles (${candleCount}/20 min)`, {
        timeframe: 'daily', candleCount, minimumCandleCount: 20,
      });
      return;
    }

    candleCounts = { hourly: hourlyCandles.length, daily: dailyCandles.length };

    // Hourly closes can trail the market by up to an hour; prefer a live price.
    const price = currentPrice || getLivePrice() || hourlyCandles[hourlyCandles.length - 1].close;

    // The store refreshes hourly, so bring its forming day up to the price (on a copy).
    // A closed-bars-only feed has no forming day; its newest close is final.
    if (!daily.buffer && !adapter.closedCandlesOnly) {
      const forming = dailyCandles[dailyCandles.length - 1];
      dailyCandles = [...dailyCandles.slice(0, -1), { ...forming, close: price }];
    }

    // Compute EMAs
    const h21 = calculateEMA(hourlyCandles, 21);
    const h50 = calculateEMA(hourlyCandles, 50);
    const h200 = hourlyCandles.length >= 200 ? calculateEMA(hourlyCandles, 200) : 0;
    const d20 = calculateEMA(dailyCandles, 20);

    // Previous day's 20d EMA for the slope term: recompute the EMA over the
    // daily series excluding the most recent (still-forming) daily candle.
    // Measuring the slope across two consecutive *daily* candles makes it a
    // true daily-trend signal. The old code snapshotted prevEma20d every
    // ~5-min update cycle, so the slope measured a 20-day EMA's movement over
    // 5 minutes — effectively zero, silently killing up to 20 points of
    // macro-score range (#153). Computing it from the series is stateless, so
    // it stays correct across engine restarts. With exactly 20 daily candles
    // the prior series has 19 (< 20 period) and calculateEMA returns 0,
    // leaving the slope term neutral until a 21st daily candle exists.
    const prevD20 = calculateEMA(dailyCandles.slice(0, -1), 20);

    emas = { h21, h50, h200, d20 };

    lastObservedPrice = price;

    // Compute component scores
    const alignmentScore = scoreEMAAlignment(h21, h50, h200);
    const priceVsLongScore = h200 > 0 ? scorePriceVsLongEMA(price, h200) : 0;
    const dailyTrendScore = scoreDailyTrend(price, d20, prevD20);
    const convergenceScore = scoreEMAConvergence(h21, h50);

    const newScore = clamp(
      alignmentScore + priceVsLongScore + dailyTrendScore + convergenceScore,
      -100,
      100
    );

    const prevMode = mode;
    score = newScore;

    const hysteresis = config.macroHysteresis ?? 5;
    const thresholds = {
      decline: config.macroDeclineThreshold ?? -50,
      accumulation: config.macroAccumulationThreshold ?? -15,
      markup: config.macroMarkupThreshold ?? 35,
    };

    mode = classifyMacroMode(score, mode, hysteresis, thresholds);
    lastUpdate = Date.now();

    // Compute long-term bias / depression score from the candle store.
    // If the cache is empty or under-filled (e.g. first update on a cold
    // start, or recovering from a previous partial fetch), wait for the
    // in-flight refresh to settle so we don't display stale data for an
    // entire macro update cycle.
    const store = longTermStore;
    if (store) {
      if (store.getStats().health !== 'full') {
        try {
          await store.refresh();
        } catch {
          // Non-fatal — fall through with whatever we have
        }
        if (!isCurrent()) return;
        // A config change replaced the store; its own first refresh scores the new window.
        if (store !== longTermStore) return true;
      }
      longTermBias = computeBias(price, store);
    }

    if (prevMode !== mode) {
      logger.info(`🔭 [${exchange}] Macro regime: ${prevMode} → ${mode} (score=${score.toFixed(1)}, EMAs: 21h=$${h21.toFixed(0)} 50h=$${h50.toFixed(0)} 200h=$${h200.toFixed(0)} 20d=$${d20.toFixed(0)})`, {
        previousMode: prevMode, mode, score, ema21h: h21, ema50h: h50, ema200h: h200, ema20d: d20,
      });
    } else {
      logger.info(`🔭 [${exchange}] Macro update: ${mode} score=${score.toFixed(1)} (align=${alignmentScore} price200=${priceVsLongScore.toFixed(1)} daily=${dailyTrendScore.toFixed(1)} conv=${convergenceScore.toFixed(1)})`, {
        mode, score, alignmentScore, priceVsLongScore, dailyTrendScore, convergenceScore,
      });
    }

    // Log the long-term bias on every cycle so we can correlate it with
    // entries and watch the score evolve. Compact one-liner.
    if (longTermBias?.ready) {
      const c = longTermBias.components;
      logger.info(`🗓️ [${exchange}] LT bias: ${(longTermBias.score * 100).toFixed(0)}/100 ` +
        `(pct=${(c.percentile.score * 100).toFixed(0)} ` +
        `dd=${c.drawdown.drawdownPct.toFixed(1)}% ` +
        `z=${c.zscore.zscore.toFixed(2)}) ` +
        `n=${longTermBias.sampleSize}`, {
        biasScore: longTermBias.score,
        percentileScore: c.percentile.score,
        drawdownPercent: c.drawdown.drawdownPct,
        zScore: c.zscore.zscore,
        sampleSize: longTermBias.sampleSize,
      });
    }
    return true;
  };

  const update = async (currentPrice) => {
    const generation = lifecycle;
    const isCurrent = () => lifecycle === generation && config.macroEnabled !== false;
    if (!isCurrent()) return;
    let valid = false;
    try {
      valid = !!(await updateObserved(isCurrent, currentPrice));
    } finally {
      if (isCurrent()) {
        try {
          onUpdated(valid);
        } catch (err) {
          logger.warn(`⚠️ [${exchange}] Macro update listener failed: ${err.message}`, { error: err.message });
        }
      }
    }
  };

  /**
   * Get current macro mode
   * @returns {MacroRegimeMode}
   */
  const getMode = () => mode;

  /**
   * True when the mode has not been refreshed within MACRO_STALE_MIN_MS or
   * 3x the update interval, whichever is longer. A mode restored from disk
   * (or kept through failed/short-candle refreshes) must not keep sizing
   * entries once it can no longer be trusted. Logs once per transition.
   * @returns {boolean}
   */
  const isStale = () => {
    const limit = Math.max(MACRO_STALE_MIN_MS, 3 * (config.macroUpdateIntervalMs || 300000));
    const stale = Date.now() - lastUpdate > limit;
    if (stale !== staleLogged) {
      staleLogged = stale;
      // A never-refreshed neutral RANGING default is not worth announcing.
      if (stale && mode !== 'RANGING') {
        logger.warn(`⚠️ [${exchange}] Macro mode ${mode} is stale (last refreshed ${lastUpdate ? new Date(lastUpdate).toISOString() : 'never'}) — using neutral multipliers`, { mode, lastUpdate, staleLimitMs: limit });
      } else if (!stale) {
        logger.info(`✅ [${exchange}] Macro mode ${mode} refreshed — resuming computed multipliers`, { mode, lastUpdate });
      }
    }
    return stale;
  };

  /**
   * Get multipliers for current mode from config (neutral when stale)
   * @returns {MacroMultipliers}
   */
  const getMultipliers = () => {
    if (config.macroEnabled === false || isStale()) return { sizeMult: 1.0, tpMult: 1.0, offsetMult: 1.0 };
    switch (mode) {
      case 'ACCUMULATION':
        return {
          sizeMult: config.macroAccumulationSizeMult ?? 1.3,
          tpMult: config.macroAccumulationTpMult ?? 0.85,
          offsetMult: config.macroAccumulationOffsetMult ?? 0.8,
        };
      case 'MARKUP':
        return {
          sizeMult: config.macroMarkupSizeMult ?? 0.7,
          tpMult: config.macroMarkupTpMult ?? 1.3,
          offsetMult: config.macroMarkupOffsetMult ?? 1.2,
        };
      case 'DECLINE':
        return {
          sizeMult: config.macroDeclineSizeMult ?? 0.4,
          tpMult: config.macroDeclineTpMult ?? 0.7,
          offsetMult: config.macroDeclineOffsetMult ?? 1.5,
        };
      default: // RANGING
        return { sizeMult: 1.0, tpMult: 1.0, offsetMult: 1.0 };
    }
  };

  /**
   * The daily recovery levels use the cached history only while its newest daily candle is
   * recent; a failing history refresh must not leave old levels in use indefinitely.
   * @returns {boolean}
   */
  const isLongTermFresh = () => {
    const newest = longTermStore?.getStats().newest;
    return typeof newest === 'number' && Date.now() - newest <= LONG_TERM_MAX_AGE_MS;
  };

  /** @type {{candles: unknown, emas: {ema20d: number|null, ema50d: number|null}}|null} */
  let dailyRecoveryCache = null;

  /**
   * Recovery targets for stranded sells: the 200h EMA plus the daily 20/50 EMAs.
   * Each level is null while its source is missing or stale. The daily pair is
   * cached by candle-array reference, which the store replaces on every load,
   * trim and refresh.
   * @returns {import('./recovery-targets').RecoveryLevels}
   */
  const getRecoveryLevels = () => {
    const h200 = emas.h200;
    const ema200h = config.macroEnabled !== false && !isStale() && h200 > 0 ? h200 : null;
    /** @type {ReturnType<typeof computeDailyRecoveryEmas>} */
    let daily = { ema20d: null, ema50d: null };
    if (longTermStore && isLongTermFresh()) {
      // The configured window, as before the trend signal needed a year.
      const candles = longTermStore.getWindowCandles();
      if (!dailyRecoveryCache || dailyRecoveryCache.candles !== candles) {
        dailyRecoveryCache = { candles, emas: computeDailyRecoveryEmas(candles) };
      }
      daily = dailyRecoveryCache.emas;
    }
    return { ema200h, ...daily, asOf: lastUpdate || null };
  };

  /**
   * Completed and forming daily candles held by the long-term store, oldest
   * first (at least a year when the exchange has it). Empty while Long-Term
   * Bias is off. Returns the store's array: do not mutate.
   * @returns {import('../types').Candle[]}
   */
  const getDailyCandles = () => longTermStore?.getCandles() ?? [];

  /**
   * Get full state for dashboard/persistence
   * @returns {MacroRegimeState & {longTermBias: (ReturnType<typeof computeDepressionScore> & {cache: ReturnType<NonNullable<typeof longTermStore>['getStats']>|null})|null}}
   */
  const getState = () => ({
    mode,
    score,
    emas: { ...emas },
    lastUpdate,
    stale: isStale(),
    candles: { ...candleCounts },
    // Long-term bias is intentionally not persisted to disk — it's
    // recomputed from cached candles on every update cycle.
    longTermBias: longTermBias ? {
      ...longTermBias,
      cache: longTermStore ? longTermStore.getStats() : null,
    } : null,
  });

  /**
   * Restore state from persistence
   * @param {MacroRegimeState} saved - Saved state
   */
  const restoreState = (saved) => {
    if (!saved) return;
    mode = saved.mode || 'RANGING';
    score = saved.score || 0;
    if (saved.emas) emas = { ...saved.emas };
    lastUpdate = saved.lastUpdate || 0;
    if (saved.candles) candleCounts = { ...saved.candles };
    logger.info(`📂 [${exchange}] Macro state restored: ${mode} score=${score.toFixed(1)}`, { mode, score });
  };

  const stopLongTermStore = () => {
    longTermStore?.stop();
    longTermStore = null;
    longTermOptions = null;
    longTermBias = null;
  };

  const configureLongTermStore = () => {
    if (config.longTermBiasEnabled === false) {
      stopLongTermStore();
      return;
    }

    // The store keeps at least a year for the trend signal; every other reader
    // (depression score, daily recovery averages) sees only the configured window.
    const windowDays = config.longTermLookbackDays || 365;
    const lookbackDays = Math.max(MIN_STORE_DAYS, windowDays);
    const refreshIntervalMs = config.longTermUpdateIntervalMs || 3600000;
    if (longTermOptions?.lookbackDays === lookbackDays
        && longTermOptions.refreshIntervalMs === refreshIntervalMs && longTermStore) {
      // The same store; a changed window applies now.
      longTermStore.setWindowDays(windowDays);
      if (lastObservedPrice > 0) longTermBias = computeBias(lastObservedPrice, longTermStore);
      return;
    }

    stopLongTermStore();
    longTermOptions = { lookbackDays, refreshIntervalMs };
    const store = createLongTermCandleStore(exchange, adapter, productId, { ...longTermOptions, windowDays });
    longTermStore = store;
    store.start();

    // Use the latest observed price with the new window immediately and again
    // when its first refresh settles. This avoids an extra macro candle poll.
    if (lastObservedPrice > 0) {
      const updateBias = () => {
        if (store === longTermStore && lastObservedPrice > 0) {
          longTermBias = computeBias(lastObservedPrice, store);
        }
      };
      if (store.getStats().health === 'full') updateBias();
      store.refresh().then(updateBias).catch(err => {
        logger.warn(`⚠️ [${exchange}] Long-term bias update failed: ${err.message}`, { error: err.message });
      });
    }
    logger.info(`🗓️ [${exchange}] Long-term bias store started (${lookbackDays}d window, refresh every ${(refreshIntervalMs / 60000).toFixed(0)}m)`, longTermOptions);
  };

  const scheduleUpdates = () => {
    const interval = config.macroUpdateIntervalMs || 300000;
    if (updateTimer && interval === scheduledIntervalMs) return;

    if (updateTimer) clearInterval(updateTimer);
    scheduledIntervalMs = interval;
    updateTimer = setInterval(() => {
      update().catch(err => {
        logger.warn(`⚠️ [${exchange}] Macro update failed: ${err.message}`, {
          phase: 'periodic', error: err.message,
        });
      });
    }, interval);
  };

  /** Hot-reload from the mutable config after the engine applies the update. */
  const updateConfig = () => {
    if (!updateTimer) return;
    if (config.macroEnabled === false) {
      stop();
      return;
    }
    scheduleUpdates();
    configureLongTermStore();
  };

  /** Start periodic updates. */
  const start = () => {
    if (updateTimer || config.macroEnabled === false) return;
    scheduleUpdates();
    logger.info(`🔭 [${exchange}] Macro regime started (update every ${(scheduledIntervalMs / 1000).toFixed(0)}s)`, { intervalMs: scheduledIntervalMs });
    configureLongTermStore();

    update().catch(err => {
      logger.warn(`⚠️ [${exchange}] Macro initial update failed: ${err.message}`, {
        phase: 'initial', error: err.message,
      });
    });
  };

  /**
   * Stop periodic updates
   */
  const stop = () => {
    lifecycle += 1;
    lastObservedPrice = 0;
    cachedHourly = [];
    cachedDaily = [];
    if (updateTimer) {
      if (updateTimer) clearInterval(updateTimer);
      updateTimer = null;
    }
    stopLongTermStore();
    logger.info(`🔭 [${exchange}] Macro regime stopped`, { lifecycle: 'stopped' });
  };

  return {
    start,
    stop,
    update,
    getMode,
    getMultipliers,
    getRecoveryLevels,
    getDailyCandles,
    getState,
    restoreState,
    updateConfig,
  };
};

module.exports = {
  createMacroRegime,
  // Exported for testing
  scoreEMAAlignment,
  scorePriceVsLongEMA,
  scoreDailyTrend,
  scoreEMAConvergence,
  classifyMacroMode,
};
