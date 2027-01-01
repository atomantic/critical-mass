// Pure helpers for the Aggressiveness Presets side-by-side comparison matrix
// and fleet impact summary.
import { formatDurationBound, parseStrictNumber, validateNumericField } from './formValidation.mjs'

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
 * Group funds by resolved aggressiveness level and separate:
 * - `affected`: configured-eligible auto-follow funds with resume intent (`regimeRunning`)
 * - `stoppedAutoFollow`: configured-eligible auto-follow funds currently stopped
 * - `inactiveAutoFollow`: auto-follow funds whose controller is inactive (Macro Regime or Long-Term Bias off)
 * - `manual`: non-follower funds merely matching values (unchanged by global preset saves)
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
      inactiveAutoFollow: [],
      manual: [],
      running: [],
      autoFollow: [],
      matchedCount: 0,
      affectedCount: 0,
      stoppedAutoFollowCount: 0,
      inactiveAutoFollowCount: 0,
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
    const isEligible = isAutoFollow && fund.aggressivenessAutoFollowEligible === true

    if (isRunning) bucket.running.push(fund)
    if (isAutoFollow) {
      bucket.autoFollow.push(fund)
      if (!isEligible) bucket.inactiveAutoFollow.push(fund)
      else if (isRunning) bucket.affected.push(fund)
      else bucket.stoppedAutoFollow.push(fund)
    } else {
      bucket.manual.push(fund)
    }
  }

  for (const level of levels) {
    const bucket = byTier[level]
    // Show eligible auto-follow (resume on) first, then stopped eligible, then inactive auto-follow, then manual matches.
    bucket.matched = [
      ...bucket.affected,
      ...bucket.stoppedAutoFollow,
      ...bucket.inactiveAutoFollow,
      ...bucket.manual,
    ]
    bucket.matchedCount = bucket.matched.length
    bucket.affectedCount = bucket.affected.length
    bucket.stoppedAutoFollowCount = bucket.stoppedAutoFollow.length
    bucket.inactiveAutoFollowCount = bucket.inactiveAutoFollow.length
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
 * Build the SaveBar status message and potential fleet impact details for edited
 * tiers. Distinguishes configured-eligible auto-follow funds from stopped
 * auto-follow, inactive auto-follow (Macro Regime or Long-Term Bias off), and
 * manual/non-follower funds. Copy is qualified as configured/potential because
 * `regimeRunning` reflects persisted resume intent rather than a live check of
 * the running controller.
 * @param {{
 *   diffs: Array<{ id: string, level: string, group: string, label: string, before: string, after: string }>,
 *   changedTiers: string[],
 *   impactByTier: Record<string, { affected: any[], stoppedAutoFollow: any[], inactiveAutoFollow?: any[], manual: any[] }>,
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
      inactiveAutoFollowCount: 0,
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
      inactiveAutoFollowCount: 0,
      manualCount: 0,
    }
  }

  const affected = []
  const stoppedAutoFollow = []
  const inactiveAutoFollow = []
  const manual = []
  for (const tierId of changedTiers) {
    const bucket = impactByTier[tierId]
    if (!bucket) continue
    affected.push(...(bucket.affected || []))
    stoppedAutoFollow.push(...(bucket.stoppedAutoFollow || []))
    inactiveAutoFollow.push(...(bucket.inactiveAutoFollow || []))
    manual.push(...(bucket.manual || []))
  }

  const affectedCount = affected.length
  const stoppedAutoFollowCount = stoppedAutoFollow.length
  const inactiveAutoFollowCount = inactiveAutoFollow.length
  const manualCount = manual.length

  const statusSuffixes = []
  if (stoppedAutoFollowCount > 0) statusSuffixes.push(`${stoppedAutoFollowCount} stopped auto-follow`)
  if (inactiveAutoFollowCount > 0) statusSuffixes.push(`${inactiveAutoFollowCount} inactive auto-follow`)
  if (manualCount > 0) statusSuffixes.push(`${manualCount} manual unchanged`)

  let impactPart
  if (affectedCount > 0) {
    const label = `${affectedCount} configured auto-follow ${affectedCount === 1 ? 'fund' : 'funds'}`
    const preview = formatNamePreview(affected, duplicatePairs)
    impactPart = `May affect ${label} (${preview})`
    if (statusSuffixes.length > 0) impactPart += ` · ${statusSuffixes.join(' · ')}`
  } else if (statusSuffixes.length > 0) {
    impactPart = `0 eligible auto-follow funds (${statusSuffixes.join(', ')})`
  } else {
    impactPart = '0 eligible auto-follow funds'
  }

  const noteParts = []
  if (affectedCount > 0) {
    noteParts.push(`Configured auto-follow (applies if running & eligible): ${affected.map(f => formatFundChipName(f, duplicatePairs)).join(', ')}`)
  }
  if (stoppedAutoFollowCount > 0) {
    noteParts.push(`Stopped auto-follow (applies when started if eligible): ${stoppedAutoFollow.map(f => formatFundChipName(f, duplicatePairs)).join(', ')}`)
  }
  if (inactiveAutoFollowCount > 0) {
    noteParts.push(`Inactive auto-follow (Macro Regime or Long-Term Bias off): ${inactiveAutoFollow.map(f => formatFundChipName(f, duplicatePairs)).join(', ')}`)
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
    inactiveAutoFollowCount,
    manualCount,
  }
}

