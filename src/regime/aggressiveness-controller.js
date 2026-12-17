// @ts-check
/**
 * Aggressiveness controller: one per regime engine.
 *
 * After every macro update it reads the wallet, folds the long-term trend
 * (trend-level.js) and the cash used (cash-pacing.js) into a recommended
 * level, and, when the fund's Auto-follow Recommendation is on, applies that
 * level's preset values in memory and in config.json (memory only in dry-run).
 * Otherwise it runs the sustained-divergence advisory.
 *
 * The sizing getters (`getLevel`, `getPaceMultiplier`, `getLadderShare`, ...)
 * run on every ticker, so they read only cached and in-memory values: the
 * level is recomputed in `refresh` and `onConfigUpdated`.
 *
 * Ordering: refreshes never overlap. After its one await (the wallet read) a
 * refresh stops if the engine is no longer running. The memory check, the
 * re-read of the saved config, the save and the memory update then run with no
 * await between them, and the save itself re-checks auto-follow under the
 * config write lock, so an operator's manual save always wins.
 */

const { AGGRESSIVENESS_LEVELS, presetValueMatches } = require('../../shared/regime-fields.mjs');
const { PRESET_KEYS, presetValueOf, detectLevelByValues } = require('../config/regime-preset-contract');
const { validateRegimeConfig } = require('../config/config-validator');
const { computeTrendLevel, createCashGate, trendIsUp, trendIsDown, MIN_CLOSES } = require('./trend-level');
const { computeUsedCash, pacedMultiplier, ladderShare } = require('./cash-pacing');
const { floorToCent } = require('./regime-pure-helpers');
const { isFiniteNumber } = require('../value-guards');

/** @typedef {import('./trend-level').Level} Level */
/** @typedef {import('./trend-level').TrendResult} TrendResult */

/**
 * @typedef {object} Recommendation
 * @property {Level|null} level - Recommended level after the cash adjustment; null while unavailable
 * @property {Level|null} trendLevel - Level from the trend alone (fast down, slow up)
 * @property {Level|null} target - Trend table result for the newest completed close
 * @property {boolean} cashLowered - The cash adjustment lowered the level one step
 * @property {string} reason - One sentence for the dashboard and the change event
 * @property {TrendResult['votes']} votes
 * @property {number|null} distancePct - Close versus SMA200, in percent
 * @property {number|null} sma50
 * @property {number|null} sma200
 * @property {number|null} asOf - Timestamp of the newest completed daily candle
 */

/**
 * @typedef {object} AggressivenessControllerDeps
 * @property {string} exchange
 * @property {string} pair
 * @property {boolean} isDryRun
 * @property {Record<string, any>} config - The engine's mutable regime config
 * @property {{info: (msg: string, data?: Object) => void, warn: (msg: string, data?: Object) => void}} logger
 * @property {Record<string, any>} fundEventData - Fund identity stamped on trade events
 * @property {() => Record<string, Record<string, number>>} getPresets - Global aggressiveness presets
 * @property {() => ({getDailyCandles: () => {timestamp: number, close: number}[]}|null)} getMacroRegime
 * @property {() => number} getAllocatedCapital
 * @property {() => number} getRestingHolds - Quote held by this fund's own resting buys
 * @property {() => Promise<number|null>} readSpendable - Wallet quote after fee headroom; null when unknown
 * @property {() => Record<string, any>} readSavedConfig - The fund's saved regime config
 * @property {(updates: Record<string, any>) => boolean} saveConfig - false when auto-follow was off on disk (nothing written)
 * @property {(type: string, exchange: string, message: string, data: Record<string, any>) => void} emitTradeEvent
 * @property {() => number} now
 * @property {() => boolean} isRunning - false once the engine has stopped
 */

const SUGGESTION_MIN_GAP_MS = 900_000;
const DEFAULT_MACRO_INTERVAL_MS = 300_000;

/** @param {unknown} value @returns {value is Level} */
const isLevel = (value) => AGGRESSIVENESS_LEVELS.includes(/** @type {any} */ (value));
/**
 * A level's display name; 'Custom' for a fund on no preset.
 * @param {string|null} level
 * @returns {string}
 */
const levelLabel = (level) => (level ? level.charAt(0).toUpperCase() + level.slice(1) : 'Custom');

