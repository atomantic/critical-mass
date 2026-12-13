const { trackPendingWrite } = require('../storage/pending-writes');
// @ts-check
/**
 * Signal Prediction Scorecard
 *
 * Tracks predictions from the UpDown signal engine, evaluates outcomes
 * after configurable time windows, and computes per-indicator/per-timeframe
 * accuracy metrics for real-time monitoring.
 */

const { readFile, readdir, unlink } = require('fs/promises')
const { existsSync } = require('fs')
const path = require('path')
const { createContextLogger } = require('../logger')
const { UPDOWN_DATA_DIR } = require('../config/paths')
const { appendScorecardRecord, appendsSettled, parseJsonlRecords } = require('./scorecard-maintenance')
const { INDICATORS, INDICATOR_WEIGHTS } = require('./indicator-config')
const { ALL_SIGNAL_TFS: ALL_TFS } = require('./signal-engine')
const { settlementProceeds } = require('./app-order-history')
const { entryCost } = require('./app-pricing')
const { DEFAULT_HALF_SPREAD } = require('./app-quotes')
const {
  getDirection,
  evaluateDirection,
  resolvePerpCorrect,
  dedupeScorecardRecords,
  WINDOW_MS,
} = require('./scorecard-analytics')

/**
 * The scorecard scores the UpDown paper book, which has no exchange or pair of
 * its own, so `module` is the only stable context; prediction/window detail is
 * carried per call.
 */
const scorecardLogger = createContextLogger({ module: 'updown-scorecard' })

const SCORECARD_DIR = path.join(UPDOWN_DATA_DIR, 'scorecard')
// Pending-write label of a journal append under the scorecard's directory.
const JOURNAL_WRITE_LABEL = 'updown-scorecard-journal'
const SAMPLE_INTERVAL_MS = 60_000
const EVAL_WINDOWS = [60_000, 300_000, 900_000, 3_600_000]
const WINDOW_LABELS = { 60000: '1m', 300000: '5m', 900000: '15m', 3600000: '1h' }
/** Tick-to-tick products (CDC Up options, Coinbase perp flips) live on 1m/5m. */
const PRIMARY_WINDOWS = ['1m', '5m']
/** One window, so a single call moves the streak by one, not once per window it settles. */
const STREAK_WINDOW = '5m'
/**
 * Newest fixed-window outcomes kept for live accuracy and adaptive weights. At
 * four training windows per 60 s sample this spans roughly 8 hours, so the
 * time-of-day table keeps its own per-hour tallies instead.
 */
const BUFFER_SIZE = 2000
/** Newest contract settlements kept for `contractAware`, apart from the window ring. */
const CONTRACT_BUFFER_SIZE = 2000
/** Live retention: newest N daily journals kept. */
const SCORECARD_RETENTION_DAYS = 30
const EMIT_THROTTLE_MS = 5_000
const DEDUP_WINDOW_MS = 55_000
const WEIGHT_UPDATE_INTERVAL_MS = 30 * 60_000
const MAX_KNOCKOUT_CLOCK_SKEW_MS = 5_000
const EVAL_RETRY_MS = 5_000
// How long start() lets an append from before a stop() land before it hydrates.
// Bounded so a stalled write cannot hold startup (or a refused switch's restart).
const APPEND_SETTLE_WAIT_MS = 5_000
const MAX_EVAL_LAG_MS = 60_000
/**
 * UTC days of window outcomes behind the per-hour tallies: the daily journals
 * hydrated on restart, and the rolling window the live tallies keep.
 */
const HOUR_TALLY_DAYS = 7
const DAY_MS = 86_400_000

const BASE_WEIGHTS = INDICATOR_WEIGHTS
/** A journal record or state file with no `priceSource` predates stamping and is Coinbase. */
const DEFAULT_PRICE_SOURCE = 'coinbase'
/** @param {{priceSource?: string}|null} record */
const recordSource = (record) => record?.priceSource ?? DEFAULT_PRICE_SOURCE

/**
 * Compute adaptive indicator weights based on recent accuracy
 * @param {Record<string, {accuracy: number|null, predictions: number}>} byIndicator
 * @param {Record<string, number>} baseWeights - Original indicator weights
 * @param {Record<string, number>} prevWeights - Previous adaptive weights
 * @param {number} [alpha=0.15] - Exponential smoothing factor
 * @returns {Record<string, number>} Normalized adaptive weights summing to 1.0
 */
const computeAdaptiveWeights = (byIndicator, baseWeights, prevWeights, alpha = 0.15) => {
  const rawWeights = {}
  for (const ind of INDICATORS) {
    const base = baseWeights[ind] ?? 0.1
    const prev = prevWeights[ind] ?? base
    const data = byIndicator[ind]
    let rawWeight = base

    // Accuracy-based adjustment
    if (data?.accuracy != null && data.predictions >= 10) {
      if (data.accuracy > 55) rawWeight = base * 1.3
      else if (data.accuracy < 45) rawWeight = base * 0.7
    }

    rawWeights[ind] = alpha * rawWeight + (1 - alpha) * prev
  }

  // Floor at 0.03
  for (const ind of INDICATORS) {
    if (rawWeights[ind] < 0.03) rawWeights[ind] = 0.03
  }

  // Normalize to sum to 1.0
  const total = Object.values(rawWeights).reduce((s, v) => s + v, 0)
  const result = {}
  for (const ind of INDICATORS) {
    result[ind] = Math.round((rawWeights[ind] / total) * 10000) / 10000
  }
  return result
}

const emptyTrainingCounts = () => Object.fromEntries(INDICATORS.map(ind => [ind, { correct: 0, predictions: 0 }]))

/** Add (delta 1) or remove (delta -1) one outcome's timeframe/window matches, including in older journal rows. */
const tallyTrainingOutcome = (counts, outcome, delta = 1) => {
  if (!WINDOW_MS[outcome.window]) return
  for (const ind of INDICATORS) {
    const hit = outcome.indicatorTfResults?.[ind]?.[outcome.window]?.correct
    if (hit == null) continue
    counts[ind].predictions += delta
    if (hit) counts[ind].correct += delta
  }
}

const trainingMetricsFromCounts = (counts) => Object.fromEntries(INDICATORS.map(ind => {
  const { correct, predictions } = counts[ind]
  return [ind, { predictions, accuracy: predictions ? Math.round(correct / predictions * 10000) / 100 : null }]
}))

let predictionCounter = 0

/**
 * Direction the scorecard journals. A raw +score that never printed BUY is a
 * skip, not an UP call — otherwise GATE CLOSED / HOLD / NO_TRADE_ZONE ticks
 * inflate UP precision with longs we never published. High-vol BUY uses a
 * lowered threshold (12), so the published type is the source of truth, not
 * getDirection's fixed 15.
 * @param {{score?: number, type?: string, source?: string, trendGate?: {open?: boolean}}|null} result
 * @returns {'up' | 'down' | 'neutral'}
 */
const scorecardDirection = (result) => {
  // Flush reversals deliberately publish BUY through a closed composite gate.
  if (result?.source === 'flush-setup' && result.type === 'BUY') return 'up'
  // A held long whose score has faded is a position, not a fresh UP call.
  if (result?.trendGate?.open === false || result?.source === 'composite-hold') {
    return getDirection(result?.score) === 'down' ? 'down' : 'neutral'
  }
  // Vol-lowered BUY (score 12–15) still printed OPEN on the banner.
  if (result?.type === 'BUY' || result?.type === 'STRONG_BUY') return 'up'
  if (result?.type) {
    // Any other published type (SELL, NEUTRAL, NO_TRADE_ZONE) is not an UP call.
    const raw = getDirection(result?.score)
    return raw === 'up' ? 'neutral' : raw
  }
  return getDirection(result?.score)
}

/** UTC day ('YYYY-MM-DD') of a ms timestamp — the daily journal file name. */
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10)

/**
 * Get today's JSONL file path
 * @param {string} directory
 * @returns {string}
 */
const getJournalPath = (directory) => path.join(directory, `${utcDay(Date.now())}.jsonl`)

