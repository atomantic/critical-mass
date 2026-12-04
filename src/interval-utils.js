// @ts-check
/**
 * Interval config normalization for stored fund configs.
 */

/**
 * @typedef {import('./types').ExchangeConfig} ExchangeConfig
 */

/**
 * Normalize config for backwards compatibility
 * Handles both old (daysToSpread) and new (intervalsToSpread) formats
 * @template {Partial<ExchangeConfig> & {daysToSpread?: number}} T
 * @param {T} config - Configuration object
 * @returns {T & Pick<ExchangeConfig, 'intervalsToSpread'|'intervalType'>} Normalized configuration
 */
const normalizeConfig = (config) => ({
  ...config,
  intervalsToSpread: config.intervalsToSpread || config.daysToSpread || 60,
  intervalType: config.intervalType || 'daily'
});

module.exports = {
  normalizeConfig,
};