/**
 * Validate a single preset field value using the same numeric/duration rules
 * shown inline in PresetMatrixCell.
 * @param {{ type?: string, input?: string, min?: number, max?: number, integer?: boolean, exclusiveMin?: boolean, allowZero?: boolean, required?: boolean }} field
 * @param {unknown} value
 * @returns {string | null}
 */
export function validatePresetField(field, value) {
  if (field?.type !== 'number') return null
  return validateNumericField(
    value,
    field.input === 'duration'
      ? { ...field, formatValue: formatDurationBound, noun: 'duration' }
      : field,
  )
}

/**
 * Validate all tiers and all preset fields across the entire draft matrix,
 * independent of which mobile tier tab is currently mounted. Also enforces
 * per-tier cross-field constraints (Min Interval <= Max Interval).
 * @param {Record<string, Record<string, unknown>> | null | undefined} draft
 * @param {readonly Array<{ key: string, type?: string, input?: string, min?: number, max?: number, integer?: boolean, exclusiveMin?: boolean, allowZero?: boolean, required?: boolean }>} fields
 * @param {readonly string[]} levels
 * @returns {{
 *   errorsByTier: Record<string, Record<string, string>>,
 *   errorCountByTier: Record<string, number>,
 *   totalErrors: number,
 *   hasErrors: boolean,
 * }}
 */
export function validatePresetMatrix(draft, fields, levels) {
  /** @type {Record<string, Record<string, string>>} */
  const errorsByTier = Object.fromEntries(levels.map(level => [level, {}]))
  /** @type {Record<string, number>} */
  const errorCountByTier = Object.fromEntries(levels.map(level => [level, 0]))
  let totalErrors = 0

  if (!draft || typeof draft !== 'object') {
    return { errorsByTier, errorCountByTier, totalErrors, hasErrors: false }
  }

  const fieldKeys = new Set(fields.map(field => field.key))
  const checkIntervalOrder = fieldKeys.has('minIntervalMs') && fieldKeys.has('maxIntervalMs')

  for (const level of levels) {
    const tierValues = draft[level]
    if (!tierValues || typeof tierValues !== 'object') continue
    const tierErrors = errorsByTier[level]
    for (const field of fields) {
      if (!Object.hasOwn(tierValues, field.key)) continue
      const error = validatePresetField(field, tierValues[field.key])
      if (error) {
        tierErrors[field.key] = error
        errorCountByTier[level] += 1
        totalErrors += 1
      }
    }

    if (
      checkIntervalOrder
      && Object.hasOwn(tierValues, 'minIntervalMs')
      && Object.hasOwn(tierValues, 'maxIntervalMs')
      && !tierErrors.minIntervalMs
      && !tierErrors.maxIntervalMs
    ) {
      const minInterval = parseStrictNumber(tierValues.minIntervalMs)
      const maxInterval = parseStrictNumber(tierValues.maxIntervalMs)
      if (minInterval !== null && maxInterval !== null && minInterval > maxInterval) {
        tierErrors.minIntervalMs = 'Min Interval must not exceed Max Interval.'
        errorCountByTier[level] += 1
        totalErrors += 1
      }
    }
  }

  return {
    errorsByTier,
    errorCountByTier,
    totalErrors,
    hasErrors: totalErrors > 0,
  }
}
