// @ts-check
/**
 * Replay of aggressiveness rules on past daily prices. Pure: no I/O.
 *
 * Compares three ways of choosing the level, all starting on the same day
 * with the same cash:
 * - 'fixed-moderate': always Moderate, no Cash Pacing.
 * - 'old-suggestion': follows the removed depression-score suggestion, no Cash Pacing.
 * - 'new': Auto-follow of the trend recommendation (with its cash adjustment)
 *   and Cash Pacing, using the same rules as the live engine.
 *
 * The model is deliberately simple and the same for every mode:
 * - Day d's level is decided from closes before day d and the cash used at
 *   the end of day d - 1; it is not changed during the day.
 * - Buys are spaced by the level's `maxIntervalMs` (the slowest the engine
 *   buys), or `minIntervalMs` (the fastest) with `waitKey`, stretched by
 *   pacing, on a clock that carries over between days. Every buy that falls
 *   inside a day is priced at that day's close.
 * - Each buy is sized as live in HARVEST: the position sizer's base size and
 *   liquidity (averaging-down) factor against the average cost of what is
 *   held, then Cash Pacing ('new' only), then the minimum order, the
 *   one-third-of-remaining rule and the cap. No macro multiplier (1).
 * - A lot sells whole at +1.5% on the first later day whose high reaches it.
 *   Sales of a day are booked before its buys, so their proceeds can fund them.
 *   Proceeds return to cash; the cap limits the cost of what is held, so
 *   profit is reused up to the cap.
 * - Cash left is the cap minus the cost of what is held, as a share of the cap.
 */

const { AGGRESSIVENESS_LEVELS, REGIME_DEFAULTS } = require('../../shared/regime-fields.mjs');
const { computeTrendLevel, createCashGate, trendIsUp, trendIsDown, MIN_CLOSES } = require('./trend-level');
const { computeUsedCash, pacedMultiplier, pacedEntryRequest, stretchedInterval, boostLimitedMult } = require('./cash-pacing');
const { computeDepressionScore } = require('./depression-score');
const { sizeEntry, floorToCent } = require('./regime-pure-helpers');
const { createPositionSizer } = require('./position-sizer');

/** @typedef {import('./trend-level').Level} Level */
/** @typedef {'fixed-moderate'|'old-suggestion'|'new'} ReplayMode */
/** @typedef {{timestamp: number, close: number, high?: number}} DailyCandle */
/** @typedef {'maxIntervalMs'|'minIntervalMs'} WaitKey */
/** @typedef {{harvestScale: number, liquidityFactorCap: number, divergenceScalePct: number}} SizerSettings */
/**
 * @typedef {object} ReplayDay
 * @property {string} date
 * @property {Level} level - The level the fund buys at that day
 * @property {Level|null} trendLevel - 'new' only: the trend level before the cash adjustment
 * @property {Level|null} trendTarget - 'new' only: the trend table result
 * @property {number} buys
 * @property {number} pacedBuys - Buys Cash Pacing made smaller or slower
 * @property {number} cashLeftPct - At the end of the day
 */

const DAY_MS = 86_400_000;
const TAKE_PROFIT = 0.015;
// The live long-term store holds at least a year; the depression score uses
// at least 60 days of it (macro-regime.js).
const MIN_STORE_DAYS = 365;
const MIN_SCORE_WINDOW_DAYS = 60;
const MODES = ['fixed-moderate', 'old-suggestion', 'new'];
const WAIT_KEYS = ['maxIntervalMs', 'minIntervalMs'];

/**
 * The removed depression-score suggestion (commit 2c03e5aa), kept only for
 * this comparison: the highest level whose threshold the score reaches.
 */
const OLD_SUGGESTION_THRESHOLDS = /** @type {const} */ ([
  { level: 'maximum', min: 0.75 },
  { level: 'aggressive', min: 0.50 },
  { level: 'moderate', min: 0.25 },
]);

/** @param {number} score @returns {Level} */
const oldSuggestedLevel = (score) => OLD_SUGGESTION_THRESHOLDS.find((t) => score >= t.min)?.level ?? 'conservative';

/** @param {number} ms */
const dateOf = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * Candles with a usable close, oldest first, one per timestamp (the last wins).
 * @param {DailyCandle[]} candles
 * @returns {DailyCandle[]}
 */
const cleanCandles = (candles) => {
  const byTs = new Map();
  for (const c of candles) {
    if (Number.isFinite(c?.timestamp) && Number.isFinite(c.close) && c.close > 0) byTs.set(c.timestamp, c);
  }
  return [...byTs.values()].sort((a, b) => a.timestamp - b.timestamp);
};

/**
 * The candles a live engine would hold at the start of day `d`: completed
 * days inside the trailing window.
 * @param {DailyCandle[]} candles
 * @param {number} d
 * @param {number} windowDays
 */
const windowBefore = (candles, d, windowDays) => {
  const cutoff = candles[d].timestamp - windowDays * DAY_MS;
  let start = d;
  while (start > 0 && candles[start - 1].timestamp >= cutoff) start--;
  return candles.slice(start, d);
};

