import { formatDateTime, pad2 } from './format.mjs'
import { formatExchangeName } from '../components/exchangeStyles.js'

const GATEWAY_PROCESS_NAME = 'critical-mass'
const EXCHANGE_PROCESS_PREFIX = 'critical-mass-'

function inferExchangeKey(processName, exchange) {
  if (typeof exchange === 'string' && exchange.trim()) {
    return exchange.trim().toLowerCase()
  }
  if (typeof processName === 'string' && processName.startsWith(EXCHANGE_PROCESS_PREFIX)) {
    const inferred = processName.slice(EXCHANGE_PROCESS_PREFIX.length).trim().toLowerCase()
    if (inferred) return inferred
  }
  return null
}

/**
 * Plain-language display label for a log stream service:
 * - "Gateway" for the gateway process
 * - "<Exchange> exchange engine" for exchange engines
 */
export function formatLogServiceLabel(processName, exchange) {
  const exchangeKey = inferExchangeKey(processName, exchange)
  if (exchangeKey) {
    return `${formatExchangeName(exchangeKey)} exchange engine`
  }
  if (!processName || processName === GATEWAY_PROCESS_NAME) {
    return 'Gateway'
  }
  return String(processName)
}

/**
 * Filesystem-safe lowercase slug for downloaded log filenames:
 * - "gateway" for the gateway process
 * - "<exchange>-engine" for exchange engines
 */
export function formatLogServiceSlug(processName, exchange) {
  const exchangeKey = inferExchangeKey(processName, exchange)
  if (exchangeKey) {
    return `${exchangeKey.replace(/[^a-z0-9-]+/g, '-')}-engine`
  }
  if (!processName || processName === GATEWAY_PROCESS_NAME) {
    return 'gateway'
  }
  const slug = String(processName).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
  return slug || 'service'
}

/**
 * Format visible log entries with local log timestamps for clipboard copy or file download.
 */
export function formatLogEntriesForExport(entries) {
  return entries
    .map((entry) => `${entry.formattedTime ?? formatDateTime(entry.timestamp, 'logTime')} ${entry.line ?? ''}`)
    .join('\n')
}

/**
 * Build a `.log` download filename with the service slug and a local timestamp.
 */
export function buildLogDownloadFilename(processName, exchange, now = new Date()) {
  const slug = formatLogServiceSlug(processName, exchange)
  const stamp = [
    now.getFullYear(),
    pad2(now.getMonth() + 1),
    pad2(now.getDate()),
  ].join('-') + `-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`
  return `${slug}-${stamp}.log`
}

const REGEX_META_CHARS = /[.*+?^${}()|[\]\\]/g

/**
 * Build an exact delimited matcher for a trading pair in shared exchange log lines.
 * Requires non-identifier boundaries around the pair token so prefixes/suffixes
 * never collide (e.g. `BTC-USD` will not match `[BTC-USDC]`, `[WBTC-USD]`, or `BTC-USD-PERP`).
 *
 * @param {string | null | undefined} pair
 * @returns {RegExp | null}
 */
export function buildPairLogMatcher(pair) {
  const normalized = typeof pair === 'string' ? pair.trim().toLowerCase() : ''
  if (!normalized) return null
  const escaped = normalized.replace(REGEX_META_CHARS, '\\$&')
  return new RegExp(`(?:^|[^a-z0-9_-])${escaped}(?:$|[^a-z0-9_-])`)
}

/**
 * Test whether a lowercased log line contains an exact delimited match for `matcher`.
 *
 * @param {string} lineLower
 * @param {RegExp | null} matcher
 * @returns {boolean}
 */
export function matchesPairLogLine(lineLower, matcher) {
  if (!matcher) return true
  return matcher.test(lineLower)
}
