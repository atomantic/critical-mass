import { formatExchangeName } from '../components/exchangeStyles.js'

const ENGINE_UNAVAILABLE_PREFIX_RE = /^Engine unavailable:\s*/i
const ENGINE_ERROR_PREFIX_RE = /^Engine error:\s*/i
const IPC_NOT_CONNECTED_RE = /^(?:Engine unavailable:\s*)?IPC not connected(?:\s*\(([^)]+)\))?$/i
const IPC_WS_CLOSED_RE = /^(?:Engine unavailable:\s*)?IPC (?:WebSocket not open|connection closed|client disconnected)(?:\s*\(([^)]+)\))?$/i
const IPC_TIMEOUT_RE = /^(?:Engine unavailable:\s*)?IPC request timeout(?::\s*[^\s(]+)?(?:\s*\(([^)]+)\))?$/i
const ENGINE_DISCONNECTED_RE = /^(?:Engine unavailable:\s*)?Engine\s+([a-z0-9_-]+)\s+is disconnected$/i
const EXCHANGE_API_HTTP_ERROR_RE = /^(Coinbase|Gemini|Crypto\.com)\s+API\s+(\d{3})(?::\s*(.*))?$/i
const EXCHANGE_AUTH_DETAIL_RE = /\b(?:InvalidSignature|InvalidApiKey|InvalidNonce|BadNonce|Unauthorized|Forbidden|AUTHENTICATION_ERROR|UNAUTHENTICATED|PERMISSION_DENIED|10002)\b/i

const OPERATOR_REASON_LABELS = {
  // Restore blocked writer reasons
  'ipc-timeout': 'did not respond in time',
  'ipc-disconnected': 'engine is offline',
  'no-ipc-client': 'engine connection unavailable',
  'no-ack': 'did not confirm shutdown',
  'malformed-ack': 'returned an invalid shutdown response',
  'stop-reported-failure': 'reported a shutdown failure',
  'stop-request-failed': 'shutdown request failed',
  'pending-writes-in-flight': 'still writing data',
  'gateway-writer-stop-failed': 'gateway service did not stop',

  // Arbitrage close reasons
  'venue disabled': 'venue disabled',
  'venue_disabled': 'venue disabled',
  'venue-disabled': 'venue disabled',
  'monitor stopped': 'monitor stopped',
  'monitor_stopped': 'monitor stopped',
  'monitor-stopped': 'monitor stopped',

  // UpDown trend gate reasons
  'insufficient-data': 'not enough candle history',
  'insufficient_data': 'not enough candle history',
  'ema-bearish': '1h EMA trend is bearish',
  'macd-obv-bearish': '15m/1h momentum and volume are bearish',
  open: 'open',

  // UpDown closed cycle reasons
  exit: 'exit',
  knock_out_floor: 'KO floor',
  knock_out_ceiling: 'KO ceiling',
  expiry: 'expiry',

  // Regime placement intent & risk reasons
  ipc_timeout: 'did not respond in time',
  exchange_timeout: 'exchange did not respond in time',
  network_error: 'network error',
  unknown_outcome: 'exchange outcome could not be confirmed',
  ambiguous_response: 'exchange returned an unclear response',
  persist_failed: 'could not save order record',
  unreadable_intent_file: 'order record file could not be read',
  cancel_unconfirmed: 'order cancellation not confirmed',
  spread_pause: 'paused due to wide spread',
  scaling_disabled: 'position scaling disabled',
  macro_paused: 'paused by macro filter',
  cycle_buys_limit: 'cycle buy limit reached',
  asset_cap: 'asset limit reached',
  empty_ladder: 'no ladder levels available',
  open_orders_limit: 'open orders limit reached',
}

const OPERATOR_ACTION_LABELS = {
  ENTER: 'Enter position',
  ADD: 'Add to position',
  EXIT: 'Exit position',
  HOLD: 'Hold position',
  STAND_ASIDE: 'Stand aside',
  CHECK_APP: 'Check app',
  STALE: 'Waiting for fresh data',
}

const REGIME_HEALTH_TOASTS = {
  AUTH_DENIED: { type: 'error', title: 'API key denied — trading paused' },
  SAFE: { type: 'warning', title: 'Safe mode active — new entries paused' },
  ACTIVE: { type: 'success', title: 'Trading health restored' },
}