/** @param {NonNullable<TrendResult['votes']>} votes */
const voteCount = (votes) => Number(votes.priceAbove200) + Number(votes.sma50Above200) + Number(votes.sma200Rising);

/**
 * Why the trend points where it does, without the level name.
 * @param {TrendResult} trend - A ready result
 * @returns {string}
 */
const explainTarget = (trend) => {
  const votes = voteCount(/** @type {NonNullable<TrendResult['votes']>} */ (trend.votes));
  const distance = /** @type {number} */ (trend.distancePct);
  switch (trend.target) {
    case 'conservative':
      return votes === 0 && distance > -10
        ? 'the long-term trend is down'
        : `price is ${Math.round(-distance)}% below its 200-day average`;
    case 'moderate': return `${votes} of 3 long-term trend signals are up`;
    case 'aggressive': return 'the long-term trend is up';
    default: return 'the trend is up on every timeframe';
  }
};

/**
 * Sustained-divergence advisory. State belongs to one fund. Requires the SAME
 * current/suggested pair continuously: flapping, missing data and long
 * observation gaps restart the dwell.
 */
const createAggressivenessAdvisory = () => {
  /** @type {{key: string, since: number, lastSeen: number, notified: boolean}|null} */
  let candidate = null;
  return {
    reset() { candidate = null; },
    /**
     * @param {{current: unknown, suggested: unknown, ready: boolean, hours?: number, now?: number, maxGapMs?: number}} input
     */
    observe({ current, suggested, ready, hours = 6, now = Date.now(), maxGapMs = SUGGESTION_MIN_GAP_MS }) {
      if (!ready || !isLevel(current) || !isLevel(suggested) || current === suggested) {
        candidate = null;
        return null;
      }
      const key = `${current}:${suggested}:${hours}`;
      if (!candidate || candidate.key !== key || now - candidate.lastSeen > maxGapMs || now < candidate.lastSeen) {
        candidate = { key, since: now, lastSeen: now, notified: false };
      }
      candidate.lastSeen = now;
      if (now - candidate.since < hours * 3600000) return null;
      const first = !candidate.notified;
      candidate.notified = true;
      return { id: `${key}:${candidate.since}`, currentLevel: current, suggestedLevel: suggested,
        since: candidate.since, hours, first };
    },
  };
};

/**
 * @param {AggressivenessControllerDeps} deps
 */
