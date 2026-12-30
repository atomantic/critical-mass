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
 * Group funds by resolved aggressiveness level and separate running auto-follow
 * funds (actually updated when a global preset is saved) from stopped
 * auto-follow funds (inactive until started) and manual/non-follower funds
 * (merely matching values; unchanged by global preset saves).
 * @param {Array<Record<string, any>> | null | undefined} funds
 * @param {string[]} levels
 */
export function computeTierFleetImpact(funds, levels) {
  const list = Array.isArray(funds) ? funds : []
  const byTier = Object.fromEntries(levels.map(level => [
    level,
    {
      matched: [],
      affected: [],
      stoppedAutoFollow: [],
      manual: [],
      running: [],
      autoFollow: [],
      matchedCount: 0,
      affectedCount: 0,
      stoppedAutoFollowCount: 0,
      manualCount: 0,
      runningCount: 0,
      autoFollowCount: 0,
    },
  ]))

  for (const fund of list) {
    const level = fund?.aggressivenessLevel
    if (!level || !Object.hasOwn(byTier, level)) continue
    const bucket = byTier[level]
    const isRunning = fund.regimeRunning === true
    const isAutoFollow = fund.aggressivenessAutoFollow === true

    if (isRunning) bucket.running.push(fund)
    if (isAutoFollow) {
      bucket.autoFollow.push(fund)
      if (isRunning) bucket.affected.push(fund)
      else bucket.stoppedAutoFollow.push(fund)
    } else {
      bucket.manual.push(fund)
    }
  }

  for (const level of levels) {
    const bucket = byTier[level]
    // Show running auto-follow (affected) chips first, then stopped auto-follow, then manual matches.
    bucket.matched = [...bucket.affected, ...bucket.stoppedAutoFollow, ...bucket.manual]
    bucket.matchedCount = bucket.matched.length
    bucket.affectedCount = bucket.affected.length
    bucket.stoppedAutoFollowCount = bucket.stoppedAutoFollow.length
    bucket.manualCount = bucket.manual.length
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
 * Build a minimal field-level patch containing only tiers and fields whose
 * draft values differ from the saved baseline, so PUT /api/presets/aggressiveness
 * does not overwrite unrelated concurrent edits on untouched tiers or fields.
 * @param {Record<string, Record<string, any>> | null} baseline
 * @param {Record<string, Record<string, any>> | null} draft
 * @returns {Record<string, Record<string, any>>}
 */
export function buildPresetPatch(baseline, draft) {
  const patch = {}
  if (!draft || typeof draft !== 'object') return patch

  for (const [level, draftTier] of Object.entries(draft)) {
    if (!draftTier || typeof draftTier !== 'object') continue
    const savedTier = baseline?.[level] || {}
    const tierPatch = {}
    for (const [key, value] of Object.entries(draftTier)) {
      if (!Object.is(savedTier[key], value)) {
        tierPatch[key] = value
      }
    }
    if (Object.keys(tierPatch).length > 0) {
      patch[level] = tierPatch
    }
  }

  return patch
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

function formatNamePreview(funds, duplicatePairs, limit = 3) {
  const names = funds.map(f => formatFundChipName(f, duplicatePairs))
  return names.length <= limit
    ? names.join(', ')
    : `${names.slice(0, limit).join(', ')} +${names.length - limit} more`
}

/**
 * Build the SaveBar status message and affected fund details for edited tiers.
 * Counts running auto-follow funds separately from stopped auto-follow and
 * manual/non-follower funds because saving global presets only causes the
 * controller to reapply presets on running auto-follow funds.
 * @param {{
 *   diffs: Array<{ id: string, level: string, group: string, label: string, before: string, after: string }>,
 *   changedTiers: string[],
 *   impactByTier: Record<string, { affected: any[], stoppedAutoFollow: any[], manual: any[] }>,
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
    return {
      statusMessage: '',
      diffNote: '',
      affectedCount: 0,
      stoppedAutoFollowCount: 0,
      manualCount: 0,
    }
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
      affectedCount: 0,
      stoppedAutoFollowCount: 0,
      manualCount: 0,
    }
  }

  const affected = []
  const stoppedAutoFollow = []
  const manual = []
  for (const tierId of changedTiers) {
    const bucket = impactByTier[tierId]
    if (!bucket) continue
    affected.push(...(bucket.affected || []))
    stoppedAutoFollow.push(...(bucket.stoppedAutoFollow || []))
    manual.push(...(bucket.manual || []))
  }

  const affectedCount = affected.length
  const stoppedAutoFollowCount = stoppedAutoFollow.length
  const manualCount = manual.length

  const statusSuffixes = []
  if (stoppedAutoFollowCount > 0) statusSuffixes.push(`${stoppedAutoFollowCount} stopped auto-follow`)
  if (manualCount > 0) statusSuffixes.push(`${manualCount} manual unchanged`)

  let impactPart
  if (affectedCount > 0) {
    const label = `${affectedCount} running auto-follow ${affectedCount === 1 ? 'fund' : 'funds'}`
    const preview = formatNamePreview(affected, duplicatePairs)
    impactPart = `Affects ${label} (${preview})`
    if (statusSuffixes.length > 0) impactPart += ` · ${statusSuffixes.join(' · ')}`
  } else if (statusSuffixes.length > 0) {
    impactPart = `Affects 0 running auto-follow funds (${statusSuffixes.join(', ')})`
  } else {
    impactPart = 'Affects 0 running auto-follow funds'
  }

  const noteParts = []
  if (affectedCount > 0) {
    noteParts.push(`Running auto-follow (will reapply): ${affected.map(f => formatFundChipName(f, duplicatePairs)).join(', ')}`)
  }
  if (stoppedAutoFollowCount > 0) {
    noteParts.push(`Stopped auto-follow (applies when started): ${stoppedAutoFollow.map(f => formatFundChipName(f, duplicatePairs)).join(', ')}`)
  }
  if (manualCount > 0) {
    noteParts.push(`Manual matching (unchanged by preset save): ${manual.map(f => formatFundChipName(f, duplicatePairs)).join(', ')}`)
  }
  const diffNote = noteParts.length > 0
    ? noteParts.join(' · ')
    : 'No funds use the edited tiers.'

  return {
    statusMessage: `${tierPart} · ${impactPart}`,
    diffNote,
    affectedCount,
    stoppedAutoFollowCount,
    manualCount,
  }
}
