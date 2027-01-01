import { EXCHANGE_DISPLAY_NAMES } from '../components/exchangeStyles.js'

export const FLEET_PREFS_STORAGE_KEY = 'cm.overview.fleetControls'

export const TRIAGE_FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'attention', label: 'Attention' },
  { id: 'degraded', label: 'Degraded' },
  { id: 'blocked', label: 'Blocked buys' },
  { id: 'ledgerGap', label: 'Ledger gaps' },
]

export const SORT_OPTIONS = [
  { id: 'attention', label: 'Attention first', defaultDir: 'desc' },
  { id: 'api', label: 'API order', defaultDir: 'asc' },
  { id: 'totalReturn', label: 'Total Return', defaultDir: 'desc' },
  { id: 'unrealizedPnL', label: 'Unrealized P&L', defaultDir: 'desc' },
  { id: 'realizedPnL', label: 'Realized P&L', defaultDir: 'desc' },
  { id: 'estimatedApy', label: 'Estimated APY', defaultDir: 'desc' },
  { id: 'deployedCapital', label: 'Deployed Capital', defaultDir: 'desc' },
  { id: 'cycles', label: 'Cycles', defaultDir: 'desc' },
  { id: 'pair', label: 'Pair', defaultDir: 'asc' },
]

const VIEW_MODES = ['cards', 'table']

const VALID_TRIAGE_IDS = new Set(TRIAGE_FILTERS.map((f) => f.id))
const VALID_SORT_IDS = new Set(SORT_OPTIONS.map((s) => s.id))
const VALID_VIEW_MODES = new Set(VIEW_MODES)
const VALID_SORT_DIRS = new Set(['asc', 'desc'])
const DEGRADED_HEALTH_MODES = new Set(['SAFE', 'AUTH_DENIED', 'ENGINE_DOWN'])
const KNOWN_EXCHANGE_ORDER = Object.keys(EXCHANGE_DISPLAY_NAMES)

export const DEFAULT_FLEET_PREFS = {
  viewMode: 'cards',
  triageFilter: 'all',
  exchangeFilter: 'all',
  sortField: 'api',
  sortDir: 'asc',
}

export function getDefaultSortDir(sortField) {
  return SORT_OPTIONS.find((opt) => opt.id === sortField)?.defaultDir ?? 'desc'
}

function isDegradedCard(card) {
  if (!card || card.statusPending) return false
  if (card.statusUnavailable || card.stale || card.probeFailed || card.engineDown) return true
  // 'starting' is a normal step; a failed or refused start is not.
  if (card.startup && card.startup.state !== 'starting') return true
  return Boolean(card.hasSnapshot && DEGRADED_HEALTH_MODES.has(card.healthMode))
}

function hasBlockedBuysCard(card) {
  return Boolean(card?.entryBlock)
}

function hasLedgerGapCard(card) {
  return Boolean(card?.hasLedgerGap)
}

function needsAttentionCard(card) {
  return isDegradedCard(card) || hasBlockedBuysCard(card) || hasLedgerGapCard(card)
}

export function matchesSearchQuery(card, query) {
  const needle = String(query || '').trim().toLowerCase()
  if (!needle) return true
  if (!card) return false
  const pair = String(card.pair || '').toLowerCase()
  const compactPair = pair.replace(/[-_/]/g, '')
  const base = String(card.baseCurrency || '').toLowerCase()
  const quote = String(card.quoteCurrency || '').toLowerCase()
  const compactNeedle = needle.replace(/[-_/]/g, '')
  return (
    pair.includes(needle)
    || base.includes(needle)
    || quote.includes(needle)
    || (compactNeedle.length > 0 && compactPair.includes(compactNeedle))
  )
}

export function matchesTriageFilter(card, filterId) {
  switch (filterId) {
    case 'attention':
      return needsAttentionCard(card)
    case 'degraded':
      return isDegradedCard(card)
    case 'blocked':
      return hasBlockedBuysCard(card)
    case 'ledgerGap':
      return hasLedgerGapCard(card)
    case 'all':
    default:
      return true
  }
}

export function countTriageBuckets(cards) {
  const counts = {
    all: cards.length,
    attention: 0,
    degraded: 0,
    blocked: 0,
    ledgerGap: 0,
  }
  for (const card of cards) {
    const degraded = isDegradedCard(card)
    const blocked = hasBlockedBuysCard(card)
    const ledgerGap = hasLedgerGapCard(card)
    if (degraded) counts.degraded += 1
    if (blocked) counts.blocked += 1
    if (ledgerGap) counts.ledgerGap += 1
    if (degraded || blocked || ledgerGap) counts.attention += 1
  }
  return counts
}

export function getActiveExchanges(cards) {
  const present = new Set()
  for (const card of cards) {
    if (card?.exchange) present.add(card.exchange)
  }
  const ordered = KNOWN_EXCHANGE_ORDER.filter((ex) => present.has(ex))
  const extras = [...present].filter((ex) => !KNOWN_EXCHANGE_ORDER.includes(ex)).sort()
  return [...ordered, ...extras]
}