/**
 * Build an outcome record for a prediction resolved against an exit price.
 * Pure — no side effects (no persistence, no ring-buffer push, no emit). Shared by
 * live evaluation (exitPrice from the live price feed) and restart backfill
 * (exitPrice from historical JSONL records) so both paths score identically (issue #212E).
 * @param {Object} prediction - Prediction record (live object or JSONL-hydrated)
 * @param {number} windowMs
 * @param {number} exitPrice
 * @param {{ts?: string}} [opts] - Historical backfill must pass the settlement
 *   candle's ISO timestamp. Default `new Date()` is wall-clock now, which
 *   collapses accuracyOverTime into the hour the script ran.
 * @returns {Object} Outcome record
 */
const buildOutcomeRecord = (prediction, windowMs, exitPrice, opts = {}) => {
  const priceChangeBps = ((exitPrice - prediction.price) / prediction.price) * 10000
  // compositeCorrect = options (flat = miss). perpCorrect = scratch on no-move.
  const trainingOnly = prediction.compositeDirection !== 'up'
  const compositeCorrect = trainingOnly ? null : evaluateDirection('up', priceChangeBps, windowMs, 'options')
  const perpCorrect = trainingOnly ? null : evaluateDirection('up', priceChangeBps, windowMs, 'perp')

  // Per-timeframe / per-indicator use perp mode so adaptive weights skip chops
  // instead of treating every no-move as "every indicator was wrong."
  const window = WINDOW_LABELS[windowMs]
  const tfData = prediction.timeframes?.[window]
  const tfResults = {}
  if (tfData) {
    const direction = getDirection(tfData.score)
    tfResults[window] = {
      direction,
      correct: evaluateDirection(direction, priceChangeBps, windowMs, 'perp'),
    }
  }

  const indicatorResults = {}
  const indicatorTfResults = {}
  for (const ind of INDICATORS) {
    const direction = getDirection(tfData?.scores?.[ind])
    const hit = evaluateDirection(direction, priceChangeBps, windowMs, 'perp')
    indicatorTfResults[ind] = direction === 'neutral' ? {} : { [window]: { direction, correct: hit } }
    indicatorResults[ind] = {
      predictions: hit == null ? 0 : 1,
      correct: hit === true ? 1 : 0,
      accuracy: hit == null ? null : Number(hit),
    }
  }

  return {
    type: 'outcome',
    predictionId: prediction.id,
    ts: opts.ts ?? new Date().toISOString(),
    // predictionTs (issue #212D): byHour must bucket by the hour the PREDICTION was
    // made, not the settlement/evaluation hour (`ts` above, up to 1h later) — the
    // time-of-day multiplier in signal-engine.js applies byHour[predictionHour].
    predictionTs: prediction.ts,
    window,
    alignedIndicators: true,
    ...(trainingOnly ? { trainingOnly } : {}),
    entryPrice: prediction.price,
    exitPrice,
    priceChangeBps: Math.round(priceChangeBps * 100) / 100,
    compositeScore: prediction.compositeScore ?? 0,
    compositeDirection: prediction.compositeDirection,
    compositeCorrect,
    perpCorrect,
    tfResults,
    indicatorResults,
    indicatorTfResults,
    // Contract settlement has its own expiry-time record. A fixed 1h outcome
    // is not a valid proxy for a contract that may expire minutes or days later.
    contractOutcome: null,
  }
}

/**
 * Build the single outcome for a bound touch or expiry.
 * @param {Object} prediction
 * @param {number} exitPrice
 * @param {{ts?: string, knockout?: 'target'|'stop'}} [opts]
 * @returns {Object|null}
 */
const buildContractOutcomeRecord = (prediction, exitPrice, opts = {}) => {
  const expiry = Number(prediction.contract?.expiry)
  const predictionTs = Date.parse(prediction.ts)
  const settlementTs = Date.parse(opts.ts ?? new Date().toISOString())
  if (!Number.isFinite(expiry) || !Number.isFinite(predictionTs) ||
      expiry <= predictionTs || !Number.isFinite(settlementTs) ||
      (opts.knockout ? settlementTs < predictionTs - MAX_KNOCKOUT_CLOCK_SKEW_MS || settlementTs >= expiry
        || contractTouch(prediction.contract, exitPrice) !== opts.knockout
        : settlementTs < expiry)) {
    return null
  }
  const contractOutcome = evaluateContractOutcome(prediction.contract, exitPrice, prediction.price)
  if (contractOutcome == null) return null
  return {
    type: 'outcome',
    predictionId: prediction.id,
    ts: opts.ts ?? new Date().toISOString(),
    predictionTs: prediction.ts,
    window: 'contract',
    entryPrice: prediction.price,
    exitPrice,
    compositeScore: prediction.compositeScore ?? 0,
    compositeDirection: prediction.compositeDirection,
    compositeCorrect: null,
    perpCorrect: null,
    tfResults: {},
    indicatorResults: {},
    indicatorTfResults: {},
    contractExpiry: expiry,
    contractRange: prediction.contract?.range ?? null,
    contractExitReason: opts.knockout ?? 'expiry',
    contractOutcome,
  }
}

/**
 * Evaluate the net payout at the first knockout mark or at expiry.
 * @param {{target: number, stop: number, direction: string, range?: number, halfSpread?: number}} contractSnapshot
 * @param {number} exitPrice
 * @param {number} entryPrice
 * @returns {'win' | 'loss' | null}
 */
const evaluateContractOutcome = (contractSnapshot, exitPrice, entryPrice) => {
  if (!validContractEntry(contractSnapshot, entryPrice) ||
      !Number.isFinite(exitPrice) || exitPrice <= 0) return null
  const { target, stop, direction, range, halfSpread } = contractSnapshot
  const floor = Math.min(target, stop)
  const ceiling = Math.max(target, stop)
  const priceForPayout = (price) => direction === 'up' ? price : floor + ceiling - price
  const terms = { floor, ceiling }
  const listingWidth = ceiling - floor
  const spread = Number.isFinite(halfSpread) && halfSpread >= 0
    ? halfSpread
    : DEFAULT_HALF_SPREAD[range] ?? DEFAULT_HALF_SPREAD[listingWidth] ?? listingWidth * DEFAULT_HALF_SPREAD[2000] / 2000
  const cost = entryCost(priceForPayout(entryPrice), terms, spread)
  const proceeds = settlementProceeds(priceForPayout(exitPrice), terms)
  return proceeds > cost ? 'win' : 'loss'
}

const validContractEntry = (contract, price) => {
  const { target, stop, direction } = contract ?? {}
  if (![target, stop, price].every(p => Number.isFinite(p) && p > 0)) return false
  return direction === 'up' ? stop < price && price < target
    : direction === 'down' && target < price && price < stop
}

/** @returns {'target'|'stop'|null} */
const contractTouch = ({ target, stop, direction }, price) => {
  if (direction === 'up') return price <= stop ? 'stop' : price >= target ? 'target' : null
  if (direction === 'down') return price >= stop ? 'stop' : price <= target ? 'target' : null
  return null
}

const contractKey = ({ target, stop, direction, expiry }) => `${direction}:${target}:${stop}:${expiry}`