const UNDERSCORE_TOKEN_RE = /^[a-z0-9]+(?:_[a-z0-9]+)+$/i
const KEBAB_TOKEN_RE = /^[a-z0-9]+(?:-[a-z0-9]+)+$/

const REDACTED_VALUE = '[REDACTED]'

// Matches V8 stack frames so raw paths/frames never surface in operator copy.
const STACK_FRAMES_RE = /\r?\n[ \t]*at [^\n]*(?:\D:\d+:\d+|\.[cm]?[jt]sx?:\d+|<anonymous>|\(native|\(index \d+)\)?[ \t\r]*(?:\n[\s\S]*)?$/
// Private-key PEM blocks (complete or truncated) must be stripped before generic key-value redaction.
const PEM_PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 _-]*PRIVATE KEY[A-Z0-9 _-]*-----[\s\S]*?-----END [A-Z0-9 _-]*PRIVATE KEY[A-Z0-9 _-]*-----/gi
const PEM_PRIVATE_KEY_TRUNCATED_RE = /-----BEGIN [A-Z0-9 _-]*PRIVATE KEY[A-Z0-9 _-]*-----[\s\S]*$/gi
const SECRET_FIELD_NAME = '(?:proxy[-_]?authorization|authorization|set[-_]?cookie|cookie|x[-_]?api[-_]?key|x[-_]?auth[-_]?token|x[-_]?operator[-_]?bootstrap|[a-z0-9_.-]*(?:api[-_]?key|api[-_]?secret|private[-_]?key|secret|password|passwd|passphrase|credential|token))'
// Complete or truncated array values for secret/cookie headers (e.g. Node/HTTP JSON `{"set-cookie":[...]}`).
const ARRAY_SECRET_FIELD_RE = new RegExp(`((?:\\\\?["'])?\\b${SECRET_FIELD_NAME}(?:\\\\?["'])?\\s*[:=]\\s*)(?!\\[REDACTED\\])\\[(?:"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^"'[\\]])*\\]`, 'gi')
const TRUNCATED_ARRAY_SECRET_FIELD_RE = new RegExp(`((?:\\\\?["'])?\\b${SECRET_FIELD_NAME}(?:\\\\?["'])?\\s*[:=]\\s*)(?!\\[REDACTED\\]|\\["\\[REDACTED\\]"\\])\\[[\\s\\S]*$`, 'gi')
// Complete Cookie and Set-Cookie headers (including multi-cookie `;`-delimited values, attributes, and RFC 7230 folded continuations).
const QUOTED_COOKIE_HEADER_RE = /(["']?\b(?:set[-_]?)?cookie["']?\s*[:=]\s*)(["'])(?:\\.|(?!\2)[^\\])*\2/gi
const FOLDED_HEADER_CONTINUATION = '(?:\\r?\\n[ \\t]+|(?:\\\\r\\\\n|\\\\n)(?:[ \\t]|\\\\t)+)(?:(?!\\\\r|\\\\n)[^\\r\\n])*'
const COOKIE_HEADER_RE = new RegExp(
  `(\\b(?:set[-_]?)?cookie[ \\t]*[:=][ \\t]*)(?![ \\t]*(?:\\[["']?\\[REDACTED\\]["']?\\]|["']\\[REDACTED\\]["'])(?:[ \\t]*(?:[,}\\]]|\\r?\\n(?![ \\t])|(?:\\\\r\\\\n|\\\\n)(?![ \\t]|\\\\t)|$)))(?![ \\t]*\\[REDACTED\\][ \\t]*(?:\\r?\\n(?![ \\t])|(?:\\\\r\\\\n|\\\\n)(?![ \\t]|\\\\t)|$))(?:(?:(?!\\\\r|\\\\n)[^\\r\\n])+(?:${FOLDED_HEADER_CONTINUATION})*|(?:${FOLDED_HEADER_CONTINUATION})+)`,
  'gi',
)
const URL_USERINFO_RE = /(\bhttps?:\/\/)([^\s/@"'<>]+)@/gi
const AUTH_SCHEME_RE = /\b(Bearer|Basic)((?:\s|\\[tnr])+)(?!\[REDACTED\])[^\s"'<>\\,;}\]]+/gi
const AUTH_HEADER_SCHEME_RE = /(\b(?:proxy[-_]?)?authorization\s*[:=]\s*(?:token|apikey|digest|hmac)\s+)[^\s&,;}\])"'<>]+/gi
const KNOWN_TOKEN_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pous]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g
const QUOTED_SECRET_FIELD_RE = new RegExp(`(["']?\\b${SECRET_FIELD_NAME}["']?\\s*[:=]\\s*)(["'])(?:\\\\.|(?!\\2)[^\\\\])*\\2`, 'gi')
const UNQUOTED_SECRET_FIELD_RE = new RegExp(`(\\b${SECRET_FIELD_NAME}\\s*[:=]\\s*)(?!(?:Bearer|Basic|Token|ApiKey|Digest|Hmac)\\s+\\[REDACTED\\]|\\["\\[REDACTED\\]"\\]|\\[REDACTED\\])[^\\s&,;}\\]\\)"'<>]+`, 'gi')

