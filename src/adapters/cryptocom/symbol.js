// @ts-check
/**
 * Convert a standard product ID to a Crypto.com instrument name.
 * Standard: BTC-USDC -> Crypto.com: BTC_USDC (underscore, uppercase)
 * @param {string} productId - Product ID in standard format
 * @returns {string} Crypto.com instrument name
 */
const toCryptocomSymbol = (productId) =>
  productId.toUpperCase().replace('-', '_');

module.exports = { toCryptocomSymbol };
