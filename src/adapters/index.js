/**
 * Exchange Adapter Registry
 *
 * Factory for creating and managing exchange adapters.
 * Supports the exchanges listed in src/config/exchanges.js.
 */

const { validateAdapter } = require('./base-adapter');

const EXCHANGES = require('../config/exchanges');

const SUPPORTED = EXCHANGES.map(({ name }) => name);

// Adapter modules, lazy loaded to avoid circular dependencies
const adapters = new Map();

/**
 * Load adapter module
 * @param {string} exchange - Exchange name
 * @returns {Object} Adapter module
 */
const loadAdapterModule = (exchange) => {
  const normalized = exchange.toLowerCase();
  if (!SUPPORTED.includes(normalized)) {
    throw new Error(`Unknown exchange: ${exchange}. Supported: ${SUPPORTED.join(', ')}`);
  }
  if (!adapters.has(normalized)) adapters.set(normalized, require(`./${normalized}`));
  return adapters.get(normalized);
};

/**
 * Create an exchange adapter instance
 * @param {string} exchange - Exchange name
 * @param {Object} options - Adapter options (keysPath, etc.)
 * @returns {Object} Exchange adapter instance
 */
const createAdapter = (exchange, options = {}) => {
  const module = loadAdapterModule(exchange);
  const adapter = module.createAdapter(options.keysPath);

  // Validate adapter implements all required methods
  validateAdapter(adapter, exchange);

  return adapter;
};

/**
 * Get list of supported exchanges
 * @returns {Array<string>} List of exchange names
 */
const getSupportedExchanges = () => [...SUPPORTED];

/**
 * Check if an exchange is supported
 * @param {string} exchange - Exchange name
 * @returns {boolean}
 */
const isSupported = (exchange) =>
  getSupportedExchanges().includes(exchange.toLowerCase());

/**
 * Cache of adapter instances by exchange name
 */
const adapterCache = new Map();

/**
 * Get or create a cached adapter instance
 * @param {string} exchange - Exchange name
 * @param {Object} options - Adapter options
 * @returns {Object} Exchange adapter instance
 */
const getAdapter = (exchange, options = {}) => {
  const normalized = exchange.toLowerCase();
  const cacheKey = `${normalized}:${options.keysPath || 'default'}`;

  if (!adapterCache.has(cacheKey)) {
    adapterCache.set(cacheKey, createAdapter(normalized, options));
  }

  return adapterCache.get(cacheKey);
};

module.exports = {
  createAdapter,
  getAdapter,
  getSupportedExchanges,
  isSupported,
};
