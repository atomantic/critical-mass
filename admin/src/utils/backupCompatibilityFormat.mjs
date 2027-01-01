import { formatExchangeName } from '../components/exchangeStyles.js'

const GLOBAL_FIELD_LABELS = {
  backup: 'Global backup settings',
  aggressivenessPresets: 'Global aggressiveness presets',
  updown: 'Global UpDown settings',
  arbitrage: 'Global Arbitrage settings',
  notifications: 'Global notification settings',
  sentinel: 'Global Sentinel settings',
}

const ARCHIVE_ARTIFACT_LABELS = {
  'state.json': 'legacy fund state',
  'regime-state.json': 'regime strategy state',
  'fill-ledger.json': 'fill ledger',
  'closed-trades.json': 'closed trades history',
  'manual-trades.json': 'manual trades history',
  'placement-intents.json': 'pending order intents',
  'transactions.tsv': 'legacy transaction log',
}

const KNOWN_ACRONYMS = new Set(['API', 'BTC', 'DCA', 'EMA', 'ETH', 'FX', 'ID', 'IP', 'MACD', 'OBV', 'PNL', 'RSI', 'TP', 'URL', 'USD', 'USDC', 'USDT'])

function humanizeToken(raw) {
  if (typeof raw !== 'string') return ''
  const spaced = raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!spaced) return ''
  return spaced
    .split(' ')
    .map(word => {
      const upper = word.toUpperCase()
      return KNOWN_ACRONYMS.has(upper) ? upper : word.toLowerCase()
    })
    .join(' ')
}

function capitalizeLeading(text) {
  if (!text) return ''
  return `${text[0].toUpperCase()}${text.slice(1)}`
}

/**
 * Translate a dotted internal config snapshot field path (from `droppedFields`)
 * into a plain-language setting label, falling back to a readable humanized
 * label for unknown or newly introduced fields.
 *
 * Examples:
 * - `global.backup` -> `Global backup settings`
 * - `global.smartRouter` -> `Global smart router`
 * - `coinbase/BTC-USDC.regime.futureThreshold` -> `Coinbase BTC-USDC strategy: future threshold`
 * - `coinbase/BTC-USDC.futureFlag` -> `Coinbase BTC-USDC: future flag`
 *
 * @param {string | null | undefined} fieldPath
 * @returns {string}
 */
export function formatDroppedFieldLabel(fieldPath) {
  if (typeof fieldPath !== 'string') return 'unknown setting'
  const trimmed = fieldPath.trim()
  if (!trimmed) return 'unknown setting'

  if (trimmed.startsWith('global.')) {
    const key = trimmed.slice('global.'.length)
    if (Object.hasOwn(GLOBAL_FIELD_LABELS, key)) {
      return GLOBAL_FIELD_LABELS[key]
    }
    const label = key.split('.').map(humanizeToken).filter(Boolean).join(' ')
    return label ? `Global ${label}` : 'Global setting'
  }

  const fundMatch = trimmed.match(/^([a-z0-9_-]+)\/([^.]+)\.(.+)$/i)
  if (fundMatch) {
    const [, exchange, pair, rest] = fundMatch
    const exchangeName = formatExchangeName(exchange)
    const scope = exchangeName ? `${exchangeName} ${pair}` : pair
    if (rest.startsWith('regime.')) {
      const regimeKey = rest.slice('regime.'.length)
      const label = regimeKey.split('.').map(humanizeToken).filter(Boolean).join(' ')
      return `${scope} strategy: ${label || 'setting'}`
    }
    const label = rest.split('.').map(humanizeToken).filter(Boolean).join(' ')
    return `${scope}: ${label || 'setting'}`
  }

  const segments = trimmed.split('.').map(humanizeToken).filter(Boolean)
  if (segments.length === 0) return 'unknown setting'
  if (segments.length === 1) return capitalizeLeading(segments[0])
  return `${capitalizeLeading(segments[0])}: ${segments.slice(1).join(' ')}`
}

function formatArtifactName(artifact) {
  if (typeof artifact !== 'string') return 'data file'
  const basename = artifact.trim().split('/').pop() || ''
  if (!basename) return 'data file'
  const lower = basename.toLowerCase()
  if (Object.hasOwn(ARCHIVE_ARTIFACT_LABELS, lower)) {
    return ARCHIVE_ARTIFACT_LABELS[lower]
  }
  if (lower.includes('price-cache')) {
    return 'price cache'
  }
  const stem = basename.replace(/\.(?:json|tsv|csv|txt|bak|backup(?:-\d+)?|tmp)$/i, '')
  return humanizeToken(stem) || 'data file'
}

function formatConflictScope(existingPath) {
  if (typeof existingPath !== 'string') return ''
  const parts = existingPath.trim().split('/').filter(Boolean)
  if (parts.length >= 3) {
    const exchangeName = formatExchangeName(parts[0])
    const pair = parts[1]
    return exchangeName ? `${exchangeName} ${pair}` : pair
  }
  if (parts.length === 2) {
    return formatExchangeName(parts[0])
  }
  return ''
}

/**
 * Translate a `layoutConflicts` entry (`{ artifact, existing, reason }`) into a
 * plain-language summary without exposing raw archive paths or filenames.
 *
 * @param {{ artifact?: string, existing?: string, reason?: string } | null | undefined} conflict
 * @returns {string}
 */
export function formatLayoutConflictSummary(conflict) {
  if (!conflict || typeof conflict !== 'object') return 'conflicting archive file'
  const artifactLabel = formatArtifactName(conflict.artifact)
  const scope = formatConflictScope(conflict.existing)
  return scope ? `conflicting ${artifactLabel} for ${scope}` : `conflicting ${artifactLabel}`
}
