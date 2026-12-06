// @ts-check
/**
 * Single precedence rule for a fund's principal (operator deposits, excluding
 * profits), shared by the APY calculator and the drawdown guard so ROI/APY
 * and drawdown equity always use the same denominator.
 *
 * Order: engine-tracked positionState.depositedCapital (kept current by
 * updateConfig deposits/withdrawals and DCA conversions) > config.depositedCapital
 * (fund-creation seed / explicit operator override) > legacy originalCapital.
 * Returns 0 when nothing explicit is tracked; callers fall back to
 * Math.max(0, roundUSDC(maxUsdcDeployed − realizedPnL)).
 *
 * @param {{ depositedCapital?: number, originalCapital?: number }} [positionState]
 * @param {{ depositedCapital?: number }} [config]
 * @returns {number}
 */
const resolveDepositedCapital = (positionState, config) => {
  if (Number(positionState?.depositedCapital) > 0) return Number(positionState?.depositedCapital);
  if (Number(config?.depositedCapital) > 0) return Number(config?.depositedCapital);
  if (Number(positionState?.originalCapital) > 0) return Number(positionState?.originalCapital);
  return 0;
};

module.exports = { resolveDepositedCapital };
