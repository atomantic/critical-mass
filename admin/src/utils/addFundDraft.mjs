import { isSafeInternalPath } from './setupReturn.mjs'

const ADD_FUND_DRAFT_STORAGE_KEY = 'critical-mass:add-fund-draft'

function validateDraft(parsed, { expectedReturnTo, validExchanges, validPresets } = {}) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  if (typeof parsed.exchange !== 'string' || !parsed.exchange.trim()) return null
  if (typeof parsed.pair !== 'string') return null
  if (typeof parsed.totalAllocation !== 'string') return null
  if (typeof parsed.dryRun !== 'boolean') return null
  if (typeof parsed.preset !== 'string' || !parsed.preset.trim()) return null
  if (typeof parsed.returnTo !== 'string' || !isSafeInternalPath(parsed.returnTo)) return null

  if (expectedReturnTo !== undefined && parsed.returnTo !== expectedReturnTo) return null
  if (Array.isArray(validExchanges) && !validExchanges.includes(parsed.exchange)) return null
  if (Array.isArray(validPresets) && !validPresets.includes(parsed.preset)) return null

  return {
    exchange: parsed.exchange,
    pair: parsed.pair,
    totalAllocation: parsed.totalAllocation,
    dryRun: parsed.dryRun,
    preset: parsed.preset,
    returnTo: parsed.returnTo,
  }
}

/**
 * Persist an in-progress AddFundModal draft in sessionStorage so navigating
 * away to Exchange Keys does not discard entered fields.
 *
 * @param {{
 *   exchange?: string,
 *   pair?: string,
 *   totalAllocation?: string,
 *   dryRun?: boolean,
 *   preset?: string,
 *   returnTo?: string,
 * }} draft
 * @returns {boolean} True when the draft was persisted to sessionStorage.
 */
export function saveAddFundDraft(draft) {
  if (!draft || typeof draft !== 'object') return false
  const returnTo = typeof draft.returnTo === 'string' ? draft.returnTo : '/'
  const payload = validateDraft({
    exchange: typeof draft.exchange === 'string' ? draft.exchange : '',
    pair: typeof draft.pair === 'string' ? draft.pair : '',
    totalAllocation: typeof draft.totalAllocation === 'string' ? draft.totalAllocation : String(draft.totalAllocation ?? ''),
    dryRun: Boolean(draft.dryRun),
    preset: typeof draft.preset === 'string' ? draft.preset : '',
    returnTo,
  })
  if (!payload) return false
  try {
    if (typeof sessionStorage === 'undefined') return false
    sessionStorage.setItem(ADD_FUND_DRAFT_STORAGE_KEY, JSON.stringify(payload))
    return true
  } catch {
    return false
  }
}

/**
 * Load and validate a previously saved AddFundModal draft from sessionStorage.
 *
 * @param {{
 *   expectedReturnTo?: string,
 *   validExchanges?: string[],
 *   validPresets?: string[],
 * }} [options]
 * @returns {{
 *   exchange: string,
 *   pair: string,
 *   totalAllocation: string,
 *   dryRun: boolean,
 *   preset: string,
 *   returnTo: string,
 * } | null}
 */
export function loadAddFundDraft(options = {}) {
  try {
    if (typeof sessionStorage === 'undefined') return null
    const raw = sessionStorage.getItem(ADD_FUND_DRAFT_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return validateDraft(parsed, options)
  } catch {
    return null
  }
}

/**
 * Validate and consume (clear) a saved AddFundModal draft only when it is
 * well-formed and matches the expected origin route and allowed values.
 * Clears malformed/corrupt storage entries without disturbing a valid draft
 * belonging to a different origin route.
 *
 * @param {{
 *   expectedReturnTo?: string,
 *   validExchanges?: string[],
 *   validPresets?: string[],
 * }} [options]
 * @returns {{
 *   exchange: string,
 *   pair: string,
 *   totalAllocation: string,
 *   dryRun: boolean,
 *   preset: string,
 *   returnTo: string,
 * } | null}
 */
export function consumeAddFundDraft(options = {}) {
  try {
    if (typeof sessionStorage === 'undefined') return null
    const raw = sessionStorage.getItem(ADD_FUND_DRAFT_STORAGE_KEY)
    if (!raw) return null
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      clearAddFundDraft()
      return null
    }
    const baseDraft = validateDraft(parsed)
    if (!baseDraft) {
      clearAddFundDraft()
      return null
    }
    const matched = validateDraft(baseDraft, options)
    if (!matched) return null
    clearAddFundDraft()
    return matched
  } catch {
    return null
  }
}

/**
 * Clear any saved AddFundModal draft from sessionStorage.
 */
export function clearAddFundDraft() {
  try {
    if (typeof sessionStorage === 'undefined') return
    sessionStorage.removeItem(ADD_FUND_DRAFT_STORAGE_KEY)
  } catch {
    // Ignore storage access errors.
  }
}
