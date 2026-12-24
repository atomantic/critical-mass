// @ts-check
/**
 * Pure scorecard outcome interpretation and historical analysis.
 * Runtime lifecycle belongs in scorecard.js; journal I/O belongs to callers.
 */
const { INDICATORS, INDICATOR_LABELS, INDICATOR_WEIGHTS } = require('./indicator-config')
const { ALL_SIGNAL_TFS: ALL_TFS } = require('./signal-engine')
const { calculatePerpPnl, addRoundBySource, roundBySourceNet } = require('./perp-contract')

const WINDOW_MS = { '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': 3_600_000 }
const DIRECTION_THRESHOLD = 15 // aligned with signal-engine's neutralThreshold for BUY signals
const MIN_BEST_INDICATOR_SAMPLE = 20 // predictions before an indicator may be named "Best"
// Prevents 1-tick noise from inflating short-window accuracy stats.
const EVAL_NOISE_FLOORS_BPS = {
  60000: 5,      // 1m: 5 bps (~$4 on $80k BTC) — noise filter
  300000: 10,    // 5m: 10 bps
  900000: 20,    // 15m: 20 bps
  3600000: 40,   // 1h: 40 bps
}

/**
 * Classify a score into a directional prediction
 * @param {number} score
 * @returns {'up' | 'down' | 'neutral'}
 */
const getDirection = (score) => {
  if (score > DIRECTION_THRESHOLD) return 'up'
  if (score < -DIRECTION_THRESHOLD) return 'down'
  return 'neutral'
}

/**
 * Evaluate if a directional prediction was correct.
 *
 * Two products, two treatments of "didn't move":
 *  - `options` (default): no-move is a miss. A Crypto.com Up option that expires
 *    unchanged is out of the money.
 *  - `perp`: no-move is a scratch (null). A Coinbase perp flip that never reaches
 *    the noise floor is not a win or a loss — just not a trade.
 *
 * Pure/module-level so it can back both live evaluation and restart backfill (issue #212E).
 * @param {'up' | 'down' | 'neutral'} direction
 * @param {number} priceChangeBps
 * @param {number} [windowMs=300000] - Evaluation window in ms (determines noise floor)
 * @param {'options' | 'perp'} [mode='options']
 * @returns {boolean | null} null if skipped (neutral, or perp scratch)
 */
const evaluateDirection = (direction, priceChangeBps, windowMs = 300000, mode = 'options') => {
  if (direction === 'neutral') return null
  const noiseBps = EVAL_NOISE_FLOORS_BPS[windowMs] ?? 10
  if (mode === 'perp' && Math.abs(priceChangeBps) <= noiseBps) return null
  if (direction === 'up') return priceChangeBps > noiseBps
  return priceChangeBps < -noiseBps
}

/**
 * Perp correctness: explicit field on new outcomes, derived from noise floor
 * for JSONL rows persisted before perpCorrect existed.
 * @param {Object} o
 * @returns {boolean | null}
 */
const resolvePerpCorrect = (o) => {
  if (o.perpCorrect !== undefined) return o.perpCorrect
  if (o.compositeCorrect == null) return null
  const floor = EVAL_NOISE_FLOORS_BPS[WINDOW_MS[o.window]] ?? 10
  if (Math.abs(o.priceChangeBps ?? 0) <= floor) return null
  return o.compositeCorrect
}

/**
 * Keep one durable prediction/outcome per semantic journal key. Append-only
 * recovery and legacy backfill reruns can otherwise train and report duplicates.
 * Non-scoring event records (fills, and `weights` rows in older journals) are preserved.
 * @param {Array<Object|null>} records
 * @returns {Array<Object|null>}
 */
const dedupeScorecardRecords = (records) => {
  const seen = new Set()
  const result = []
  for (const record of records) {
    if (!record) continue
    let key = null
    if (record.type === 'prediction' && record.id) key = `prediction:${record.id}`
    if (record.type === 'outcome' && record.predictionId && record.window) {
      key = `outcome:${record.predictionId}:${record.window}`
    }
    if (key && seen.has(key)) continue
    if (key) seen.add(key)
    result.push(record)
  }
  return result
}

/**
 * A window outcome of a sample that was not an UP call: only its price move,
 * which the base rate reads. Older journals flag these `trainingOnly`.
 * @param {{baselineOnly?: boolean, trainingOnly?: boolean}} record
 */
const isBaselineOutcome = (record) => record.baselineOnly === true || record.trainingOnly === true

const isScorecardOutcomeIncluded = (record) => record.type === 'outcome'
  && !isBaselineOutcome(record)
  && record.compositeDirection !== 'down'

const buildIndicatorTimeframeHeatmap = (
  predictions,
  outcomes,
  indicators = INDICATORS,
  timeframes = ALL_TFS,
) => {
  const predictionById = new Map(predictions.map(p => [p.id, p]));
  /** @type {Map<string, string[]>} */
  const timeframesByWindow = new Map();
  for (const tf of timeframes) {
    if (!timeframesByWindow.has(tf)) timeframesByWindow.set(tf, []);
    timeframesByWindow.get(tf).push(tf);
  }
  const heatmap = {};
  for (const ind of indicators) {
    heatmap[ind] = {};
    for (const tf of timeframes) heatmap[ind][tf] = { correct: 0, total: 0, accuracy: null };
  }
  for (const outcome of outcomes) {
    const outcomeTimeframes = outcome.alignedIndicators ? timeframesByWindow.get(outcome.window) : timeframes;
    if (!outcomeTimeframes) continue;
    for (const ind of indicators) {
      for (const tf of outcomeTimeframes) {
        let exact = outcome.indicatorTfResults?.[ind]?.[tf]?.correct;
        if (exact === undefined) {
          const prediction = predictionById.get(outcome.predictionId);
          const score = prediction?.timeframes?.[tf]?.scores?.[ind];
          if (!Number.isFinite(score) || !Number.isFinite(outcome.priceChangeBps)) continue;
          exact = evaluateDirection(getDirection(score), outcome.priceChangeBps, WINDOW_MS[outcome.window], 'perp');
        }
        if (exact == null) continue;
        heatmap[ind][tf].total++;
        if (exact) heatmap[ind][tf].correct++;
      }
    }
  }
  for (const ind of indicators) {
    for (const tf of timeframes) {
      const cell = heatmap[ind][tf];
      cell.accuracy = cell.total > 0 ? Math.round(cell.correct / cell.total * 10000) / 100 : null;
    }
  }
  return heatmap;
};

