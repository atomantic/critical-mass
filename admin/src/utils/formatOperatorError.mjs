const EXCHANGE_LABELS = {
  coinbase: 'Coinbase',
  gemini: 'Gemini',
  cryptocom: 'Crypto.com',
}

export function formatExchangeName(exchange) {
  if (!exchange || typeof exchange !== 'string') return 'Exchange'
  const key = exchange.trim().toLowerCase()
  if (!key) return 'Exchange'
  return EXCHANGE_LABELS[key] || `${key[0].toUpperCase()}${key.slice(1)}`
}

const IPC_NOT_CONNECTED_RE = /^IPC not connected(?:\s*\(([^)]+)\))?$/i
const IPC_WS_CLOSED_RE = /^IPC WebSocket not open(?:\s*\(([^)]+)\))?$/i
const IPC_TIMEOUT_RE = /^IPC request timeout(?::\s*[^\s(]+)?(?:\s*\(([^)]+)\))?$/i

export function isTransportError(rawError) {
  if (typeof rawError !== 'string') return false
  const text = rawError.trim()
  return IPC_NOT_CONNECTED_RE.test(text)
    || IPC_WS_CLOSED_RE.test(text)
    || IPC_TIMEOUT_RE.test(text)
}

/**
 * Translate raw engine/IPC errors into plain-language operator copy while
 * keeping the original diagnostic string for an optional disclosure panel.
 *
 * @param {string | null | undefined} rawError
 * @param {{ exchange?: string, statusSilent?: boolean, hasStatus?: boolean, marketStale?: boolean }} [options]
 * @returns {{ headline: string, summary: string, technicalDetail: string | null, isTransport: boolean }}
 */
export function formatOperatorError(rawError, {
  exchange,
  statusSilent = false,
  hasStatus = false,
  marketStale = false,
} = {}) {
  const trimmed = typeof rawError === 'string' ? rawError.trim() : ''
  const notConnectedMatch = trimmed.match(IPC_NOT_CONNECTED_RE)
  const wsClosedMatch = trimmed.match(IPC_WS_CLOSED_RE)
  const timeoutMatch = trimmed.match(IPC_TIMEOUT_RE)
  const matchedExchange = notConnectedMatch?.[1] || wsClosedMatch?.[1] || timeoutMatch?.[1] || exchange
  const exchangeName = formatExchangeName(matchedExchange)

  if (timeoutMatch) {
    return {
      headline: `${exchangeName} engine did not respond in time`,
      summary: hasStatus
        ? 'Showing last known data until the engine responds.'
        : 'Live status and order fills are paused until the engine responds.',
      technicalDetail: trimmed || null,
      isTransport: true,
    }
  }

  if (notConnectedMatch || wsClosedMatch || /^Engine unreachable$/i.test(trimmed)) {
    return {
      headline: `${exchangeName} engine is offline`,
      summary: statusSilent
        ? 'No recent status updates. Showing last known state until the engine reconnects.'
        : hasStatus
          ? `Showing last known data${marketStale ? ' (prices may be stale)' : ''} until the engine reconnects.`
          : 'Live status and order fills are paused until the engine reconnects.',
      technicalDetail: trimmed || null,
      isTransport: Boolean(notConnectedMatch || wsClosedMatch),
    }
  }

  if (statusSilent) {
    return {
      headline: `${exchangeName} engine is offline`,
      summary: 'No recent status updates. Showing last known state until the engine reconnects.',
      technicalDetail: trimmed || null,
      isTransport: false,
    }
  }

  if (trimmed) {
    return {
      headline: `${exchangeName} engine connection issue`,
      summary: hasStatus
        ? 'Showing last known data while reconnecting to the engine.'
        : 'Live status and order fills are temporarily unavailable.',
      technicalDetail: trimmed,
      isTransport: false,
    }
  }

  return {
    headline: `${exchangeName} engine is offline`,
    summary: 'Live status and order fills are paused until the engine reconnects.',
    technicalDetail: null,
    isTransport: false,
  }
}

/**
 * Translate a single inline/toast error string so raw IPC transport messages
 * never surface directly in default operator views.
 *
 * @param {string | null | undefined} rawError
 * @param {{ exchange?: string }} [options]
 * @returns {string}
 */
export function formatOperatorErrorText(rawError, { exchange } = {}) {
  const trimmed = typeof rawError === 'string' ? rawError.trim() : ''
  if (!trimmed) return ''
  if (!isTransportError(trimmed)) return trimmed
  const { headline, summary } = formatOperatorError(trimmed, { exchange })
  return `${headline}. ${summary}`
}
