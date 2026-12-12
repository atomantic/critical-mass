// @ts-check
/**
 * WebSocket Feed Dispatcher
 *
 * Picks the per-exchange feed from src/adapters/<exchange>/websocket.js.
 */

/**
 * @typedef {Object} WebSocketConfig
 * @property {string} productId - Product to subscribe to
 * @property {string} [apiKey] - API key for authentication (optional for public-only mode)
 * @property {string} [apiSecret] - API secret (private key, optional for public-only mode)
 * @property {() => ({ apiKey?: string, apiSecret?: string } | null | undefined)} [getCredentials] - Refreshes the key of a feed that started with apiKey/apiSecret: the Coinbase user channel calls it at each subscribe and signs with its result. It does not enable the user channel on its own.
 * @property {boolean} [publicOnly] - If true, only subscribe to public channels (ticker, market_trades)
 * @property {Function} [onTicker] - Ticker update callback
 * @property {Function} [onTrade] - Trade callback; `side` is the taker (aggressor) side on every exchange
 * @property {Function} [onOrderUpdate] - Order update callback
 * @property {Function} [onConnect] - Connection established callback
 * @property {Function} [onDisconnect] - Disconnection callback
 * @property {Function} [onError] - Error callback
 */

/**
 * Create WebSocket feed manager
 * @param {string} exchange - Exchange name
 * @param {WebSocketConfig} config - Configuration
 * @returns {Object} WebSocket feed instance
 */
const createWebSocketFeed = (exchange, config) => {
  if (exchange === 'cryptocom') {
    const { createCryptocomWebSocketFeed } = require('./adapters/cryptocom/websocket');
    return createCryptocomWebSocketFeed(exchange, config);
  }
  if (exchange === 'gemini') {
    const { createGeminiWebSocketFeed } = require('./adapters/gemini/websocket');
    return createGeminiWebSocketFeed(exchange, config);
  }
  const { createCoinbaseWebSocketFeed } = require('./adapters/coinbase/websocket');
  return createCoinbaseWebSocketFeed(exchange, config);
};

module.exports = {
  createWebSocketFeed,
};