/**
 * Build hourly accuracy buckets from outcomes
 * @param {Array<Object>} outcomes
 * @param {(outcome: Object) => boolean|null} getCorrect
 * @returns {Array<Object>}
 */
const buildAccuracyOverTime = (outcomes, getCorrect) => {
  const hourlyBuckets = {};
  for (const o of outcomes) {
    const correct = getCorrect(o);
    if (correct == null) continue;
    const hour = (o.predictionTs ?? o.ts)?.slice(0, 13); // YYYY-MM-DDTHH
    if (!hour) continue;
    if (!hourlyBuckets[hour]) hourlyBuckets[hour] = { correct: 0, total: 0 };
    hourlyBuckets[hour].total++;
    if (correct) hourlyBuckets[hour].correct++;
  }
  return Object.entries(hourlyBuckets)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([hour, data]) => ({
      hour,
      accuracy: Math.round(data.correct / data.total * 10000) / 100,
      correct: data.correct,
      total: data.total,
    }));
};

/**
 * Build per-indicator hourly accuracy trends
 * @param {Array<Object>} outcomes
 * @returns {Array<Object>}
 */
const buildIndicatorAccuracyOverTime = (outcomes) => {
  const indHourly = {};
  for (const ind of INDICATORS) indHourly[ind] = {};
  for (const o of outcomes) {
    const hour = (o.predictionTs ?? o.ts)?.slice(0, 13);
    if (!hour) continue;
    for (const ind of INDICATORS) {
      const indResult = o.indicatorResults?.[ind];
      if (!indResult || indResult.predictions === 0) continue;
      if (!indHourly[ind][hour]) indHourly[ind][hour] = { correct: 0, total: 0 };
      indHourly[ind][hour].total += indResult.predictions;
      indHourly[ind][hour].correct += indResult.correct;
    }
  }
  // Collect all unique hours across all indicators
  const allHours = [...new Set(Object.values(indHourly).flatMap(h => Object.keys(h)))].sort();
  return allHours.map(hour => {
    const point = { hour };
    for (const ind of INDICATORS) {
      const data = indHourly[ind][hour];
      point[ind] = data && data.total > 0 ? Math.round(data.correct / data.total * 10000) / 100 : null;
    }
    return point;
  });
};

/**
 * Count exact failing subsets and find their totals from the presence histogram.
 * @template {number | bigint} Mask
 * @param {Array<Object>} outcomes
 * @param {Mask} emptyMask
 * @param {(index: number) => Mask} bitAt
 * @param {(left: Mask, right: Mask) => Mask} union
 * @param {(mask: Mask, subset: Mask) => boolean} contains
 * @returns {Array<Object>}
 */
const aggregateFailurePatterns = (outcomes, emptyMask, bitAt, union, contains) => {
  const indicatorBits = [...INDICATORS].sort().map((indicator, index) => ({
    indicator,
    bit: bitAt(index),
  }));
  /** @type {Map<Mask, number>} */
  const maskCounts = new Map();
  /** @type {Map<Mask, number>} */
  const failByMask = new Map();
  for (const o of outcomes) {
    let presentMask = emptyMask;
    let failMask = emptyMask;
    let failedIndicators = 0;
    for (const { indicator, bit } of indicatorBits) {
      const result = o.indicatorResults?.[indicator];
      if (!(result?.predictions > 0)) continue;
      presentMask = union(presentMask, bit);
      if (o.compositeCorrect === false && result.correct === 0) {
        failMask = union(failMask, bit);
        failedIndicators++;
      }
    }
    maskCounts.set(presentMask, (maskCounts.get(presentMask) ?? 0) + 1);
    if (failedIndicators >= 2) {
      failByMask.set(failMask, (failByMask.get(failMask) ?? 0) + 1);
    }
  }

  const patterns = [];
  // Map iteration preserves first occurrence order when failure rates tie.
  for (const [failMask, failures] of failByMask) {
    let total = 0;
    for (const [presentMask, count] of maskCounts) {
      if (contains(presentMask, failMask)) total += count;
    }
    if (total < 3) continue;
    const indicators = indicatorBits.filter(({ bit }) => contains(failMask, bit))
      .map(({ indicator }) => indicator);
    patterns.push({
      indicators,
      failures,
      total,
      failureRate: Math.round(failures / total * 10000) / 100,
    });
  }
  return patterns.sort((a, b) => b.failureRate - a.failureRate).slice(0, 20);
};

/** @param {Array<Object>} outcomes */
const buildFailurePatterns = (outcomes) => {
  if (INDICATORS.length > 30) {
    return aggregateFailurePatterns(outcomes, 0n,
      index => 1n << BigInt(index),
      (left, right) => left | right,
      (mask, subset) => (mask & subset) === subset);
  }
  return aggregateFailurePatterns(outcomes, 0,
    index => 1 << index,
    (left, right) => left | right,
    (mask, subset) => (mask & subset) === subset);
};

/**
 * Build summary statistics and rankings
 * @param {Array<Object>} outcomes
 * @returns {Object}
 */