function getAttentionPriority(card) {
  if (!card || card.statusPending) return 0
  let score = 0
  if (
    card.statusUnavailable ||
    card.probeFailed ||
    card.engineDown ||
    card.startup?.state === 'blocked' ||
    (card.hasSnapshot && (card.healthMode === 'ENGINE_DOWN' || card.healthMode === 'AUTH_DENIED'))
  ) {
    score += 8
  } else if (card.stale || card.startup?.state === 'retrying' || (card.hasSnapshot && card.healthMode === 'SAFE')) {
    score += 4
  }
  if (card.entryBlock) score += 2
  if (card.hasLedgerGap) score += 1
  return score
}

function getNumericSortValue(card, sortField) {
  if (!card || card.statusPending || card.statusUnavailable) return null
  switch (sortField) {
    case 'totalReturn':
      return card.priceUnknown ? null : card.totalReturn
    case 'unrealizedPnL':
      return card.unrealizedPriceUnknown ? null : card.unrealizedPnL
    case 'realizedPnL':
      return card.reservesPriceUnknown ? null : card.realizedPnL
    case 'estimatedApy':
      return card.priceUnknown || !card.projectionReady ? null : card.estimatedApy
    case 'deployedCapital':
      return card.totalCostBasis
    case 'cycles':
      return card.cyclesCompleted
    default:
      return null
  }
}

export function sortFleetCards(cards, sortField, sortDir = 'asc') {
  const direction = sortDir === 'desc' ? -1 : 1
  const indexed = cards.map((card, index) => ({ card, index }))

  if (sortField === 'api') {
    return sortDir === 'desc' ? indexed.reverse().map((item) => item.card) : [...cards]
  }

  indexed.sort((a, b) => {
    if (sortField === 'pair') {
      const pairCmp = String(a.card.pair || '').localeCompare(String(b.card.pair || ''))
      if (pairCmp !== 0) return pairCmp * direction
      const exCmp = String(a.card.exchange || '').localeCompare(String(b.card.exchange || ''))
      if (exCmp !== 0) return exCmp * direction
      return a.index - b.index
    }

    if (sortField === 'attention') {
      const diff = getAttentionPriority(a.card) - getAttentionPriority(b.card)
      if (diff !== 0) return diff * direction
      return a.index - b.index
    }

    const valA = getNumericSortValue(a.card, sortField)
    const valB = getNumericSortValue(b.card, sortField)
    if (valA == null && valB == null) return a.index - b.index
    if (valA == null) return 1
    if (valB == null) return -1
    if (valA !== valB) return (valA - valB) * direction
    return a.index - b.index
  })

  return indexed.map((item) => item.card)
}

function sanitizePrefs(raw) {
  const viewMode = VALID_VIEW_MODES.has(raw?.viewMode) ? raw.viewMode : DEFAULT_FLEET_PREFS.viewMode
  const triageFilter = VALID_TRIAGE_IDS.has(raw?.triageFilter) ? raw.triageFilter : DEFAULT_FLEET_PREFS.triageFilter
  const exchangeFilter = typeof raw?.exchangeFilter === 'string' && raw.exchangeFilter.trim()
    ? raw.exchangeFilter.trim().toLowerCase()
    : DEFAULT_FLEET_PREFS.exchangeFilter
  const sortField = VALID_SORT_IDS.has(raw?.sortField) ? raw.sortField : DEFAULT_FLEET_PREFS.sortField
  const sortDir = VALID_SORT_DIRS.has(raw?.sortDir) ? raw.sortDir : getDefaultSortDir(sortField)
  return { viewMode, triageFilter, exchangeFilter, sortField, sortDir }
}

export function loadFleetPreferences(search) {
  let stored = null
  try {
    const text = globalThis.localStorage?.getItem(FLEET_PREFS_STORAGE_KEY)
    if (text) stored = JSON.parse(text)
  } catch {
    stored = null
  }

  let fromUrl = null
  try {
    const rawSearch = typeof search === 'string'
      ? search
      : (typeof window !== 'undefined' ? window.location?.search : '')
    if (rawSearch) {
      const params = new URLSearchParams(rawSearch)
      const view = params.get('view')
      const filter = params.get('filter')
      const exchange = params.get('exchange')
      const sort = params.get('sort')
      const dir = params.get('dir')
      if (view || filter || exchange || sort || dir) {
        fromUrl = {
          ...(view ? { viewMode: view } : {}),
          ...(filter ? { triageFilter: filter } : {}),
          ...(exchange ? { exchangeFilter: exchange } : {}),
          ...(sort ? { sortField: sort } : {}),
          ...(dir ? { sortDir: dir } : {}),
        }
      }
    }
  } catch {
    fromUrl = null
  }

  return sanitizePrefs({ ...stored, ...fromUrl })
}

export function saveFleetPreferences(prefs) {
  try {
    globalThis.localStorage?.setItem(FLEET_PREFS_STORAGE_KEY, JSON.stringify(sanitizePrefs(prefs)))
  } catch {
    // Ignore storage failures (private mode / restricted storage).
  }
}
