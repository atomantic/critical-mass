// @ts-check

/**
 * Default configuration values
 * @type {import('../../types').ExchangeConfig}
 */
const DEFAULTS = {
  productId: 'BTC-USDC',
  totalAllocation: 10000,
  intervalsToSpread: 60,
  intervalType: 'daily',
  sellMarkupPercent: 10,
  holdbackPercent: 5,
  minOrderSize: 1,
  maxBuyPrice: 500000,
  enabled: false,
  dryRun: true,
  dcaStrategy: 'fixed',
  fibBaseAmount: 10,
};

const EXCHANGE_CONFIG_SCHEMA = {
  // The regime validator owns legacy-key filtering and cross-field checks.
  regime: {},
  dryRun: { type: 'boolean' },
  productId: { type: 'string', nonEmpty: true },
};

module.exports = { DEFAULTS, EXCHANGE_CONFIG_SCHEMA };
