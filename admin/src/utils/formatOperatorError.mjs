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

const ENGINE_UNAVAILABLE_PREFIX_RE = /^Engine unavailable:\s*/i
const ENGINE_ERROR_PREFIX_RE = /^Engine error:\s*/i
const IPC_NOT_CONNECTED_RE = /^(?:Engine unavailable:\s*)?IPC not connected(?:\s*\(([^)]+)\))?$/i
const IPC_WS_CLOSED_RE = /^(?:Engine unavailable:\s*)?IPC (?:WebSocket not open|connection closed|client disconnected)(?:\s*\(([^)]+)\))?$/i
const IPC_TIMEOUT_RE = /^(?:Engine unavailable:\s*)?IPC request timeout(?::\s*[^\s(]+)?(?:\s*\(([^)]+)\))?$/i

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

  const syntheticUnreachable = /^Engine unreachable$/i.test(trimmed)
  if (notConnectedMatch || wsClosedMatch || syntheticUnreachable) {
    return {
      headline: `${exchangeName} engine is offline`,
      summary: statusSilent
        ? 'No recent status updates. Showing last known state until the engine reconnects.'
        : hasStatus
          ? `Showing last known data${marketStale ? ' (prices may be stale)' : ''} until the engine reconnects.`
          : 'Live status and order fills are paused until the engine reconnects.',
      technicalDetail: syntheticUnreachable ? null : (trimmed || null),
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

  if (ENGINE_ERROR_PREFIX_RE.test(trimmed)) {
    const detail = trimmed.replace(ENGINE_ERROR_PREFIX_RE, '').trim()
    return {
      headline: `${exchangeName} engine error`,
      summary: detail || 'The exchange engine reported an internal error.',
      technicalDetail: null,
      isTransport: false,
    }
  }

  if (trimmed) {
    const withoutPrefix = trimmed.replace(ENGINE_UNAVAILABLE_PREFIX_RE, '').trim()
    return {
      headline: `${exchangeName} engine connection issue`,
      summary: hasStatus
        ? 'Showing last known data while reconnecting to the engine.'
        : 'Live status and order fills are temporarily unavailable.',
      technicalDetail: withoutPrefix || trimmed,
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
 * Translate a single inline/toast error string (including composite `. `-joined
 * dashboard errors) so raw IPC transport messages never surface directly in
 * default operator views.
 *
 * @param {string | null | undefined} rawError
 * @param {{ exchange?: string }} [options]
 * @returns {string}
 */
function rewriteSegmentTransportError(part, exchange) {
  if (isTransportError(part)) {
    return formatOperatorError(part, { exchange }).headline
  }
  const colonIdx = part.indexOf(': ')
  if (colonIdx !== -1) {
    const tail = part.slice(colonIdx + 2)
    if (isTransportError(tail)) {
      return `${part.slice(0, colonIdx + 2)}${formatOperatorError(tail, { exchange }).headline}`
    }
  }
  return part
}

export function formatOperatorErrorText(rawError, { exchange } = {}) {
  const trimmed = typeof rawError === 'string' ? rawError.trim() : ''
  if (!trimmed) return ''
  if (isTransportError(trimmed)) {
    const { headline, summary } = formatOperatorError(trimmed, { exchange })
    return `${headline}. ${summary}`
  }
  const parts = trimmed.split(/\.\s+/)
  const rewritten = parts.map(part => rewriteSegmentTransportError(part, exchange))
  if (rewritten.some((part, i) => part !== parts[i])) {
    return rewritten.join('. ')
  }
  return trimmed
}
