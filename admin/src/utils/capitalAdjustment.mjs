// Pure capital-adjustment math for RegimeDashboard's "Available capital"
// form (issue #701).
//
// handleCapitalAdjust turns the operator's typed "available" figure into a
// depositedCapital/maxUsdcDeployed delta, then silently clamped the computed
// values to their valid minimums (depositedCapital: 0 or >= 100;
// maxUsdcDeployed: >= 1000) while the toast reported the full, unclamped
// delta the operator typed — so the UI said one thing while the server
// received (and the APY denominator used) another.
//
// This module computes the raw (unclamped) values and reports when they
// would actually need clamping, so the caller can block the save with an
// explicit error instead of silently rewriting the numbers. Writing exactly
// 0 for depositedCapital is the intentional "auto-derive" sentinel (see
// regime-engine.js's config.depositedCapital handling) and is never blocked.

const EPSILON = 1e-6
const closeEnough = (a, b) => Math.abs(a - b) < EPSILON

/**
 * Budget room before the display clamp. Available capital is shown as $0 once
 * the open position costs more than max, so the form must use this headroom
 * (negative when over max) or a typed target never clears the deficit.
 * @param {{availableCapital?: number, deployedInPosition?: number, maxUsdcDeployed?: number}|null|undefined} apy
 * @returns {number}
 */
export function capitalHeadroom(apy) {
  const max = Number(apy?.maxUsdcDeployed)
  const deployed = Number(apy?.deployedInPosition)
  if (Number.isFinite(max) && Number.isFinite(deployed)) return max - deployed
  const shown = Number(apy?.availableCapital)
  return Number.isFinite(shown) ? shown : 0
}

/**
 * Dollars the open position sits above the spending cap. Zero when deployed
 * capital was not reported, so a missing field is not treated as an overage.
 * @param {{availableCapital?: number, deployedInPosition?: number, maxUsdcDeployed?: number}|null|undefined} apy
 * @returns {number}
 */
export function overMaxAmount(apy) {
  if (!Number.isFinite(Number(apy?.deployedInPosition)) || !Number.isFinite(Number(apy?.maxUsdcDeployed))) return 0
  const room = capitalHeadroom(apy)
  return room < -0.005 ? -room : 0
}

/**
 * @param {{availableCapital?: number, capitalBasis?: number, deployedInPosition?: number, maxUsdcDeployed?: number}} apy
 * @param {number} newAvailable - the operator's typed target "available capital"
 * @returns {{ok: false, error: string} |
 *   {ok: true, noop: true, delta: 0} |
 *   {ok: true, noop: false, delta: number, updates: {depositedCapital: number, maxUsdcDeployed: number}}}
 */
export function computeCapitalAdjustment(apy, newAvailable) {
  if (typeof newAvailable !== 'number' || Number.isNaN(newAvailable)) {
    return { ok: false, error: 'Enter a valid positive number' }
  }

  const currentAvailable = capitalHeadroom(apy)
  const delta = newAvailable - currentAvailable
  if (Math.abs(delta) < 0.01) {
    return { ok: true, noop: true, delta: 0 }
  }
  if (newAvailable < 0) {
    return { ok: false, error: 'Enter a valid positive number' }
  }

  const currentDeposited = apy?.capitalBasis
  if (!Number.isFinite(currentDeposited)) {
    return { ok: false, error: 'Deposited capital is unavailable. Refresh fund status and try again.' }
  }
  // eslint-disable-next-line no-restricted-syntax -- apy totals, not a regime setting default
  const currentMax = apy?.maxUsdcDeployed || 0
  const rawDeposited = currentDeposited + delta
  const rawMax = currentMax + delta

  const clampedDeposited = rawDeposited < 100 ? 0 : rawDeposited
  if (!closeEnough(clampedDeposited, rawDeposited)) {
    return {
      ok: false,
      error: `Would set deposited capital to $${rawDeposited.toFixed(2)} — must be $0 (auto-derive) or at least $100. Adjust to a smaller change or drop all the way to $0.`,
    }
  }

  const clampedMax = Math.max(1000, rawMax)
  if (!closeEnough(clampedMax, rawMax)) {
    return {
      ok: false,
      error: `Would drop max deployed capital to $${rawMax.toFixed(2)} — the minimum is $1000.`,
    }
  }

  return {
    ok: true,
    noop: false,
    delta,
    updates: { depositedCapital: rawDeposited, maxUsdcDeployed: rawMax },
  }
}
