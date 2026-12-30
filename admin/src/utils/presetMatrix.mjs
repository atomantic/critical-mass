// Pure helpers for the Aggressiveness Presets side-by-side comparison matrix
// and fleet impact summary.

/**
 * Format a preset field value concisely for inline "was ..." baselines and save diffs.
 * @param {{ input?: string }} field
 * @param {unknown} value
 * @returns {string}
 */
export function formatPresetValue(field, value) {
  if (value === null || value === undefined || value === '') return '—'
  const num = Number(value)
  if (!Number.isFinite(num)) return String(value)

  if (field?.input === 'duration') {
    if (num === 0) return '0s'
    const totalSeconds = Math.round(num / 1000)
    if (num % 1000 !== 0) return `${num}ms`
    if (totalSeconds >= 3600 && totalSeconds % 3600 === 0) return `${totalSeconds / 3600}h`
    const hours = Math.floor(totalSeconds / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    const seconds = totalSeconds % 60
    const parts = []
    if (hours > 0) parts.push(`${hours}h`)
    if (minutes > 0) parts.push(`${minutes}m`)
    if (seconds > 0) parts.push(`${seconds}s`)
    return parts.join(' ') || '0s'
  }

  return String(num)
}

/**
 * Group funds by detected aggressiveness level and compute matched, running,
 * and auto-following counts per tier.
 * @param {Array<Record<string, any>> | null | undefined} funds
 * @param {string[]} levels
 */
export function computeTierFleetImpact(funds, levels) {
  const list = Array.isArray(funds) ? funds : []
  const byTier = Object.fromEntries(levels.map(level => [
    level,
    { matched: [], running: [], autoFollow: [], matchedCount: 0, runningCount: 0, autoFollowCount: 0 },
  ]))

  for (const fund of list) {
    const level = fund?.aggressivenessLevel
    if (!level || !Object.hasOwn(byTier, level)) continue
    const bucket = byTier[level]
    bucket.matched.push(fund)
    if (fund.regimeRunning) bucket.running.push(fund)
    if (fund.aggressivenessAutoFollow === true) bucket.autoFollow.push(fund)
  }

  for (const level of levels) {
    const bucket = byTier[level]
    bucket.matchedCount = bucket.matched.length
    bucket.runningCount = bucket.running.length
    bucket.autoFollowCount = bucket.autoFollow.length
  }

  return byTier
}

/**
 * Compute per-field and per-tier diffs between saved baseline presets and the
 * current draft.
 * @param {Record<string, Record<string, any>> | null} baseline
 * @param {Record<string, Record<string, any>> | null} draft
 * @param {Array<{ key: string, label: string, input?: string }>} fields
 * @param {Record<string, { label: string }>} levelMeta
 */
export function computePresetDiffs(baseline, draft, fields, levelMeta) {
  const diffs = []
  const diffsByTier = {}
  const changedTiers = []

  if (!baseline || !draft) {
    return { diffs, diffsByTier, changedTiers }
  }

  for (const [level, meta] of Object.entries(levelMeta)) {
    const savedTier = baseline[level] || {}
    const draftTier = draft[level] || {}
    const tierDiffs = []

    for (const field of fields) {
      const before = savedTier[field.key]
      const after = draftTier[field.key]
      if (!Object.is(before, after)) {
        const entry = {
          id: `${level}.${field.key}`,
          level,
          group: meta.label,
          key: field.key,
          label: field.label,
          before: formatPresetValue(field, before),
          after: formatPresetValue(field, after),
        }
        diffs.push(entry)
        tierDiffs.push(entry)
      }
    }

    diffsByTier[level] = tierDiffs
    if (tierDiffs.length > 0) changedTiers.push(level)
  }

  return { diffs, diffsByTier, changedTiers }
}

/**
 * Format a fund display label (pair, or exchange/pair when multiple exchanges
 * share the same pair).
 * @param {{ exchange?: string, name?: string, pair?: string }} fund
 * @param {Set<string>} duplicatePairs
 * @returns {string}
 */
export function formatFundChipName(fund, duplicatePairs) {
  const exchange = fund.exchange || fund.name || ''
  const pair = fund.pair || ''
  if (duplicatePairs.has(pair) && exchange) return `${exchange}/${pair}`
  return pair || exchange
}

/**
 * Build the SaveBar status message and affected fund details for edited tiers.
 * @param {{
 *   diffs: Array<{ id: string, level: string, group: string, label: string, before: string, after: string }>,
 *   changedTiers: string[],
 *   impactByTier: Record<string, { matched: any[], running: any[], autoFollow: any[] }>,
 *   levelMeta: Record<string, { label: string }>,
 *   fundsAvailable: boolean,
 *   duplicatePairs?: Set<string>,
 * }} params
 */
export function buildSaveBarSummary({
  diffs,
  changedTiers,
  impactByTier,
  levelMeta,
  fundsAvailable,
  duplicatePairs = new Set(),
}) {
  if (!diffs.length || !changedTiers.length) {
    return { statusMessage: '', diffNote: '', affectedRunningCount: 0, affectedAutoFollowCount: 0 }
  }

  let tierPart
  if (changedTiers.length === 1) {
    const tierId = changedTiers[0]
    const tierLabel = levelMeta[tierId]?.label ?? tierId
    const fieldNames = diffs.map(d => d.label)
    const fieldList = fieldNames.length <= 2
      ? fieldNames.join(', ')
      : `${fieldNames.slice(0, 2).join(', ')} +${fieldNames.length - 2} more`
    tierPart = `1 tier changed (${tierLabel}: ${fieldList})`
  } else {
    tierPart = `${changedTiers.length} tiers changed (${diffs.length} ${diffs.length === 1 ? 'field' : 'fields'})`
  }

  if (!fundsAvailable) {
    return {
      statusMessage: tierPart,
      diffNote: '',
      affectedRunningCount: 0,
      affectedAutoFollowCount: 0,
    }
  }

  const affectedRunning = []
  const affectedAutoFollow = []
  for (const tierId of changedTiers) {
    const bucket = impactByTier[tierId]
    if (!bucket) continue
    affectedRunning.push(...bucket.running)
    affectedAutoFollow.push(...bucket.autoFollow)
  }

  const runningCount = affectedRunning.length
  const autoFollowCount = affectedAutoFollow.length
  const runningLabel = `${runningCount} running ${runningCount === 1 ? 'fund' : 'funds'}`

  let impactPart
  if (autoFollowCount > 0) {
    const names = affectedAutoFollow.map(f => formatFundChipName(f, duplicatePairs))
    const namePreview = names.length <= 3 ? names.join(', ') : `${names.slice(0, 3).join(', ')} +${names.length - 3} more`
    impactPart = `Affects ${runningLabel} (${autoFollowCount} auto-follow: ${namePreview})`
  } else {
    impactPart = `Affects ${runningLabel} (0 auto-follow)`
  }

  const runningNames = affectedRunning.map(f => formatFundChipName(f, duplicatePairs))
  const diffNote = runningCount > 0 || autoFollowCount > 0
    ? `Affected funds: ${runningCount} running${runningNames.length ? ` (${runningNames.join(', ')})` : ''} · ${autoFollowCount} auto-follow`
    : 'No running or auto-following funds use the edited tiers.'

  return {
    statusMessage: `${tierPart} · ${impactPart}`,
    diffNote,
    affectedRunningCount: runningCount,
    affectedAutoFollowCount: autoFollowCount,
  }
}