const buildSummaryStats = (outcomes) => {
  // Overall accuracy
  const totalOutcomes = outcomes.filter(o => o.compositeCorrect != null).length;
  const totalCorrect = outcomes.filter(o => o.compositeCorrect === true).length;
  const overallAccuracy = totalOutcomes > 0 ? Math.round(totalCorrect / totalOutcomes * 10000) / 100 : null;

  // Perp directional accuracy
  const perpOutcomes = outcomes.map(resolvePerpCorrect).filter(correct => correct != null);
  const perpCorrect = perpOutcomes.filter(correct => correct === true).length;
  const perpDirectionalAccuracy = perpOutcomes.length > 0
    ? Math.round(perpCorrect / perpOutcomes.length * 10000) / 100
    : null;

  // Best/worst indicator
  const indStats = {};
  for (const ind of INDICATORS) {
    let total = 0, correct = 0;
    for (const o of outcomes) {
      const r = o.indicatorResults?.[ind];
      if (!r || r.predictions === 0) continue;
      total += r.predictions;
      correct += r.correct;
    }
    indStats[ind] = { accuracy: total > 0 ? Math.round(correct / total * 10000) / 100 : null, total };
  }
  const sortedInds = Object.entries(indStats).filter(([, v]) => v.accuracy != null).sort(([, a], [, b]) => b.accuracy - a.accuracy);
  // A single lucky sample must not crown an indicator "Best".
  const bestEligible = sortedInds.find(([, v]) => v.total >= MIN_BEST_INDICATOR_SAMPLE);
  const bestIndicator = bestEligible?.[0] ?? null;
  const bestIndicatorSamples = bestEligible?.[1].total ?? null;
  const worstIndicator = sortedInds[sortedInds.length - 1]?.[0] ?? null;

  // Best/worst timeframe
  const tfStats = {};
  for (const tf of ALL_TFS) {
    let total = 0, correct = 0;
    for (const o of outcomes) {
      const r = o.tfResults?.[tf];
      if (r?.correct == null) continue;
      total++;
      if (r.correct) correct++;
    }
    tfStats[tf] = { accuracy: total > 0 ? Math.round(correct / total * 10000) / 100 : null, total };
  }
  const sortedTfs = Object.entries(tfStats).filter(([, v]) => v.accuracy != null).sort(([, a], [, b]) => b.accuracy - a.accuracy);
  const bestTimeframe = sortedTfs[0]?.[0] ?? null;

  return {
    accuracy: overallAccuracy,
    perpDirectionalAccuracy,
    perpDirectionalOutcomes: perpOutcomes.length,
    bestIndicator,
    bestIndicatorSamples,
    worstIndicator,
    bestTimeframe,
  };
};

/**
 * Build window performance and contract/perp statistics
 * @param {Array<Object>} outcomes
 * @param {Map<string, Object>} predictionById
 * @param {Array<Object>} perpFills
 * @returns {Object}
 */
const buildWindowAndContractStats = (outcomes, predictionById, perpFills) => {
  // Best window
  const windowStats = {};
  for (const o of outcomes) {
    if (o.compositeCorrect == null || !o.window) continue;
    if (!windowStats[o.window]) windowStats[o.window] = { correct: 0, total: 0 };
    windowStats[o.window].total++;
    if (o.compositeCorrect) windowStats[o.window].correct++;
  }
  const sortedWindows = Object.entries(windowStats)
    .map(([w, d]) => ({ window: w, accuracy: Math.round(d.correct / d.total * 10000) / 100 }))
    .sort((a, b) => b.accuracy - a.accuracy);
  const bestWindow = sortedWindows[0]?.window ?? null;

  // Contract-aware analysis: aggregate contract outcomes by range
  const contractOutcomes = outcomes.filter(o => o.window === 'contract' &&
    (o.contractOutcome === 'win' || o.contractOutcome === 'loss'));
  const contractByRange = {};
  for (const o of contractOutcomes) {
    // Find matching prediction for range info
    const pred = predictionById.get(o.predictionId);
    const range = o.contractRange ?? pred?.contract?.range ?? 'unknown';
    if (!contractByRange[range]) contractByRange[range] = { wins: 0, losses: 0, total: 0 };
    contractByRange[range].total++;
    if (o.contractOutcome === 'win') contractByRange[range].wins++;
    else if (o.contractOutcome === 'loss') contractByRange[range].losses++;
  }
  for (const key of Object.keys(contractByRange)) {
    const d = contractByRange[key];
    d.accuracy = d.total > 0 ? Math.round(d.wins / d.total * 10000) / 100 : null;
  }
  const contractAnalysis = contractOutcomes.length > 0 ? {
    total: contractOutcomes.length,
    byRange: contractByRange,
  } : null;

  // Perp analysis
  const closedRounds = perpFills
    .filter(f => f.action === 'CLOSE' && f.trade)
    .map(f => ({
      ...f,
      normalizedPnl: Number.isFinite(f.trade.feesUsd) ? f.trade.pnl
        : calculatePerpPnl(f.trade.avgEntry, f.trade.exitPrice, f.trade.contracts),
    }));
  const perpWins = closedRounds.filter(f => f.normalizedPnl > 0);
  const perpLosses = closedRounds.filter(f => f.normalizedPnl <= 0);
  const perpRealized = closedRounds.reduce((s, f) => s + f.normalizedPnl, 0);
  const bySource = {};
  for (const f of closedRounds) addRoundBySource(bySource, f.trade.openedBy, f.normalizedPnl);
  const perpAnalysis = perpFills.length > 0 ? {
    bySource: roundBySourceNet(bySource),
    opens: perpFills.filter(f => f.action === 'OPEN').length,
    closes: closedRounds.length,
    wins: perpWins.length,
    losses: perpLosses.length,
    winRate: closedRounds.length > 0
      ? Math.round(perpWins.length / closedRounds.length * 10000) / 100
      : null,
    realizedPnl: Math.round(perpRealized * 100) / 100,
    hasLegacyRealizedPnl: closedRounds.some(f => !Number.isFinite(f.trade.feesUsd)),
  } : null;

  return {
    bestWindow,
    contractAnalysis,
    perpAnalysis,
  };
};

/**
 * Aggregate historical journal records without mutating retained data.
 * Date selection belongs to the transport; semantic deduplication belongs here.
 * @param {Array<Object|null>} journalRecords
 * @returns {Object}
 */
