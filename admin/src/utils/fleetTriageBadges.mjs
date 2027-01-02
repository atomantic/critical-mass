import { getEngineStatusBadge, HEALTH_BADGE_TONES, REGIME_BADGE_TONES } from '../components/ui/statusBadgeTones.mjs'
import { HEALTH_COLORS, REGIME_COLORS } from '../components/regime/regimeStyles.js'
import { START_LABELS } from './startState.mjs'
import { resolveRemediationTarget } from './resolveRemediationTarget.mjs'

/**
 * Build the unavailable/startup status pill descriptor for a fund card.
 *
 * @param {{
 *   exchange?: string | null,
 *   pair?: string | null,
 *   isRunning?: boolean,
 *   isDryRun?: boolean,
 *   lifecycle?: string,
 *   engineDown?: boolean,
 *   startup?: { state?: string } | null,
 * }} [card]
 * @returns {{
 *   key: 'unavailable',
 *   label: string,
 *   tone: string,
 *   to: string | undefined,
 *   title: string | undefined,
 *   ariaLabel: string | undefined,
 *   role: 'status' | undefined,
 * }}
 */
export function buildUnavailableBadge(card = {}) {
  const label = (card.startup ? START_LABELS[card.startup.state] : null) || 'Status unavailable'
  const tone = card.startup ? getEngineStatusBadge(card).tone : 'warning'
  const target = resolveRemediationTarget({
    kind: 'unavailable',
    startup: card.startup,
    exchange: card.exchange,
    pair: card.pair,
    label,
  })
  return {
    key: 'unavailable',
    label,
    tone,
    to: target?.to,
    title: target?.hint,
    ariaLabel: target?.ariaLabel,
    role: target ? undefined : 'status',
  }
}

/**
 * Build ordered active triage badge descriptors for a fund card:
 * health, regime, optional stale, entryBlock, and ledgerGap.
 *
 * @param {{
 *   exchange?: string | null,
 *   pair?: string | null,
 *   healthMode?: string | null,
 *   regimeMode?: string | null,
 *   stale?: boolean,
 *   entryBlock?: string | null,
 *   hasLedgerGap?: boolean,
 * }} [card]
 * @param {{ includeStale?: boolean }} [options]
 * @returns {Array<{
 *   key: 'health' | 'regime' | 'stale' | 'entryBlock' | 'ledgerGap',
 *   label: string,
 *   tone: string,
 *   to?: string,
 *   title?: string,
 *   ariaLabel?: string,
 * }>}
 */
export function buildActiveTriageBadges(card = {}, { includeStale = false } = {}) {
  const badges = []

  if (card.healthMode) {
    const healthStyle = HEALTH_COLORS[card.healthMode] || {}
    const healthLabel = healthStyle.label || card.healthMode
    const healthTone = HEALTH_BADGE_TONES[card.healthMode] || 'muted'
    const healthTarget = resolveRemediationTarget({
      kind: 'health',
      healthMode: card.healthMode,
      exchange: card.exchange,
      pair: card.pair,
      label: healthLabel,
    })
    badges.push({
      key: 'health',
      label: healthLabel,
      tone: healthTone,
      to: healthTarget?.to,
      title: healthTarget?.hint,
      ariaLabel: healthTarget?.ariaLabel,
    })
  }

  if (card.regimeMode) {
    const regimeStyle = REGIME_COLORS[card.regimeMode] || {}
    const regimeLabel = regimeStyle.label || card.regimeMode
    const regimeTone = REGIME_BADGE_TONES[card.regimeMode] || 'muted'
    badges.push({
      key: 'regime',
      label: regimeLabel,
      tone: regimeTone,
    })
  }

  if (includeStale && card.stale) {
    badges.push({
      key: 'stale',
      label: 'Status stale',
      tone: 'stale',
    })
  }

  if (card.entryBlock) {
    const entryBlockTarget = resolveRemediationTarget({
      kind: 'entryBlock',
      entryBlock: card.entryBlock,
      exchange: card.exchange,
      pair: card.pair,
    })
    badges.push({
      key: 'entryBlock',
      label: `Buys blocked: ${card.entryBlock}`,
      tone: 'warning',
      to: entryBlockTarget?.to,
      title: entryBlockTarget?.hint,
      ariaLabel: entryBlockTarget?.ariaLabel,
    })
  }

  if (card.hasLedgerGap) {
    const ledgerGapTarget = resolveRemediationTarget({
      kind: 'ledgerGap',
      exchange: card.exchange,
      pair: card.pair,
    })
    badges.push({
      key: 'ledgerGap',
      label: 'Ledger gap',
      tone: 'warning',
      to: ledgerGapTarget?.to,
      title: ledgerGapTarget?.hint,
      ariaLabel: ledgerGapTarget?.ariaLabel,
    })
  }

  return badges
}
