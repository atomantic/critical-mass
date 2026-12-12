// @ts-check
const { roundUSDC } = require('../regime/volatility-utils');

/**
 * Single precedence rule for a fund's principal (operator deposits, excluding
 * profits), shared by the APY calculator and the drawdown guard so ROI/APY
 * and drawdown equity always use the same denominator.
 *
 * Order: engine-tracked positionState.depositedCapital (kept current by
 * updateConfig deposits/withdrawals and DCA conversions) > config.depositedCapital
 * (fund-creation seed / explicit operator override) > legacy originalCapital
 * (only when neither position nor config explicitly records depositedCapital,
 * so explicit 0 for auto-derive or principal withdrawn down to $0 is never
 * hijacked by stale originalCapital).
 * Returns 0 when nothing explicit is tracked; each caller applies its own
 * last-resort fallback (APY: Math.max(0, maxUsdcDeployed − realizedPnL),
 * drawdown: maxUsdcDeployed − realizedPnL).
 *
 * @param {{ depositedCapital?: number, originalCapital?: number }} [positionState]
 * @param {{ depositedCapital?: number }} [config]
 * @returns {number}
 */
const resolveDepositedCapital = (positionState, config) => {
  if (Number(positionState?.depositedCapital) > 0) return Number(positionState?.depositedCapital);
  if (Number(config?.depositedCapital) > 0) return Number(config?.depositedCapital);
  if (positionState?.depositedCapital == null
    && config?.depositedCapital == null
    && Number(positionState?.originalCapital) > 0) {
    return Number(positionState?.originalCapital);
  }
  return 0;
};

/** Most entries a fund's capitalHistory keeps; the oldest two merge past this. */
const CAPITAL_HISTORY_LIMIT = 32;

/**
 * Time-weighted average of the recorded principal over [startTime, now]
 * (#2920), so a late deposit or withdrawal does not rewrite the denominator of
 * the whole history. Each entry holds from its `at` until the next one; the
 * first extends back to startTime. Entries at 0 (auto-derive) carry no known
 * principal and are left out of the weighting.
 * Returns null when there is no history or nothing to weigh, so callers fall
 * back to the current principal exactly as before. The history is also set
 * aside when it no longer describes the fund: its newest entry is 0
 * (auto-derive, so it does not know the principal in effect), or differs from
 * `currentCapital` because something changed the principal without recording
 * it (a Convert DCA merge, the auto-derive rewrite at engine start).
 *
 * @param {Array<{at: number, depositedCapital: number}>|undefined} history
 * @param {number|null|undefined} startTime
 * @param {number} now
 * @param {number} [currentCapital] - Principal in effect now; omit to skip the agreement check
 * @returns {number|null}
 */
const averageDepositedCapital = (history, startTime, now, currentCapital) => {
  const start = Number(startTime);
  if (!Array.isArray(history) || history.length === 0 || !(start > 0) || !(now > start)) return null;
  const latest = Number(history[history.length - 1]?.depositedCapital);
  if (!(latest > 0)) return null;
  if (currentCapital !== undefined && Math.abs(latest - Number(currentCapital)) > 0.005) return null;
  let weighted = 0;
  let span = 0;
  history.forEach((entry, i) => {
    const capital = Number(entry?.depositedCapital);
    if (!(capital > 0)) return;
    const from = i === 0 ? start : Math.max(Number(entry.at) || start, start);
    const next = Number(history[i + 1]?.at);
    const to = Math.min(i + 1 < history.length && Number.isFinite(next) ? next : now, now);
    if (to <= from) return;
    weighted += capital * (to - from);
    span += to - from;
  });
  return span > 0 ? weighted / span : null;
};

/**
 * Record a change of the fund's principal on positionState.capitalHistory
 * (#2920). Appends only on an actual change, replaces the array rather than
 * mutating it, and keeps it at CAPITAL_HISTORY_LIMIT by merging the two oldest
 * entries into one holding their time-weighted capital, which leaves the
 * average unchanged. The first change also seeds the prior principal at
 * engineStartTime, so the period before the change is weighted too. Funds
 * with no change recorded have no history and keep today's behavior.
 *
 * @param {{ capitalHistory?: Array<{at: number, depositedCapital: number}>, engineStartTime?: number|null }} positionState
 * @param {number} prevCapital - principal in effect before the change (0 = auto-derive)
 * @param {number} nextCapital - principal after the change
 * @param {number} [now]
 * @returns {boolean} whether an entry was appended
 */
const recordCapitalChange = (positionState, prevCapital, nextCapital, now = Date.now()) => {
  if (!positionState || prevCapital === nextCapital) return false;
  const history = Array.isArray(positionState.capitalHistory) ? [...positionState.capitalHistory] : [];
  const start = Number(positionState.engineStartTime);
  if (history.length === 0 && prevCapital > 0 && start > 0 && start < now) {
    history.push({ at: start, depositedCapital: prevCapital });
  }
  history.push({ at: now, depositedCapital: nextCapital });
  if (history.length > CAPITAL_HISTORY_LIMIT) {
    const [a, b, c] = history;
    // The oldest entry holds from engineStartTime, as averageDepositedCapital weighs it.
    const heldA = a.depositedCapital > 0 ? b.at - (start > 0 ? Math.min(a.at, start) : a.at) : 0;
    const heldB = b.depositedCapital > 0 ? c.at - b.at : 0;
    const merged = heldA + heldB > 0
      ? (a.depositedCapital * heldA + b.depositedCapital * heldB) / (heldA + heldB)
      : 0;
    history.splice(0, 2, { at: a.at, depositedCapital: roundUSDC(merged) });
  }
  positionState.capitalHistory = history;
  return true;
};

module.exports = {
  resolveDepositedCapital, averageDepositedCapital, recordCapitalChange, CAPITAL_HISTORY_LIMIT,
};
