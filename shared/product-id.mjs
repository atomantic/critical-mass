/**
 * Pure product-ID currency parsing shared by the Node backend and React admin UI.
 * Handles all exchange formats: BTC-USDC (Coinbase), CRO_USD (Crypto.com), BTCUSD (Gemini).
 */

/**
 * Extract base currency from product ID.
 * Handles all exchange formats: BTC-USDC (Coinbase), CRO_USD (Crypto.com), BTCUSD (Gemini).
 * @param {string | null | undefined} [productId]
 * @returns {string} Base currency (e.g., 'BTC', 'ETH', 'CRO')
 */
export function getBaseCurrency(productId) {
  if (!productId) return 'BTC';
  if (productId.includes('-')) return productId.split('-')[0];
  if (productId.includes('_')) return productId.split('_')[0];
  const upper = productId.toUpperCase();
  if (upper.endsWith('USDC')) return upper.slice(0, -4);
  if (upper.endsWith('USDT')) return upper.slice(0, -4);
  if (upper.endsWith('USD')) return upper.slice(0, -3);
  const match = upper.match(/^(.+?)(EUR|GBP|SGD|BTC|ETH)$/);
  if (match) return match[1];
  return upper;
}

/**
 * Extract quote currency from product ID.
 * @param {string | null | undefined} [productId]
 * @param {{ defaultQuote?: string } | null} [options]
 * @returns {string} Quote currency (e.g., 'USDC', 'USD')
 */
export function getQuoteCurrency(productId, options) {
  if (!productId) {
    return options && typeof options === 'object' && typeof options.defaultQuote === 'string'
      ? options.defaultQuote
      : 'USD';
  }
  if (productId.includes('-')) return productId.split('-')[1];
  if (productId.includes('_')) return productId.split('_')[1];
  const upper = productId.toUpperCase();
  if (upper.endsWith('USDC')) return 'USDC';
  if (upper.endsWith('USDT')) return 'USDT';
  if (upper.endsWith('USD')) return 'USD';
  const match = upper.match(/^(.+?)(EUR|GBP|SGD|BTC|ETH)$/);
  if (match) return match[2];
  return 'USD';
}
