// @ts-check
// Match config-schema.js quote suffixes: never match 'GUSD' before 'USD',
// otherwise base assets ending in 'G' (e.g. PAXGUSD, OMGUSD, USDGUSD) would
// mis-split into PAX/GUSD instead of PAXG/USD.
const GEMINI_QUOTES = ['USDC', 'USDT', 'USD', 'EUR', 'GBP', 'SGD', 'BTC', 'ETH'];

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
 * @param {string|undefined|null} productId - e.g. 'btcusd', 'ETHUSD', 'BTC-USDC', 'ethbtc'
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
  for (const quote of GEMINI_QUOTES) {
    if (trimmed.length > quote.length && trimmed.endsWith(quote)) {
      return { base: trimmed.slice(0, -quote.length), quote };
    }
  }
  return { base: trimmed, quote: 'USD' };
};

module.exports = { toGeminiSymbol, splitGeminiSymbol };
