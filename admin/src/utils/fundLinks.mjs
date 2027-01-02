export const MAX_FILTER_QUERY_LENGTH = 200

export function clampFilterQueryInput(value) {
  if (typeof value !== 'string') return ''
  return value.length <= MAX_FILTER_QUERY_LENGTH
    ? value
    : value.slice(0, MAX_FILTER_QUERY_LENGTH)
}

export function normalizeFilterQueryValue(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length <= MAX_FILTER_QUERY_LENGTH
    ? trimmed
    : trimmed.slice(0, MAX_FILTER_QUERY_LENGTH)
}

function buildFundBasePath(exchange, pair, section) {
  const cleanExchange = typeof exchange === 'string' ? exchange.trim() : ''
  const cleanPair = typeof pair === 'string' ? pair.trim() : ''
  if (!cleanExchange || !cleanPair) return null
  return `/${encodeURIComponent(cleanExchange)}/${encodeURIComponent(cleanPair)}/${section}`
}

/**
 * Builds an encoded fund-scoped Transactions URL with optional filter query params.
 * Returns null when exchange or pair is unavailable.
 */
export function buildFundTransactionsHref(exchange, pair, { search, cycle, side, from, to } = {}) {
  const basePath = buildFundBasePath(exchange, pair, 'transactions')
  if (!basePath) return null
  const params = new URLSearchParams()
  const cleanSide = typeof side === 'string' ? side.trim() : ''
  if (cleanSide && cleanSide !== 'all') params.set('side', cleanSide)
  const cleanCycle = normalizeFilterQueryValue(cycle)
  if (cleanCycle && cleanCycle !== 'all') params.set('cycle', cleanCycle)
  const cleanSearch = normalizeFilterQueryValue(search)
  if (cleanSearch) params.set('search', cleanSearch)
  const cleanFrom = typeof from === 'string' ? from.trim() : ''
  if (cleanFrom) params.set('from', cleanFrom)
  const cleanTo = typeof to === 'string' ? to.trim() : ''
  if (cleanTo) params.set('to', cleanTo)
  const serialized = params.toString()
  return serialized ? `${basePath}?${serialized}` : basePath
}

/**
 * Builds an encoded fund-scoped Engine Logs URL with optional filter query params.
 * Returns null when exchange or pair is unavailable.
 */
export function buildFundLogsHref(exchange, pair, { q, errors, scope } = {}) {
  const basePath = buildFundBasePath(exchange, pair, 'logs')
  if (!basePath) return null
  const params = new URLSearchParams()
  const cleanQ = normalizeFilterQueryValue(q)
  if (cleanQ) params.set('q', cleanQ)
  if (errors) params.set('errors', '1')
  if (scope === 'all' || scope === 'pair') params.set('scope', scope)
  const serialized = params.toString()
  return serialized ? `${basePath}?${serialized}` : basePath
}

/**
 * Extracts { exchange, pair } from a fund route path such as
 * "/coinbase/BTC-USDC/transactions" or "/funds/coinbase/BTC-USDC/transactions".
 */
export function resolveFundFromPath(path) {
  if (typeof path !== 'string' || !path) return { exchange: '', pair: '' }
  const pathname = path.split('?')[0].split('#')[0]
  const segments = pathname.split('/').filter(Boolean)
  if (segments.length < 2) return { exchange: '', pair: '' }
  const last = segments[segments.length - 1]
  const hasSectionSuffix = last === 'transactions' || last === 'logs'
  const pairIdx = hasSectionSuffix ? segments.length - 2 : segments.length - 1
  const exchangeIdx = pairIdx - 1
  if (exchangeIdx < 0) return { exchange: '', pair: '' }
  try {
    return {
      exchange: decodeURIComponent(segments[exchangeIdx]),
      pair: decodeURIComponent(segments[pairIdx]),
    }
  } catch {
    return { exchange: segments[exchangeIdx], pair: segments[pairIdx] }
  }
}

/**
 * Extracts the pair value from a query string like "?pair=BTC-USDC".
 */
export function resolvePairFromQuery(pairQuery) {
  if (typeof pairQuery !== 'string' || !pairQuery) return ''
  const params = new URLSearchParams(pairQuery)
  return (params.get('pair') || '').trim()
}
