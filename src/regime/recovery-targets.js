// @ts-check
// Pure planner for Recovery Targets: stranding, from-scratch targets, tracking, reshape caps,
// collapse grouping, hand-back and daily EMAs. No I/O; time comes in as `now`.
const { RECOVERY_LEVEL_NAMES } = require('../../shared/recovery-sources.mjs');
const { calculateEMA } = require('./volatility-utils');

/** @typedef {'ema200h'|'ema20d'|'ema50d'} RecoveryLevelName */
/** @typedef {RecoveryLevelName|'floor'} RecoverySource */
/** @typedef {{ source: RecoverySource, targetPrice: number, strandedAt: number, updatedAt: number, reshapePending?: true }} RecoveryState */
/** @typedef {{ ema200h: number|null, ema20d: number|null, ema50d: number|null, asOf?: number|null }} RecoveryLevels */
/** @typedef {{kind: 'none'} | {kind: 'adopt', recovery: RecoveryState} | {kind: 'replace', recovery: RecoveryState|null}} RecoveryAction */
/** @typedef {{ source: RecoverySource, targetPrice: number }} RecoveryPick */

/** @param {unknown} v @returns {v is number} */
const isAvailable = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** @param {{longTermBiasEnabled?: boolean}} config @returns {RecoveryLevelName[]} */
const expectedRecoveryLevels = (config) =>
  config?.longTermBiasEnabled === false ? ['ema200h'] : [...RECOVERY_LEVEL_NAMES];

/** @param {RecoveryLevels|null|undefined} levels @param {readonly RecoveryLevelName[]} names */
const hasLevels = (levels, names) => !!levels && names.every((n) => isAvailable(levels[n]));

/** @param {RecoveryLevels|null|undefined} levels */
const anyLevel = (levels) => RECOVERY_LEVEL_NAMES.some((n) => isAvailable(levels?.[n]));

/** @param {{avgPrice: number, lastPrice: number, strandedPct: number}} p */
const isStranded = ({ avgPrice, lastPrice, strandedPct }) =>
  lastPrice > 0 && avgPrice > 0 && lastPrice <= avgPrice * (1 - strandedPct / 100);

/** @param {RecoveryLevels|null|undefined} levels @param {number} floor @returns {RecoveryPick} */
const pickFromScratch = (levels, floor) => {
  /** @type {RecoveryPick|null} */
  let best = null;
  for (const name of RECOVERY_LEVEL_NAMES) {
    const price = levels?.[name];
    if (isAvailable(price) && price >= floor && (!best || price < best.targetPrice)) {
      best = { source: name, targetPrice: price };
    }
  }
  return best || { source: 'floor', targetPrice: floor };
};

/** Clamp a pick to the floor, labelling it 'floor' when clamped. @param {RecoveryPick} pick @param {number} floor @returns {RecoveryPick} */
const clampToFloor = (pick, floor) => (pick.targetPrice < floor ? { source: 'floor', targetPrice: floor } : pick);

/** @param {{recovery: RecoveryState, levels: RecoveryLevels|null, floor: number}} p @returns {RecoveryPick} */
const trackTarget = ({ recovery, levels, floor }) => {
  // The "never rises" member goes first so it wins price ties — except when the
  // body's own EMA has sunk below the floor and the target already sits at or
  // below the floor, so the stale EMA label transitions cleanly to 'floor'.
  const own = recovery.source === 'floor' ? null : levels?.[recovery.source];
  const ownBelowFloor = isAvailable(own) && own < floor;
  /** @type {RecoveryPick[]} */
  const candidates = [{ source: ownBelowFloor && recovery.targetPrice <= floor ? 'floor' : recovery.source, targetPrice: recovery.targetPrice }];
  if (recovery.source === 'floor') {
    candidates.push({ source: 'floor', targetPrice: floor });
  } else if (isAvailable(own)) {
    candidates.push(ownBelowFloor ? { source: 'floor', targetPrice: floor } : { source: recovery.source, targetPrice: own });
  }
  for (const name of RECOVERY_LEVEL_NAMES) {
    const price = levels?.[name];
    if (isAvailable(price) && price >= floor) candidates.push({ source: name, targetPrice: price });
  }
  const lowest = candidates.reduce((a, b) => (b.targetPrice < a.targetPrice ? b : a));
  return clampToFloor(lowest, floor);
};

