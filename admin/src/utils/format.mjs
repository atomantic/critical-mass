// Shared display formatters (USD, percent, local timestamp, bytes). Pure, no React.

const pad2 = (n) => String(n).padStart(2, '0')

/**
 * USD with a leading sign and '---' for missing or non-finite amounts.
 * Compact amounts use up to one decimal in thousands. The market style keeps
 * the arbitrage display's lowercase k, millions, and fixed compact precision.
 */
export function formatUsd(value, {
  signed = false,
  compact = false,
  decimals = 2,
  maxDecimals = decimals,
  locale = 'en-US',
  grouping = true,
} = {}) {
  if (!Number.isFinite(value)) return '---'
  const sign = value < 0 ? '-' : signed ? '+' : ''
  const abs = Math.abs(value)
  if (compact === 'market') {
    if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(1)}M`
    if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}k`
    return `${sign}$${Math.round(abs)}`
  }
  if (compact && abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1).replace(/\.0$/, '')}K`
  if (!grouping) return `${sign}$${abs.toFixed(decimals)}`
  return `${sign}$${abs.toLocaleString(locale, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: maxDecimals,
  })}`
}

// A half-spread in BTC dollars: whole dollars stay whole.
export const formatSpread = (value) => formatUsd(value, { decimals: Number.isInteger(value) ? 0 : 2 })

// "12.34%" — nullish/NaN-ish input renders as 0.
export const formatPercent = (n, decimals = 2) => `${(n || 0).toFixed(decimals)}%`

const shortDate = { month: 'short', day: 'numeric' }
const shortTime = { hour: 'numeric', minute: '2-digit' }
const clock = { hour: '2-digit', minute: '2-digit', second: '2-digit' }

export function formatDateTime(value, style = 'shortDateTime') {
  // A date-only trade record represents a calendar date in the viewer's timezone.
  const date = new Date(style === 'calendarDate' ? `${value}T00:00:00` : value)
  switch (style) {
    case 'calendarDate':
    case 'shortDate':
      return date.toLocaleDateString('en-US', shortDate)
    case 'shortTime':
      return date.toLocaleTimeString('en-US', shortTime)
    case 'shortDateTimeSeconds':
      return date.toLocaleString('en-US', { ...shortDate, ...shortTime, second: '2-digit' })
    case 'local':
      return date.toLocaleString()
    case 'localDate':
      return date.toLocaleDateString(undefined, { ...shortDate, year: 'numeric' })
    case 'localTime':
      return date.toLocaleTimeString()
    case 'localShortDateTime':
      return date.toLocaleString(undefined, { ...shortDate, ...shortTime })
    case 'localWeekdayDateTime':
      return date.toLocaleString(undefined, { weekday: 'short', ...shortDate, ...shortTime })
    case 'localClock':
      return date.toLocaleTimeString(undefined, clock)
    case 'clock24':
      return date.toLocaleTimeString('en-US', { ...clock, hour12: false })
    case 'localClock24':
      return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
    case 'logTime':
      return `${date.toLocaleTimeString('en-US', { ...clock, hour12: false })}.${String(date.getMilliseconds()).padStart(3, '0')}`
    case 'utcStamp':
      return date.toISOString().replace('T', ' ').slice(0, 19)
    case 'dateInput':
      return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
    case 'timeInput':
      return Number.isNaN(date.getTime()) ? '' : `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
    case 'localStamp':
      return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
    default:
      return date.toLocaleString('en-US', { ...shortDate, ...shortTime })
  }
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

// Display extra precision for lower-priced assets.
export function formatPrice(value) {
  const abs = Math.abs(value || 0)
  if (abs === 0) return formatUsd(0)
  if (abs >= 100) return formatUsd(value)
  if (abs >= 1) return formatUsd(value, { maxDecimals: 4 })
  if (abs >= 0.01) return formatUsd(value, { decimals: 4, maxDecimals: 5 })
  return formatUsd(value, { decimals: 5, maxDecimals: 8 })
}

// Dynamic decimal count for a price, by magnitude tier (2/4/5 decimals).
// Distinct from formatPrice's own magnitude breakpoints below — used by formatPriceByMagnitude.
export function getPriceDecimals(price) {
  if (!price || price >= 100) return 2
  if (price >= 1) return 4
  return 5
}

// Price formatted with getPriceDecimals' fixed decimal count in the viewer's locale.
export function formatPriceByMagnitude(price, { usd = false } = {}) {
  const decimals = getPriceDecimals(price)
  if (usd) return formatUsd(price, { decimals, locale: [] })
  if (price == null || isNaN(price)) return '-'
  return price.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
}

// Asset format. Pass `currency` to append a unit suffix (omit/empty for a bare number).
// `stripTrailingZeros` drops trailing zeros from the 8-decimal value (e.g. "0.5" instead of "0.50000000").
export function formatAsset(value, currency = '', { stripTrailingZeros = false } = {}) {
  const fixed = (value || 0).toFixed(8)
  const formatted = stripTrailingZeros ? String(parseFloat(fixed)) : fixed
  return currency ? `${formatted} ${currency}` : formatted
}

// Format BTC price for chart display ($XX,XXX)
export function formatBTCPrice(value) {
  if (value == null) return ''
  return formatUsd(Number(value), { decimals: 0 })
}
