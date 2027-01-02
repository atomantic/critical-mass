// Single owner for per-exchange badge glyphs/colors/display names; add new exchanges here only.
export const EXCHANGE_ICONS = {
  coinbase: '\u20bf',
  gemini: '\u264a',
  cryptocom: '\ud83d\udd37',
}

export const EXCHANGE_COLORS = {
  coinbase: 'bg-blue-600',
  gemini: 'bg-cyan-600',
  cryptocom: 'bg-indigo-600',
}

export const EXCHANGE_DISPLAY_NAMES = {
  coinbase: 'Coinbase',
  gemini: 'Gemini',
  cryptocom: 'Crypto.com',
}

export function formatExchangeName(exchange) {
  if (!exchange || typeof exchange !== 'string') return ''
  const key = exchange.toLowerCase()
  if (EXCHANGE_DISPLAY_NAMES[key]) return EXCHANGE_DISPLAY_NAMES[key]
  return `${exchange[0].toUpperCase()}${exchange.slice(1)}`
}

export function formatFundLabel(exchange, pairOrQuery) {
  const exchangeLabel = formatExchangeName(typeof exchange === 'string' ? exchange.trim() : '')
  const raw = typeof pairOrQuery === 'string' ? pairOrQuery.trim() : ''
  const pair = raw.startsWith('?')
    ? (new URLSearchParams(raw).get('pair') || '').trim()
    : raw
  if (exchangeLabel && pair) return `${exchangeLabel} / ${pair}`
  return exchangeLabel || pair
}