const buildScorecardAnalysis = (journalRecords) => {
  const records = dedupeScorecardRecords(journalRecords);
  const predictions = records.filter(r => r.type === 'prediction');
  const predictionById = new Map(predictions.map(p => [p.id, p]));
  const outcomes = records.filter(isScorecardOutcomeIncluded);
  const perpFills = records.filter(r => r.type === 'perp_fill');

  const accuracyOverTime = buildAccuracyOverTime(outcomes, o => o.compositeCorrect);
  const perpAccuracyOverTime = buildAccuracyOverTime(outcomes, resolvePerpCorrect);
  const heatmap = buildIndicatorTimeframeHeatmap(predictions, outcomes, INDICATORS, ALL_TFS);
  const indicatorAccuracyOverTime = buildIndicatorAccuracyOverTime(outcomes);
  const failurePatterns = buildFailurePatterns(outcomes);
  const summaryStats = buildSummaryStats(outcomes);
  const windowAndContractStats = buildWindowAndContractStats(outcomes, predictionById, perpFills);

  return {
    success: true,
    catalog: {
      indicators: INDICATORS.map(key => ({ key, label: INDICATOR_LABELS[key] ?? key })),
      baseWeights: INDICATOR_WEIGHTS,
      timeframes: [...ALL_TFS],
    },
    accuracyOverTime,
    perpAccuracyOverTime,
    heatmap,
    indicatorAccuracyOverTime,
    failurePatterns,
    contractAnalysis: windowAndContractStats.contractAnalysis,
    perpAnalysis: windowAndContractStats.perpAnalysis,
    summary: {
      accuracy: summaryStats.accuracy,
      perpDirectionalAccuracy: summaryStats.perpDirectionalAccuracy,
      perpDirectionalOutcomes: summaryStats.perpDirectionalOutcomes,
      predictions: predictions.filter(p => p.compositeDirection === 'up').length,
      outcomes: outcomes.filter(o => o.compositeCorrect != null).length,
      bestIndicator: summaryStats.bestIndicator,
      bestIndicatorSamples: summaryStats.bestIndicatorSamples,
      worstIndicator: summaryStats.worstIndicator,
      bestTimeframe: summaryStats.bestTimeframe,
      bestWindow: windowAndContractStats.bestWindow,
      perpRealizedPnl: windowAndContractStats.perpAnalysis?.realizedPnl ?? null,
      perpWinRate: windowAndContractStats.perpAnalysis?.winRate ?? null,
      perpRounds: windowAndContractStats.perpAnalysis?.closes ?? 0,
    },
  };
}

/** @type {Map<string, string[]>} */
const TIMEFRAMES_BY_WINDOW = new Map(ALL_TFS.map(tf => [tf, [tf]]));

const USE_BIGINT_FAILURE_MASKS = INDICATORS.length > 30;
/** @type {Array<{indicator: string, bit: number | bigint}>} */
const FAILURE_INDICATOR_BITS = [...INDICATORS].sort().map((indicator, index) => ({
  indicator,
  bit: USE_BIGINT_FAILURE_MASKS ? (1n << BigInt(index)) : (1 << index),
}));
const EMPTY_FAILURE_MASK = USE_BIGINT_FAILURE_MASKS ? 0n : 0;

/**
 * @param {number | bigint} left
 * @param {number | bigint} right
 * @returns {number | bigint}
 */
const unionFailureMask = (left, right) => (
  USE_BIGINT_FAILURE_MASKS
    ? (/** @type {bigint} */ (left) | /** @type {bigint} */ (right))
    : (/** @type {number} */ (left) | /** @type {number} */ (right))
);

/**
 * @param {number | bigint} mask
 * @param {number | bigint} subset
 * @returns {boolean}
 */
const containsFailureMask = (mask, subset) => (
  USE_BIGINT_FAILURE_MASKS
    ? ((/** @type {bigint} */ (mask) & /** @type {bigint} */ (subset)) === /** @type {bigint} */ (subset))
    : ((/** @type {number} */ (mask) & /** @type {number} */ (subset)) === /** @type {number} */ (subset))
);

/**
 * @typedef {{ correct: number, total: number }} CountBucket
 * @typedef {{ wins: number, losses: number, total: number }} ContractRangeTally
 * @typedef {{ contractRange?: any, timeframes?: Record<string, any> }} PredictionMeta
 * @typedef {{ predictionId: any, contractOutcome: 'win' | 'loss' }} UnresolvedContract
 * @typedef {{ predictionId: any, window: string, priceChangeBps: number, pairs: Array<[string, string]> }} UnresolvedHeatmapOutcome
 * @typedef {{
 *   fills: number,
 *   opens: number,
 *   closes: number,
 *   wins: number,
 *   losses: number,
 *   realizedPnlRaw: number,
 *   hasLegacyRealizedPnl: boolean,
 *   bySource: Record<string, { rounds: number, wins: number, net: number }>,
 * }} PerpAggregate
 * @typedef {{
 *   seenKeys: Set<string>,
 *   predictions: Map<string, PredictionMeta>,
 *   upPredictions: number,
 *   compositeTotal: number,
 *   compositeCorrect: number,
 *   perpTotal: number,
 *   perpCorrect: number,
 *   hourly: Map<string, CountBucket>,
 *   perpHourly: Map<string, CountBucket>,
 *   indHourly: Record<string, Map<string, CountBucket>>,
 *   indTotals: Record<string, CountBucket>,
 *   tfTotals: Record<string, CountBucket>,
 *   windowStats: Record<string, CountBucket>,
 *   heatmap: Record<string, Record<string, CountBucket>>,
 *   maskCounts: Map<number | bigint, number>,
 *   failByMask: Map<number | bigint, number>,
 *   contractTotal: number,
 *   contractByRange: Record<string, ContractRangeTally>,
 *   perp: PerpAggregate,
 *   unresolvedContracts: UnresolvedContract[],
 *   unresolvedHeatmap: UnresolvedHeatmapOutcome[],
 * }} DayAggregate
 */

/**
 * Allocate an empty composable day aggregate.
 * @returns {DayAggregate}
 */
const createDayAggregate = () => {
  /** @type {Record<string, Map<string, CountBucket>>} */
  const indHourly = {};
  /** @type {Record<string, CountBucket>} */
  const indTotals = {};
  /** @type {Record<string, Record<string, CountBucket>>} */
  const heatmap = {};
  for (const ind of INDICATORS) {
    indHourly[ind] = new Map();
    indTotals[ind] = { correct: 0, total: 0 };
    heatmap[ind] = {};
    for (const tf of ALL_TFS) heatmap[ind][tf] = { correct: 0, total: 0 };
  }
  /** @type {Record<string, CountBucket>} */
  const tfTotals = {};
  for (const tf of ALL_TFS) tfTotals[tf] = { correct: 0, total: 0 };

  return {
    seenKeys: new Set(),
    predictions: new Map(),
    upPredictions: 0,
    compositeTotal: 0,
    compositeCorrect: 0,
    perpTotal: 0,
    perpCorrect: 0,
    hourly: new Map(),
    perpHourly: new Map(),
    indHourly,
    indTotals,
    tfTotals,
    windowStats: {},
    heatmap,
    maskCounts: new Map(),
    failByMask: new Map(),
    contractTotal: 0,
    contractByRange: {},
    perp: {
      fills: 0,
      opens: 0,
      closes: 0,
      wins: 0,
      losses: 0,
      realizedPnlRaw: 0,
      hasLegacyRealizedPnl: false,
      bySource: {},
    },
    unresolvedContracts: [],
    unresolvedHeatmap: [],
  };
};

