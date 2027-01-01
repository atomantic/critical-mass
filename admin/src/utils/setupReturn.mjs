const VALID_RETURN_PATH = /^\/([a-z0-9_-]+)\/([A-Za-z0-9_-]+)$/i
const SAFE_INTERNAL_PATH = /^\/(?:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)?$/
export const RESUME_ADD_FUND = 'add-fund'
export const SETUP_RETURN_PARAM = 'setup'
const SETUP_RETURN_VALUE = '1'

/**
 * Validate that a path is a safe relative internal pathname (no scheme,
 * protocol-relative prefix, backslash, query/hash injection, or traversal).
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isSafeInternalPath(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//')) return false
  if (!SAFE_INTERNAL_PATH.test(raw)) return false
  const segments = raw.split('/').filter(Boolean)
  return !segments.some((segment) => segment === '.' || segment === '..')
}

/**
 * Build the query string carrying guided fund-setup return context.
 *
 * @param {string} exchange
 * @param {string} pair
 * @returns {string}
 */
function buildSetupReturnQuery(exchange, pair) {
  if (!exchange || !pair) return ''
  return `?returnTo=${encodeURIComponent(`/${exchange}/${pair}`)}&${SETUP_RETURN_PARAM}=${SETUP_RETURN_VALUE}`
}

/**
 * Build a global Exchange Keys path, optionally carrying fund-setup return
 * context (either an existing `{ exchange, pair, fromSetup: true }` fund
 * setup checklist link or a new-fund draft `{ returnTo, resume: 'add-fund' }`).
 *
 * @param {string} [exchange]
 * @param {{ exchange?: string, pair?: string, fromSetup?: boolean, returnTo?: string, resume?: string } | null} [returnTarget]
 * @returns {string}
 */
export function buildExchangeKeysPath(exchange, returnTarget = null) {
  const base = exchange ? `/keys/${encodeURIComponent(exchange)}` : '/keys'
  if (returnTarget?.resume === RESUME_ADD_FUND && isSafeInternalPath(returnTarget.returnTo)) {
    return `${base}?returnTo=${encodeURIComponent(returnTarget.returnTo)}&resume=${RESUME_ADD_FUND}`
  }
  const query = returnTarget?.fromSetup && returnTarget?.exchange && returnTarget?.pair
    ? buildSetupReturnQuery(returnTarget.exchange, returnTarget.pair)
    : ''
  return `${base}${query}`
}

/**
 * Build a per-fund Config path, optionally carrying fund-setup return context.
 *
 * @param {string} exchange
 * @param {string} pair
 * @param {{ fromSetup?: boolean }} [options]
 * @returns {string}
 */
export function buildFundConfigPath(exchange, pair, { fromSetup = false } = {}) {
  if (!exchange || !pair) return '/'
  const base = `/${exchange}/${pair}/config`
  return fromSetup ? `${base}${buildSetupReturnQuery(exchange, pair)}` : base
}

/**
 * Parse and validate guided fund-setup return context from URL search params.
 * Only accepts relative internal paths to prevent open redirects, and requires
 * explicit setup intent (`resume=add-fund` or `setup=1`).
 *
 * @param {string} [search]
 * @returns {(
 *   | { mode: 'fund', path: string, exchange: string, pair: string }
 *   | { mode: 'add-fund', path: string, returnTo: string, resume: 'add-fund' }
 *   | null
 * )}
 */
export function parseSetupReturn(search = '') {
  if (!search) return null
  const params = new URLSearchParams(search)
  const raw = params.get('returnTo')
  if (!raw || raw.startsWith('//')) return null
  if (params.get('resume') === RESUME_ADD_FUND) {
    if (!isSafeInternalPath(raw)) return null
    return {
      mode: 'add-fund',
      path: `${raw}?resume=${RESUME_ADD_FUND}`,
      returnTo: raw,
      resume: RESUME_ADD_FUND,
    }
  }
  if (params.get(SETUP_RETURN_PARAM) !== SETUP_RETURN_VALUE) return null
  const match = VALID_RETURN_PATH.exec(raw)
  if (!match) return null
  const [, exchange, pair] = match
  return {
    mode: 'fund',
    path: `/${exchange}/${pair}`,
    exchange: exchange.toLowerCase(),
    pair,
  }
}
