const ADD_FUND_DRAFT_STORAGE_KEY = 'critical-mass:add-fund-draft'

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
 */
export function saveAddFundDraft(draft) {
  if (!draft || typeof draft !== 'object') return
  try {
    if (typeof sessionStorage === 'undefined') return
    const payload = {
      exchange: typeof draft.exchange === 'string' ? draft.exchange : '',
      pair: typeof draft.pair === 'string' ? draft.pair : '',
      totalAllocation: typeof draft.totalAllocation === 'string' ? draft.totalAllocation : String(draft.totalAllocation ?? ''),
      dryRun: Boolean(draft.dryRun),
      preset: typeof draft.preset === 'string' ? draft.preset : '',
      returnTo: typeof draft.returnTo === 'string' ? draft.returnTo : '/',
    }
    sessionStorage.setItem(ADD_FUND_DRAFT_STORAGE_KEY, JSON.stringify(payload))
  } catch {
    // Ignore storage quota or private-mode access errors.
  }
}

/**
 * Load a previously saved AddFundModal draft from sessionStorage.
 *
 * @returns {{
 *   exchange: string,
 *   pair: string,
 *   totalAllocation: string,
 *   dryRun: boolean,
 *   preset: string,
 *   returnTo: string,
 * } | null}
 */
export function loadAddFundDraft() {
  try {
    if (typeof sessionStorage === 'undefined') return null
    const raw = sessionStorage.getItem(ADD_FUND_DRAFT_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return {
      exchange: typeof parsed.exchange === 'string' ? parsed.exchange : '',
      pair: typeof parsed.pair === 'string' ? parsed.pair : '',
      totalAllocation: typeof parsed.totalAllocation === 'string' ? parsed.totalAllocation : '',
      dryRun: typeof parsed.dryRun === 'boolean' ? parsed.dryRun : true,
      preset: typeof parsed.preset === 'string' ? parsed.preset : '',
      returnTo: typeof parsed.returnTo === 'string' ? parsed.returnTo : '/',
    }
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