/**
 * @param {Map<string, CountBucket>} buckets
 * @param {string} hour
 * @param {boolean} correct
 */
const addHourOutcome = (buckets, hour, correct) => {
  let bucket = buckets.get(hour);
  if (!bucket) {
    bucket = { correct: 0, total: 0 };
    buckets.set(hour, bucket);
  }
  bucket.total++;
  if (correct) bucket.correct++;
};

/**
 * @param {Record<string, ContractRangeTally>} contractByRange
 * @param {string} rangeKey
 * @param {'win' | 'loss'} outcomeValue
 */
const addContractRangeTally = (contractByRange, rangeKey, outcomeValue) => {
  let tally = contractByRange[rangeKey];
  if (!tally) {
    tally = { wins: 0, losses: 0, total: 0 };
    contractByRange[rangeKey] = tally;
  }
  tally.total++;
  if (outcomeValue === 'win') tally.wins++;
  else if (outcomeValue === 'loss') tally.losses++;
};

/**
 * Fold single-source records into a DayAggregate in place, enforcing first-wins
 * semantic deduplication against both `skipKeys` (earlier days) and `aggregate.seenKeys`.
 * @param {DayAggregate} aggregate
 * @param {Array<Object|null>} records
 * @param {Set<string>|null} [skipKeys=null]
 * @returns {DayAggregate}
 */
const foldRecordsIntoDayAggregate = (aggregate, records, skipKeys = null) => {
  const { seenKeys, predictions } = aggregate;
  for (const record of records) {
    if (!record) continue;
    let key = null;
    if (record.type === 'prediction' && record.id) key = `prediction:${record.id}`;
    if (record.type === 'outcome' && record.predictionId && record.window) {
      key = `outcome:${record.predictionId}:${record.window}`;
    }
    if (key) {
      if ((skipKeys && skipKeys.has(key)) || seenKeys.has(key)) continue;
      seenKeys.add(key);
    }

    if (record.type === 'prediction') {
      if (record.compositeDirection === 'up') aggregate.upPredictions++;
      const contractRange = record.contract?.range;
      const timeframes = record.timeframes;
      if (record.id && (contractRange !== undefined || timeframes !== undefined)) {
        predictions.set(
          record.id,
          timeframes !== undefined ? { contractRange, timeframes } : { contractRange },
        );
      }
      continue;
    }

    if (record.type === 'perp_fill') {
      const { perp } = aggregate;
      perp.fills++;
      if (record.action === 'OPEN') {
        perp.opens++;
      } else if (record.action === 'CLOSE' && record.trade) {
        const hasFees = Number.isFinite(record.trade.feesUsd);
        const normalizedPnl = hasFees
          ? record.trade.pnl
          : calculatePerpPnl(record.trade.avgEntry, record.trade.exitPrice, record.trade.contracts);
        perp.closes++;
        if (normalizedPnl > 0) perp.wins++;
        else if (normalizedPnl <= 0) perp.losses++;
        perp.realizedPnlRaw += normalizedPnl;
        if (!hasFees) perp.hasLegacyRealizedPnl = true;
        addRoundBySource(perp.bySource, record.trade.openedBy, normalizedPnl);
      }
      continue;
    }

    if (!isScorecardOutcomeIncluded(record)) continue;

    const hour = (record.predictionTs ?? record.ts)?.slice(0, 13);

    // Composite accuracy & window stats
    if (record.compositeCorrect != null) {
      aggregate.compositeTotal++;
      if (record.compositeCorrect === true) aggregate.compositeCorrect++;
      if (hour) addHourOutcome(aggregate.hourly, hour, Boolean(record.compositeCorrect));
      if (record.window) {
        let winBucket = aggregate.windowStats[record.window];
        if (!winBucket) {
          winBucket = { correct: 0, total: 0 };
          aggregate.windowStats[record.window] = winBucket;
        }
        winBucket.total++;
        if (record.compositeCorrect) winBucket.correct++;
      }
    }

    // Perp directional accuracy
    const perpCorrect = resolvePerpCorrect(record);
    if (perpCorrect != null) {
      aggregate.perpTotal++;
      if (perpCorrect === true) aggregate.perpCorrect++;
      if (hour) addHourOutcome(aggregate.perpHourly, hour, perpCorrect);
    }

    // Indicator totals & hourly trends
    const indResults = record.indicatorResults;
    if (indResults) {
      for (const ind of INDICATORS) {
        const r = indResults[ind];
        if (!r || r.predictions === 0) continue;
        aggregate.indTotals[ind].total += r.predictions;
        aggregate.indTotals[ind].correct += r.correct;
        if (hour) {
          const hourMap = aggregate.indHourly[ind];
          let bucket = hourMap.get(hour);
          if (!bucket) {
            bucket = { correct: 0, total: 0 };
            hourMap.set(hour, bucket);
          }
          bucket.total += r.predictions;
          bucket.correct += r.correct;
        }
      }
    }

    // Timeframe totals
    const tfResults = record.tfResults;
    if (tfResults) {
      for (const tf of ALL_TFS) {
        const r = tfResults[tf];
        if (r?.correct == null) continue;
        aggregate.tfTotals[tf].total++;
        if (r.correct) aggregate.tfTotals[tf].correct++;
      }
    }

    // Failure patterns bitmask histogram
    let presentMask = EMPTY_FAILURE_MASK;
    let failMask = EMPTY_FAILURE_MASK;
    let failedIndicators = 0;
    for (const { indicator, bit } of FAILURE_INDICATOR_BITS) {
      const result = indResults?.[indicator];
      if (!(result?.predictions > 0)) continue;
      presentMask = unionFailureMask(presentMask, bit);
      if (record.compositeCorrect === false && result.correct === 0) {
        failMask = unionFailureMask(failMask, bit);
        failedIndicators++;
      }
    }
    aggregate.maskCounts.set(presentMask, (aggregate.maskCounts.get(presentMask) ?? 0) + 1);
    if (failedIndicators >= 2) {
      aggregate.failByMask.set(failMask, (aggregate.failByMask.get(failMask) ?? 0) + 1);
    }

    // Indicator x Timeframe heatmap
    const outcomeTimeframes = record.alignedIndicators ? TIMEFRAMES_BY_WINDOW.get(record.window) : ALL_TFS;
    if (outcomeTimeframes) {
      const hasFiniteBps = Number.isFinite(record.priceChangeBps);
      const localPred = predictions.get(record.predictionId);
      /** @type {Array<[string, string]> | null} */
      let missingPairs = null;
      for (const ind of INDICATORS) {
        const indTf = record.indicatorTfResults?.[ind];
        const heatRow = aggregate.heatmap[ind];
        for (const tf of outcomeTimeframes) {
          let exact = indTf?.[tf]?.correct;
          if (exact === undefined) {
            if (!hasFiniteBps) continue;
            if (localPred !== undefined) {
              const score = localPred.timeframes?.[tf]?.scores?.[ind];
              if (!Number.isFinite(score)) continue;
              exact = evaluateDirection(getDirection(score), record.priceChangeBps, WINDOW_MS[record.window], 'perp');
            } else {
              if (!missingPairs) missingPairs = [];
              missingPairs.push([ind, tf]);
              continue;
            }
          }
          if (exact == null) continue;
          heatRow[tf].total++;
          if (exact) heatRow[tf].correct++;
        }
      }
      if (missingPairs) {
        aggregate.unresolvedHeatmap.push({
          predictionId: record.predictionId,
          window: record.window,
          priceChangeBps: record.priceChangeBps,
          pairs: missingPairs,
        });
      }
    }

    // Contract outcomes
    if (record.window === 'contract' && (record.contractOutcome === 'win' || record.contractOutcome === 'loss')) {
      aggregate.contractTotal++;
      if (record.contractRange != null) {
        addContractRangeTally(aggregate.contractByRange, String(record.contractRange), record.contractOutcome);
      } else {
        const localPred = predictions.get(record.predictionId);
        if (localPred !== undefined) {
          addContractRangeTally(aggregate.contractByRange, String(localPred.contractRange ?? 'unknown'), record.contractOutcome);
        } else {
          aggregate.unresolvedContracts.push({
            predictionId: record.predictionId,
            contractOutcome: record.contractOutcome,
          });
        }
      }
    }
  }
  return aggregate;
};

