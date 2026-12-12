// Pure capital-adjustment math for RegimeDashboard's "Available capital"
// form (issue #701).
//
// handleCapitalAdjust turns the operator's typed "available" figure into a
// depositedCapital/maxUsdcDeployed delta. It used to clamp the computed
// values silently while the toast reported the unclamped delta the operator
// typed, so the UI said one thing while the server received another.
//
// This module computes the raw values and blocks the save with an explicit
// error when they are out of range, using the bounds the settings accept
// (shared/regime-fields.mjs): deposited capital may be any amount from $0 up,
// and max deployed capital must stay above its minimum (a $0 max reads as
// "use the default"). Writing exactly 0 for depositedCapital is the
// intentional "auto-derive" sentinel (see regime-engine.js's
// config.depositedCapital handling).

import { MAX_USDC_DEPLOYED_MIN } from '../../../shared/regime-fields.mjs'

const EPSILON = 1e-6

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

  if (rawDeposited < -EPSILON) {
    return {
      ok: false,
      error: `Would set deposited capital to $${rawDeposited.toFixed(2)} — it cannot go below $0. Adjust to a smaller change.`,
    }
  }

  if (!(rawMax > MAX_USDC_DEPLOYED_MIN + EPSILON)) {
    return {
      ok: false,
      error: `Would drop max deployed capital to $${rawMax.toFixed(2)} — it must stay above $${MAX_USDC_DEPLOYED_MIN}.`,
    }
  }

  return {
    ok: true,
    noop: false,
    delta,
    updates: { depositedCapital: Math.max(0, rawDeposited), maxUsdcDeployed: rawMax },
  }
}
