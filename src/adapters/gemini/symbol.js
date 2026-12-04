// @ts-check
/**
 * Convert a standard product ID to a Gemini symbol.
 * Coinbase: BTC-USDC -> Gemini: btcusd (lowercase, no dash; USDC trades as USD)
 * @param {string} productId - Product ID in standard format
 * @returns {string} Gemini symbol
 */
const toGeminiSymbol = (productId) =>
  productId.toLowerCase().replace('-', '').replace('usdc', 'usd');

module.exports = { toGeminiSymbol };
