// @ts-check
/**
 * Published-signal stability: persistence + hysteresis so 5s threshold
 * kisses do not print BUY/SELL, while a real clip stays printed through fade.
 *
 * Pure functions. The signal engine holds state across computeSignals calls;
 * Date.now (patched in backtests) is the clock.
 */

const MIN_ENTER_MS = 60_000
const MIN_EXIT_MS = 15_000
const EXIT_BUY_SCORE = 12
const EXIT_SELL_SCORE = -12

const BUY_SIDE = new Set(['BUY', 'STRONG_BUY'])
const SELL_SIDE = new Set(['SELL', 'STRONG_SELL'])

const isBuy = (t) => BUY_SIDE.has(t)
const isSell = (t) => SELL_SIDE.has(t)

/** @typedef {{publishedType: string, publishedAt: number, pendingType: string|null, pendingSince: number}} StabilityState */
/** @typedef {{type: string, state: StabilityState}} StabilityResult */

/** @returns {StabilityState} */
const createStabilityState = () => ({
  publishedType: 'NEUTRAL',
  publishedAt: 0,
  pendingType: null,
  pendingSince: 0,
})

/**
 * ATR-scaled signal thresholds for classification and score clamping.
 * @param {number} atrRatio
 */
const dynamicThresholdsFor = (atrRatio) => {
  if (atrRatio < 0.7) {
    const t = Math.max(0, (0.7 - atrRatio) / 0.7)
    return { neutralThreshold: 15 + t * 7, strongThreshold: 30 + t * 8 }
  }
  if (atrRatio > 1.5) {
    const t = Math.min(1, (atrRatio - 1.5) / 1.5)
    return { neutralThreshold: 15 - t * 3, strongThreshold: 30 - t * 5 }
  }
  return { neutralThreshold: 15, strongThreshold: 30 }
}

/** @param {number} atrRatio */
const neutralThresholdFor = (atrRatio) => dynamicThresholdsFor(atrRatio).neutralThreshold

/**
 * Tick-momentum may amplify a published directional type, but must not
 * shove a HOLD score across the BUY/SELL line.
 * @param {string} publishedType
 * @param {number} _rawScore
 * @param {number} boostedScore
 * @param {number} atrRatio
 * @returns {number}
 */
const clampScoreToExistingType = (publishedType, _rawScore, boostedScore, atrRatio) => {
  if (isBuy(publishedType) || isSell(publishedType)) return boostedScore
  const thr = neutralThresholdFor(atrRatio)
  if (boostedScore > thr) return thr
  if (boostedScore < -thr) return -thr
  return boostedScore
}

/**
 * Tick-momentum must not *create* a direction from HOLD, or *cancel* one
 * into HOLD, and must not flip BUY↔SELL across the stabilizer. Direction
 * changes belong to hysteresis; ticks may only adjust same-side strength.
 * @param {string} typeBefore
 * @param {string} typeAfter
 * @returns {string}
 */
const preventTickCreatedSignal = (typeBefore, typeAfter) => {
  const beforeDir = isBuy(typeBefore) ? 'buy' : isSell(typeBefore) ? 'sell' : 'none'
  const afterDir = isBuy(typeAfter) ? 'buy' : isSell(typeAfter) ? 'sell' : 'none'
  if (beforeDir === 'none' && afterDir !== 'none') return typeBefore || 'NEUTRAL'
  if (beforeDir !== afterDir) return typeBefore
  if (typeBefore === 'NO_TRADE_ZONE' && afterDir === 'none') return 'NO_TRADE_ZONE'
  return typeAfter
}

/**
 * @param {string} target
 * @param {number} minMs
 * @param {StabilityState} state
 * @param {number} now
 * @param {(type: string) => StabilityResult} publish
 * @param {string} [publishedType]
 * @param {string} [confirmType]
 * @returns {StabilityResult}
 */
const confirmPending = (target, minMs, state, now, publish, publishedType = state.publishedType, confirmType = target) => {
  const pendingSince = state.pendingType === target ? state.pendingSince : now
  if (now - pendingSince >= minMs) return publish(confirmType)
  return {
    type: publishedType,
    state: { publishedType, publishedAt: state.publishedAt, pendingType: target, pendingSince },
  }
}

/**
 * Transition handler for when the published signal is BUY (or STRONG_BUY).
 * Manages exit to SELL/NEUTRAL and continuation as BUY/STRONG_BUY.
 * @param {string} rawType
 * @param {number} score
 * @param {number} now
 * @param {StabilityState} state
 * @param {(type: string) => StabilityResult} publish
 * @param {boolean} [trendGateOpen]
 * @returns {StabilityResult}
 */
