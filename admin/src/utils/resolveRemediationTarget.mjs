import { CONFIG_TABS, CONFIG_TAB_IDS } from './regimeCardState.mjs'

const VALID_CONFIG_TABS = new Set(CONFIG_TAB_IDS)
const CONFIG_TAB_LABELS = Object.fromEntries(CONFIG_TABS.map(tab => [tab.id, tab.label]))

const RISK_BLOCK_EXACT = new Set([
  'drawdown pause',
  'cycle buy limit',
  'asset cap',
  'capital cap',
  'daily buy limit',
  'flash move pause',
])

const CORE_BLOCK_EXACT = new Set([
  'open order limit',
  'no ladder rungs above the floor',
])

/**
 * @typedef {{ to: string, hint: string, ariaLabel: string, tabId?: string }} RemediationTarget
 */

function encodeSegment(value) {
  return encodeURIComponent(String(value).trim())
}

function buildFundBasePath(exchange, pair) {
  if (!exchange || !pair) return null
  return `/${encodeSegment(exchange)}/${encodeSegment(pair)}`
}

function buildConfigTarget(exchange, pair, tabId, subjectLabel) {
  if (!VALID_CONFIG_TABS.has(tabId)) return null
  const basePath = buildFundBasePath(exchange, pair)
  if (!basePath) return null
  const tabLabel = CONFIG_TAB_LABELS[tabId] || tabId
  const hint = `Open ${tabLabel} settings`
  return {
    to: `${basePath}/config?tab=${encodeURIComponent(tabId)}`,
    hint,
    ariaLabel: `${subjectLabel} — ${hint}`,
    tabId,
  }
}

function buildLogsTarget(exchange, pair, subjectLabel) {
  const basePath = buildFundBasePath(exchange, pair)
  if (!basePath) return null
  const hint = 'Open Engine Logs'
  return {
    to: `${basePath}/logs`,
    hint,
    ariaLabel: `${subjectLabel} — ${hint}`,
  }
}

function buildTransactionsTarget(exchange, pair, subjectLabel) {
  const basePath = buildFundBasePath(exchange, pair)
  if (!basePath) return null
  const hint = 'Open Transactions'
  return {
    to: `${basePath}/transactions`,
    hint,
    ariaLabel: `${subjectLabel} — ${hint}`,
  }
}

function buildKeysTarget(exchange, subjectLabel) {
  if (!exchange) return null
  const hint = 'Open Exchange Keys'
  return {
    to: `/keys/${encodeSegment(exchange)}`,
    hint,
    ariaLabel: `${subjectLabel} — ${hint}`,
  }
}

function buildReconcileTarget(exchange, pair, subjectLabel) {
  const basePath = buildFundBasePath(exchange, pair)
  if (!basePath) return null
  const hint = 'Open ledger reconciliation'
  return {
    to: `${basePath}?reconcile=1`,
    hint,
    ariaLabel: `${subjectLabel} — ${hint}`,
  }
}

function resolveEntryBlockTarget(entryBlock, exchange, pair, label) {
  if (typeof entryBlock !== 'string') return null
  const normalized = entryBlock.trim()
  if (!normalized) return null
  const lower = normalized.toLowerCase()
  const subject = label || `Buys blocked: ${normalized}`

  if (RISK_BLOCK_EXACT.has(lower) || lower.startsWith('spread pause')) {
    return buildConfigTarget(exchange, pair, 'risk', subject)
  }

  if (lower === 'macro pause') {
    return buildConfigTarget(exchange, pair, 'automation', subject)
  }

  if (
    CORE_BLOCK_EXACT.has(lower)
    || lower.endsWith(' regime')
    || lower.startsWith('too close to a position at ')
    || lower.startsWith('last buy not sold')
  ) {
    return buildConfigTarget(exchange, pair, 'core', subject)
  }

  if (lower === 'unresolved order placement') {
    return buildTransactionsTarget(exchange, pair, subject)
  }

  if (normalized === 'AUTH_DENIED' || lower === 'api access denied') {
    return buildKeysTarget(exchange, subject)
  }

  if (
    normalized === 'ENGINE_DOWN'
    || normalized === 'SAFE'
    || lower === 'engine offline'
    || lower === 'safe mode'
    || lower.startsWith('order rejected')
    || lower.startsWith('insufficient funds')
  ) {
    return buildLogsTarget(exchange, pair, subject)
  }

  return null
}

function resolveHealthTarget(healthMode, exchange, pair, label) {
  if (typeof healthMode !== 'string') return null
  const mode = healthMode.trim()
  if (mode === 'AUTH_DENIED') {
    return buildKeysTarget(exchange, label || 'API access denied')
  }
  if (mode === 'ENGINE_DOWN') {
    return buildLogsTarget(exchange, pair, label || 'Engine offline')
  }
  if (mode === 'SAFE') {
    return buildLogsTarget(exchange, pair, label || 'Safe mode')
  }
  return null
}

function resolveUnavailableTarget(startup, exchange, pair, label) {
  if (!startup) {
    return buildLogsTarget(exchange, pair, label || 'Status unavailable')
  }
  if (startup.state === 'blocked' || startup.state === 'retrying') {
    return buildLogsTarget(exchange, pair, label || `Start ${startup.state}`)
  }
  return null
}

/**
 * Resolve an actionable triage or entry-status condition to its direct
 * remediation destination, tooltip hint, and accessible label.
 *
 * Returns `null` for non-actionable/informational states (such as healthy
 * `ACTIVE`, `STOPPED`, `fund draining`, or missing route identifiers).
 *
 * @param {{
 *   kind: 'entryBlock' | 'health' | 'ledgerGap' | 'dailyBuyLimit' | 'unavailable',
 *   exchange?: string | null,
 *   pair?: string | null,
 *   entryBlock?: string | null,
 *   healthMode?: string | null,
 *   startup?: { state?: string } | null,
 *   label?: string | null,
 * }} input
 * @returns {RemediationTarget | null}
 */
export function resolveRemediationTarget({
  kind,
  exchange,
  pair,
  entryBlock,
  healthMode,
  startup,
  label,
} = {}) {
  switch (kind) {
    case 'entryBlock':
      return resolveEntryBlockTarget(entryBlock, exchange, pair, label)
    case 'health':
      return resolveHealthTarget(healthMode, exchange, pair, label)
    case 'unavailable':
      return resolveUnavailableTarget(startup, exchange, pair, label)
    case 'ledgerGap':
      return buildReconcileTarget(exchange, pair, label || 'Ledger gap')
    case 'dailyBuyLimit':
      return buildConfigTarget(exchange, pair, 'risk', label || 'Daily buy limit reached')
    default:
      return null
  }
}