/**
 * Build a composable DayAggregate for one day's single-source records.
 * @param {Array<Object|null>} records
 * @param {Set<string>|null} [skipKeys=null]
 * @returns {DayAggregate}
 */
const buildDayAggregate = (records, skipKeys = null) => foldRecordsIntoDayAggregate(createDayAggregate(), records, skipKeys);

/**
 * Check if `candidate` shares any semantic dedupe key with `earlier`.
 * @param {Set<string>} candidate
 * @param {Set<string>} earlier
 * @returns {boolean}
 */
const hasKeyCollision = (candidate, earlier) => {
  if (candidate.size === 0 || earlier.size === 0) return false;
  if (candidate.size <= earlier.size) {
    for (const key of candidate) {
      if (earlier.has(key)) return true;
    }
  } else {
    for (const key of earlier) {
      if (candidate.has(key)) return true;
    }
  }
  return false;
};

/**
 * Merge one DayAggregate's additive counters and maps into `dst` without mutating `src`.
 * @param {DayAggregate} dst
 * @param {DayAggregate} src
 * @param {{ collectSeenKeys: boolean, collectPredictions: boolean }} options
 */
const mergeOneDayInto = (dst, src, { collectSeenKeys, collectPredictions }) => {
  if (collectSeenKeys) {
    for (const key of src.seenKeys) dst.seenKeys.add(key);
  }
  if (collectPredictions) {
    for (const [id, meta] of src.predictions) {
      if (!dst.predictions.has(id)) dst.predictions.set(id, meta);
    }
  }

  dst.upPredictions += src.upPredictions;
  dst.compositeTotal += src.compositeTotal;
  dst.compositeCorrect += src.compositeCorrect;
  dst.perpTotal += src.perpTotal;
  dst.perpCorrect += src.perpCorrect;

  for (const [hour, bucket] of src.hourly) {
    let target = dst.hourly.get(hour);
    if (!target) {
      target = { correct: 0, total: 0 };
      dst.hourly.set(hour, target);
    }
    target.correct += bucket.correct;
    target.total += bucket.total;
  }

  for (const [hour, bucket] of src.perpHourly) {
    let target = dst.perpHourly.get(hour);
    if (!target) {
      target = { correct: 0, total: 0 };
      dst.perpHourly.set(hour, target);
    }
    target.correct += bucket.correct;
    target.total += bucket.total;
  }

  for (const ind of INDICATORS) {
    dst.indTotals[ind].correct += src.indTotals[ind].correct;
    dst.indTotals[ind].total += src.indTotals[ind].total;
    const dstHourMap = dst.indHourly[ind];
    for (const [hour, bucket] of src.indHourly[ind]) {
      let target = dstHourMap.get(hour);
      if (!target) {
        target = { correct: 0, total: 0 };
        dstHourMap.set(hour, target);
      }
      target.correct += bucket.correct;
      target.total += bucket.total;
    }
    const dstHeat = dst.heatmap[ind];
    const srcHeat = src.heatmap[ind];
    for (const tf of ALL_TFS) {
      dstHeat[tf].correct += srcHeat[tf].correct;
      dstHeat[tf].total += srcHeat[tf].total;
    }
  }

  for (const tf of ALL_TFS) {
    dst.tfTotals[tf].correct += src.tfTotals[tf].correct;
    dst.tfTotals[tf].total += src.tfTotals[tf].total;
  }

  for (const [win, bucket] of Object.entries(src.windowStats)) {
    let target = dst.windowStats[win];
    if (!target) {
      target = { correct: 0, total: 0 };
      dst.windowStats[win] = target;
    }
    target.correct += bucket.correct;
    target.total += bucket.total;
  }

  for (const [mask, count] of src.maskCounts) {
    dst.maskCounts.set(mask, (dst.maskCounts.get(mask) ?? 0) + count);
  }
  for (const [mask, count] of src.failByMask) {
    dst.failByMask.set(mask, (dst.failByMask.get(mask) ?? 0) + count);
  }

  dst.contractTotal += src.contractTotal;
  for (const [rangeKey, tally] of Object.entries(src.contractByRange)) {
    let target = dst.contractByRange[rangeKey];
    if (!target) {
      target = { wins: 0, losses: 0, total: 0 };
      dst.contractByRange[rangeKey] = target;
    }
    target.wins += tally.wins;
    target.losses += tally.losses;
    target.total += tally.total;
  }

  dst.perp.fills += src.perp.fills;
  dst.perp.opens += src.perp.opens;
  dst.perp.closes += src.perp.closes;
  dst.perp.wins += src.perp.wins;
  dst.perp.losses += src.perp.losses;
  dst.perp.realizedPnlRaw += src.perp.realizedPnlRaw;
  if (src.perp.hasLegacyRealizedPnl) dst.perp.hasLegacyRealizedPnl = true;
  for (const [source, tally] of Object.entries(src.perp.bySource)) {
    const target = dst.perp.bySource[source] ??= { rounds: 0, wins: 0, net: 0 };
    target.rounds += tally.rounds;
    target.wins += tally.wins;
    target.net = Math.round((target.net + tally.net) * 1e8) / 1e8;
  }

  for (const item of src.unresolvedContracts) dst.unresolvedContracts.push(item);
  for (const item of src.unresolvedHeatmap) dst.unresolvedHeatmap.push(item);
};