const firstPriceIndexAt = (prices, ts) => {
  let lo = 0
  let hi = prices.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (prices[mid].ts < ts) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * Tally hydrated JSONL records into outcomes + prediction counts.
 *
 * Mirrors the live `recordPrediction` counting so a restart that hydrates from
 * disk matches the running totals. Only UP calls are longs we score: NEUTRAL
 * and DOWN are skips (issue #158, UP-only). Counting every prediction record
 * (neutrals/downs included) double-categorizes them into both totals.
 *
 * @param {Array<Object|null>} records - parsed JSONL records
 * @returns {{outcomes: Object[], predCount: number, skipCount: number, totalPredictions: number}}
 */
const tallyHistory = (records) => {
  const outcomes = []
  let predCount = 0
  let skipCount = 0
  for (const record of records) {
    if (!record) continue
    if (record.type === 'outcome' && (record.trainingOnly || (record.compositeDirection !== 'down' &&
        (record.compositeCorrect != null || (record.window === 'contract' && record.contractOutcome != null))))) {
      outcomes.push(record)
    } else if (record.type === 'prediction') {
      predCount++
      // UP-only: DOWN is not a trade we score — same skip bucket as NEUTRAL.
      if (record.compositeDirection !== 'up') skipCount++
    }
  }
  return { outcomes, predCount, skipCount, totalPredictions: predCount - skipCount }
}

const rememberRecordedKnockout = (record, ts, now, knockouts) => {
  const { contract, price } = record
  if (!contract || !Number.isFinite(price) || price <= 0
      || !Number.isFinite(contract.expiry) || ts > now || ts >= contract.expiry) return false
  const knockout = contractTouch(contract, price)
  if (!knockout) return false
  const key = contractKey(contract)
  if (!knockouts.has(key) || ts < knockouts.get(key).ts) {
    knockouts.set(key, { contract, ts, price, knockout, recorded: true })
  }
  return true
}

const collectPriceTimeline = (marks) => {
  // Stable order matters for ties: recent ticks first, then rows in journal order.
  marks.sort((a, b) => a.ts - b.ts)
  return {
    fixedPrices: marks.filter(mark => !mark.contractOnly),
    contractPrices: marks.filter(mark => Number.isFinite(mark.price) && mark.price > 0),
  }
}

/** Partition the journal once for both recovery planners. */
const collectRecoveryJournal = (records, now, recentTicks = []) => {
  const predictions = []
  const marks = recentTicks
    .filter(tick => Number.isFinite(tick.timestamp) && Number.isFinite(tick.price) && tick.price > 0)
    .map(tick => ({ ts: tick.timestamp, price: tick.price, contractOnly: true }))
  const settledWindows = new Set()
  const settledContracts = new Set()
  const knockouts = new Map()

  for (const record of records) {
    if (!record) continue
    if ((record.type === 'expired' || record.type === 'outcome') && record.predictionId && record.window) {
      if (record.window === 'contract') settledContracts.add(record.predictionId)
      else settledWindows.add(`${record.predictionId}:${record.window}`)
    }
    if (record.type === 'expired') continue

    const ts = Date.parse(record.ts)
    if (!Number.isFinite(ts)) continue
    if (record.type === 'prediction') {
      predictions.push({ prediction: record, ts })
      // DOWN and NEUTRAL samples also contribute marks.
      if (record.price) marks.push({ ts, price: record.price, contractOnly: false })
    } else if (record.type === 'outcome') {
      if (record.exitPrice) marks.push({ ts, price: record.exitPrice, contractOnly: false })
    } else if (record.type === 'contract_knockout' && rememberRecordedKnockout(record, ts, now, knockouts)) {
      marks.push({ ts, price: record.price, contractOnly: true })
    }
  }

  return { predictions, settledWindows, settledContracts, knockouts, ...collectPriceTimeline(marks) }
}

const findFirstMarkWithinLag = (prices, targetTs, latestTs) => {
  const mark = prices[firstPriceIndexAt(prices, targetTs)]
  return mark && mark.ts <= latestTs && mark.ts - targetTs <= MAX_EVAL_LAG_MS ? mark : null
}

const recoverElapsedMark = (mark, targetTs, now) => ({
  settlementTs: mark?.ts ?? null,
  exitPrice: mark?.price ?? null,
  expired: mark == null && now - targetTs > MAX_EVAL_LAG_MS,
})

/**
 * Plan fixed-window recovery. Elapsed windows use the first journal mark at or
 * after the target within the lag allowance. Without one, the caller retries
 * live evaluation or records the window as expired.
 */
const classifyUnsettledWindows = ({ predictions, fixedPrices, settledWindows }, now) => {
  const pending = []
  const elapsed = []
  for (const { prediction: record, ts } of predictions) {
    if (record.compositeDirection !== 'up' && record.trainIndicators !== true) continue
    const prediction = { ...record, _ts: ts }
    for (const windowMs of EVAL_WINDOWS) {
      if (settledWindows.has(`${prediction.id}:${WINDOW_LABELS[windowMs]}`)) continue

      const targetTs = ts + windowMs
      if (targetTs > now) {
        pending.push({ prediction, windowMs, remainingMs: targetTs - now })
        continue
      }
      // Fixed windows historically accept any journal mark within lag.
      const mark = findFirstMarkWithinLag(fixedPrices, targetTs, Infinity)
      elapsed.push({ prediction, windowMs, targetTs, ...recoverElapsedMark(mark, targetTs, now) })
    }
  }
  return { pending, elapsed }
}

/**
 * Journal marker for a window that missed MAX_EVAL_LAG_MS with no usable price.
 * Counted as settled by the recovery planners so a later restart never scores it
 * against a price recorded hours afterwards.
 */
const buildExpiredRecord = (prediction, window) => ({
  type: 'expired',
  ts: new Date().toISOString(),
  predictionId: prediction.id,
  window,
})

const collectContractRecoveryInputs = (predictions) => {
  const entries = []
  const firstEntries = new Map()
  for (const { prediction, ts } of predictions) {
    const { compositeDirection, contract, price } = prediction
    if (compositeDirection !== 'up' || contract?.direction === 'down') continue
    const targetTs = Number(contract?.expiry)
    if (!Number.isFinite(targetTs) || targetTs <= ts) continue
    const key = validContractEntry(contract, price) ? contractKey(contract) : null
    entries.push({ prediction, ts, key, targetTs })
    // Include entries whose outcomes were already written by an old build.
    if (key && (!firstEntries.has(key) || ts < firstEntries.get(key).ts)) {
      firstEntries.set(key, { contract, ts })
    }
  }
  return { entries, firstEntries }
}

const detectUnrecordedKnockouts = (firstEntries, prices, knockouts, now) => {
  for (const [key, { contract, ts }] of firstEntries) {
    const limit = Math.min(now, contract.expiry - 1, (knockouts.get(key)?.ts ?? Infinity) - 1)
    for (let i = firstPriceIndexAt(prices, ts + 1); i < prices.length && prices[i].ts <= limit; i++) {
      const mark = prices[i]
      const knockout = contractTouch(contract, mark.price)
      if (!knockout) continue
      knockouts.set(key, { contract, ts: mark.ts, price: mark.price, knockout, recorded: false })
      break
    }
  }
}

const classifyUnsettledContracts = (entries, prices, settled, knockouts, now) => {
  const pending = []
  const elapsed = []
  for (const { prediction, ts, key, targetTs } of entries) {
    if (settled.has(prediction.id)) continue
    const touch = knockouts.get(key)
    if (touch) {
      if (ts <= touch.ts + MAX_KNOCKOUT_CLOCK_SKEW_MS) {
        elapsed.push({ prediction, targetTs, settlementTs: touch.ts, exitPrice: touch.price, knockout: touch.knockout })
      }
      continue
    }
    if (targetTs > now) {
      pending.push({ prediction, targetTs, remainingMs: targetTs - now })
      continue
    }
    const mark = findFirstMarkWithinLag(prices, targetTs, now)
    elapsed.push({ prediction, targetTs, ...recoverElapsedMark(mark, targetTs, now) })
  }
  return { pending, elapsed, knockouts }
}

/** Recover the first touch between prediction and expiry, or the first expiry mark. */
const planContractRecovery = ({ predictions, contractPrices, settledContracts, knockouts }, now) => {
  const { entries, firstEntries } = collectContractRecoveryInputs(predictions)
  detectUnrecordedKnockouts(firstEntries, contractPrices, knockouts, now)
  return classifyUnsettledContracts(entries, contractPrices, settledContracts, knockouts, now)
}

const knockoutRecord = (contract, ts, price) => ({
  type: 'contract_knockout',
  ts: new Date(ts).toISOString(),
  contract,
  price,
})

/**
 * Count one outcome by UTC prediction hour, the bucket used by the signal engine.
 * Older journal rows without a prediction timestamp use the settlement timestamp.
 * @param {Record<number, {correct: number, total: number}>} tally
 * @param {Object} o
 * @param {(outcome: Object) => (boolean|null|undefined)} getCorrect
 */
const addToHourTally = (tally, o, getCorrect) => {
  const bucketTs = o.predictionTs ?? o.ts
  const correct = getCorrect(o)
  if (correct == null || !bucketTs) return
  const hour = new Date(bucketTs).getUTCHours()
  if (!tally[hour]) tally[hour] = { correct: 0, total: 0 }
  tally[hour].total++
  if (correct) tally[hour].correct++
}

/** Oldest UTC day the rolling per-hour tallies keep at `now`. */
const hourTallyCutoffDay = (now) => utcDay(now - (HOUR_TALLY_DAYS - 1) * DAY_MS)

/**
 * Fresh `byHour` copy of the tallies with accuracy (minimum 5 samples).
 * @param {Record<number, {correct: number, total: number}>} tally
 * @returns {Record<number, {correct: number, total: number, accuracy: number|null}>}
 */
const hourTallyAccuracy = (tally) => {
  const byHour = {}
  for (const [h, { correct, total }] of Object.entries(tally)) {
    byHour[h] = { correct, total, accuracy: total >= 5 ? Math.round(correct / total * 10000) / 100 : null }
  }
  return byHour
}

/**
 * Order outcomes by settlement time in place (stable, so equal times keep journal order).
 * @param {Array<{ts?: string}>} outcomes
 */
const sortBySettlement = (outcomes) => {
  const settledAt = (o) => Date.parse(o.ts ?? '') || 0
  outcomes.sort((a, b) => settledAt(a) - settledAt(b))
}

/** Window outcome of a published UP call: the set the live accuracy metrics score. */
const isScoredOutcome = (o) => !o.trainingOnly && o.compositeDirection !== 'down'

/**
 * What contract settlement reads from a prediction. The pending list lives until
 * expiry, possibly days, so it must not hold each prediction's `timeframes` payload.
 * @param {Object} prediction
 */
const pendingContractEntry = ({ id, ts, price, compositeScore, compositeDirection, contract }) =>
  ({ id, ts, price, compositeScore, compositeDirection, contract })

const predictionSummary = ({ ts, price, compositeDirection, signalType }) =>
  ({ ts, price, direction: compositeDirection, signalType: signalType ?? null })

/**
 * Create a scorecard instance
 * @param {Object} opts
 * @param {Object} opts.io - realtime bus (src/gateway/realtime-bus.js)
 * @param {Function} opts.lastPriceFn - Returns current BTC price
 * @param {Function} [opts.contractFn] - Returns current contract config
 * @param {() => Array<{price: number, timestamp: number}>} [opts.recentTicksFn] - Ticks received during hydration
 * @param {Function} [opts.journalWriter] - Testable persistence boundary; receives a record or a batch of records
 * @param {string} [opts.scorecardDir] - Directory for reading, writing, and pruning daily journals
 * @param {(file: string) => Promise<void>} [opts.unlinkFile] - Testable history deletion boundary
 * @param {typeof scorecardLogger} [opts.retentionLogger] - Testable retention logging boundary
 * @param {number} [opts.appendSettleWaitMs] - How long startup waits for in-flight journal appends before hydrating
 * @param {{snapshot: Function, hydrate: Function, isLong: Function, serialize: Function}|null} [opts.perpBook] - Shared 0.01-BTC-per-contract paper book
 * @param {string | (() => string | null)} [opts.priceSource] - Venue the scorecard runs on (or a getter for it). Every
 *   journal record is stamped with it, and hydration skips records from another venue. Defaults to 'coinbase'.
 * @param {() => boolean} [opts.isSubstituteLatest] - True while the newest 1m bar is a stand-in; flags predictions and perp fills
 * @param {(range: number) => number|undefined} [opts.getContractHalfSpread]
 * @returns {{recordPrediction: Function, recordPerpFill: Function, observePrice: (price: number, ts: number) => void, getMetrics: Function, start: Function, stop: () => void, resetHistory: () => void}}
 */
const createScorecard = ({ io, lastPriceFn, contractFn, getContractHalfSpread, recentTicksFn = () => [], journalWriter, scorecardDir = SCORECARD_DIR, unlinkFile = unlink, retentionLogger = scorecardLogger, perpBook = null, appendSettleWaitMs = APPEND_SETTLE_WAIT_MS, priceSource = DEFAULT_PRICE_SOURCE, isSubstituteLatest = () => false }) => {
  const useDefaultWriter = !journalWriter
  const writeJournal = journalWriter || ((record) =>
    appendScorecardRecord(scorecardDir, getJournalPath(scorecardDir), record))
  const currentSource = () => (typeof priceSource === 'function' ? priceSource() : priceSource) ?? DEFAULT_PRICE_SOURCE
  const substituteFlag = () => (isSubstituteLatest() ? { substitute: true } : {})
  /** @type {Array<Object>} Ring buffer of evaluated fixed-window outcomes */
  const outcomeBuffer = []
  /** @type {Array<Object>} Ring buffer of contract settlements, kept out of outcomeBuffer */
  const contractOutcomes = []
  /**
   * Per-UTC-hour perp accuracy of scored window outcomes, kept per UTC settlement
   * day for the newest HOUR_TALLY_DAYS days. The ring spans only hours, too short
   * for the time-of-day multiplier in signal-engine.js; per-day buckets let the
   * live tallies age out on the same window a restart hydrates.
   * @type {Map<string, Record<number, {correct: number, total: number}>>}
   */
  const hourTallyByDay = new Map()
  let outcomeVersion = 0
  let cachedOutcomeMetrics = null

  /** @type {Set<NodeJS.Timeout>} Pending evaluation timeouts */
  const pendingTimeouts = new Set()
  // One live subscription and expiry timer per set of contract terms.
  const pendingContracts = new Map()
  const knockedOutContracts = new Map()

  /** @type {NodeJS.Timeout | null} */
  let sampleInterval = null
  let pruneTimer = null

  /** @type {Function | null} */
  let computeSignalsFn = null

  let lastSampleTs = 0
  // Monotonic clock: throttles real emit cost, independent of the (mockable) wall clock.
  let lastEmitTs = -Infinity
  let lastWeightUpdateTs = -Infinity
  let lastPrediction = null
  // Entry times of flush trades already journaled as an UP call: the setup keeps
  // publishing BUY for hours, and one trade is one call.
  const countedFlushEntries = new Set()
  let totalPredictions = 0
  let totalSkipped = 0
  /** @type {Record<string, number>} */
  let adaptiveWeights = { ...BASE_WEIGHTS }
  let running = false
  let lifecycleGeneration = 0
  const journal = {
    healthy: true,
    lastError: null,
    lastErrorAt: null,
    lastSuccessAt: null,
  }

  const persistRecord = (unstamped) => {
    // Every journal record names the venue whose prices produced it.
    const source = currentSource()
    const stamp = (r) => ({ ...r, priceSource: source })
    const record = Array.isArray(unstamped) ? unstamped.map(stamp) : stamp(unstamped)
    return trackPendingWrite(JOURNAL_WRITE_LABEL, () => writeJournal(record))
      .then(() => {
        journal.healthy = true
        journal.lastError = null
        journal.lastErrorAt = null
        journal.lastSuccessAt = new Date().toISOString()
      })
      .catch((err) => {
        journal.healthy = false
        journal.lastError = err?.message || String(err)
        journal.lastErrorAt = new Date().toISOString()
        const recordType = (Array.isArray(record) ? record[0]?.type : record?.type) || 'unknown'
        scorecardLogger.error(`❌ 📊 Scorecard journal write failed type=${recordType} err=${journal.lastError}`, {
          action: 'journal-write',
          recordType,
          error: journal.lastError,
        })
      })
  }

  const persistBatch = (records) => {
    if (useDefaultWriter) persistRecord(records)
    else for (const record of records) persistRecord(record)
  }

  /**
   * Build a prediction record from signal engine output
   * @param {Object} result - Output from signalEngine.computeSignals()
   * @param {'interval' | 'signal_change'} trigger
   * @returns {Object | null} Prediction record, or null if neutral
   */
  const buildPrediction = (result, trigger) => {
    const price = lastPriceFn()
    if (!price) return null

    const flushEnteredAt = result.source === 'flush-setup' && result.type === 'BUY'
      ? result.flushSetup?.enteredAt ?? null
      : null
    const compositeDirection = countedFlushEntries.has(flushEnteredAt) ? 'neutral' : scorecardDirection(result)
    if (flushEnteredAt != null) countedFlushEntries.add(flushEnteredAt)
    const id = `pred_${Date.now()}_${++predictionCounter}`

    const timeframes = {}
    for (const tf of ALL_TFS) {
      const tfData = result.timeframes?.[tf]
      if (!tfData) continue
      timeframes[tf] = {
        score: tfData.score ?? 0,
        scores: tfData.scores ?? {},
      }
    }

    // Regime context from signal engine result
    const regime = {
      trendBias: result.trendFilter?.trendBias ?? null,
      volatilityRatio: result.volatility?.ratio ?? null,
      volumeSurge: result.timeframes?.['5m']?.indicators?.volumeSurge?.surgeRatio ?? null,
    }

    // Contract snapshot
    const contractSnapshot = contractFn?.() ?? null
    const contract = contractSnapshot ? {
      target: contractSnapshot.target ?? null,
      stop: contractSnapshot.stop ?? null,
      range: contractSnapshot.range ?? null,
      direction: contractSnapshot.direction ?? null,
      expiry: contractSnapshot.expiry ?? null,
      halfSpread: getContractHalfSpread?.(contractSnapshot.range) ?? null,
    } : null

    return {
      type: 'prediction',
      id,
      ts: new Date().toISOString(),
      price,
      compositeScore: result.score,
      compositeDirection,
      signalType: result.type,
      confidence: result.confidence,
      trigger,
      trainIndicators: true,
      // Lets a restart recognise a flush trade it already counted.
      ...(flushEnteredAt != null ? { flushEnteredAt } : {}),
      timeframes,
      regime,
      contract,
      ...substituteFlag(),
    }
  }

  // Running tally of outcomeBuffer for adaptive-weight training, so each outcome
  // costs O(indicators) instead of rescanning the whole ring.
  let trainingCounts = emptyTrainingCounts()

  const trimRing = (ring, size, onEvict) => {
    if (ring.length <= size) return
    const evicted = ring.splice(0, ring.length - size)
    if (onEvict) for (const o of evicted) onEvict(o)
  }
  const trimOutcomeBuffer = () => trimRing(outcomeBuffer, BUFFER_SIZE, o => tallyTrainingOutcome(trainingCounts, o, -1))

  const addToHourTallies = (o) => {
    const settledAt = Date.parse(o.ts ?? o.predictionTs)
    if (!Number.isFinite(settledAt)) return
    const day = utcDay(settledAt)
    if (day < hourTallyCutoffDay(Date.now())) return
    let tally = hourTallyByDay.get(day)
    if (!tally) hourTallyByDay.set(day, tally = {})
    addToHourTally(tally, o, resolvePerpCorrect)
  }

  /** Drop days that left the rolling window; true when any did. */
  const evictStaleHourTallies = () => {
    const cutoff = hourTallyCutoffDay(Date.now())
    let evicted = false
    for (const day of hourTallyByDay.keys()) {
      if (day < cutoff) {
        hourTallyByDay.delete(day)
        evicted = true
      }
    }
    return evicted
  }

  const mergedHourTally = () => {
    /** @type {Record<number, {correct: number, total: number}>} */
    const merged = {}
    for (const tally of hourTallyByDay.values()) {
      for (const [hour, { correct, total }] of Object.entries(tally)) {
        if (!merged[hour]) merged[hour] = { correct: 0, total: 0 }
        merged[hour].correct += correct
        merged[hour].total += total
      }
    }
    return merged
  }

  /** Route outcomes to their store: contract settlements never evict window outcomes. */
  const addOutcomes = (outcomes) => {
    for (const o of outcomes) {
      if (o.window === 'contract') {
        contractOutcomes.push(o)
        continue
      }
      outcomeBuffer.push(o)
      tallyTrainingOutcome(trainingCounts, o)
      if (isScoredOutcome(o)) addToHourTallies(o)
    }
  }

  const clearOutcomes = () => {
    outcomeBuffer.length = 0
    trainingCounts = emptyTrainingCounts()
    contractOutcomes.length = 0
    hourTallyByDay.clear()
    outcomeVersion++
  }

  const recordOutcomesAndEmit = (outcomes, train = false) => {
    addOutcomes(outcomes)
    trimOutcomeBuffer()
    trimRing(contractOutcomes, CONTRACT_BUFFER_SIZE)
    outcomeVersion++

    if (train) updateAdaptiveWeights()

    // Throttled emit
    const now = performance.now()
    if (now - lastEmitTs >= EMIT_THROTTLE_MS) {
      lastEmitTs = now
      io.to('updown').emit('updown:scorecard', getMetrics())
    }
  }

  /**
   * Evaluate a single prediction outcome for a given window
   * @param {Object} prediction
   * @param {number} windowMs
   */
  const evaluateOutcome = (prediction, windowMs) => {
    const exitPrice = lastPriceFn()
    if (!exitPrice) return false

    const outcome = buildOutcomeRecord(prediction, windowMs, exitPrice)
    persistRecord(outcome)
    recordOutcomesAndEmit([outcome], true)
    return true
  }

  const settleContracts = (predictions, exitPrice, opts, marker) => {
    const outcomes = []
    const records = marker ? [marker] : []
    for (const prediction of predictions) {
      const outcome = buildContractOutcomeRecord(prediction, exitPrice, opts)
      if (outcome) outcomes.push(outcome)
      records.push(outcome ?? buildExpiredRecord(prediction, 'contract'))
    }
    persistBatch(records)
    if (outcomes.length > 0) recordOutcomesAndEmit(outcomes)
  }

  /**
   * Schedule a target-time evaluation. If the live mark is temporarily stale,
   * retry briefly instead of scoring an old price or silently losing the window.
   */
  const scheduleEvaluation = (prediction, targetTs, evaluate, label) => {
    let timeout
    const arm = () => {
      if (!running) return
      const now = Date.now()
      const delay = now < targetTs ? targetTs - now : EVAL_RETRY_MS
      timeout = setTimeout(() => {
        pendingTimeouts.delete(timeout)
        if (!running) return
        try {
          if (Date.now() < targetTs) {
            arm()
            return
          }
          if (evaluate()) return
          if (Date.now() - targetTs <= MAX_EVAL_LAG_MS) {
            arm()
          } else {
            persistRecord(buildExpiredRecord(prediction, label))
            scorecardLogger.warn(`⚠️ 📊 Scorecard eval unavailable — fresh price missing predId=${prediction.id} window=${label}`, {
              action: 'evaluate',
              predictionId: prediction.id,
              window: label,
              reason: 'stale-price',
            })
          }
        } catch (err) {
          scorecardLogger.warn(`⚠️ 📊 Scorecard eval failed predId=${prediction.id} window=${label} err=${err.message}`, {
            action: 'evaluate',
            predictionId: prediction.id,
            window: label,
            error: err.message,
          })
        }
      }, Math.min(delay, 2_147_000_000))
      pendingTimeouts.add(timeout)
    }
    arm()
    return () => {
      clearTimeout(timeout)
      pendingTimeouts.delete(timeout)
    }
  }

  const registerContract = (prediction) => {
    const { contract } = prediction
    // An UP call is only a bet on rising price against an Up contract; a Down
    // contract pays when price falls, so scoring it would reward wrong calls.
    if (contract?.direction !== 'up' || !validContractEntry(contract, prediction.price)) return
    const { expiry } = contract
    const key = contractKey(contract)
    const now = Date.now()
    for (const [closedKey, expiresAt] of knockedOutContracts) {
      if (expiresAt <= now) knockedOutContracts.delete(closedKey)
    }
    if (knockedOutContracts.has(key)) return
    let pending = pendingContracts.get(key)
    if (!pending) {
      const predictions = []
      const cancel = scheduleEvaluation(prediction, expiry + MAX_EVAL_LAG_MS + 1, () => {
        pendingContracts.delete(key)
        persistBatch(predictions.map(p => buildExpiredRecord(p, 'contract')))
        return true
      }, 'contract')
      pending = { contract, predictions, cancel }
      pendingContracts.set(key, pending)
    }
    pending.predictions.push(pendingContractEntry(prediction))
  }

  const observePrice = (price, ts) => {
    for (const [key, { contract, predictions, cancel }] of pendingContracts) {
      const { expiry } = contract
      if (ts > expiry + MAX_EVAL_LAG_MS) continue
      const knockout = ts < expiry ? contractTouch(contract, price) : null
      if (ts < expiry && !knockout) continue
      // Exchange timestamps can lag the wall clock. A first touch closes the
      // listing for all queued predictions, even if the next tick rebounds.
      if (knockout && !predictions.some(p => Date.parse(p.ts) <= ts + MAX_KNOCKOUT_CLOCK_SKEW_MS)) continue
      const marker = knockout ? knockoutRecord(contract, ts, price) : null
      if (knockout) knockedOutContracts.set(key, expiry)
      cancel()
      pendingContracts.delete(key)
      settleContracts(predictions, price, { ts: new Date(ts).toISOString(), knockout }, marker)
    }
  }

  /**
   * Record a prediction and schedule evaluations
   * @param {Object} result - Signal engine output
   * @param {'interval' | 'signal_change'} trigger
   */
  const recordPrediction = (result, trigger) => {
    const prediction = buildPrediction(result, trigger)
    if (!prediction) return
    lastPrediction = predictionSummary(prediction)

    // Track de-duplication: a recorded signal_change must push lastSampleTs
    // forward UNCONDITIONALLY so the interval sampler (which skips when
    // now - lastSampleTs < DEDUP_WINDOW_MS) suppresses the next tick. The old
    // code only refreshed when ALREADY within the window — so a signal_change
    // landing 56s+ after the last sample didn't suppress the interval tick
    // seconds later, recording two near-duplicate predictions that
    // double-count in accuracy/byWindow/byIndicator and the adaptive-weight
    // loop (issue #108).
    if (trigger === 'signal_change') {
      lastSampleTs = Date.now()
    }

    if (prediction.compositeDirection !== 'up') {
      totalSkipped++
    } else {
      totalPredictions++
      scorecardLogger.info(`ℹ️ 📊 Scorecard prediction=${prediction.id} price=$${prediction.price} dir=${prediction.compositeDirection} trigger=${trigger}`, {
        action: 'record-prediction',
        predictionId: prediction.id,
        price: prediction.price,
        direction: prediction.compositeDirection,
        trigger,
      })
    }

    // Persist prediction to JSONL
    persistRecord(prediction)

    // Schedule evaluations for each window
    const predictionTs = Date.parse(prediction.ts)
    for (const windowMs of EVAL_WINDOWS) {
      scheduleEvaluation(
        prediction,
        predictionTs + windowMs,
        () => evaluateOutcome(prediction, windowMs),
        WINDOW_LABELS[windowMs],
      )
    }

    const expiry = Number(prediction.contract?.expiry)
    if (prediction.compositeDirection === 'up' && Number.isFinite(expiry) && expiry > predictionTs) {
      registerContract(prediction)
    }
  }

  const computeIndicatorMetrics = (scored) => {
    const byIndicator = {}
    for (const ind of INDICATORS) {
      let indTotal = 0
      let indCorrect = 0
      let rawCount = 0
      for (const o of scored) {
        const indResult = o.indicatorResults?.[ind]
        if (!indResult || indResult.predictions === 0) continue
        const strengthWeight = o.compositeScore != null
          ? Math.min(2, Math.abs(o.compositeScore) / 30)
          : 1.0
        indTotal += indResult.predictions * strengthWeight
        indCorrect += indResult.correct * strengthWeight
        rawCount += indResult.predictions
      }
      byIndicator[ind] = {
        accuracy: indTotal > 0 ? Math.round(indCorrect / indTotal * 10000) / 100 : null,
        predictions: rawCount,
      }
    }
    return byIndicator
  }

  /** Blend once per interval using the outcomes accumulated since the last update. */
  const updateAdaptiveWeights = (persist = true) => {
    const now = Date.now()
    if (now - lastWeightUpdateTs < WEIGHT_UPDATE_INTERVAL_MS) return
    const byIndicator = trainingMetricsFromCounts(trainingCounts)
    adaptiveWeights = computeAdaptiveWeights(byIndicator, BASE_WEIGHTS, adaptiveWeights)
    lastWeightUpdateTs = now
    if (persist) {
      persistRecord({
        type: 'weights',
        ts: new Date(now).toISOString(),
        weights: { ...adaptiveWeights },
        byIndicator,
      })
    }
  }

  const computeOutcomeStreak = (evaluatedOutcomes) => {
    let streak = 0
    for (let i = evaluatedOutcomes.length - 1; i >= 0; i--) {
      if (i === evaluatedOutcomes.length - 1) {
        streak = evaluatedOutcomes[i].compositeCorrect ? 1 : -1
      } else {
        const prev = evaluatedOutcomes[i].compositeCorrect
        if ((streak > 0 && prev) || (streak < 0 && !prev)) {
          streak += streak > 0 ? 1 : -1
        } else {
          break
        }
      }
    }
    return streak
  }

  const computeWindowMetrics = (scoredOutcomes) => {
    const byWindow = {}
    for (const label of Object.values(WINDOW_LABELS)) {
      // Base rate: how often any sample (UP call or not) cleared the same floor.
      const sampled = outcomeBuffer.filter(o => o.window === label && Number.isFinite(o.priceChangeBps))
      const rose = sampled.filter(o => evaluateDirection('up', o.priceChangeBps, WINDOW_MS[label], 'options')).length
      const windowOutcomes = scoredOutcomes.filter(o => o.window === label && o.compositeCorrect != null)
      const wCorrect = windowOutcomes.filter(o => o.compositeCorrect === true).length
      const perpWindow = scoredOutcomes.filter(o => o.window === label && resolvePerpCorrect(o) != null)
      const perpHits = perpWindow.filter(o => resolvePerpCorrect(o) === true).length
      byWindow[label] = {
        accuracy: windowOutcomes.length > 0 ? Math.round(wCorrect / windowOutcomes.length * 10000) / 100 : null,
        correct: wCorrect,
        incorrect: windowOutcomes.length - wCorrect,
        total: windowOutcomes.length,
        baseline: sampled.length > 0 ? Math.round(rose / sampled.length * 10000) / 100 : null,
        perpAccuracy: perpWindow.length > 0 ? Math.round(perpHits / perpWindow.length * 10000) / 100 : null,
        perpCorrect: perpHits,
        perpTotal: perpWindow.length,
        primary: PRIMARY_WINDOWS.includes(label),
      }
    }
    return byWindow
  }

  const computeTimeframeMetrics = (scoredOutcomes) => {
    const byTimeframe = {}
    for (const tf of Object.keys(WINDOW_MS)) {
      let tfTotal = 0
      let tfCorrect = 0
      for (const o of scoredOutcomes) {
        const tfResult = o.tfResults?.[tf]
        if (tfResult?.correct == null) continue
        tfTotal++
        if (tfResult.correct) tfCorrect++
      }
      byTimeframe[tf] = {
        accuracy: tfTotal > 0 ? Math.round(tfCorrect / tfTotal * 10000) / 100 : null,
        predictions: tfTotal,
      }
    }
    return byTimeframe
  }

  const computeContractMetrics = (settlements) => {
    const decided = settlements.filter(o => isScoredOutcome(o) &&
      (o.contractOutcome === 'win' || o.contractOutcome === 'loss'))
    if (decided.length === 0) return null
    const contractWins = decided.filter(o => o.contractOutcome === 'win').length
    return {
      accuracy: Math.round(contractWins / decided.length * 10000) / 100,
      wins: contractWins,
      losses: decided.length - contractWins,
      total: decided.length,
    }
  }

  const getMetrics = () => {
    if (evictStaleHourTallies()) outcomeVersion++
    if (cachedOutcomeMetrics?.version !== outcomeVersion) {
      const scored = outcomeBuffer.filter(isScoredOutcome)
      const evaluated = scored.filter(o => o.compositeCorrect != null)
      const correct = evaluated.filter(o => o.compositeCorrect === true)
      const incorrect = evaluated.filter(o => o.compositeCorrect === false)
      const perpEvaluated = scored.filter(o => resolvePerpCorrect(o) != null)
      const perpCorrectHits = perpEvaluated.filter(o => resolvePerpCorrect(o) === true)
      const avgCorrectBps = correct.length > 0
        ? Math.round(correct.reduce((s, o) => s + Math.abs(o.priceChangeBps), 0) / correct.length * 100) / 100
        : 0
      const avgIncorrectBps = incorrect.length > 0
        ? Math.round(incorrect.reduce((s, o) => s + Math.abs(o.priceChangeBps), 0) / incorrect.length * 100) / 100
        : 0
      cachedOutcomeMetrics = {
        version: outcomeVersion,
        totalEvaluated: evaluated.length,
        // UP calls behind totalEvaluated. totalPredictions spans 7 days of journals
        // plus this session; the outcome ring is far shorter.
        ringPredictions: new Set(evaluated.map(o => o.predictionId)).size,
        overall: {
          accuracy: evaluated.length > 0 ? Math.round(correct.length / evaluated.length * 10000) / 100 : null,
          correct: correct.length,
          incorrect: incorrect.length,
          streak: computeOutcomeStreak(evaluated.filter(o => o.window === STREAK_WINDOW)),
          streakWindow: STREAK_WINDOW,
          avgCorrectBps,
          avgIncorrectBps,
        },
        overallPerp: {
          accuracy: perpEvaluated.length > 0 ? Math.round(perpCorrectHits.length / perpEvaluated.length * 10000) / 100 : null,
          correct: perpCorrectHits.length,
          incorrect: perpEvaluated.length - perpCorrectHits.length,
          total: perpEvaluated.length,
        },
        byWindow: computeWindowMetrics(scored),
        byTimeframe: computeTimeframeMetrics(scored),
        byIndicator: computeIndicatorMetrics(scored),
        byHour: hourTallyAccuracy(mergedHourTally()),
        contractAware: computeContractMetrics(contractOutcomes),
      }
    }
    const outcomeMetrics = cachedOutcomeMetrics

    const perp = perpBook ? perpBook.snapshot(lastPriceFn()) : null

    return {
      totalPredictions,
      totalEvaluated: outcomeMetrics.totalEvaluated,
      ringPredictions: outcomeMetrics.ringPredictions,
      totalSkipped,
      overall: outcomeMetrics.overall,
      overallPerp: outcomeMetrics.overallPerp,
      primaryWindows: PRIMARY_WINDOWS,
      byWindow: outcomeMetrics.byWindow,
      byTimeframe: outcomeMetrics.byTimeframe,
      byIndicator: outcomeMetrics.byIndicator,
      // All-prediction, unweighted population the adaptive weights train on.
      trainingByIndicator: trainingMetricsFromCounts(trainingCounts),
      byHour: outcomeMetrics.byHour,
      contractAware: outcomeMetrics.contractAware,
      adaptiveWeights,
      journal: { ...journal },
      lastPrediction,
      perp,
      timestamp: new Date().toISOString(),
    }
  }

  /**
   * Persist a paper-trade fill (Open/Close) to the JSONL journal.
   * @param {Object} record
   */
  const recordPerpFill = (record) => {
    persistRecord({
      type: 'perp_fill',
      ...record,
      // After the spread: the caller's numeric ts must not replace the ISO string.
      ts: new Date(record.ts ?? Date.now()).toISOString(),
      ...substituteFlag(),
    })
  }

  /**
   * Load recent outcomes from JSONL files into the outcome buffers and per-hour
   * tallies. Reads the newest 7 daily journals to hydrate metrics on restart.
   */
  const loadHistory = async (generation) => {
    /** @type {Array<Object>} */
    const recoveryRecords = []
    if (!existsSync(scorecardDir)) {
      if (running && generation === lifecycleGeneration) {
        clearOutcomes()
        totalPredictions = 0
        totalSkipped = 0
        lastPrediction = null
        countedFlushEntries.clear()
        lastWeightUpdateTs = -Infinity
        adaptiveWeights = { ...BASE_WEIGHTS }
      }
      return recoveryRecords
    }

    const files = await readdir(scorecardDir)
    const jsonlFiles = files.filter(f => f.endsWith('.jsonl')).sort()
    // Newest daily journals: seed the multi-day per-hour tallies. The outcome
    // ring keeps only the newest BUFFER_SIZE (~8 hours) of them.
    const recentFiles = jsonlFiles.slice(-HOUR_TALLY_DAYS)

    // Neutrals are skips, not predictions — tallyHistory excludes them from
    // totalPredictions so reload mirrors live counting (issue #158).
    /** @type {Array<Object|null>} All records across loaded files, for issue #212E backfill */
    let allRecords = []
    for (const file of recentFiles) {
      const content = await readFile(path.join(scorecardDir, file), 'utf8').catch(() => '')
      for (const record of parseJsonlRecords(content)) allRecords.push(record)
    }

    if (!running || generation !== lifecycleGeneration) return recoveryRecords
    // One scorecard never mixes venues: records priced on another source (an
    // unstamped record is Coinbase) are skipped for the tally and the recovery.
    const source = currentSource()
    allRecords = dedupeScorecardRecords(allRecords.filter(record => record != null && recordSource(record) === source))
    const tally = tallyHistory(allRecords)
    const loaded = tally.outcomes.length
    const predictions = tally.totalPredictions
    const skipped = tally.skipCount
    clearOutcomes()
    addOutcomes(tally.outcomes)
    countedFlushEntries.clear()
    for (const record of allRecords) {
      if (record?.type === 'prediction' && record.flushEnteredAt != null) countedFlushEntries.add(record.flushEnteredAt)
    }

    // Issue #212E: predictions in flight at shutdown are otherwise never settled —
    // their evaluation lived only in a setTimeout that stop() cleared. Backfill
    // windows that already elapsed against the best available recorded price, and
    // reschedule real timers for windows still open so live evaluation picks them
    // up normally.
    const now = Date.now()
    const recoveryJournal = collectRecoveryJournal(allRecords, now, recentTicksFn())
    const { pending, elapsed } = classifyUnsettledWindows(recoveryJournal, now)
    const contractRecovery = planContractRecovery(recoveryJournal, now)
    for (const [key, touch] of contractRecovery.knockouts) {
      if (touch.contract.expiry > now) {
        knockedOutContracts.set(key, touch.contract.expiry)
        if (!touch.recorded) recoveryRecords.push(knockoutRecord(touch.contract, touch.ts, touch.price))
      }
    }

    let backfilled = 0
    const commitBackfilledOutcome = (outcome) => {
      outcome.backfilled = true
      recoveryRecords.push(outcome)
      addOutcomes([outcome])
      backfilled++
    }

    // Fell due during the downtime with no recorded mark, but still inside the
    // lag allowance: live evaluation settles it against a fresh price or expires it.
    const lateWindows = []
    for (const { prediction, windowMs, targetTs, settlementTs, exitPrice, expired } of elapsed) {
      if (expired) recoveryRecords.push(buildExpiredRecord(prediction, WINDOW_LABELS[windowMs]))
      if (exitPrice == null && !expired) {
        lateWindows.push({ prediction, targetTs, evaluate: () => evaluateOutcome(prediction, windowMs), label: WINDOW_LABELS[windowMs] })
        continue
      }
      if (exitPrice == null || settlementTs == null) continue
      const outcome = buildOutcomeRecord(prediction, windowMs, exitPrice, {
        ts: new Date(settlementTs).toISOString(),
      })
      commitBackfilledOutcome(outcome)
    }

    for (const { prediction, windowMs } of pending) {
      const targetTs = Date.parse(prediction.ts) + windowMs
      scheduleEvaluation(
        prediction,
        targetTs,
        () => evaluateOutcome(prediction, windowMs),
        WINDOW_LABELS[windowMs],
      )
    }

    for (const { prediction, settlementTs, exitPrice, expired, knockout } of contractRecovery.elapsed) {
      if (expired) recoveryRecords.push(buildExpiredRecord(prediction, 'contract'))
      if (exitPrice == null && !expired) {
        registerContract(prediction)
        continue
      }
      if (exitPrice == null || settlementTs == null) continue
      const outcome = buildContractOutcomeRecord(prediction, exitPrice, {
        ts: new Date(settlementTs).toISOString(),
        knockout,
      })
      if (!outcome) continue
      commitBackfilledOutcome(outcome)
    }

    for (const { prediction } of contractRecovery.pending) {
      registerContract(prediction)
    }

    for (const { prediction, targetTs, evaluate, label } of lateWindows) {
      scheduleEvaluation(prediction, targetTs, evaluate, label)
    }

    const pendingCount = pending.length + contractRecovery.pending.length + lateWindows.length
    if (backfilled > 0 || pendingCount > 0) {
      scorecardLogger.info(`ℹ️ 📊 Scorecard restart recovery: backfilled=${backfilled} elapsed outcomes, rescheduled=${pendingCount} pending windows`, {
        action: 'restart-recovery',
        backfilled,
        rescheduled: pendingCount,
      })
    }

    // Backfilled outcomes settled before journal records loaded after them. The
    // streak and ring eviction both read array order.
    sortBySettlement(outcomeBuffer)
    sortBySettlement(contractOutcomes)
    trimOutcomeBuffer()
    trimRing(contractOutcomes, CONTRACT_BUFFER_SIZE)
    outcomeVersion++

    totalPredictions = predictions
    totalSkipped = skipped
    lastPrediction = null
    let latestPredictionTs = -Infinity
    for (const { prediction, ts } of recoveryJournal.predictions) {
      if (ts < latestPredictionTs) continue
      latestPredictionTs = ts
      lastPrediction = predictionSummary(prediction)
    }

    // Resume the recorded blend so restarting does not jump to the target weights.
    const weightSnapshot = allRecords.reduce((latest, record) => {
      if (record.type !== 'weights' || !INDICATORS.every(ind => Number.isFinite(record.weights?.[ind]) && record.weights[ind] > 0)) return latest
      const ts = Date.parse(record.ts)
      return ts <= now && ts >= (latest?.ts ?? -Infinity) ? { ts, weights: record.weights } : latest
    }, null)
    adaptiveWeights = weightSnapshot?.weights ?? { ...BASE_WEIGHTS }
    lastWeightUpdateTs = weightSnapshot?.ts ?? -Infinity
    if (!weightSnapshot && outcomeBuffer.length > 0) updateAdaptiveWeights(false)

    // Paper book lives in updown-state.json. Do not rebuild it from the
    // scorecard journal — a 0-lot reset would otherwise come back as a
    // historical position.

    scorecardLogger.info(`ℹ️ 📊 Scorecard loaded history outcomes=${loaded} predictions=${predictions} skipped=${skipped} files=${recentFiles.length}`, {
      action: 'load-history',
      outcomes: loaded,
      predictions,
      skipped,
      files: recentFiles.length,
    })
    return recoveryRecords
  }

  /**
   * Start auto-sampling predictions at the configured interval
   * @param {Function} computeSignals - Function that returns signal engine output
   */
  /**
   * Prune scorecard JSONL files older than retentionDays
   * @param {number} [retentionDays=SCORECARD_RETENTION_DAYS] - Number of days to keep
   */
  const pruneHistory = async (retentionDays = SCORECARD_RETENTION_DAYS) => {
    if (!existsSync(scorecardDir)) return
    const files = await readdir(scorecardDir)
    const jsonlFiles = files.filter(f => f.endsWith('.jsonl')).sort()
    if (jsonlFiles.length <= retentionDays) return

    const toDelete = jsonlFiles.slice(0, jsonlFiles.length - retentionDays)
    let deleted = 0
    const failures = []
    for (const file of toDelete) {
      try {
        await unlinkFile(path.join(scorecardDir, file))
        deleted++
      } catch (err) {
        failures.push(`${file}: ${err.message}`)
      }
    }
    retentionLogger.info(`ℹ️ 📊 Scorecard prune completed deleted=${deleted} failed=${failures.length} retentionDays=${retentionDays}`, {
      action: 'prune',
      deleted,
      failed: failures.length,
      retentionDays,
    })
    if (failures.length > 0) {
      throw new Error(`failed to delete ${failures.length} scorecard file(s): ${failures.join('; ')}`)
    }
  }

  const start = async (computeSignals) => {
    if (running) {
      computeSignalsFn = computeSignals
      return
    }
    running = true
    const generation = ++lifecycleGeneration
    computeSignalsFn = computeSignals

    // Prune old scorecard data on startup
    await pruneHistory().catch(err => retentionLogger.warn(`⚠️ 📊 Scorecard prune failed err=${err.message}`, { action: 'prune', error: err.message }))
    if (!running || generation !== lifecycleGeneration) return

    // An append from before a stop() may still be running; hydrate after it lands.
    const settled = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), appendSettleWaitMs)
      appendsSettled(scorecardDir).then(() => { clearTimeout(timer); resolve(true) })
    })
    if (!settled) scorecardLogger.warn(`⚠️ 📊 Scorecard journal append still running after ${appendSettleWaitMs}ms; hydrating without it`, { action: 'load-history' })
    if (!running || generation !== lifecycleGeneration) return

    // Hydrate from disk and emit initial metrics
    const recoveryRecords = await loadHistory(generation).catch(err => scorecardLogger.warn(`⚠️ 📊 Scorecard history load failed err=${err.message}`, {
      action: 'load-history',
      error: err.message,
    })) || []
    if (!running || generation !== lifecycleGeneration) return
    if (recoveryRecords.length > 0) persistBatch(recoveryRecords)
    if (outcomeBuffer.length > 0 || contractOutcomes.length > 0) {
      io.to('updown').emit('updown:scorecard', getMetrics())
    }

    sampleInterval = setInterval(() => {
      if (!computeSignalsFn) return
      const now = Date.now()
      // De-dup: if a signal_change was recorded within DEDUP_WINDOW_MS, skip this sample
      if (now - lastSampleTs < DEDUP_WINDOW_MS) return
      lastSampleTs = now
      // computeSignalsFn/recordPrediction are synchronous; a throw here would
      // crash the process from the interval callback.
      try {
        // null: the caller has no trustworthy signal yet (e.g. candles still seeding).
        const sampled = computeSignalsFn()
        if (sampled) recordPrediction(sampled, 'interval')
      } catch (err) {
        scorecardLogger.warn(`⚠️ 📊 Scorecard sample failed err=${err.message}`, {
          action: 'sample',
          error: err.message,
        })
      }
    }, SAMPLE_INTERVAL_MS)

    // Daily prune of old scorecard files (every 24h)
    pruneTimer = setInterval(() => pruneHistory(SCORECARD_RETENTION_DAYS).catch(err => retentionLogger.warn(`⚠️ 📊 Scorecard prune failed err=${err.message}`, { action: 'prune', error: err.message })), 24 * 60 * 60 * 1000)

    scorecardLogger.info('ℹ️ 📊 Scorecard started interval=60s windows=[1m,5m,15m,1h] primary=[1m,5m] upOnly=true', {
      action: 'start',
      intervalMs: SAMPLE_INTERVAL_MS,
    })
  }

  /**
   * Stop the scorecard, clearing all pending timeouts
   */
  const stop = () => {
    running = false
    lifecycleGeneration++
    if (sampleInterval) {
      clearInterval(sampleInterval)
      sampleInterval = null
    }
    if (pruneTimer) {
      clearInterval(pruneTimer)
      pruneTimer = null
    }
    for (const t of pendingTimeouts) {
      clearTimeout(t)
    }
    pendingTimeouts.clear()
    pendingContracts.clear()
    knockedOutContracts.clear()
    computeSignalsFn = null
    scorecardLogger.info(`ℹ️ 📊 Scorecard stopped predictions=${totalPredictions} evaluated=${outcomeBuffer.length}`, {
      action: 'stop',
      predictions: totalPredictions,
      evaluated: outcomeBuffer.length,
    })
  }

  /**
   * Forget every outcome, tally and pending prediction, and start the adaptive
   * weights from the engine defaults again: a price source switch archived the
   * journal this history came from.
   */
  const resetHistory = () => {
    for (const t of pendingTimeouts) clearTimeout(t)
    pendingTimeouts.clear()
    pendingContracts.clear()
    knockedOutContracts.clear()
    clearOutcomes()
    totalPredictions = 0
    totalSkipped = 0
    lastPrediction = null
    countedFlushEntries.clear()
    lastWeightUpdateTs = -Infinity
    lastSampleTs = 0
    lastEmitTs = -Infinity
    adaptiveWeights = { ...BASE_WEIGHTS }
  }

  return { recordPrediction, recordPerpFill, observePrice, getMetrics, start, stop, resetHistory }
}

module.exports = {
  createScorecard,
  SCORECARD_DIR,
  recordSource,
  computeAdaptiveWeights,
  emptyTrainingCounts,
  tallyTrainingOutcome,
  trainingMetricsFromCounts,
  evaluateContractOutcome,
  buildContractOutcomeRecord,
  pendingContractEntry,
  tallyHistory,
  dedupeScorecardRecords,
  evaluateDirection,
  getDirection,
  buildOutcomeRecord,
  collectRecoveryJournal,
  classifyUnsettledWindows,
  planContractRecovery,
  addToHourTally,
  hourTallyAccuracy,
  PRIMARY_WINDOWS,
  WINDOW_MS,
  ALL_TFS,
  scorecardDirection,
  JOURNAL_WRITE_LABEL,
}
