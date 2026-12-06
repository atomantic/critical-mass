// @ts-check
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

module.exports = { resolveDepositedCapital };
