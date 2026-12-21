// @ts-check
/**
 * Long-term trend signal: recommended aggressiveness level from completed
 * daily closes. Pure: no I/O, no logging. The level is a fold over the candle
 * history (fast down, slow up), so the same candles always give the same answer.
 */
const { AGGRESSIVENESS_LEVELS } = require('../../shared/regime-fields.mjs');

/** @typedef {typeof AGGRESSIVENESS_LEVELS[number]} Level */
/** @typedef {{timestamp: number, close: number}} Candle */
/**
 * @typedef {object} TrendResult
 * @property {boolean} ready
 * @property {'short_history'|'stale'|null} reason
 * @property {Level|null} level - Fold result after the slow-up rule
 * @property {Level|null} target - Raw table result for the newest completed close
 * @property {{priceAbove200: boolean, sma50Above200: boolean, sma200Rising: boolean}|null} votes
 * @property {number|null} sma20
 * @property {number|null} sma50
 * @property {number|null} sma200
 * @property {number|null} distancePct - Close versus SMA200, in percent
 * @property {number|null} close
 * @property {number|null} asOf - Timestamp of the newest completed candle
 * @property {number} higherCloses - Consecutive closes with a target above the level
 */

const DAY_MS = 86_400_000;
const MIN_CLOSES = 220;
const CONFIRM_UP_CLOSES = 7;
const DEEP_BELOW = 0.9;
const GATE_ON = 0.75;
const GATE_OFF = 0.65;
const MAX_STALE_MS = 3 * DAY_MS;
const RISING_LOOKBACK = 20;
// Absorbs running-sum rounding so a close exactly 10% below SMA200 counts.
const BOUNDARY_EPSILON = 1e-9;

const notReady = (/** @type {'short_history'|'stale'} */ reason, /** @type {number|null} */ asOf = null) => /** @type {TrendResult} */ ({
  ready: false, reason, level: null, target: null, votes: null,
  sma20: null, sma50: null, sma200: null, distancePct: null, close: null, asOf, higherCloses: 0,
});

/**
 * @param {{priceAbove200: boolean, sma50Above200: boolean, sma200Rising: boolean}} votes
 * @param {boolean} deepBelow
 * @param {boolean} shortTermBullish
 * @returns {Level}
 */
const targetFor = (votes, deepBelow, shortTermBullish) => {
  const count = Number(votes.priceAbove200) + Number(votes.sma50Above200) + Number(votes.sma200Rising);
  if (count === 0 || deepBelow) return 'conservative';
  if (count < 3) return 'moderate';
  return shortTermBullish ? 'maximum' : 'aggressive';
};

/**
 * Candles with a finite, positive close and a finite timestamp, oldest first,
 * one per timestamp (the last wins).
 * @template {Candle} T
 * @param {T[]} candles
 * @returns {T[]}
 */
const usableCandles = (candles) => {
  /** @type {Map<number, T>} */
  const byTs = new Map();
  for (const c of candles) {
    if (Number.isFinite(c?.timestamp) && Number.isFinite(c.close) && c.close > 0) byTs.set(c.timestamp, c);
  }
  return [...byTs.values()].sort((a, b) => a.timestamp - b.timestamp);
};

/**
 * @param {Candle[]} candles
 * @param {number} nowMs
 * @returns {TrendResult}
 */
