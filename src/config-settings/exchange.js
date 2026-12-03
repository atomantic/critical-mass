// @ts-check

/**
 * Default configuration values
 * @type {import('../types').ExchangeConfig}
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
  // Compatibility for fields returned by GET but never written by this route.
  schedulerInterval: {},
  simpleDcaEnabled: {},
  daysToSpread: {},
  enabled: { type: 'boolean' },
  dryRun: { type: 'boolean' },
  productId: { type: 'string', nonEmpty: true },
  dcaStrategy: { type: 'string', enum: ['fixed', 'fibonacci'] },
  intervalType: { type: 'string' },
  amount: { type: 'number', min: 0 },
  totalAllocation: { type: 'number', min: 0 },
  intervalsToSpread: { type: 'number', min: 1 },
  sellMarkupPercent: { type: 'number', min: 0 },
  holdbackPercent: { type: 'number', min: 0, max: 100 },
  minOrderSize: { type: 'number', min: 0 },
  maxBuyPrice: { type: 'number', min: 0 },
  fibBaseAmount: { type: 'number', min: 0 },
  consolidateAfterOrders: { type: 'number', min: 0 },
  consolidateInterval: { type: 'string', enum: ['never', 'daily', 'weekly'] },
};

module.exports = { DEFAULTS, EXCHANGE_CONFIG_SCHEMA };