/**
 * @param {{
 *   candles: DailyCandle[], cap: number, baseSize: number, minSize: number,
 *   presets: Record<string, Record<string, number>>, mode: ReplayMode, lookbackDays?: number,
 *   sizer?: Partial<SizerSettings>, waitKey?: WaitKey,
 * }} input - `candles` must be completed days only; `lookbackDays` is the fund's
 *   longTermLookbackDays; `sizer` the fund's sizing settings (shipped defaults otherwise)
 */
const replayAggressiveness = ({
  candles: rawCandles, cap, baseSize, minSize, presets, mode, lookbackDays = 365, sizer: sizerSettings = {}, waitKey = 'maxIntervalMs',
}) => {
  if (!MODES.includes(mode)) throw new Error(`Unknown replay mode: ${mode}`);
  if (!WAIT_KEYS.includes(waitKey)) throw new Error(`Unknown wait: ${waitKey}`);
  if (!(cap > 0) || !(baseSize > 0) || !(minSize > 0)) throw new Error('cap, baseSize and minSize must be positive');
  for (const level of AGGRESSIVENESS_LEVELS) {
    if (!(presets?.[level]?.[waitKey] > 0)) throw new Error(`The ${level} preset has no ${waitKey}`);
  }
  // The live position sizer, in HARVEST (regime scaling is not modelled).
  const sizer = createPositionSizer('replay', /** @type {any} */ ({
    harvestScale: sizerSettings.harvestScale ?? REGIME_DEFAULTS.harvestScale,
    liquidityFactorCap: sizerSettings.liquidityFactorCap ?? REGIME_DEFAULTS.liquidityFactorCap,
    divergenceScalePct: sizerSettings.divergenceScalePct ?? REGIME_DEFAULTS.divergenceScalePct,
    baseSizeUsdc: baseSize,
    maxUsdcDeployed: cap,
  }));
  const candles = cleanCandles(rawCandles);
  if (candles.length < MIN_CLOSES) throw new Error(`Not enough daily history: ${candles.length} of ${MIN_CLOSES} days`);

  const storeDays = Math.max(MIN_STORE_DAYS, lookbackDays);
  const scoreDays = Math.max(MIN_SCORE_WINDOW_DAYS, lookbackDays);
  const trendAt = (/** @type {number} */ d) => computeTrendLevel(windowBefore(candles, d, storeDays), candles[d].timestamp);

  // Every mode starts on the first day the trend can be computed.
  let first = MIN_CLOSES;
  while (first < candles.length && !trendAt(first).ready) first++;
  if (first >= candles.length) {
    throw new Error(`Not enough daily history: no day has ${MIN_CLOSES} recent daily closes before it`);
  }

  const gate = createCashGate();
  let cash = cap;
  let heldCost = 0;
  let heldQty = 0;
  let heldLots = 0;
  /** @type {{day: number, price: number, qty: number, cost: number, count: number}[]} One group per buying day */
  let lots = [];
  let lastBuyAt = -Infinity;
  let buys = 0;
  let sells = 0;
  let spentUsd = 0;
  let soldCost = 0;
  let realizedProfit = 0;
  let longestSold = 0;
  let minCashLeftPct = 100;
  let cashLeftPct = 100;
  let cashLeftSum = 0;
  let daysBelow10Pct = 0;
  /** @type {ReplayDay[]} */
  const daily = [];
  /** @type {string|null} */
  let firstDayBelow10Pct = null;
  /** @type {Level|null} */
  let level = null;
  /** @type {Level|null} */
  let startLevel = null;
  /** @type {{date: string, close: number, from: Level|null, to: Level}[]} */
  const changes = [];
  const daysAtLevel = Object.fromEntries(AGGRESSIVENESS_LEVELS.map((l) => [l, 0]));

  const usedCash = () => computeUsedCash({ cap, allocated: heldCost, spendable: cash, restingHolds: 0 });

  for (let d = first; d < candles.length; d++) {
    const candle = candles[d];
    const previous = candles[d - 1];

    // 1. The day's level, from closes before today and yesterday's cash.
    let uptrend = false;
    let downtrend = false;
    /** @type {Level|null} */
    let trendLevel = null;
    /** @type {Level|null} */
    let trendTarget = null;
    /** @type {Level|null} */
    let next = level;
    if (mode === 'fixed-moderate') {
      next = 'moderate';
    } else if (mode === 'old-suggestion') {
      const score = computeDepressionScore(previous.close, /** @type {any} */ (windowBefore(candles, d, scoreDays)));
      if (score.ready) next = oldSuggestedLevel(score.score);
    } else {
      const trend = trendAt(d);
      if (trend.ready) {
        uptrend = trendIsUp(trend);
        downtrend = trendIsDown(trend);
        trendLevel = trend.level;
        trendTarget = trend.target;
        next = gate(/** @type {Level} */ (trend.level), usedCash(), uptrend).level;
      }
    }
    // With no reading (only possible after a gap in the data), hold the level.
    const dayLevel = next ?? 'moderate';
    if (startLevel === null) startLevel = dayLevel;
    else if (dayLevel !== level) changes.push({ date: dateOf(previous.timestamp), close: previous.close, from: level, to: dayLevel });
    level = dayLevel;
    daysAtLevel[dayLevel]++;

    // 2. Sales: lots from earlier days whose take-profit the day's high reaches.
    const high = Number.isFinite(candle.high) ? Math.max(/** @type {number} */ (candle.high), candle.close) : candle.close;
    lots = lots.filter((lot) => {
      if (lot.day >= d || high < lot.price * (1 + TAKE_PROFIT)) return true;
      const proceeds = lot.qty * lot.price * (1 + TAKE_PROFIT);
      cash += proceeds;
      heldCost -= lot.cost;
      heldQty -= lot.qty;
      heldLots -= lot.count;
      soldCost += lot.cost;
      realizedProfit += proceeds - lot.cost;
      sells += lot.count;
      longestSold = Math.max(longestSold, Math.round((candle.timestamp - candles[lot.day].timestamp) / DAY_MS));
      return false;
    });
    if (lots.length === 0) {
      // Drop float residue.
      heldCost = 0;
      heldQty = 0;
    }

    // 3. Buys at the close, one per (stretched) wait, each sized afresh:
    // the average cost moves with every buy.
    const pacing = mode === 'new';
    const plan = () => {
      const sizing = sizer.calculateEntrySize({
        regime: 'HARVEST', cycleBuys: heldLots, totalCostBasis: heldCost,
        currentPrice: candle.close, avgCostBasis: heldQty > 0 ? heldCost / heldQty : 0,
      });
      // As regime-entry.js pacedMacroSizeMult with a macro multiplier of 1.
      const sizeMult = pacing && downtrend ? boostLimitedMult(1, sizing.factors.liquidityFactor) : 1;
      const paceMult = pacing && !uptrend ? pacedMultiplier(dayLevel, usedCash()) : 1;
      return { paceMult, ...pacedEntryRequest({ sizeUsdc: sizing.sizeUsdc, sizeMult, paceMult, minSize }) };
    };
    const wait = (/** @type {{stretch: number}} */ p) => stretchedInterval(presets[dayLevel][waitKey], p.stretch);
    const dayEnd = candle.timestamp + DAY_MS;
    let p = plan();
    let at = Math.max(lastBuyAt + wait(p), candle.timestamp);
    let bought = { qty: 0, cost: 0, count: 0 };
    let pacedBuys = 0;
    while (at < dayEnd) {
      const size = sizeEntry({
        sizing: { sizeUsdc: p.request.sizeUsdc }, macroMult: { sizeMult: p.request.sizeMult }, minSize,
        remainingBudget: floorToCent(Math.max(0, cap - heldCost)),
      });
      if (size <= 0) break;
      bought = { qty: bought.qty + size / candle.close, cost: bought.cost + size, count: bought.count + 1 };
      cash -= size;
      heldCost += size;
      heldQty += size / candle.close;
      heldLots++;
      if (p.paceMult < 1) pacedBuys++;
      spentUsd += size;
      buys++;
      lastBuyAt = at;
      p = plan();
      at = lastBuyAt + wait(p);
    }
    if (bought.count > 0) lots.push({ day: d, price: candle.close, ...bought });

    cashLeftPct = Math.min(100, Math.max(0, (1 - heldCost / cap) * 100));
    minCashLeftPct = Math.min(minCashLeftPct, cashLeftPct);
    cashLeftSum += cashLeftPct;
    if (cashLeftPct < 10) {
      daysBelow10Pct++;
      if (firstDayBelow10Pct === null) firstDayBelow10Pct = dateOf(candle.timestamp);
    }
    daily.push({
      date: dateOf(candle.timestamp), level: dayLevel, trendLevel, trendTarget,
      buys: bought.count, pacedBuys, cashLeftPct,
    });
  }

  const last = candles[candles.length - 1];
  const heldValue = heldQty * last.close;
  const oldestOpen = lots.length ? Math.round((last.timestamp - candles[lots[0].day].timestamp) / DAY_MS) : 0;
  const totalValue = cash + heldValue;
  return {
    mode,
    from: dateOf(candles[first].timestamp),
    to: dateOf(last.timestamp),
    days: candles.length - first,
    startCash: cap,
    startLevel: /** @type {Level} */ (startLevel),
    changes,
    daysAtLevel,
    minCashLeftPct,
    finalCashLeftPct: cashLeftPct,
    avgCashLeftPct: cashLeftSum / daily.length,
    daysBelow10PctShare: daysBelow10Pct / daily.length,
    firstDayBelow10Pct,
    buys,
    sells,
    spentUsd,
    soldCost,
    realizedProfit,
    heldLots,
    heldQty,
    heldCost,
    heldValue,
    cash,
    totalValue,
    totalReturnPct: (totalValue / cap - 1) * 100,
    // Still held when an open lot is at least as old as the longest sold one.
    longestHold: { days: Math.max(longestSold, oldestOpen), open: lots.length > 0 && oldestOpen >= longestSold },
    daily,
  };
};

module.exports = { replayAggressiveness, oldSuggestedLevel };
