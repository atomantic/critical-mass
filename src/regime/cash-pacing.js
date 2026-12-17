// @ts-check
/**
 * Cash pacing rules: how buys shrink and space out as cash runs low in a
 * downtrend. Pure: no I/O, no logging. The caller decides when they apply
 * (an uptrend bypasses them). An unknown or null level uses Moderate's values.
 */

const { roundUSDC } = require('./volatility-utils');

/** @typedef {import('./trend-level').Level} Level */
/** @typedef {import('../types').MacroRegimeMode} MacroRegimeMode */

const DAY_MS = 86_400_000;
const LADDER_SHARE = { conservative: 0.25, moderate: 0.4, aggressive: 1, maximum: 1 };

/** @param {number|null|undefined} n @returns {n is number} */
const isFiniteNumber = (n) => typeof n === 'number' && Number.isFinite(n);
/** @param {number} n */
const clamp01 = (n) => Math.min(1, Math.max(0, n));

/**
 * Fraction of the fund's cash already used, 0..1. Takes the larger of the
 * allocation against the cap and the shortfall of spendable cash (plus cash
 * held by resting orders) against the cap. Missing spendable means the cap
 * alone; an unusable cap means fully used.
 * @param {{cap: number, allocated: number, spendable: number|null|undefined, restingHolds: number}} input
 * @returns {number}
 */
const computeUsedCash = ({ cap, allocated, spendable, restingHolds }) => {
  if (!isFiniteNumber(cap) || cap <= 0) return 1;
  if (!isFiniteNumber(allocated)) return 1;
  const capUsed = allocated / cap;
  if (!isFiniteNumber(spendable)) return clamp01(capUsed);
  const available = spendable + (isFiniteNumber(restingHolds) ? restingHolds : 0);
  return clamp01(Math.max(capUsed, 1 - available / cap));
};

/**
 * Reactive size multiplier for the level at the given used-cash fraction.
 * @param {Level|null} level
 * @param {number} used
 * @returns {number}
 */
const pacedMultiplier = (level, used) => {
  if (level === 'aggressive' || level === 'maximum') return 1;
  const r = 1 - (isFiniteNumber(used) ? clamp01(used) : 1);
  return level === 'conservative' ? Math.pow(r, 1.5) : r;
};

/**
 * Share of remaining cash one ladder may use.
 * @param {Level|null} level
 * @returns {number}
 */
const ladderShare = (level) => (level && level in LADDER_SHARE ? LADDER_SHARE[level] : LADDER_SHARE.moderate);

/**
 * Macro multiplier to use so that result x liquidityFactor <= 1. Never raises
 * it; a multiplier of 0 stays 0.
 * @param {number} macroSizeMult
 * @param {number} liquidityFactor
 * @returns {number}
 */
const boostLimitedMult = (macroSizeMult, liquidityFactor) => {
  if (macroSizeMult <= 0 || !(liquidityFactor > 0) || !Number.isFinite(liquidityFactor)) return macroSizeMult;
  return Math.min(macroSizeMult, 1 / liquidityFactor);
};

/**
 * While pacing is on, MARKUP's shrinking multiplier (strictly between 0 and 1)
 * is lifted to 1. 0 still pauses entries; other modes are unchanged.
 * @param {MacroRegimeMode} mode
 * @param {number} sizeMult
 * @returns {number}
 */
const uptrendMacroMult = (mode, sizeMult) => (mode === 'MARKUP' && sizeMult > 0 && sizeMult < 1 ? 1 : sizeMult);

/**
 * How much to stretch waits when the paced order is raised to the minimum.
 * @param {number} desiredUsdc - Paced size before the minimum applies
 * @param {number} minUsdc
 * @returns {number} At least 1; Infinity when desiredUsdc <= 0; 1 for a non-finite input
 */
const intervalStretch = (desiredUsdc, minUsdc) => {
  if (!isFiniteNumber(desiredUsdc) || !isFiniteNumber(minUsdc)) return 1;
  return desiredUsdc > 0 ? Math.max(1, minUsdc / desiredUsdc) : Infinity;
};

/**
 * Stretched wait, capped at the larger of 24 hours and the configured wait.
 * A stretch that is not above 1 (NaN included) leaves the wait unchanged.
 * @param {number} ms
 * @param {number} stretch
 * @returns {number}
 */
const stretchedInterval = (ms, stretch) => (ms > 0 && stretch > 1 ? Math.min(ms * stretch, Math.max(DAY_MS, ms)) : ms);

/**
 * A reactive entry's size request after Cash Pacing, and how much to stretch
 * its waits. Desired size = sizer size x macro x pace. Only a size pacing cut
 * below the minimum order is raised to it (one that rounds to nothing without
 * pacing stays nothing). The stretch is the minimum's stretch over the stretch
 * the unpaced size already had, so a size below the minimum for other reasons
 * keeps its normal wait and only the pacing part waits longer.
 * @param {{sizeUsdc: number, sizeMult: number, paceMult: number, minSize: number}} input
 * @returns {{request: {sizeUsdc: number, sizeMult: number}, stretch: number}}
 */
const pacedEntryRequest = ({ sizeUsdc, sizeMult, paceMult, minSize }) => {
  const unpacedUsdc = sizeUsdc * sizeMult;
  const pacedUsdc = unpacedUsdc * paceMult;
  const raised = paceMult < 1 && roundUSDC(unpacedUsdc) > 0 && pacedUsdc < minSize;
  return {
    request: raised ? { sizeUsdc: minSize, sizeMult: 1 } : { sizeUsdc, sizeMult: sizeMult * paceMult },
    stretch: raised ? intervalStretch(pacedUsdc, minSize) / intervalStretch(unpacedUsdc, minSize) : 1,
  };
};

module.exports = {
  computeUsedCash, pacedMultiplier, ladderShare, boostLimitedMult,
  uptrendMacroMult, intervalStretch, stretchedInterval, pacedEntryRequest,
};
