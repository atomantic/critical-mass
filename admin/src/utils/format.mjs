// Shared display formatters (USD, percent, local timestamp, bytes). Pure, no React.
// The fund pages use one style per kind of value: formatUsd for money, formatPrice
// for prices, formatAsset for base-asset quantities and the 'localStamp'
// formatDateTime style for fill and order times.

const pad2 = (n) => String(n).padStart(2, '0')

const MAX_CACHED_DECIMALS = 20
const numberFormatters = new Map()

function formatEnUsNumber(value, minimumFractionDigits, maximumFractionDigits) {
  if (
    Number.isInteger(minimumFractionDigits) &&
    Number.isInteger(maximumFractionDigits) &&
    minimumFractionDigits >= 0 &&
    maximumFractionDigits >= minimumFractionDigits &&
    maximumFractionDigits <= MAX_CACHED_DECIMALS
  ) {
    const key = minimumFractionDigits * 32 + maximumFractionDigits
    let formatter = numberFormatters.get(key)
    if (!formatter) {
      formatter = new Intl.NumberFormat('en-US', {
        minimumFractionDigits,
        maximumFractionDigits,
      })
      numberFormatters.set(key, formatter)
    }
    return formatter.format(value)
  }
  return value.toLocaleString('en-US', {
    minimumFractionDigits,
    maximumFractionDigits,
  })
}

/**
 * USD in en-US with thousands separators, a leading sign and '---' for missing
 * or non-finite amounts.
 * Compact amounts use up to one decimal in thousands. The market style keeps
 * the arbitrage display's lowercase k, millions, and fixed compact precision.
 */
