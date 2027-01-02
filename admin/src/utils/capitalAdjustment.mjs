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
import { isUsdQuote, quoteFormatters } from './format.mjs'

const EPSILON = 1e-6

/**
 * @param {number} value
 * @param {string} quoteCurrency
 * @param {{decimals?: number}} [options]
 * @returns {string}
 */
function formatBoundAmount(value, quoteCurrency, { decimals = 2 } = {}) {
  if (isUsdQuote(quoteCurrency)) {
    return `$${decimals === 0 ? value : value.toFixed(decimals)}`
  }
  return quoteFormatters(quoteCurrency).formatMoney(value, { decimals })
}

/**
 * @param {{availableCapital?: number, deployedInPosition?: number, maxUsdcDeployed?: number}|null|undefined} apy
 * @returns {number}
 */
function baselineAvailable(apy) {
  const max = apy?.maxUsdcDeployed
  const deployed = apy?.deployedInPosition
  if (typeof max === 'number' && Number.isFinite(max) && typeof deployed === 'number' && Number.isFinite(deployed)) {
    return max - deployed
  }
  const shown = apy?.availableCapital
  return typeof shown === 'number' && Number.isFinite(shown) ? shown : NaN
}

/**
 * Budget room before the display clamp. Available capital is shown as $0 once
 * the open position costs more than max, so the form must use this headroom
 * (negative when over max) or a typed target never clears the deficit.
 * @param {{availableCapital?: number, deployedInPosition?: number, maxUsdcDeployed?: number}|null|undefined} apy
 * @returns {number}
 */
export function capitalHeadroom(apy) {
  const room = baselineAvailable(apy)
  return Number.isFinite(room) ? room : 0
}

/**
 * Dollars the open position sits above the spending cap. Zero when deployed
 * capital was not reported, so a missing field is not treated as an overage.
 * @param {{availableCapital?: number, deployedInPosition?: number, maxUsdcDeployed?: number}|null|undefined} apy
 * @returns {number}
 */
export function overMaxAmount(apy) {
  const deployed = apy?.deployedInPosition
  const max = apy?.maxUsdcDeployed
  if (typeof deployed !== 'number' || !Number.isFinite(deployed) || typeof max !== 'number' || !Number.isFinite(max)) return 0
  const room = max - deployed
  return room < -0.005 ? -room : 0
}

/**
 * @param {{availableCapital?: number, capitalBasis?: number, deployedInPosition?: number, maxUsdcDeployed?: number}|null|undefined} apy
 * @param {number} newAvailable - the operator's typed target "available capital"
 * @param {{quoteCurrency?: string}} [options]
 * @returns {{ok: false, error: string} |
 *   {ok: true, noop: true, delta: 0} |
 *   {ok: true, noop: false, delta: number, updates: {depositedCapital: number, maxUsdcDeployed: number}}}
 */
export function computeCapitalAdjustment(apy, newAvailable, { quoteCurrency = 'USD' } = {}) {
  if (typeof newAvailable !== 'number' || !Number.isFinite(newAvailable)) {
    return { ok: false, error: 'Enter a valid positive number' }
  }

  const currentAvailable = baselineAvailable(apy)
  if (!Number.isFinite(currentAvailable)) {
    return { ok: false, error: 'Available capital is unavailable. Refresh fund status and try again.' }
  }

  const delta = newAvailable - currentAvailable
  if (!Number.isFinite(delta)) {
    return { ok: false, error: 'Enter a valid positive number' }
  }
  if (Math.abs(delta) < 0.01) {
    return { ok: true, noop: true, delta: 0 }
  }
  if (newAvailable < 0) {
    return { ok: false, error: 'Enter a valid positive number' }
  }

  const currentDeposited = apy?.capitalBasis
  if (typeof currentDeposited !== 'number' || !Number.isFinite(currentDeposited)) {
    return { ok: false, error: 'Deposited capital is unavailable. Refresh fund status and try again.' }
  }
  const currentMax = apy?.maxUsdcDeployed
  if (typeof currentMax !== 'number' || !Number.isFinite(currentMax)) {
    return { ok: false, error: 'Max deployed capital is unavailable. Refresh fund status and try again.' }
  }
  const rawDeposited = currentDeposited + delta
  const rawMax = currentMax + delta
  if (!Number.isFinite(rawDeposited) || !Number.isFinite(rawMax)) {
    return { ok: false, error: 'Enter a valid positive number' }
  }

  if (rawDeposited < -EPSILON) {
    return {
      ok: false,
      error: `Would set deposited capital to ${formatBoundAmount(rawDeposited, quoteCurrency)} — it cannot go below ${formatBoundAmount(0, quoteCurrency, { decimals: 0 })}. Adjust to a smaller change.`,
    }
  }

  if (!(rawMax > MAX_USDC_DEPLOYED_MIN + EPSILON)) {
    return {
      ok: false,
      error: `Would drop max deployed capital to ${formatBoundAmount(rawMax, quoteCurrency)} — it must stay above ${formatBoundAmount(MAX_USDC_DEPLOYED_MIN, quoteCurrency, { decimals: 0 })}.`,
    }
  }

  return {
    ok: true,
    noop: false,
    delta,
    updates: { depositedCapital: Math.max(0, rawDeposited), maxUsdcDeployed: rawMax },
  }
}