const createAggressivenessController = ({
  exchange, pair, isDryRun, config, logger, fundEventData,
  getPresets, getMacroRegime, getAllocatedCapital, getRestingHolds,
  readSpendable, readSavedConfig, saveConfig, emitTradeEvent, now, isRunning,
}) => {
  const cashGate = createCashGate();
  /** Whether the first wallet reading since this start has restored the cash gate */
  let gateResumed = false;
  const advisory = createAggressivenessAdvisory();
  /** @type {ReturnType<typeof advisory.observe>} */
  let suggestion = null;
  /** @type {number|null} Last wallet reading after fee headroom */
  let spendable = null;
  /** @type {TrendResult|null} */
  let trend = null;
  /** @type {Recommendation|null} */
  let recommendation = null;
  /** @type {string|null} The current auto-follow validation or save failure; logged once */
  let lastError = null;
  /** @type {number|null} When Auto-follow last changed this fund's level or preset values; the dashboard refetches the config on a change */
  let appliedAt = null;

  const isFollowing = () => config.aggressivenessAutoFollow === true;

  /** @returns {string|null} Why the switches are inactive, or null when active */
  const inactiveReason = () => {
    if (!config.macroEnabled || !getMacroRegime()) return 'Macro Regime is off';
    if (config.longTermBiasEnabled === false) return 'Long-Term Bias is off';
    return null;
  };
  const isActive = () => inactiveReason() === null;

  /**
   * The level the fund is on: a following fund's stored label names it (its
   * values may lag an edited preset until reapplied); otherwise detect by values.
   * @param {Record<string, Record<string, number>>} presets
   * @returns {Level|null}
   */
  const levelOf = (presets) => (isFollowing() && isLevel(config.aggressiveness)
    ? config.aggressiveness
    : detectLevelByValues(config, presets));

  let currentLevel = levelOf(getPresets());

  const getUsed = () => computeUsedCash({
    cap: config.maxUsdcDeployed,
    allocated: getAllocatedCapital(),
    spendable,
    restingHolds: getRestingHolds(),
  });

  const isPacing = () => config.autoAggressivenessEnabled === true && isActive();
  const isUptrend = () => isActive() && trendIsUp(trend);
  const isDowntrend = () => isActive() && trendIsDown(trend);
  const getPaceMultiplier = () => (!isPacing() || isUptrend() ? 1 : pacedMultiplier(currentLevel, getUsed()));
  const getLadderShare = () => (!isPacing() || isUptrend() ? 1 : ladderShare(currentLevel));
  /**
   * The part of a ladder budget (remaining cash after the cap and wallet
   * limits) one ladder may use, floored to the cent. The whole budget,
   * unchanged, when pacing does not apply.
   * @param {number} budget
   * @returns {number}
   */
  const pacedLadderBudget = (budget) => {
    const share = getLadderShare();
    return share >= 1 ? budget : floorToCent(budget * share);
  };

  /** @param {string} reason @param {number|null} [asOf] @returns {Recommendation} */
  const unavailable = (reason, asOf = null) => ({
    level: null, trendLevel: null, target: null, cashLowered: false, reason,
    votes: null, distancePct: null, sma50: null, sma200: null, asOf,
  });

  /**
   * @param {TrendResult} result
   * @param {boolean} ok - false when the macro update failed
   * @param {boolean} walletKnown - false when the wallet read failed: the cap-alone
   *   used figure must not step the cash gate, so its last state applies
   * @param {number} used
   * @returns {Recommendation}
   */
  const recommend = (result, ok, walletKnown, used) => {
    if (!ok) return unavailable('No recommendation: the latest market data update failed', result.asOf);
    if (!result.ready) {
      return result.reason === 'stale'
        ? unavailable('No recommendation: the newest daily close is more than 3 days old', result.asOf)
        : unavailable(`No recommendation yet: fewer than ${MIN_CLOSES} days of daily closes`);
    }
    const trendLevel = /** @type {Level} */ (result.level);
    // The gate starts released: on the first wallet reading since this start,
    // restore a lowering the fund still shows.
    if (walletKnown && !gateResumed) {
      gateResumed = true;
      cashGate.resume({ current: currentLevel, trendLevel, used, uptrend: trendIsUp(result) });
    }
    const gated = walletKnown
      ? cashGate(trendLevel, used, trendIsUp(result))
      : cashGate.peek(trendLevel, trendIsUp(result));
    let reason = `${levelLabel(gated.level)}: ${explainTarget(result)}`;
    if (AGGRESSIVENESS_LEVELS.indexOf(trendLevel) < AGGRESSIVENESS_LEVELS.indexOf(/** @type {Level} */ (result.target))) {
      reason += ' (waiting for the trend to hold)';
    }
    if (gated.lowered) {
      reason += walletKnown
        ? `, lowered one level because ${Math.round(used * 100)}% of cash is used`
        : ', lowered one level because most cash was used at the last wallet check';
    }
    return {
      level: gated.level, trendLevel, target: result.target, cashLowered: gated.lowered, reason,
      votes: result.votes, distancePct: result.distancePct, sma50: result.sma50, sma200: result.sma200, asOf: result.asOf,
    };
  };

  /** @param {string} error @param {Record<string, any>} data */
  const reportError = (error, data) => {
    if (error !== lastError) logger.warn(`⚠️ [${exchange}] Auto-follow on ${pair}: ${error}`, data);
    lastError = error;
  };

  /**
   * Auto-follow: put the fund on the recommended level, or keep it on its held
   * level's current preset values while there is no recommendation. Without a
   * wallet reading it may lower the level but raises it only in an uptrend.
   * Synchronous from the memory check to the memory update.
   * @param {Record<string, Record<string, number>>} presets
   * @param {boolean} walletKnown
   */
  const follow = (presets, walletKnown) => {
    if (!isFollowing()) {
      lastError = null;
      return;
    }
    // The stored label when it names a level, otherwise the level the values match.
    const held = levelOf(presets);
    let to = recommendation?.level ?? held;
    /** @type {string|null} The recommendation a missing wallet reading holds back */
    let heldRaise = null;
    if (!walletKnown && held && to && !trendIsUp(trend)
      && AGGRESSIVENESS_LEVELS.indexOf(to) > AGGRESSIVENESS_LEVELS.indexOf(held)) {
      to = held;
      const raise = /** @type {Recommendation} */ (recommendation);
      heldRaise = raise.reason;
      recommendation = { ...raise, reason: `${raise.reason} (waiting for a wallet balance)` };
    }
    const preset = to ? presets[to] : null;
    if (!to || !preset) {
      lastError = null; // No level to apply.
      return;
    }

    /** @type {Record<string, any>} */
    const updates = {};
    for (const key of PRESET_KEYS) {
      const value = preset[key];
      if (!isFiniteNumber(value)) continue;
      const current = presetValueOf(config, key);
      if (isFiniteNumber(current) && presetValueMatches(key, current, value)) continue;
      updates[key] = value;
    }
    if (config.aggressiveness !== to) updates.aggressiveness = to;
    if (Object.keys(updates).length === 0) {
      lastError = null;
      return;
    }

    /** @type {Record<string, any>} */
    const resulting = { aggressiveness: to };
    for (const key of PRESET_KEYS) {
      const value = updates[key] ?? presetValueOf(config, key);
      if (value !== undefined) resulting[key] = value;
    }
    const validation = validateRegimeConfig(resulting);
    if (!validation.valid) {
      reportError(`the ${levelLabel(to)} preset is invalid: ${validation.errors.join('; ')}`, { pair, to, errors: validation.errors });
      return;
    }

    const from = config.aggressiveness;
    // A held raise only gets here for a label that names no level: `to` is
    // then the level the values match.
    let reason = /** @type {Recommendation} */ (recommendation).reason;
    if (from === to) reason = `Reapplied the ${levelLabel(to)} preset values after the preset was edited`;
    else if (heldRaise) reason = `Kept ${levelLabel(to)}, the level its values match, until a wallet balance is read (recommended ${heldRaise})`;

    // No await from here to the memory update: an operator save that landed
    // before this read wins, and saveConfig re-checks under the write lock.
    try {
      if (readSavedConfig()?.aggressivenessAutoFollow !== true || (!isDryRun && saveConfig(updates) === false)) {
        lastError = null; // The operator turned Auto-follow off: nothing to do.
        return;
      }
    } catch (err) {
      reportError(`could not save ${levelLabel(to)}, level unchanged: ${err.message}`, { pair, to, error: err.message });
      return;
    }
    lastError = null;
    appliedAt = now();
    Object.assign(config, updates);
    currentLevel = levelOf(presets);
    logger.info(`🎚️ [${exchange}] Aggressiveness ${from} → ${to} (Auto-follow, ${pair}): ${reason}`,
      { pair, from, to, reason, keys: Object.keys(updates) });
    emitTradeEvent('aggressiveness_changed', exchange,
      `Aggressiveness changed automatically: ${isLevel(from) ? levelLabel(from) : String(from)} → ${levelLabel(to)}. ${reason}`,
      { ...fundEventData, from, to, reason });
  };

  const observeAdvisory = () => {
    if (isFollowing()) {
      advisory.reset();
      suggestion = null;
      return;
    }
    suggestion = advisory.observe({
      current: currentLevel,
      suggested: recommendation?.level,
      ready: Boolean(recommendation?.level),
      hours: config.aggressivenessSuggestionHours ?? 6,
      now: now(),
      maxGapMs: Math.max(SUGGESTION_MIN_GAP_MS, (config.macroUpdateIntervalMs || DEFAULT_MACRO_INTERVAL_MS) * 3),
    });
    if (suggestion?.first) {
      emitTradeEvent('aggressiveness_suggestion', exchange,
        `Advisory: the recommended aggressiveness is ${suggestion.suggestedLevel}; current ${suggestion.currentLevel} (stable for ${suggestion.hours}h). Apply manually to switch presets.`,
        { ...fundEventData, ...suggestion, reason: recommendation?.reason });
    }
  };

  const clear = () => {
    trend = null;
    recommendation = null;
    lastError = null;
    advisory.reset();
    suggestion = null;
  };

  /** @param {boolean} ok */
  const refreshOnce = async (ok) => {
    if (!isRunning()) return;
    if (!isActive()) {
      clear();
      return;
    }
    /** @type {number|null} */
    let reading = null;
    try {
      reading = await readSpendable();
    } catch {
      reading = null;
    }
    if (!isRunning()) return;
    // A failed or missing reading clears the cached one: the cap alone is used
    // for display and sizing, but does not step the cash gate.
    const walletKnown = isFiniteNumber(reading);
    spendable = walletKnown ? reading : null;
    const macro = getMacroRegime();
    if (!isActive() || !macro) {
      clear();
      return;
    }
    const presets = getPresets();
    currentLevel = levelOf(presets);
    // The daily trend has its own stale check and feeds the sizing getters even
    // when the (hourly) macro update failed; only the recommendation needs it.
    trend = computeTrendLevel(macro.getDailyCandles(), now());
    recommendation = recommend(trend, ok, walletKnown, getUsed());
    follow(presets, walletKnown);
    observeAdvisory();
  };

  /** @type {Promise<void>|null} */
  let running = null;
  /** @type {boolean|null} */
  let queued = null;

  /**
   * Run after every macro update; `ok` is false when that update failed.
   * Never runs two at once: a call during a refresh queues one more run
   * (the latest `ok` wins) and shares the returned promise.
   * @param {boolean} ok
   * @returns {Promise<void>}
   */
  const refresh = (ok) => {
    if (running) {
      queued = ok;
      return running;
    }
    running = (async () => {
      try {
        /** @type {boolean|null} */
        let next = ok;
        while (next !== null) {
          queued = null;
          await refreshOnce(next);
          next = queued;
        }
      } finally {
        running = null;
      }
    })();
    return running;
  };

  /** @param {number} amount - Wallet quote after fee headroom, from the entry code */
  const noteSpendable = (amount) => {
    spendable = isFiniteNumber(amount) ? amount : null;
  };

  /**
   * An order just placed now rests as a hold, which used cash counts on its
   * own, so the reading taken before it drops by the quote it holds.
   * @param {number} amount - Quote the placed order or rungs hold
   */
  const noteCommitted = (amount) => {
    if (spendable !== null && isFiniteNumber(amount) && amount > 0) spendable = Math.max(0, spendable - amount);
  };

  /** The last wallet reading after fee headroom, or null when there is none. No I/O. */
  const getSpendable = () => spendable;

  /** After the engine applies a config update or a dry-run reset. */
  const onConfigUpdated = () => {
    currentLevel = levelOf(getPresets());
    // A saved operator change starts a new observation period.
    advisory.reset();
    suggestion = null;
    if (!isActive()) clear();
  };

  const getStatus = () => ({
    active: isActive(),
    inactiveReason: inactiveReason(),
    currentLevel,
    recommendation: recommendation ? { ...recommendation } : null,
    used: getUsed(),
    autoFollow: isFollowing(),
    pacing: {
      enabled: config.autoAggressivenessEnabled === true,
      multiplier: getPaceMultiplier(),
      ladderShare: getLadderShare(),
    },
    lastError,
    appliedAt,
    advisory: isActive() && !isFollowing() ? suggestion : null,
  });

  return {
    refresh,
    noteSpendable,
    noteCommitted,
    getSpendable,
    onConfigUpdated,
    isPacing,
    getLevel: () => currentLevel,
    getUsed,
    isDowntrend,
    isUptrend,
    getPaceMultiplier,
    getLadderShare,
    pacedLadderBudget,
    getStatus,
  };
};

/**
 * What the entry and ladder code asks the controller.
 * @typedef {Pick<ReturnType<typeof createAggressivenessController>, 'isPacing'|'isUptrend'|'isDowntrend'|
 *   'getPaceMultiplier'|'pacedLadderBudget'|'getLevel'|'getSpendable'|'noteSpendable'|'noteCommitted'>} CashPacing
 */

/** @type {CashPacing} Cash Pacing off: full size, normal waits, the whole ladder budget. */
const NO_CASH_PACING = Object.freeze({
  isPacing: () => false,
  isUptrend: () => false,
  isDowntrend: () => false,
  getPaceMultiplier: () => 1,
  pacedLadderBudget: (/** @type {number} */ budget) => budget,
  getLevel: () => null,
  getSpendable: () => null,
  noteSpendable: () => {},
  noteCommitted: () => {},
});

module.exports = { createAggressivenessController, createAggressivenessAdvisory, NO_CASH_PACING, levelLabel };
