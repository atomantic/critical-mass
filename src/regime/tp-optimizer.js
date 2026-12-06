// @ts-check
/**
 * TP Optimizer Module
 *
 * Dynamically adjusts take-profit parameters based on market volatility and completed body TPs.
 * Features:
 * - Records achieved TP and volatility at each completed body TP
 * - Compresses data into histogram buckets with time-weighted decay
 * - Calculates percentiles (p25, p50, p75) from compressed data
 * - Recommends new TP values with safety bounds and rate limiting
 */

const { createContextLogger } = require('../logger');
const { createAdjustmentHistory } = require('../ledger/adjustment-history');
const { clamp } = require('./volatility-utils');

/**
 * @typedef {Object} CycleRecord
 * @property {number} [impliedTpPct] - ATR-implied TP % at fill time
 * @property {number} actualTpPct - Actual TP % achieved
 * @property {boolean} closesCycle - Whether this body TP closed the full cycle
 * @property {number} completedAt - Timestamp when the body TP completed
 * @property {number} volBaseline - Volatility baseline at completion
 */

/**
 * @typedef {Object} HistogramBucket
 * @property {number} min - Bucket lower bound
 * @property {number} max - Bucket upper bound
 * @property {number} weight - Time-decayed weight
 * @property {number} count - Number of samples
 */

/**
 * @typedef {Object} TpAdjustment
 * @property {number} tpMinPercent - New minimum TP %
 * @property {number} tpMaxPercent - New maximum TP %
 * @property {number} holdbackRatio - Base share of gross TP profit allocated to retained asset; tier-scaled, effective cap 0.95 (0.0-1.0)
 * @property {string} reason - Adjustment reason
 */

/**
 * @typedef {Object} OptimizerState
 * @property {HistogramBucket[]} histogram - Compressed historical data
 * @property {CycleRecord[]} recentCycles - Recent raw cycles
 * @property {Object} stats - Current statistics
 * @property {number} lastEvaluationTime - Last evaluation timestamp
 * @property {number} lastEvaluationCycle - Cycle count at last evaluation
 * @property {Array<{timestamp: number, tpMin: number, tpMax: number, holdbackRatio: number, reason: string}>} adjustmentHistory
 * @property {Array<{impliedTpPct: number, timestamp: number}>} [volSamples] - Volatility-implied TP samples
 * @property {HistogramBucket[]} [volHistogram] - Histogram of volSamples
 * @property {number} [totalVolSampleCount]
 * @property {number} [lastVolEvaluationTime]
 * @property {number} [cycleSampleVersion] - Version 2 stores ATR-implied body TP evidence
 */

const BUCKET_COUNT = 20;
const BUCKET_RANGE_MIN = 0;
const DEFAULT_BUCKET_RANGE_MAX = 5;
const MAX_RECENT_CYCLES = 50;
const TIME_DECAY_ALPHA = 0.95;

/**
 * Create histogram buckets
 * @param {number} rangeMax
 * @returns {HistogramBucket[]}
 */
const createEmptyHistogram = (rangeMax) => {
  const buckets = [];
  const bucketWidth = (rangeMax - BUCKET_RANGE_MIN) / BUCKET_COUNT;

  for (let i = 0; i < BUCKET_COUNT; i++) {
    buckets.push({
      min: BUCKET_RANGE_MIN + i * bucketWidth,
      max: i === BUCKET_COUNT - 1 ? rangeMax : BUCKET_RANGE_MIN + (i + 1) * bucketWidth,
      weight: 0,
      count: 0,
    });
  }

  return buckets;
};

/**
 * Find bucket index for a value
 * @param {number} value - Value to bucket
 * @param {number} rangeMax
 * @returns {number} Bucket index (clamped to valid range)
 */
const getBucketIndex = (value, rangeMax) => {
  const bucketWidth = (rangeMax - BUCKET_RANGE_MIN) / BUCKET_COUNT;
  const idx = Math.floor((value - BUCKET_RANGE_MIN) / bucketWidth);
  return Math.max(0, Math.min(BUCKET_COUNT - 1, idx));
};

/**
 * Restore compressed history onto the current range. A bucket no longer has
 * exact samples, so use its midpoint when it must move to a different grid.
 * @param {HistogramBucket[] | undefined} source
 * @param {number} rangeMax
 */