/**
 * Browser-safe scrubber for operator summaries and technical diagnostics.
 * Strips private-key PEM blocks, serialized secret/cookie header arrays, and
 * complete Cookie/Set-Cookie headers (including folded continuations) first,
 * then redacts authorization headers, bearer/basic credentials, secret/password/token
 * key-value fields, URL userinfo, known token prefixes, and V8 stack frames so
 * unsanitized proxy or network errors cannot leak sensitive material into the UI.
 *
 * @param {unknown} rawText
 * @returns {string}
 */
export function scrubOperatorErrorText(rawText) {
  if (typeof rawText !== 'string') return ''
  const trimmed = rawText.replace(STACK_FRAMES_RE, '').trim()
  if (!trimmed) return ''
  return trimmed
    .replace(PEM_PRIVATE_KEY_BLOCK_RE, REDACTED_VALUE)
    .replace(PEM_PRIVATE_KEY_TRUNCATED_RE, REDACTED_VALUE)
    .replace(ARRAY_SECRET_FIELD_RE, `$1["${REDACTED_VALUE}"]`)
    .replace(TRUNCATED_ARRAY_SECRET_FIELD_RE, `$1["${REDACTED_VALUE}"]`)
    .replace(QUOTED_COOKIE_HEADER_RE, `$1$2${REDACTED_VALUE}$2`)
    .replace(COOKIE_HEADER_RE, `$1${REDACTED_VALUE}`)
    .replace(URL_USERINFO_RE, `$1${REDACTED_VALUE}@`)
    .replace(AUTH_SCHEME_RE, `$1$2${REDACTED_VALUE}`)
    .replace(AUTH_HEADER_SCHEME_RE, `$1${REDACTED_VALUE}`)
    .replace(QUOTED_SECRET_FIELD_RE, `$1$2${REDACTED_VALUE}$2`)
    .replace(UNQUOTED_SECRET_FIELD_RE, `$1${REDACTED_VALUE}`)
    .replace(KNOWN_TOKEN_RE, REDACTED_VALUE)
}

function lowercaseLeading(sentence) {
  if (!sentence) return ''
  return `${sentence[0].toLowerCase()}${sentence.slice(1)}`
}

/**
 * Whether an HTTP status (or 0 / missing transport failure) leaves the outcome
 * of a state-changing request uncertain because the server or upstream exchange
 * may have already applied it before the failure occurred.
 *
 * @param {number | null | undefined} status
 * @returns {boolean}
 */
export function isAmbiguousMutationStatus(status) {
  const code = Number(status)
  return !Number.isFinite(code) || code <= 0 || code === 408 || code >= 500
}

/**
 * Translate an HTTP status code or transport failure (status 0 / missing) into
 * plain-language operator guidance without exposing raw `HTTP <status>` codes.
 *
 * When `mutation` is true, ambiguous statuses (0, 408, 5xx) advise refreshing
 * status before retrying instead of blindly recommending a retry.
 *
 * @param {number | null | undefined} status
 * @param {{ prefix?: string, mutation?: boolean }} [options]
 * @returns {string}
 */
