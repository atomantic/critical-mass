import { EXCHANGE_DISPLAY_NAMES } from '../components/exchangeStyles.js'
import { getBaseCurrency, getQuoteCurrency } from './productId.mjs'

export const MACRO_CATEGORIES = new Set([
  'monetary_policy',
  'economic_data',
  'geopolitical',
])

export const MAX_VISIBLE_FUND_CHIPS = 4

const EMPTY_MATCH = Object.freeze({
  scope: 'none',
  funds: Object.freeze([]),
  matchedExchanges: Object.freeze([]),
  overviewPath: '/',
  runningCount: 0,
})

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function hasBoundaryToken(text, token) {
  if (!text || !token) return false
  const cleaned = String(token).trim()
  if (!cleaned) return false
  const pattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(cleaned)}(?:$|[^a-z0-9])`, 'i')
  return pattern.test(text)
}

export function getFundExchange(fund) {
  return String(fund?.name ?? fund?.exchange ?? '').trim().toLowerCase()
}

export function getFundPair(fund) {
  return String(fund?.pair ?? fund?.productId ?? '').trim()
}

export function getFundKey(fund) {
  return `${getFundExchange(fund)}::${getFundPair(fund).toUpperCase()}`
}

export function fundDashboardPath(fund) {
  const exchange = getFundExchange(fund)
  const pair = getFundPair(fund)
  return `/${exchange}/${pair}`
}

export function isActiveFund(fund) {
  if (!fund || fund.lifecycle === 'closed') return false
  return Boolean(getFundExchange(fund) && getFundPair(fund))
}

export function isRunningFund(fund) {
  if (!fund) return false
  return Boolean(fund.regimeRunning ?? fund.isRunning ?? fund.running)
}

function collectAlertSearchText(alert) {
  if (!alert || typeof alert !== 'object') return ''
  const parts = [
    alert.title,
    alert.summary,
    alert.source,
    ...(Array.isArray(alert.matchedKeywords) ? alert.matchedKeywords : []),
  ]
  return parts
    .map(part => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean)
    .join(' ')
}

function getExchangeTokens(exchangeId) {
  const tokens = [exchangeId]
  const displayName = EXCHANGE_DISPLAY_NAMES[exchangeId]
  if (displayName && displayName.toLowerCase() !== exchangeId) {
    tokens.push(displayName)
  }
  return tokens
}

function getAssetTokens(pair) {
  if (!pair) return []
  const base = String(getBaseCurrency(pair) || '').trim().toUpperCase()
  const quote = String(getQuoteCurrency(pair) || '').trim().toUpperCase()
  const tokens = []
  if (base) tokens.push(base)
  if (quote && quote !== base) tokens.push(quote)
  return tokens
}

function sortMatchedFunds(funds) {
  return [...funds].sort((a, b) => {
    const runningDiff = Number(isRunningFund(b)) - Number(isRunningFund(a))
    if (runningDiff !== 0) return runningDiff
    const exCmp = getFundExchange(a).localeCompare(getFundExchange(b))
    if (exCmp !== 0) return exCmp
    return getFundPair(a).localeCompare(getFundPair(b))
  })
}

/**
 * Match a News Sentinel alert against configured active funds using
 * word-boundary token checks on exchange names and base/quote asset symbols,
 * with a market-wide fallback for macro categories.
 */
export function matchAlertToFunds(alert, funds) {
  if (!alert || !Array.isArray(funds) || funds.length === 0) {
    return EMPTY_MATCH
  }

  const activeFunds = []
  const seenKeys = new Set()
  for (const fund of funds) {
    if (!isActiveFund(fund)) continue
    const key = getFundKey(fund)
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    activeFunds.push(fund)
  }

  if (activeFunds.length === 0) {
    return EMPTY_MATCH
  }

  const searchText = collectAlertSearchText(alert)
  const matched = []

  if (searchText) {
    for (const fund of activeFunds) {
      const exchangeId = getFundExchange(fund)
      const pair = getFundPair(fund)
      const exchangeHit = getExchangeTokens(exchangeId).some(token => hasBoundaryToken(searchText, token))
      const assetHit = !exchangeHit && getAssetTokens(pair).some(token => hasBoundaryToken(searchText, token))
      if (exchangeHit || assetHit) {
        matched.push(fund)
      }
    }
  }

  if (matched.length > 0) {
    const sorted = sortMatchedFunds(matched)
    const matchedExchanges = [...new Set(sorted.map(getFundExchange))]
    const overviewPath = matchedExchanges.length === 1
      ? `/?exchange=${encodeURIComponent(matchedExchanges[0])}`
      : '/'
    return {
      scope: 'matched',
      funds: sorted,
      matchedExchanges,
      overviewPath,
      runningCount: sorted.filter(isRunningFund).length,
    }
  }

  const category = String(alert.category || '').trim().toLowerCase()
  if (MACRO_CATEGORIES.has(category)) {
    const sortedActive = sortMatchedFunds(activeFunds)
    return {
      scope: 'market-wide',
      funds: sortedActive,
      matchedExchanges: [],
      overviewPath: '/',
      runningCount: sortedActive.filter(isRunningFund).length,
    }
  }

  return EMPTY_MATCH
}

/**
 * Count unique active running funds in the configured fleet.
 */
export function countRunningActiveFunds(funds) {
  if (!Array.isArray(funds) || funds.length === 0) return 0
  const runningKeys = new Set()
  for (const fund of funds) {
    if (isActiveFund(fund) && isRunningFund(fund)) {
      runningKeys.add(getFundKey(fund))
    }
  }
  return runningKeys.size
}

/**
 * Count unique running active funds exposed across a list of active alerts.
 */
export function countExposedRunningFunds(alerts, funds) {
  if (!Array.isArray(alerts) || alerts.length === 0 || !Array.isArray(funds) || funds.length === 0) {
    return 0
  }
  const exposedKeys = new Set()
  for (const alert of alerts) {
    const match = matchAlertToFunds(alert, funds)
    if (match.scope === 'none') continue
    for (const fund of match.funds) {
      if (isRunningFund(fund)) {
        exposedKeys.add(getFundKey(fund))
      }
    }
  }
  return exposedKeys.size
}
