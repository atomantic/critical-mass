const VALID_RETURN_PATH = /^\/([a-z0-9_-]+)\/([A-Za-z0-9_-]+)$/i

/**
 * Build the query string carrying guided fund-setup return context.
 *
 * @param {string} exchange
 * @param {string} pair
 * @returns {string}
 */
export function buildSetupReturnQuery(exchange, pair) {
  if (!exchange || !pair) return ''
  return `?returnTo=${encodeURIComponent(`/${exchange}/${pair}`)}`
}

/**
 * Build a global Exchange Keys path, optionally carrying fund-setup return context.
 *
 * @param {string} [exchange]
 * @param {{ exchange?: string, pair?: string } | null} [returnFund]
 * @returns {string}
 */
export function buildExchangeKeysPath(exchange, returnFund = null) {
  const base = exchange ? `/keys/${encodeURIComponent(exchange)}` : '/keys'
  const query = returnFund?.exchange && returnFund?.pair
    ? buildSetupReturnQuery(returnFund.exchange, returnFund.pair)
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
 * Only accepts a relative `/:exchange/:pair` path to prevent open redirects.
 *
 * @param {string} [search]
 * @returns {{ path: string, exchange: string, pair: string } | null}
 */
export function parseSetupReturn(search = '') {
  if (!search) return null
  const params = new URLSearchParams(search)
  const raw = params.get('returnTo')
  if (!raw || raw.startsWith('//')) return null
  const match = VALID_RETURN_PATH.exec(raw)
  if (!match) return null
  const [, exchange, pair] = match
  return {
    path: `/${exchange}/${pair}`,
    exchange: exchange.toLowerCase(),
    pair,
  }
}