const transitionFromBuyState = (rawType, score, now, state, publish, trendGateOpen = true) => {
  // A raw SELL is an EXIT path — do not dump to HOLD just because score is red,
  // unless the higher-TF trend gate already closed (never linger in BUY against a closed gate).
  if (isSell(rawType)) {
    const bridge = trendGateOpen ? state.publishedType : 'NEUTRAL'
    return confirmPending('SELL', MIN_EXIT_MS, state, now, publish, bridge)
  }
  if (!isBuy(rawType)) {
    // Exit BUY immediately when the higher-TF trend gate closes or score collapses.
    if (!trendGateOpen || score < EXIT_BUY_SCORE) return publish('NEUTRAL')
    return confirmPending('NEUTRAL', MIN_ENTER_MS, state, now, publish)
  }
  return {
    type: rawType,
    state: { publishedType: rawType, publishedAt: state.publishedAt, pendingType: null, pendingSince: 0 },
  }
}

/**
 * Transition handler for when the published signal is SELL (or STRONG_SELL).
 * Manages exit to BUY/NEUTRAL and continuation as SELL.
 * @param {string} rawType
 * @param {number} score
 * @param {number} now
 * @param {StabilityState} state
 * @param {(type: string) => StabilityResult} publish
 * @returns {StabilityResult}
 */
const transitionFromSellState = (rawType, score, now, state, publish) => {
  if (isBuy(rawType)) {
    return confirmPending('BUY', MIN_ENTER_MS, state, now, publish, state.publishedType, rawType)
  }
  if (!isSell(rawType)) {
    if (score > EXIT_SELL_SCORE) return publish('NEUTRAL')
    return confirmPending('NEUTRAL', MIN_EXIT_MS, state, now, publish)
  }
  return {
    type: 'SELL',
    state: { publishedType: 'SELL', publishedAt: state.publishedAt, pendingType: null, pendingSince: 0 },
  }
}

/**
 * Transition handler for when the published signal is NEUTRAL or HOLD.
 * Manages pending entry into BUY or SELL states.
 * @param {string} rawType
 * @param {number} now
 * @param {StabilityState} state
 * @param {(type: string) => StabilityResult} publish
 * @returns {StabilityResult}
 */
const transitionFromNeutralState = (rawType, now, state, publish) => {
  const bridge = state.publishedType === 'NO_TRADE_ZONE' ? 'NO_TRADE_ZONE' : 'NEUTRAL'
  if (isBuy(rawType)) {
    return confirmPending('BUY', MIN_ENTER_MS, state, now, publish, bridge, rawType)
  }
  if (isSell(rawType)) {
    return confirmPending('SELL', MIN_EXIT_MS, state, now, publish, bridge, rawType)
  }

  return {
    type: 'NEUTRAL',
    state: { publishedType: 'NEUTRAL', publishedAt: state.publishedAt, pendingType: null, pendingSince: 0 },
  }
}

/**
 * @param {{rawType: string, score: number, now: number, trendGateOpen?: boolean}} input
 * @param {StabilityState} [prev]
 * @returns {StabilityResult}
 */
const stabilizeSignal = (input, prev) => {
  const rawType = input?.rawType || 'NEUTRAL'
  const score = Number.isFinite(input?.score) ? input.score : 0
  const now = Number.isFinite(input?.now) ? input.now : 0
  const trendGateOpen = input?.trendGateOpen !== false
  const state = prev || createStabilityState()
  const published = state.publishedType || 'NEUTRAL'

  const publish = (type) => ({
    type,
    state: { publishedType: type, publishedAt: now, pendingType: null, pendingSince: 0 },
  })

  if (rawType === 'NO_TRADE_ZONE') return publish('NO_TRADE_ZONE')
  // Urgent crash exits publish immediately; STRONG_BUY entries still require MIN_ENTER_MS persistence.
  if (rawType === 'STRONG_SELL') return publish(rawType)

  if (isBuy(published)) return transitionFromBuyState(rawType, score, now, state, publish, trendGateOpen)
  if (isSell(published)) return transitionFromSellState(rawType, score, now, state, publish)
  return transitionFromNeutralState(rawType, now, state, publish)
}

module.exports = {
  createStabilityState,
  stabilizeSignal,
  preventTickCreatedSignal,
  clampScoreToExistingType,
  neutralThresholdFor,
  dynamicThresholdsFor,
  MIN_ENTER_MS,
  MIN_EXIT_MS,
  EXIT_BUY_SCORE,
  EXIT_SELL_SCORE,
}