const computeTrendLevel = (candles, nowMs) => {
  const closes = usableCandles(candles).filter((c) => c.timestamp + DAY_MS <= nowMs);
  if (closes.length < MIN_CLOSES) return notReady('short_history');
  const asOf = closes[closes.length - 1].timestamp;
  if (asOf + DAY_MS < nowMs - MAX_STALE_MS) return notReady('stale', asOf);

  // prefix[i] = sum of the first i closes, so any window mean is O(1).
  const prefix = [0];
  for (const c of closes) prefix.push(prefix[prefix.length - 1] + c.close);
  const sma = (/** @type {number} */ end, /** @type {number} */ n) => (prefix[end + 1] - prefix[end + 1 - n]) / n;

  let level = /** @type {Level} */ ('conservative');
  let higherCloses = 0;
  /** @type {ReturnType<typeof evaluate>|null} */
  let last = null;
  const evaluate = (/** @type {number} */ i) => {
    const close = closes[i].close;
    const sma20 = sma(i, 20);
    const sma50 = sma(i, 50);
    const sma200 = sma(i, 200);
    const votes = {
      priceAbove200: close > sma200,
      sma50Above200: sma50 > sma200,
      sma200Rising: sma200 > sma(i - RISING_LOOKBACK, 200),
    };
    const deepBelow = close <= sma200 * DEEP_BELOW * (1 + BOUNDARY_EPSILON);
    const target = targetFor(votes, deepBelow, close > sma20 && sma20 > sma50);
    return { close, sma20, sma50, sma200, votes, target };
  };

  for (let i = MIN_CLOSES - 1; i < closes.length; i++) {
    last = evaluate(i);
    const t = AGGRESSIVENESS_LEVELS.indexOf(last.target);
    const l = AGGRESSIVENESS_LEVELS.indexOf(level);
    if (i === MIN_CLOSES - 1 || t < l) {
      level = last.target;
      higherCloses = 0;
    } else if (t === l) {
      higherCloses = 0;
    } else if (++higherCloses >= CONFIRM_UP_CLOSES) {
      level = AGGRESSIVENESS_LEVELS[l + 1];
      higherCloses = 0;
    }
  }

  const { close, sma20, sma50, sma200, votes, target } = /** @type {NonNullable<typeof last>} */ (last);
  return {
    ready: true, reason: null, level, target, votes, sma20, sma50, sma200,
    distancePct: (close / sma200 - 1) * 100, close, asOf, higherCloses,
  };
};

/**
 * Whether a trend reading is an uptrend (all 3 votes): low cash never lowers
 * the level and Cash Pacing does not slow buying.
 * @param {TrendResult|null} trend
 * @returns {boolean}
 */
const trendIsUp = (trend) => trend?.ready === true && (trend.target === 'aggressive' || trend.target === 'maximum');

/**
 * Whether a trend reading is a downtrend (target Conservative): Cash Pacing
 * caps the averaging-down boosts at 1.
 * @param {TrendResult|null} trend
 * @returns {boolean}
 */
const trendIsDown = (trend) => trend?.ready === true && trend.target === 'conservative';

/**
 * Cash adjustment with hysteresis: lowers the level one step once used cash
 * reaches GATE_ON, holds until it falls below GATE_OFF. An uptrend (3 votes)
 * never lowers the level and clears the gate. `peek(level, uptrend)` applies
 * the last state without stepping it, for a reading with no trustworthy
 * used-cash figure.
 *
 * The state is in memory, so after a restart `resume` restores the one case
 * it can infer: used cash where the gate holds (GATE_OFF up to GATE_ON), the
 * trend not up, and the fund exactly one level below the trend level, which
 * is where the gate left it. Call it once, before the first step.
 * @returns {((level: Level, used: number, uptrend: boolean) => {level: Level, lowered: boolean})
 *   & {peek: (level: Level, uptrend: boolean) => {level: Level, lowered: boolean},
 *      resume: (input: {current: Level|null, trendLevel: Level, used: number, uptrend: boolean}) => void}}
 */
const createCashGate = () => {
  let engaged = false;
  const apply = (/** @type {Level} */ level, /** @type {boolean} */ uptrend) => {
    const index = AGGRESSIVENESS_LEVELS.indexOf(level);
    if (uptrend || !engaged || index <= 0) return { level, lowered: false };
    return { level: AGGRESSIVENESS_LEVELS[index - 1], lowered: true };
  };
  const step = (/** @type {Level} */ level, /** @type {number} */ used, /** @type {boolean} */ uptrend) => {
    if (uptrend) engaged = false;
    else if (used >= GATE_ON) engaged = true;
    else if (used < GATE_OFF) engaged = false;
    return apply(level, uptrend);
  };
  const resume = (/** @type {{current: Level|null, trendLevel: Level, used: number, uptrend: boolean}} */ {
    current, trendLevel, used, uptrend,
  }) => {
    const oneBelow = current !== null
      && AGGRESSIVENESS_LEVELS.indexOf(current) === AGGRESSIVENESS_LEVELS.indexOf(trendLevel) - 1;
    if (!uptrend && used >= GATE_OFF && used < GATE_ON && oneBelow) engaged = true;
  };
  return Object.assign(step, { peek: apply, resume });
};

module.exports = { computeTrendLevel, usableCandles, createCashGate, trendIsUp, trendIsDown, MIN_CLOSES, CONFIRM_UP_CLOSES };
