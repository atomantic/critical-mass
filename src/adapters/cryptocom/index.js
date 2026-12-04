/**
 * Crypto.com Exchange Adapter
 *
 * Implements the exchange adapter interface for Crypto.com Exchange.
 * Uses HMAC-SHA256 authentication with REST API.
 * Supports spot trading with BTC_USDT style instrument names.
 */

const { createCryptocomAdapter } = require('./api');

module.exports = {
  // Adapter factory
  createAdapter: createCryptocomAdapter,
};