/**
 * Merge chronologically ordered day aggregates into a new DayAggregate without mutating inputs.
 * When a later day shares any semantic dedupe key with earlier days, only that colliding day
 * is re-aggregated via its `getRecords()` callback while skipping already-seen keys.
 *
 * @typedef {{ aggregate: DayAggregate, getRecords?: () => Array<Object|null> }} MergeDayInput
 * @param {Array<DayAggregate | MergeDayInput>} dayInputs
 * @param {{ collectSeenKeys?: boolean, collectPredictions?: boolean }} [options]
 * @returns {{ aggregate: DayAggregate, predictionMaps: Array<Map<string, PredictionMeta>> }}
 */
const mergeDayAggregates = (dayInputs, { collectSeenKeys = true, collectPredictions = true } = {}) => {
  const merged = createDayAggregate();
  /** @type {Array<Map<string, PredictionMeta>>} */
  const predictionMaps = [];
  /** @type {Array<Set<string>>} */
  const seenSets = [];

  for (let i = 0; i < dayInputs.length; i++) {
    const raw = dayInputs[i];
    const isWrapper = raw && 'aggregate' in raw;
    let dayAgg = isWrapper ? raw.aggregate : /** @type {DayAggregate} */ (raw);
    const getRecords = isWrapper ? raw.getRecords : undefined;

    if (i > 0) {
      let collided = false;
      if (collectSeenKeys) {
        collided = hasKeyCollision(dayAgg.seenKeys, merged.seenKeys);
      } else {
        for (const earlierSeen of seenSets) {
          if (hasKeyCollision(dayAgg.seenKeys, earlierSeen)) {
            collided = true;
            break;
          }
        }
      }
      if (collided && getRecords) {
        let earlierKeys;
        if (collectSeenKeys) {
          earlierKeys = merged.seenKeys;
        } else if (seenSets.length === 1) {
          earlierKeys = seenSets[0];
        } else {
          earlierKeys = new Set();
          for (const s of seenSets) {
            for (const k of s) earlierKeys.add(k);
          }
        }
        dayAgg = buildDayAggregate(getRecords(), earlierKeys);
      }
    }

    mergeOneDayInto(merged, dayAgg, {
      collectSeenKeys,
      collectPredictions,
    });
    if (!collectSeenKeys) seenSets.push(dayAgg.seenKeys);
    if (!collectPredictions && dayAgg.predictions.size > 0) {
      predictionMaps.push(dayAgg.predictions);
    }
  }

  return {
    aggregate: merged,
    predictionMaps: collectPredictions ? [merged.predictions] : predictionMaps,
  };
};

/**
 * Look up a prediction's metadata across ordered prediction maps (first-wins).
 * @param {Array<Map<string, PredictionMeta>>} predictionMaps
 * @param {any} predictionId
 * @returns {PredictionMeta | undefined}
 */
const lookupPredictionMeta = (predictionMaps, predictionId) => {
  for (const map of predictionMaps) {
    const found = map.get(predictionId);
    if (found !== undefined) return found;
  }
  return undefined;
};

/**
 * Convert a DayAggregate (single day or merged multi-day) into the exact JSON payload
 * produced by `buildScorecardAnalysis`, without mutating the input aggregate.
 * @param {DayAggregate} aggregate
 * @param {Array<Map<string, PredictionMeta>>} [predictionMaps]
 * @returns {Object}
 */
