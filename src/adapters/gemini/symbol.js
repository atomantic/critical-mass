// @ts-check
const GEMINI_QUOTES = ['USDC', 'USDT', 'GUSD', 'USD', 'EUR', 'GBP', 'SGD', 'BTC', 'ETH'];
const GEMINI_QUOTE_SET = new Set(GEMINI_QUOTES);
// Exclude GUSD from blind suffix fallback so unknown bases ending in 'G' (e.g. FOOGUSD)
// split as FOOG/USD rather than FOO/GUSD.
const GEMINI_FALLBACK_QUOTES = GEMINI_QUOTES.filter(q => q !== 'GUSD');
const KNOWN_GEMINI_BASES = new Set([
  'BTC', 'ETH', 'SOL', 'LTC', 'BCH', 'ZEC', 'LINK', 'AAVE', 'UNI', 'DOGE', 'SHIB',
  'AVAX', 'DOT', 'MATIC', 'POL', 'XRP', 'ADA', 'ATOM', 'FIL', 'BAT', 'AMP', 'LRC',
  'PAXG', 'OMG', 'USDG', 'BORG', 'GUSD', 'USD', 'USDC', 'USDT', 'EUR', 'GBP', 'SGD',
]);

/**
 * Convert a standard product ID to a Gemini symbol.
 * Coinbase: BTC-USDC -> Gemini: btcusd (lowercase, no dash; USDC trades as USD)
 * @param {string} productId - Product ID in standard format
 * @returns {string} Gemini symbol
 */
const toGeminiSymbol = (productId) =>
  productId.toLowerCase().replace('-', '').replace('usdc', 'usd');

/**
 * Split a Gemini symbol or delimited product ID into uppercase base and quote currencies.
 * Resolves concatenated collisions (e.g. `btcgusd` -> BTC/GUSD vs `paxgusd` -> PAXG/USD)
 * by preferring the longest known base paired with a valid Gemini quote before falling
 * back to non-GUSD quote suffix matching.
 * @param {string|undefined|null} productId - e.g. 'btcusd', 'ETHUSD', 'BTC-USDC', 'btcgusd', 'paxgusd'
 * @returns {{base: string, quote: string}}
 */
const splitGeminiSymbol = (productId) => {
  if (!productId || typeof productId !== 'string') return { base: '', quote: 'USD' };
  const trimmed = productId.trim().toUpperCase();
  if (trimmed.includes('-')) {
    const [base, quote] = trimmed.split('-');
    return { base: base || '', quote: quote || 'USD' };
  }
  if (trimmed.includes('_')) {
    const [base, quote] = trimmed.split('_');
    return { base: base || '', quote: quote || 'USD' };
  }
  /** @type {{base: string, quote: string} | null} */
  let best = null;
  for (let i = 2; i <= trimmed.length - 2; i++) {
    const base = trimmed.slice(0, i);
    const quote = trimmed.slice(i);
    if (KNOWN_GEMINI_BASES.has(base) && GEMINI_QUOTE_SET.has(quote) && (!best || base.length > best.base.length)) {
      best = { base, quote };
    }
  }
  if (best) return best;
  for (const quote of GEMINI_FALLBACK_QUOTES) {
    if (trimmed.length > quote.length && trimmed.endsWith(quote)) {
      return { base: trimmed.slice(0, -quote.length), quote };
    }
  }
  return { base: trimmed, quote: 'USD' };
};

module.exports = { toGeminiSymbol, splitGeminiSymbol };