const restoreHistogram = (source, rangeMax) => {
  const target = createEmptyHistogram(rangeMax);
  if (!source || source.length !== BUCKET_COUNT) return target;
  if (source.every((bucket, i) => bucket.min === target[i].min && bucket.max === target[i].max)) {
    return source.map(bucket => ({ ...bucket }));
  }
  for (const bucket of source) {
    const dest = target[getBucketIndex((bucket.min + bucket.max) / 2, rangeMax)];
    dest.weight += bucket.weight;
    dest.count += bucket.count;
  }
  return target;
};

/**
 * Create TP optimizer instance
 * @param {string} exchange - Exchange name
 * @param {Object} config - Regime configuration
 * @param {Object} [callbacks] - Event callbacks
 * @param {Function} [callbacks.onAdjustment] - Called when TP values are adjusted
 * @param {string} [productId] - Trading pair ID
 * @returns {Object} TP optimizer instance
 */
const createTpOptimizer = (exchange, config, callbacks = {}, productId) => {
  const logger = createContextLogger({ exchange, pair: productId });
  const configuredRangeMax = () => Math.max(DEFAULT_BUCKET_RANGE_MAX, config.tpAbsoluteMax || DEFAULT_BUCKET_RANGE_MAX);
  let rangeMax = configuredRangeMax();
  /** @type {HistogramBucket[]} */
  let histogram = createEmptyHistogram(rangeMax);

  /** @type {CycleRecord[]} */
  let recentCycles = [];

  // Entries: {timestamp, tpMin, tpMax, holdbackRatio, reason}
  const adjustmentHistory = createAdjustmentHistory();

  let lastEvaluationTime = Date.now();
  let lastEvaluationCycle = 0;
  let totalSampleCount = 0;
  let avgVolBaseline = 0;
  let historicalVolBaseline = 0; // Slower-moving historical vol for volFactor comparison

  // Volatility-based sampling state (parallel to cycle-based)
  /** @type {Array<{impliedTpPct: number, timestamp: number}>} */
  let volSamples = [];
  /** @type {HistogramBucket[]} */
  let volHistogram = createEmptyHistogram(rangeMax);
  let totalVolSampleCount = 0;
  let lastVolEvaluationTime = Date.now();

  // Cache for percentile calculations
  let cachedPercentiles = { p25: 0, p50: 0, p75: 0 };
  let percentileCacheValid = false;

  // Set when importState() discards a persisted histogram because its bucket
  // count doesn't match BUCKET_COUNT (e.g. after a BUCKET_COUNT change across
  // an upgrade). Surfaced in getStatus() so the silent loss of learned TP
  // distribution is observable rather than discovered later as "why did the
  // TP recommendations reset".
  let histogramShapeMismatch = false;

  // The engine updates the config object in place. Resize before bucketing
  // any new samples or exposing cached percentiles/persisted state.
  const syncHistogramRange = () => {
    const nextRangeMax = configuredRangeMax();
    if (nextRangeMax === rangeMax) return;
    histogram = restoreHistogram(histogram, nextRangeMax);
    volHistogram = restoreHistogram(volHistogram, nextRangeMax);
    rangeMax = nextRangeMax;
    percentileCacheValid = false;
  };

  const impliedTpForMarket = (atr5m, lastPrice) => {
    // Default multiplier ≈ sqrt(48) * 1.15, targeting ~4hrs of 5m candle movement.
    const implied = (atr5m / lastPrice) * 100 * (config.tpVolMultiplier || 8.0);
    return atr5m > 0 && lastPrice > 0 && implied > 0 && Number.isFinite(implied) ? implied : undefined;
  };

  /**
   * Apply time decay to both histograms.
   *
   * volHistogram was previously never decayed while cycle `histogram` was, so
   * thousands of undecayed streaming vol samples (recordVolatilitySample adds
   * +1 each, continuously) swamped the cycleWeight-boosted recent cycles in
   * calculatePercentiles — anchoring p25/p75 (and live TP recommendations) to
   * long-dead volatility regimes. Decaying both keeps the combined
   * distribution time-weighted as the module's header promises (issue #108).
   */
  const applyTimeDecay = () => {
    for (const bucket of histogram) {
      bucket.weight *= TIME_DECAY_ALPHA;
    }
    for (const bucket of volHistogram) {
      bucket.weight *= TIME_DECAY_ALPHA;
    }
    percentileCacheValid = false;
  };

  /**
   * Calculate percentiles from histogram and recent cycles
   * @returns {{p25: number, p50: number, p75: number}}
   */
  const calculatePercentiles = () => {
    syncHistogramRange();
    if (percentileCacheValid) {
      return cachedPercentiles;
    }

    const cycleWeight = config.tpCycleWeight || 3.0;

    // Combine histogram weights with recent cycle data (cycle histogram gets cycle weight)
    const combinedBuckets = histogram.map(b => ({ ...b, weight: b.weight * cycleWeight }));

    // Add recent cycles with cycle weight
    for (const cycle of recentCycles) {
      if (cycle.impliedTpPct === undefined) continue;
      const idx = getBucketIndex(cycle.impliedTpPct, rangeMax);
      combinedBuckets[idx].weight += cycleWeight;
    }

    // Add vol histogram at 1.0x weight
    for (let i = 0; i < BUCKET_COUNT; i++) {
      combinedBuckets[i].weight += volHistogram[i].weight;
    }

    // Add recent vol samples at 1.0x weight
    for (const sample of volSamples) {
      const idx = getBucketIndex(sample.impliedTpPct, rangeMax);
      combinedBuckets[idx].weight += 1;
    }

    // Calculate total weight
    const totalWeight = combinedBuckets.reduce((sum, b) => sum + b.weight, 0);

    if (totalWeight === 0) {
      cachedPercentiles = { p25: 0, p50: 0, p75: 0 };
      percentileCacheValid = true;
      return cachedPercentiles;
    }

    // Find percentiles
    const findPercentile = (pct) => {
      const targetWeight = totalWeight * pct;
      let cumWeight = 0;

      for (const bucket of combinedBuckets) {
        cumWeight += bucket.weight;
        if (cumWeight >= targetWeight) {
          // Linear interpolation within bucket
          const prevCumWeight = cumWeight - bucket.weight;
          const ratio = bucket.weight > 0 ? (targetWeight - prevCumWeight) / bucket.weight : 0.5;
          return bucket.min + ratio * (bucket.max - bucket.min);
        }
      }

      return combinedBuckets[combinedBuckets.length - 1].max;
    };

    cachedPercentiles = {
      p25: findPercentile(0.25),
      p50: findPercentile(0.50),
      p75: findPercentile(0.75),
    };
    percentileCacheValid = true;

    return cachedPercentiles;
  };

  /**
   * Compress old cycles into histogram
   */
  const compressOldCycles = () => {
    // Keep only the most recent cycles in raw form
    while (recentCycles.length > MAX_RECENT_CYCLES) {
      const oldest = recentCycles.shift();
      if (oldest?.impliedTpPct !== undefined) {
        const bucket = histogram[getBucketIndex(oldest.impliedTpPct, rangeMax)];
        bucket.weight += 1;
        bucket.count += 1;
      }
    }
  };

  /**
   * Compress old vol samples into vol histogram
   */
  const compressOldVolSamples = () => {
    while (volSamples.length > MAX_RECENT_CYCLES) {
      const oldest = volSamples.shift();
      if (oldest) {
        const idx = getBucketIndex(oldest.impliedTpPct, rangeMax);
        volHistogram[idx].weight += 1;
        volHistogram[idx].count += 1;
      }
    }
  };

  const updateVolBaselines = (volBaseline) => {
    if (!(volBaseline > 0)) return;
    avgVolBaseline = avgVolBaseline === 0 ? volBaseline : avgVolBaseline * 0.95 + volBaseline * 0.05;
    historicalVolBaseline = historicalVolBaseline === 0
      ? volBaseline
      : historicalVolBaseline * 0.99 + volBaseline * 0.01;
  };

  /**
   * Record a completed body TP. Achieved TP is determined by the order's
   * target price, so it is retained for diagnostics only. Weight ATR-implied
   * movement at completed fills alongside the streaming volatility samples.
   * @param {{actualTpPct: number, closesCycle: boolean, completedAt?: number, volBaseline: number, atr5m: number, lastPrice: number}} fill
   * @returns {TpAdjustment|null} Adjustment if triggered, null otherwise
   */
  const recordBodyFill = ({ actualTpPct, closesCycle, completedAt = Date.now(), volBaseline, atr5m, lastPrice }) => {
    syncHistogramRange();
    const impliedTpPct = impliedTpForMarket(atr5m, lastPrice);
    recentCycles.push({ impliedTpPct, actualTpPct, closesCycle, completedAt, volBaseline });

    totalSampleCount += 1;
    updateVolBaselines(volBaseline);

    // Compress if needed
    compressOldCycles();

    // Invalidate cache
    percentileCacheValid = false;

    // Check if evaluation is needed
    return evaluate();
  };

  /**
   * Record an applied adjustment in history (capped at 50) and notify the callback
   * @param {TpAdjustment} adjustment
   * @param {number} now - Timestamp of the adjustment
   */
  const recordAdjustment = (adjustment, now) => {
    adjustmentHistory.push({
      timestamp: now,
      tpMin: adjustment.tpMinPercent,
      tpMax: adjustment.tpMaxPercent,
      holdbackRatio: adjustment.holdbackRatio,
      reason: adjustment.reason,
    });

    if (callbacks.onAdjustment) {
      callbacks.onAdjustment(adjustment);
    }
  };

  /**
   * Evaluate if TP adjustment is needed
   * @returns {TpAdjustment|null}
   */
  const evaluate = () => {
    if (!config.tpAutoManaged) {
      return null;
    }

    const now = Date.now();
    const cyclesSinceEval = totalSampleCount - lastEvaluationCycle;
    const hoursSinceEval = (now - lastEvaluationTime) / (1000 * 60 * 60);

    // Check evaluation triggers
    const evaluationCycles = config.tpEvaluationCycles || 5;
    const evaluationMaxHours = config.tpEvaluationMaxHours || 24;

    const shouldEvaluate = cyclesSinceEval >= evaluationCycles || hoursSinceEval >= evaluationMaxHours;

    if (!shouldEvaluate) {
      return null;
    }

    // Check minimum sample size
    const minSampleSize = config.tpMinSampleSize || 10;
    if (totalSampleCount < minSampleSize) {
      return null;
    }

    // Calculate new values
    const adjustment = calculateAdjustment();
    lastEvaluationTime = now;
    lastEvaluationCycle = totalSampleCount;
    applyTimeDecay();

    if (adjustment) {
      recordAdjustment(adjustment, now);
    }

    return adjustment;
  };

  /**
   * Record a volatility-implied TP sample from streaming market data
   * @param {{atr5m: number, lastPrice: number, realizedVol: number, volBaseline: number}} data
   * @returns {TpAdjustment|null} Adjustment if vol evaluation triggered
   */
  const recordVolatilitySample = ({ atr5m, lastPrice, realizedVol, volBaseline }) => {
    const impliedTpPct = impliedTpForMarket(atr5m, lastPrice);
    if (impliedTpPct === undefined) return null;
    syncHistogramRange();

    volSamples.push({ impliedTpPct, timestamp: Date.now() });
    totalVolSampleCount += 1;

    updateVolBaselines(volBaseline);

    compressOldVolSamples();
    percentileCacheValid = false;

    return evaluateVol();
  };

  /**
   * Evaluate if TP adjustment is needed based on vol samples (time-based trigger)
   * @returns {TpAdjustment|null}
   */
  const evaluateVol = () => {
    if (!config.tpAutoManaged) return null;

    const now = Date.now();
    const evalMinutes = config.tpVolEvaluationMinutes || 30;
    const hoursSinceLastVolEval = (now - lastVolEvaluationTime) / (1000 * 60 * 60);

    if (hoursSinceLastVolEval < evalMinutes / 60) return null;

    // Min samples: combined cycle + vol must meet threshold
    const minSamples = config.tpVolMinSamples || 10;
    if (totalSampleCount + totalVolSampleCount < minSamples) return null;

    const adjustment = calculateAdjustment();
    lastVolEvaluationTime = now;
    applyTimeDecay();

    if (adjustment) {
      // Also update cycle eval time so cycle-path evaluate() doesn't immediately re-fire
      lastEvaluationTime = now;
      lastEvaluationCycle = totalSampleCount;

      recordAdjustment(adjustment, now);
    }

    return adjustment;
  };

  /**
   * Calculate new TP values
   * @returns {TpAdjustment|null}
   */
  const calculateAdjustment = () => {
    const percentiles = calculatePercentiles();

    if (percentiles.p50 === 0) {
      return null;
    }

    // Current values
    const currentTpMin = config.tpMinPercent;
    const currentTpMax = config.tpMaxPercent;

    // Safety bounds from config
    const absoluteMin = config.tpAbsoluteMin || 0.05;
    const absoluteMax = config.tpAbsoluteMax || 5.0;
    const maxChangePercent = config.tpMaxChangePercent || 25;
    if (absoluteMin * 1.5 > absoluteMax) return null;
    const minCeiling = Math.max(absoluteMin, absoluteMax * 0.5);

    // Volatility adjustment factor
    // Higher vol = wider TP, lower vol = tighter TP
    const currentVol = avgVolBaseline || 1;
    const historicalVol = historicalVolBaseline || avgVolBaseline || 1;
    const volFactor = historicalVol > 0 ? Math.sqrt(currentVol / historicalVol) : 1;

    // Calculate proposed values
    // Min TP at p25, Max TP at p75, with vol adjustment and safety margins
    const proposedTpMin = clamp(percentiles.p25 * volFactor * 0.8, absoluteMin, minCeiling);
    const proposedTpMax = clamp(percentiles.p75 * volFactor * 1.2, proposedTpMin * 1.5, absoluteMax);

    // Rate limiting - max change per adjustment
    const maxMinChange = currentTpMin * (maxChangePercent / 100);
    const maxMaxChange = currentTpMax * (maxChangePercent / 100);

    let newTpMin = proposedTpMin;
    let newTpMax = proposedTpMax;
    let reason = 'percentile_based';

    // Apply rate limiting to min
    if (Math.abs(newTpMin - currentTpMin) > maxMinChange) {
      newTpMin = newTpMin > currentTpMin
        ? currentTpMin + maxMinChange
        : currentTpMin - maxMinChange;
      reason = 'rate_limited';
    }

    // Apply rate limiting to max
    if (Math.abs(newTpMax - currentTpMax) > maxMaxChange) {
      newTpMax = newTpMax > currentTpMax
        ? currentTpMax + maxMaxChange
        : currentTpMax - maxMaxChange;
      reason = 'rate_limited';
    }

    // Bounds and spread take priority if the current configuration makes the
    // rate limits incompatible. Round the spread floor upward as needed.
    newTpMin = clamp(Math.round(newTpMin * 10000) / 10000, absoluteMin, minCeiling);
    const roundedSpreadFloor = Math.ceil(Math.round(newTpMin * 10000) * 1.5) / 10000;
    const spreadFloor = Math.min(Math.max(newTpMin * 1.5, roundedSpreadFloor), absoluteMax);
    newTpMax = clamp(Math.round(newTpMax * 10000) / 10000, spreadFloor, absoluteMax);

    // Check if values actually changed (beyond 0.01% threshold)
    const minChanged = Math.abs(newTpMin - currentTpMin) > 0.01;
    const maxChanged = Math.abs(newTpMax - currentTpMax) > 0.01;

    const currentBoundsValid = currentTpMin >= absoluteMin && currentTpMax <= absoluteMax
      && currentTpMax >= currentTpMin * 1.5;
    if (!minChanged && !maxChanged && currentBoundsValid) {
      return null;
    }

    // Preserve the configured base profit allocation (default 0.5).
    // The sizer applies tier scaling and the effective cap at TP placement.
    const currentHoldbackRatio = config.holdbackRatio ?? 0.5;

    return {
      tpMinPercent: newTpMin,
      tpMaxPercent: newTpMax,
      holdbackRatio: currentHoldbackRatio,
      reason: `${reason}: p25=${percentiles.p25.toFixed(2)}% p50=${percentiles.p50.toFixed(2)}% p75=${percentiles.p75.toFixed(2)}%`,
    };
  };

  /**
   * Export state for persistence
   * @returns {OptimizerState}
   */
  const exportState = () => {
    const percentiles = calculatePercentiles();
    return {
      histogram: histogram.map(b => ({ ...b })),
      recentCycles: [...recentCycles],
      stats: {
        totalSampleCount,
        avgVolBaseline,
        historicalVolBaseline,
        cachedPercentiles: { ...percentiles },
      },
      lastEvaluationTime,
      lastEvaluationCycle,
      adjustmentHistory: adjustmentHistory.export(),
      volSamples: [...volSamples],
      volHistogram: volHistogram.map(b => ({ ...b })),
      totalVolSampleCount,
      lastVolEvaluationTime,
      cycleSampleVersion: 2,
    };
  };

  /**
   * Import state from persistence
   * @param {OptimizerState} state - State to restore
   */
  const importState = (state) => {
    if (!state) return;

    rangeMax = configuredRangeMax();
    const usesAtrEvidence = state.cycleSampleVersion === 2;
    // Legacy compressed cycle data holds achieved TP as "optimal". Preserve
    // observations and independent volatility history, but drop those weights.
    histogram = restoreHistogram(usesAtrEvidence ? state.histogram : undefined, rangeMax);
    histogramShapeMismatch = false;
    if (state.histogram && state.histogram.length !== BUCKET_COUNT) {
      // BUCKET_COUNT changed since this state was persisted — the persisted
      // histogram can't be re-bucketed, so it's discarded and learning
      // restarts from empty. This used to happen silently.
      histogramShapeMismatch = true;
      logger.warn(
        `📊 [${exchange}] TP optimizer histogram shape mismatch: expected ${BUCKET_COUNT} buckets, got ${state.histogram.length} — discarding persisted histogram`,
        { expectedBucketCount: BUCKET_COUNT, actualBucketCount: state.histogram.length }
      );
    }

    if (state.recentCycles) {
      recentCycles = state.recentCycles.map(c => usesAtrEvidence ? { ...c } : {
        impliedTpPct: undefined,
        actualTpPct: c.actualTpPct,
        closesCycle: true,
        completedAt: c.completedAt,
        volBaseline: c.volBaseline,
      });
    }

    if (state.stats) {
      totalSampleCount = state.stats.totalSampleCount || 0;
      avgVolBaseline = state.stats.avgVolBaseline || 0;
      historicalVolBaseline = state.stats.historicalVolBaseline || 0;
    }

    lastEvaluationTime = state.lastEvaluationTime || Date.now();
    lastEvaluationCycle = state.lastEvaluationCycle || 0;

    adjustmentHistory.import(state.adjustmentHistory);

    // Restore vol state
    if (state.volSamples) {
      volSamples = state.volSamples.map(s => ({ ...s }));
    }
    volHistogram = restoreHistogram(state.volHistogram, rangeMax);
    totalVolSampleCount = state.totalVolSampleCount || 0;
    lastVolEvaluationTime = state.lastVolEvaluationTime || Date.now();

    percentileCacheValid = false;

    logger.info(`📊 [${exchange}] TP optimizer restored: ${totalSampleCount} cycle samples, ${totalVolSampleCount} vol samples, ${recentCycles.length} recent cycles`, {
      cycleSampleCount: totalSampleCount,
      volatilitySampleCount: totalVolSampleCount,
      recentCycleCount: recentCycles.length,
    });
  };

  /**
   * Get current status for dashboard
   * @returns {Object}
   */
  const getStatus = () => {
    const percentiles = calculatePercentiles();

    return {
      enabled: config.tpAutoManaged === true,
      sampleCount: totalSampleCount,
      recentCycleCount: recentCycles.length,
      volSampleCount: totalVolSampleCount,
      totalCombinedSamples: totalSampleCount + totalVolSampleCount,
      percentiles,
      avgVolBaseline,
      lastEvaluationTime,
      lastVolEvaluationTime,
      lastEvaluationCycle,
      cyclesSinceEval: totalSampleCount - lastEvaluationCycle,
      histogramShapeMismatch,
      adjustmentHistory: adjustmentHistory.tail(),
      currentConfig: {
        tpMinPercent: config.tpMinPercent,
        tpMaxPercent: config.tpMaxPercent,
        holdbackRatio: config.holdbackRatio,
      },
    };
  };

  /**
   * Reset optimizer state
   */
  const reset = () => {
    rangeMax = configuredRangeMax();
    histogram = createEmptyHistogram(rangeMax);
    recentCycles = [];
    adjustmentHistory.clear();
    lastEvaluationTime = Date.now();
    lastEvaluationCycle = 0;
    totalSampleCount = 0;
    avgVolBaseline = 0;
    historicalVolBaseline = 0;
    volSamples = [];
    volHistogram = createEmptyHistogram(rangeMax);
    totalVolSampleCount = 0;
    lastVolEvaluationTime = Date.now();
    cachedPercentiles = { p25: 0, p50: 0, p75: 0 };
    percentileCacheValid = false;
    histogramShapeMismatch = false;
    logger.info(`📊 [${exchange}] TP optimizer reset`, { lifecycle: 'reset' });
  };

  return {
    recordBodyFill,
    recordVolatilitySample,
    evaluate,
    evaluateVol,
    getStatus,
    exportState,
    importState,
    reset,
    // For testing
    _getHistogram: () => histogram,
    _calculateAdjustment: calculateAdjustment,
  };
};

module.exports = {
  createTpOptimizer,
};