const finalizeScorecardAnalysis = (aggregate, predictionMaps = [aggregate.predictions]) => {
  const accuracyOverTime = [...aggregate.hourly.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([hour, data]) => ({
      hour,
      accuracy: Math.round(data.correct / data.total * 10000) / 100,
      correct: data.correct,
      total: data.total,
    }));

  const perpAccuracyOverTime = [...aggregate.perpHourly.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([hour, data]) => ({
      hour,
      accuracy: Math.round(data.correct / data.total * 10000) / 100,
      correct: data.correct,
      total: data.total,
    }));

  // Copy heatmap cells so unresolved legacy outcomes never mutate cached aggregates.
  const heatmap = {};
  for (const ind of INDICATORS) {
    heatmap[ind] = {};
    for (const tf of ALL_TFS) {
      const cell = aggregate.heatmap[ind][tf];
      heatmap[ind][tf] = { correct: cell.correct, total: cell.total, accuracy: null };
    }
  }
  for (const item of aggregate.unresolvedHeatmap) {
    const pred = lookupPredictionMeta(predictionMaps, item.predictionId);
    if (!pred?.timeframes) continue;
    const windowMs = WINDOW_MS[item.window];
    for (const [ind, tf] of item.pairs) {
      const score = pred.timeframes?.[tf]?.scores?.[ind];
      if (!Number.isFinite(score)) continue;
      const exact = evaluateDirection(getDirection(score), item.priceChangeBps, windowMs, 'perp');
      if (exact == null) continue;
      heatmap[ind][tf].total++;
      if (exact) heatmap[ind][tf].correct++;
    }
  }
  for (const ind of INDICATORS) {
    for (const tf of ALL_TFS) {
      const cell = heatmap[ind][tf];
      cell.accuracy = cell.total > 0 ? Math.round(cell.correct / cell.total * 10000) / 100 : null;
    }
  }

  // Indicator accuracy over time
  /** @type {Set<string>} */
  const hourSet = new Set();
  for (const ind of INDICATORS) {
    for (const hour of aggregate.indHourly[ind].keys()) hourSet.add(hour);
  }
  const allHours = [...hourSet].sort();
  const indicatorAccuracyOverTime = allHours.map((hour) => {
    /** @type {Record<string, any>} */
    const point = { hour };
    for (const ind of INDICATORS) {
      const data = aggregate.indHourly[ind].get(hour);
      point[ind] = data && data.total > 0 ? Math.round(data.correct / data.total * 10000) / 100 : null;
    }
    return point;
  });

  // Failure patterns (preserve first occurrence order of failByMask on ties)
  const patterns = [];
  for (const [failMask, failures] of aggregate.failByMask) {
    let total = 0;
    for (const [presentMask, count] of aggregate.maskCounts) {
      if (containsFailureMask(presentMask, failMask)) total += count;
    }
    if (total < 3) continue;
    const indicators = FAILURE_INDICATOR_BITS
      .filter(({ bit }) => containsFailureMask(failMask, bit))
      .map(({ indicator }) => indicator);
    patterns.push({
      indicators,
      failures,
      total,
      failureRate: Math.round(failures / total * 10000) / 100,
    });
  }
  const failurePatterns = patterns.sort((a, b) => b.failureRate - a.failureRate).slice(0, 20);

  // Summary stats & rankings
  const overallAccuracy = aggregate.compositeTotal > 0
    ? Math.round(aggregate.compositeCorrect / aggregate.compositeTotal * 10000) / 100
    : null;
  const perpDirectionalAccuracy = aggregate.perpTotal > 0
    ? Math.round(aggregate.perpCorrect / aggregate.perpTotal * 10000) / 100
    : null;

  const indStats = {};
  for (const ind of INDICATORS) {
    const { correct, total } = aggregate.indTotals[ind];
    indStats[ind] = { accuracy: total > 0 ? Math.round(correct / total * 10000) / 100 : null, total };
  }
  const sortedInds = Object.entries(indStats)
    .filter(([, v]) => v.accuracy != null)
    .sort(([, a], [, b]) => b.accuracy - a.accuracy);
  const bestEligible = sortedInds.find(([, v]) => v.total >= MIN_BEST_INDICATOR_SAMPLE);
  const bestIndicator = bestEligible?.[0] ?? null;
  const bestIndicatorSamples = bestEligible?.[1].total ?? null;
  const worstIndicator = sortedInds[sortedInds.length - 1]?.[0] ?? null;

  const tfStats = {};
  for (const tf of ALL_TFS) {
    const { correct, total } = aggregate.tfTotals[tf];
    tfStats[tf] = { accuracy: total > 0 ? Math.round(correct / total * 10000) / 100 : null, total };
  }
  const sortedTfs = Object.entries(tfStats)
    .filter(([, v]) => v.accuracy != null)
    .sort(([, a], [, b]) => b.accuracy - a.accuracy);
  const bestTimeframe = sortedTfs[0]?.[0] ?? null;

  const sortedWindows = Object.entries(aggregate.windowStats)
    .map(([w, d]) => ({ window: w, accuracy: Math.round(d.correct / d.total * 10000) / 100 }))
    .sort((a, b) => b.accuracy - a.accuracy);
  const bestWindow = sortedWindows[0]?.window ?? null;

  // Contract analysis
  let contractAnalysis = null;
  if (aggregate.contractTotal > 0) {
    /** @type {Record<string, { wins: number, losses: number, total: number, accuracy?: number | null }>} */
    const contractByRange = {};
    for (const [rangeKey, tally] of Object.entries(aggregate.contractByRange)) {
      contractByRange[rangeKey] = { wins: tally.wins, losses: tally.losses, total: tally.total };
    }
    for (const item of aggregate.unresolvedContracts) {
      const pred = lookupPredictionMeta(predictionMaps, item.predictionId);
      const rangeKey = String(pred?.contractRange ?? 'unknown');
      addContractRangeTally(contractByRange, rangeKey, item.contractOutcome);
    }
    for (const key of Object.keys(contractByRange)) {
      const d = contractByRange[key];
      d.accuracy = d.total > 0 ? Math.round(d.wins / d.total * 10000) / 100 : null;
    }
    contractAnalysis = {
      total: aggregate.contractTotal,
      byRange: contractByRange,
    };
  }

  // Perp analysis
  const { perp } = aggregate;
  const perpAnalysis = perp.fills > 0 ? {
    bySource: roundBySourceNet(perp.bySource),
    opens: perp.opens,
    closes: perp.closes,
    wins: perp.wins,
    losses: perp.losses,
    winRate: perp.closes > 0
      ? Math.round(perp.wins / perp.closes * 10000) / 100
      : null,
    realizedPnl: Math.round(perp.realizedPnlRaw * 100) / 100,
    hasLegacyRealizedPnl: perp.hasLegacyRealizedPnl,
  } : null;

  return {
    success: true,
    catalog: {
      indicators: INDICATORS.map(key => ({ key, label: INDICATOR_LABELS[key] ?? key })),
      baseWeights: INDICATOR_WEIGHTS,
      timeframes: [...ALL_TFS],
    },
    accuracyOverTime,
    perpAccuracyOverTime,
    heatmap,
    indicatorAccuracyOverTime,
    failurePatterns,
    contractAnalysis,
    perpAnalysis,
    summary: {
      accuracy: overallAccuracy,
      perpDirectionalAccuracy,
      perpDirectionalOutcomes: aggregate.perpTotal,
      predictions: aggregate.upPredictions,
      outcomes: aggregate.compositeTotal,
      bestIndicator,
      bestIndicatorSamples,
      worstIndicator,
      bestTimeframe,
      bestWindow,
      perpRealizedPnl: perpAnalysis?.realizedPnl ?? null,
      perpWinRate: perpAnalysis?.winRate ?? null,
      perpRounds: perpAnalysis?.closes ?? 0,
    },
  };
};

module.exports = {
  getDirection,
  evaluateDirection,
  resolvePerpCorrect,
  dedupeScorecardRecords,
  isBaselineOutcome,
  isScorecardOutcomeIncluded,
  WINDOW_MS,
  buildIndicatorTimeframeHeatmap,
  buildScorecardAnalysis,
  createDayAggregate,
  foldRecordsIntoDayAggregate,
  buildDayAggregate,
  mergeDayAggregates,
  finalizeScorecardAnalysis,
}
