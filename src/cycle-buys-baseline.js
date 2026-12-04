// @ts-check
/**
 * Cycle-buys baseline (#2487).
 *
 * positionState.cycleBuys counts buy orders in the current cycle. Boot,
 * reconcile and recalc re-derive it from the fill ledger, which still holds
 * every buy of the cycle. A time-based auto-reset (risk-manager
 * checkCycleBuysLimit -> shouldReset) zeroes the counter without starting a new
 * ledger cycle, so a re-derive would silently undo it. The reset therefore
 * records `cycleBuysBaseline = { cycleId, count }`: the ledger's buy count at
 * reset time. Re-derivation subtracts it while the ledger is still in that
 * cycle, and ignores it once the cycle has turned over.
 */

/**
 * @typedef {{cycleId: string|null, count: number}} CycleBuysBaseline
 * @typedef {{cycleBuysBaseline?: CycleBuysBaseline|null}} BaselineHolder
 * @typedef {{getCurrentCycleId: () => string|null, getCurrentCycleAllBuysCount: () => number}} CycleBuysLedger
 */

/**
 * Cycle buys as the ledger sees them, net of any auto-reset baseline recorded
 * for the ledger's current cycle.
 * @param {BaselineHolder} positionState
 * @param {CycleBuysLedger} fillLedger
 * @returns {number}
 */
const deriveCycleBuys = (positionState, fillLedger) => {
  const allBuys = fillLedger.getCurrentCycleAllBuysCount();
  const baseline = positionState.cycleBuysBaseline;
  if (!baseline || baseline.cycleId == null || baseline.cycleId !== fillLedger.getCurrentCycleId()) return allBuys;
  const count = Number(baseline.count);
  return Number.isFinite(count) ? Math.max(0, allBuys - count) : allBuys;
};

/**
 * Record the time-based auto-reset: the counter reads 0 now and keeps
 * excluding every buy already in the ledger's current cycle.
 * @param {BaselineHolder & {cycleBuys: number}} positionState
 * @param {CycleBuysLedger} fillLedger
 */
const applyCycleBuysAutoReset = (positionState, fillLedger) => {
  positionState.cycleBuysBaseline = {
    cycleId: fillLedger.getCurrentCycleId(),
    count: fillLedger.getCurrentCycleAllBuysCount(),
  };
  positionState.cycleBuys = 0;
};

/**
 * Drop the baseline when a new cycle starts.
 * @param {BaselineHolder} positionState
 */
const clearCycleBuysBaseline = (positionState) => {
  positionState.cycleBuysBaseline = null;
};

/**
 * Follow a recalc's cycle renumbering so the baseline keeps naming the cycle
 * it was recorded in.
 * @param {BaselineHolder} positionState
 * @param {Object<string, string>|undefined} idMap
 * @returns {boolean} Whether the baseline changed
 */
const remapCycleBuysBaseline = (positionState, idMap) => {
  const baseline = positionState.cycleBuysBaseline;
  if (!baseline || typeof baseline.cycleId !== 'string' || !idMap) return false;
  if (!Object.prototype.hasOwnProperty.call(idMap, baseline.cycleId)) return false;
  const next = idMap[baseline.cycleId];
  if (next === baseline.cycleId) return false;
  positionState.cycleBuysBaseline = { ...baseline, cycleId: next };
  return true;
};

module.exports = { deriveCycleBuys, applyCycleBuysAutoReset, clearCycleBuysBaseline, remapCycleBuysBaseline };