/** @param {number} price @param {number} restingPrice @param {number} stepPct */
const isWithinStep = (price, restingPrice, stepPct) => Math.abs(price - restingPrice) <= restingPrice * stepPct / 100;

/** @param {number} nextPrice @param {number} restingPrice @param {number} stepPct */
const isRetargetStep = (nextPrice, restingPrice, stepPct) => nextPrice <= restingPrice * (1 - stepPct / 100);

/** Recompute a pending reshape under its cap. @param {RecoveryState} recovery @param {RecoveryLevels|null} levels @param {number} floor @returns {RecoveryPick} */
const recomputeReshape = (recovery, levels, floor) => {
  const fs = pickFromScratch(levels, floor);
  const capped = fs.targetPrice <= recovery.targetPrice ? fs : { source: recovery.source, targetPrice: recovery.targetPrice };
  return clampToFloor(capped, floor);
};

/**
 * @param {{recovery?: RecoveryState|null, avgPrice: number, lastPrice: number, levels: RecoveryLevels|null,
 *   expected: readonly RecoveryLevelName[], floor: number, strandedPct: number, now: number}} p
 * @returns {{targetPrice: number, recovery: RecoveryState}|null}
 */
const planRecoveryTp = ({ recovery, avgPrice, lastPrice, levels, expected, floor, strandedPct, now }) => {
  if (!recovery) {
    if (!hasLevels(levels, expected) || !isStranded({ avgPrice, lastPrice, strandedPct })) return null;
    const fs = pickFromScratch(levels, floor);
    return { targetPrice: fs.targetPrice, recovery: { source: fs.source, targetPrice: fs.targetPrice, strandedAt: now, updatedAt: now } };
  }
  if (recovery.reshapePending) {
    if (!hasLevels(levels, expected)) return { targetPrice: Math.max(floor, recovery.targetPrice), recovery };
    const pick = recomputeReshape(recovery, levels, floor);
    return { targetPrice: pick.targetPrice, recovery: { source: pick.source, targetPrice: pick.targetPrice, strandedAt: recovery.strandedAt, updatedAt: now } };
  }
  if (floor <= recovery.targetPrice) return { targetPrice: recovery.targetPrice, recovery };
  return { targetPrice: floor, recovery: { ...recovery, source: 'floor', targetPrice: floor, updatedAt: now } };
};

/**
 * @param {{recovery?: RecoveryState|null, avgPrice: number, restingTpPrice: number, lastPrice: number, levels: RecoveryLevels|null,
 *   expected: readonly RecoveryLevelName[], floor: number, strandedPct: number, retargetPct: number, now: number}} p
 * @returns {RecoveryAction}
 */
const decideRecoveryAction = ({ recovery, avgPrice, restingTpPrice, lastPrice, levels, expected, floor, strandedPct, retargetPct, now }) => {
  if (!recovery) {
    if (!hasLevels(levels, expected) || !isStranded({ avgPrice, lastPrice, strandedPct })) return { kind: 'none' };
    const fs = pickFromScratch(levels, floor);
    if (isWithinStep(fs.targetPrice, restingTpPrice, retargetPct)) {
      return { kind: 'adopt', recovery: { source: fs.source, targetPrice: restingTpPrice, strandedAt: now, updatedAt: now } };
    }
    return { kind: 'replace', recovery: null };
  }
  if (recovery.reshapePending) {
    if (!hasLevels(levels, expected)) return { kind: 'none' };
    const pick = recomputeReshape(recovery, levels, floor);
    if (isWithinStep(pick.targetPrice, restingTpPrice, retargetPct)) {
      return { kind: 'adopt', recovery: { source: pick.source, targetPrice: restingTpPrice, strandedAt: recovery.strandedAt, updatedAt: now } };
    }
    return { kind: 'replace', recovery: null };
  }
  const next = trackTarget({ recovery, levels, floor });
  if (isRetargetStep(next.targetPrice, restingTpPrice, retargetPct)) {
    return { kind: 'replace', recovery: { ...recovery, source: next.source, targetPrice: next.targetPrice, updatedAt: now } };
  }
  const ownLevel = recovery.source === 'floor' ? null : levels?.[recovery.source];
  if (isAvailable(ownLevel) && ownLevel < floor && next.source === 'floor') {
    return { kind: 'adopt', recovery: { ...recovery, source: 'floor', targetPrice: restingTpPrice, updatedAt: now } };
  }
  return { kind: 'none' };
};

