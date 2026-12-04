// @ts-check
/**
 * Cross-pair arbitrage monitor settings (config.global.arbitrage), declared
 * once in shared/settings-sections.mjs. Persistence stays in config-utils;
 * injected readers/writers avoid a runtime back-edge and keep every settings
 * update on the shared config write lock.
 *
 * The monitor only reads public order books and raises alerts. It never
 * places orders.
 */

const {
  arbitrage,
  ARBITRAGE_VENUE_IDS,
  ARBITRAGE_POLL_INTERVAL_BOUNDS,
  isCurrencyCode,
} = require('../../shared/settings-sections.mjs');
const { createSection } = require('./section');

const ARBITRAGE_DEFAULTS = arbitrage.defaults;
const ARBITRAGE_CONFIG_SCHEMA = arbitrage.schema;

/**
 * Numeric fields: [min, max, integer], derived from the schema.
 * @type {Record<string, [number, number, boolean]>}
 */
const ARBITRAGE_NUMERIC_BOUNDS = Object.fromEntries(
  Object.entries(/** @type {Record<string, import('../schema-validate').Rule>} */ (ARBITRAGE_CONFIG_SCHEMA))
    .filter(([, rule]) => rule.type === 'number')
    .map(([key, rule]) => [key, [Number(rule.min), Number(rule.max), Boolean(rule.integer)]]),
);

/**
 * Create the settings service using the facade-owned config operations.
 * @param {Parameters<typeof createSection>[1]} deps
 */
const createArbitrageSettings = (deps) => {
  const { get, update } = createSection({ key: 'arbitrage', ...arbitrage }, deps);
  return {
    // homeCurrency is hand-edit only (the PUT schema does not declare it), so
    // it is checked here rather than by the section's schema.
    getArbitrageConfig: () => {
      const config = get();
      if (!isCurrencyCode(config.homeCurrency)) config.homeCurrency = ARBITRAGE_DEFAULTS.homeCurrency;
      return config;
    },
    updateArbitrageConfig: update,
  };
};

module.exports = {
  createArbitrageSettings,
  ARBITRAGE_CONFIG_SCHEMA,
  ARBITRAGE_DEFAULTS,
  ARBITRAGE_VENUE_IDS,
  ARBITRAGE_NUMERIC_BOUNDS,
  ARBITRAGE_POLL_INTERVAL_BOUNDS,
};