export function formatHttpStatusError(status, { prefix, mutation = false } = {}) {
  const code = Number(status)
  let detail
  if (!Number.isFinite(code) || code <= 0) {
    detail = mutation
      ? 'The server did not respond. The request may have reached the server; refresh status before retrying.'
      : 'The server did not respond. Check your connection and try again.'
  } else if (code < 400) {
    detail = 'The server reported a failure without giving a reason. Check the engine logs.'
  } else if (code === 401) {
    detail = 'Your session is no longer authorized. Sign in again and retry.'
  } else if (code === 403) {
    detail = 'This action is not permitted. Check your access settings and try again.'
  } else if (code === 404) {
    detail = 'The requested resource could not be found. Refresh the page and try again.'
  } else if (code === 408) {
    detail = mutation
      ? 'The server did not respond in time. The request may have been applied; refresh status before retrying.'
      : 'The server did not respond in time. Try again in a moment.'
  } else if (code === 409) {
    detail = 'This conflicts with another operation in progress. Refresh and try again.'
  } else if (code === 429) {
    detail = 'Too many requests were sent. Wait a moment and try again.'
  } else if (code < 500) {
    detail = 'The server rejected the request. Check your input and try again.'
  } else if (code === 502 || code === 503 || code === 504) {
    detail = mutation
      ? 'The server is temporarily unavailable. The request may have been applied; refresh status before retrying.'
      : 'The server is temporarily unavailable. Wait a moment and try again.'
  } else {
    detail = mutation
      ? 'The server encountered an internal error. The request may have been applied; refresh status and check the engine logs before retrying.'
      : 'The server encountered an internal error. Try again or check the engine logs.'
  }

  const trimmedPrefix = typeof prefix === 'string' ? prefix.trim().replace(/[:.]+$/, '') : ''
  return trimmedPrefix ? `${trimmedPrefix}: ${lowercaseLeading(detail)}` : detail
}

/**
 * Translate a `regime:health` mode enum into plain-language toast metadata.
 *
 * @param {string | null | undefined} mode
 * @param {{ denialScope?: string }} [options]
 * @returns {{ type: 'error' | 'warning' | 'success', title: string } | null}
 */
export function formatRegimeHealthToast(mode, { denialScope } = {}) {
  if (typeof mode !== 'string') return null
  const key = mode.trim().toUpperCase()
  if (!Object.hasOwn(REGIME_HEALTH_TOASTS, key)) return null
  const toast = REGIME_HEALTH_TOASTS[key]
  if (denialScope === 'orders') {
    return { ...toast, title: 'Exchange refusing new orders — trading paused' }
  }
  return toast
}