/** @param {Array<RecoveryState|null|undefined>} recoveries @param {number} now @returns {RecoveryState|null} */
const reshapeRecovery = (recoveries, now) => {
  const states = recoveries.filter((r) => !!r);
  if (!states.length) return null;
  const top = states.reduce((a, b) => (b.targetPrice > a.targetPrice ? b : a));
  return {
    source: top.source,
    targetPrice: top.targetPrice,
    strandedAt: Math.min(...states.map((r) => r.strandedAt)),
    updatedAt: now,
    reshapePending: true,
  };
};

/** @param {{recovery?: RecoveryState}} body @param {number} now */
const markReshaped = (body, now) => {
  if (body.recovery) body.recovery = { ...body.recovery, reshapePending: true, updatedAt: now };
};

/**
 * @param {Array<{id: string, costBasis: number, tpOrderId?: string|null, manualTpPct?: number, recovery?: RecoveryState}>} bodies
 * @returns {{source: RecoveryLevelName, targetId: string, mergeIds: string[]}|null}
 */
const pickCollapseGroup = (bodies) => {
  /** @type {Map<RecoveryLevelName, typeof bodies>} */
  const groups = new Map();
  for (const b of bodies) {
    const r = b.recovery;
    if (!b.tpOrderId || b.manualTpPct != null || !r || r.reshapePending || r.source === 'floor') continue;
    const list = groups.get(r.source) || [];
    list.push(b);
    groups.set(r.source, list);
  }
  /** @type {{source: RecoveryLevelName, members: typeof bodies, lowest: number}|null} */
  let best = null;
  for (const [source, members] of groups) {
    if (members.length < 2) continue;
    const lowest = Math.min(...members.map((m) => m.recovery?.targetPrice ?? Infinity));
    if (!best || lowest < best.lowest) best = { source, members, lowest };
  }
  if (!best) return null;
  const target = best.members.reduce((a, b) =>
    (b.costBasis > a.costBasis || (b.costBasis === a.costBasis && b.id < a.id) ? b : a));
  const mergeIds = best.members.filter((m) => m !== target).sort((a, b) => a.costBasis - b.costBasis).map((m) => m.id);
  return { source: best.source, targetId: target.id, mergeIds };
};

/**
 * Convert each stranded body to a manual target at its resting price (mutates).
 * @param {Array<{avgPrice: number, tpOrderId?: string|null, tpPrice?: number, manualTpPct?: number, recovery?: RecoveryState}>} bodies
 * @returns {number}
 */
const handBackRecoveryBodies = (bodies) => {
  let count = 0;
  for (const body of bodies) {
    if (!body.recovery) continue;
    const price = body.tpOrderId && (body.tpPrice ?? 0) > 0 ? /** @type {number} */ (body.tpPrice) : body.recovery.targetPrice;
    body.manualTpPct = (price / body.avgPrice - 1) * 100;
    delete body.recovery;
    count++;
  }
  return count;
};

/** @param {Array<{close: number}>} candles @returns {{ema20d: number|null, ema50d: number|null}} */
const computeDailyRecoveryEmas = (candles) => {
  /** @param {number} period */
  const ema = (period) => {
    if (candles.length < period) return null;
    const v = calculateEMA(candles, period);
    return v > 0 ? v : null;
  };
  return { ema20d: ema(20), ema50d: ema(50) };
};

module.exports = {
  expectedRecoveryLevels,
  hasLevels,
  anyLevel,
  isStranded,
  pickFromScratch,
  trackTarget,
  isWithinStep,
  isRetargetStep,
  planRecoveryTp,
  decideRecoveryAction,
  reshapeRecovery,
  markReshaped,
  pickCollapseGroup,
  handBackRecoveryBodies,
  computeDailyRecoveryEmas,
};