export function formatUsd(value, {
  signed = false,
  compact = false,
  decimals = 2,
  maxDecimals = decimals,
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
  return `${sign}$${formatEnUsNumber(abs, decimals, maxDecimals)}`
}

const USD_QUOTE_CURRENCIES = new Set(['USD', 'USDC', 'USDT', 'USDS', 'BUSD', 'DAI', 'PYUSD', 'GUSD'])

export function isUsdQuote(quoteCurrency) {
  return !quoteCurrency || USD_QUOTE_CURRENCIES.has(String(quoteCurrency).toUpperCase())
}

/**
 * Format an amount in a pair's quote currency: USD-pegged quotes use `$` via
 * formatUsd, while non-USD quotes (EUR, GBP, BTC, etc.) omit the dollar sign.
 */
export function formatQuote(value, quoteCurrency = 'USD', {
  signed = false,
  decimals = 2,
  maxDecimals = decimals,
  includeUnit = false,
} = {}) {
  if (!Number.isFinite(value)) return '---'
  if (isUsdQuote(quoteCurrency)) {
    const formatted = formatUsd(value, { signed, decimals, maxDecimals })
    return includeUnit && quoteCurrency ? `${formatted} ${quoteCurrency}` : formatted
  }
  const sign = value < 0 ? '-' : signed ? '+' : ''
  const abs = Math.abs(value)
  const formatted = `${sign}${formatEnUsNumber(abs, decimals, maxDecimals)}`
  return includeUnit && quoteCurrency ? `${formatted} ${quoteCurrency}` : formatted
}

// A half-spread in BTC dollars: whole dollars stay whole.
export const formatSpread = (value) => formatUsd(value, { decimals: Number.isInteger(value) ? 0 : 2 })

// "12.34%" — nullish/NaN-ish input renders as 0.
export const formatPercent = (n, decimals = 2) => `${(n || 0).toFixed(decimals)}%`

const JAN_PROBE = new Date(Date.UTC(2026, 0, 1))
const JUL_PROBE = new Date(Date.UTC(2026, 6, 1))

const shortDate = { month: 'short', day: 'numeric' }
const shortTime = { hour: 'numeric', minute: '2-digit' }
const clock = { hour: '2-digit', minute: '2-digit', second: '2-digit' }
const shortDateTime = { ...shortDate, ...shortTime }
const shortDateTimeSeconds = { ...shortDate, ...shortTime, second: '2-digit' }
const clock24 = { ...clock, hourCycle: 'h23' }

let cachedEnvTz
let cachedJanOffset = NaN
let cachedJulOffset = NaN
let shortDateFormatter = null
let shortDateTimeFormatter = null
let shortDateTimeSecondsFormatter = null
let clock24Formatter = null

function ensureDateTimeFormatters() {
  const envTz = globalThis.process?.env?.TZ
  const janOffset = JAN_PROBE.getTimezoneOffset()
  const julOffset = JUL_PROBE.getTimezoneOffset()
  if (envTz !== cachedEnvTz || janOffset !== cachedJanOffset || julOffset !== cachedJulOffset) {
    cachedEnvTz = envTz
    cachedJanOffset = janOffset
    cachedJulOffset = julOffset
    shortDateFormatter = new Intl.DateTimeFormat('en-US', shortDate)
    shortDateTimeFormatter = new Intl.DateTimeFormat('en-US', shortDateTime)
    shortDateTimeSecondsFormatter = new Intl.DateTimeFormat('en-US', shortDateTimeSeconds)
    clock24Formatter = new Intl.DateTimeFormat('en-US', clock24)
  }
}

ensureDateTimeFormatters()

const formatSafeDate = (formatter, date) => (
  Number.isNaN(date.getTime()) ? 'Invalid Date' : formatter.format(date)
)

export function formatDateTime(value, style = 'shortDateTime') {
  // A date-only trade record represents a calendar date in the viewer's timezone.
  const date = new Date(style === 'calendarDate' ? `${value}T00:00:00` : value)
  switch (style) {
    case 'calendarDate':
    case 'shortDate':
      ensureDateTimeFormatters()
      return formatSafeDate(shortDateFormatter, date)
    case 'shortDateTimeSeconds':
      ensureDateTimeFormatters()
      return formatSafeDate(shortDateTimeSecondsFormatter, date)
    case 'local':
      return date.toLocaleString()
    case 'clock24':
      ensureDateTimeFormatters()
      return clock24Formatter.format(date)
    case 'localClock24':
      return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
    case 'logTime':
      ensureDateTimeFormatters()
      return `${clock24Formatter.format(date)}.${String(date.getMilliseconds()).padStart(3, '0')}`
    case 'dateInput':
      return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
    case 'timeInput':
      return Number.isNaN(date.getTime()) ? '' : `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
    case 'localStamp':
      return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
    default:
      ensureDateTimeFormatters()
      return formatSafeDate(shortDateTimeFormatter, date)
  }
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

// The one price style: extra precision for lower-priced assets.
export function formatPrice(value) {
  if (!Number.isFinite(value)) return '---'
  const abs = Math.abs(value)
  if (abs === 0) return formatUsd(0)
  if (abs >= 100) return formatUsd(value)
  if (abs >= 1) return formatUsd(value, { maxDecimals: 4 })
  if (abs >= 0.01) return formatUsd(value, { decimals: 4, maxDecimals: 5 })
  return formatUsd(value, { decimals: 5, maxDecimals: 8 })
}

// Price formatted with formatPrice's magnitude tiers, using `$` for USD-pegged
// quotes and `<amount> <quoteCurrency>` for non-USD quote pairs.
export function formatQuotePrice(value, quoteCurrency = 'USD') {
  if (!Number.isFinite(value)) return '---'
  const formatted = formatPrice(value)
  if (isUsdQuote(quoteCurrency)) return formatted
  return `${formatted.replace(/^(-?)\$/, '$1')} ${quoteCurrency}`
}

// The formatters a fund view needs for its pair's quote currency. USD-pegged
// quotes render exactly like formatUsd/formatPrice; other quotes name the
// currency. `quoteLabel` is for headings that would otherwise say "USD".
export function quoteFormatters(quoteCurrency) {
  const usd = isUsdQuote(quoteCurrency)
  return {
    quoteLabel: usd ? 'USD' : quoteCurrency,
    formatMoney: (value, options) => usd
      ? formatUsd(value, options)
      : formatQuote(value, quoteCurrency, { ...options, includeUnit: true }),
    formatPrice: (value) => formatQuotePrice(value, quoteCurrency),
  }
}

// Decimal count for rounding a price typed into the Set-TP editor (2/4/5/8 by
// magnitude, matching formatPrice). This is an input precision, not a display
// style: shown prices go through formatPrice.
export function getPriceDecimals(price) {
  if (!Number.isFinite(price) || price === 0) return 2
  const abs = Math.abs(price)
  if (abs >= 100) return 2
  if (abs >= 1) return 4
  if (abs >= 0.01) return 5
  return 8
}

// Base-asset quantity, 8 decimals. Pass `currency` to append a unit suffix (omit/empty for a bare number).
// `stripTrailingZeros` drops trailing zeros from the 8-decimal value (e.g. "0.5" instead of "0.50000000").
export function formatAsset(value, currency = '', { stripTrailingZeros = false } = {}) {
  if (!Number.isFinite(value)) return '---'
  const fixed = value.toFixed(8)
  const formatted = stripTrailingZeros ? String(parseFloat(fixed)) : fixed
  return currency ? `${formatted} ${currency}` : formatted
}

// Format BTC price for chart display ($XX,XXX)
export function formatBTCPrice(value) {
  if (value == null) return ''
  return formatUsd(Number(value), { decimals: 0 })
}

// Elapsed and remaining times share the same unit breakdown. Countdown
// layouts retain the distinct zero states and clock precision.
export function formatDuration(ms, style = 'elapsed') {
  const expired = !Number.isFinite(ms) || ms <= 0
  const duration = expired ? 0 : ms
  if (style === 'interval') {
    if (duration >= 3_600_000) return `${duration / 3_600_000}hr`
    if (duration >= 60_000) return `${duration / 60_000}min`
    return `${duration / 1000}s`
  }
  if (style === 'age') {
    return duration < 3_600_000
      ? `${Math.max(1, Math.round(duration / 60_000))}m`
      : `${Math.round(duration / 3_600_000)}h`
  }

  const totalSeconds = style === 'roundedMinutes'
    ? Math.round(duration / 60_000) * 60
    : Math.floor(duration / 1000)
  const seconds = totalSeconds % 60
  const totalMinutes = Math.floor(totalSeconds / 60)
  const minutes = totalMinutes % 60
  const hours = Math.floor(totalMinutes / 60)

  if (style === 'clock') return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`
  if (style === 'minutes') return `${totalMinutes}:${pad2(seconds)}`
  if (style === 'roundedMinutes') {
    if (!Number.isFinite(ms) || ms < 0) return '-'
    return hours ? `${hours}h ${minutes}m` : `${minutes}m`
  }
  if (style === 'compact') {
    if (expired) return 'now'
    if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h ${minutes}m`
    if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`
  }
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${seconds}s`
  return `${seconds}s`
}