export function isTransportError(rawError) {
  if (typeof rawError !== 'string') return false
  const text = rawError.trim()
  return IPC_NOT_CONNECTED_RE.test(text)
    || IPC_WS_CLOSED_RE.test(text)
    || IPC_TIMEOUT_RE.test(text)
    || ENGINE_DISCONNECTED_RE.test(text)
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
  const trimmed = scrubOperatorErrorText(rawError)
  const notConnectedMatch = trimmed.match(IPC_NOT_CONNECTED_RE)
  const wsClosedMatch = trimmed.match(IPC_WS_CLOSED_RE)
  const timeoutMatch = trimmed.match(IPC_TIMEOUT_RE)
  const disconnectedMatch = trimmed.match(ENGINE_DISCONNECTED_RE)
  const matchedExchange = notConnectedMatch?.[1] || wsClosedMatch?.[1] || timeoutMatch?.[1] || disconnectedMatch?.[1] || exchange
  const exchangeName = formatExchangeName(typeof matchedExchange === 'string' ? matchedExchange.trim() : '') || 'Exchange'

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
  if (notConnectedMatch || wsClosedMatch || disconnectedMatch || syntheticUnreachable) {
    return {
      headline: `${exchangeName} engine is offline`,
      summary: statusSilent
        ? 'No recent status updates. Showing last known state until the engine reconnects.'
        : hasStatus
          ? `Showing last known data${marketStale ? ' (prices may be stale)' : ''} until the engine reconnects.`
          : 'Live status and order fills are paused until the engine reconnects.',
      technicalDetail: syntheticUnreachable ? null : (trimmed || null),
      isTransport: Boolean(notConnectedMatch || wsClosedMatch || disconnectedMatch),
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
 * @param {{ exchange?: string, allowRetry?: boolean }} [options]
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

function formatExchangeApiHttpError(text, exchange, { allowRetry = false } = {}) {
  const match = text.match(EXCHANGE_API_HTTP_ERROR_RE)
  if (!match) return null
  const [, matchedName, statusStr, detail = ''] = match
  const status = Number(statusStr)
  const exchangeKey = typeof exchange === 'string' && exchange.trim()
    ? exchange.trim().toLowerCase()
    : matchedName.toLowerCase().replace(/\./g, '')
  const exchangeName = formatExchangeName(exchangeKey) || matchedName

  if (status === 401 || status === 403 || EXCHANGE_AUTH_DETAIL_RE.test(detail)) {
    if (exchangeKey === 'coinbase') {
      return 'Coinbase could not verify these credentials. Check that the ECDSA private key matches your API key name and has account read permissions.'
    }
    return `${exchangeName} could not verify these credentials. Check your API key, secret, and account permissions.`
  }
  if (status === 429) {
    return `${exchangeName} rate-limited the request. Wait a moment and try again.`
  }
  if (status >= 500 && status <= 599) {
    return allowRetry
      ? `${exchangeName} is temporarily unavailable. Wait a moment and try again.`
      : `${exchangeName} is temporarily unavailable.`
  }
  return null
}

export function formatOperatorErrorText(rawError, { exchange, allowRetry = false } = {}) {
  const trimmed = scrubOperatorErrorText(rawError)
  if (!trimmed) return ''
  if (isTransportError(trimmed)) {
    const { headline, summary } = formatOperatorError(trimmed, { exchange })
    return `${headline}. ${summary}`
  }
  const exchangeApiError = formatExchangeApiHttpError(trimmed, exchange, { allowRetry })
  if (exchangeApiError) return exchangeApiError
  const parts = trimmed.split(/\.\s+/)
  const rewritten = parts.map(part => rewriteSegmentTransportError(part, exchange))
  if (rewritten.some((part, i) => part !== parts[i])) {
    return rewritten.join('. ')
  }
  return trimmed
}

/**
 * Translate backend reason tokens (kebab-case, snake_case, or transport errors)
 * into plain-language operator copy with a safe humanized fallback for unknown tokens.
 *
 * @param {string | null | undefined} rawReason
 * @param {{ exchange?: string, fallback?: string }} [options]
 * @returns {string}
 */
export function formatOperatorReason(rawReason, { exchange, fallback = '' } = {}) {
  if (typeof rawReason !== 'string') return fallback
  const trimmed = scrubOperatorErrorText(rawReason)
  if (!trimmed) return fallback

  const lower = trimmed.toLowerCase()
  if (Object.hasOwn(OPERATOR_REASON_LABELS, lower)) {
    return OPERATOR_REASON_LABELS[lower]
  }

  const formattedError = formatOperatorErrorText(trimmed, { exchange })
  if (formattedError !== trimmed) {
    return formattedError
  }

  if (UNDERSCORE_TOKEN_RE.test(trimmed)) {
    return trimmed.replace(/_/g, ' ').toLowerCase()
  }

  if (KEBAB_TOKEN_RE.test(trimmed)) {
    return trimmed.replace(/-/g, ' ')
  }

  return trimmed
}

/**
 * Translate uppercase/underscore backend action enums (e.g. STAND_ASIDE, ENTER)
 * into plain-language operator labels with a safe humanized fallback.
 *
 * @param {string | null | undefined} rawAction
 * @param {{ fallback?: string }} [options]
 * @returns {string}
 */
export function formatOperatorAction(rawAction, { fallback = '' } = {}) {
  if (typeof rawAction !== 'string') return fallback
  const trimmed = rawAction.trim()
  if (!trimmed) return fallback

  const upper = trimmed.toUpperCase()
  if (Object.hasOwn(OPERATOR_ACTION_LABELS, upper)) {
    return OPERATOR_ACTION_LABELS[upper]
  }

  const words = trimmed.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
  if (!words) return fallback
  return `${words[0].toUpperCase()}${words.slice(1)}`
}
