// @ts-check
/** Pure configuration defaults and transformations shared by readers, validators and backups. */

/**
 * @typedef {import('../types').ExchangeConfig} ExchangeConfig
 * @typedef {import('../types').MultiExchangeConfig} MultiExchangeConfig
 */

const { BACKUP_DEFAULTS } = require('./settings/backup');
const { DEFAULTS } = require('./settings/exchange');
const { REGIME_DEFAULTS, MERGE_PROXIMITY_BOUNDS } = require('../../shared/regime-fields.mjs');
const DEFAULT_MAX_USDC_DEPLOYED = REGIME_DEFAULTS.maxUsdcDeployed;
// Legacy input remains readable for the engine's startup warning.
const LEGACY_CELESTIAL_FLAG = 'celestialEnabled';
// The old Auto Aggressiveness switch. Cash Pacing has its own key
// (cashPacingEnabled), so an old config, a backup or a rolled-back build never
// reads one as the other. The raw value stays readable for the engine's
// startup notice until the next settings save drops it.
const LEGACY_AUTO_AGGRESSIVENESS_FLAG = 'autoAggressivenessEnabled';
// Retired no-op settings, dropped on load and save and accepted in old archives:
// TP Update Threshold (#2578), and the Auto Aggressiveness switch, multiplier
// range and capital governor that Cash Pacing replaced.
const RETIRED_REGIME_SETTINGS = Object.freeze([
  'tpUpdateThresholdPct',
  LEGACY_AUTO_AGGRESSIVENESS_FLAG,
  'autoAggressivenessMinMult', 'autoAggressivenessMaxMult',
  'autoAggressivenessGovernorStart', 'autoAggressivenessGovernorEnd',
]);

// Fund identifiers use uppercase on creation; lookups also accept lowercase.
const STRICT_PAIR_RE = /^[A-Z0-9]{2,8}([-_][A-Z0-9]{2,8})?$/;
const PAIR_RE = new RegExp(STRICT_PAIR_RE, 'i');

/**
 * Deep merge two objects. Values from `override` take precedence.
 * Arrays are replaced, not concatenated.
 * @param {Object} base - Base object
 * @param {Object} override - Override object
 * @returns {Object} Merged object
 */
const deepMerge = (base, override) => {
  const result = { ...base };
  for (const key of Object.keys(override)) {
    const baseVal = base[key];
    const overVal = override[key];
    if (
      overVal && typeof overVal === 'object' && !Array.isArray(overVal) &&
      baseVal && typeof baseVal === 'object' && !Array.isArray(baseVal)
    ) {
      result[key] = deepMerge(baseVal, overVal);
    } else {
      result[key] = overVal;
    }
  }
  return result;
};

/** Global default configuration. */
const GLOBAL_DEFAULTS = {
  simpleDcaEnabled: false,
  schedulerInterval: 30000,
  backup: BACKUP_DEFAULTS,
};

/**
 * Check if config is in multi-exchange format
 * @param {Object} config - Configuration object
 * @returns {boolean}
 */
const isMultiExchangeConfig = (config) => {
  return config && typeof config.exchanges === 'object';
};

/**
 * Normalize single-exchange config to multi-exchange format
 * @param {Record<string, any>} config - Single-exchange configuration
 * @returns {MultiExchangeConfig} Multi-exchange configuration
 */
const normalizeToMultiExchange = (config) => {
  if (isMultiExchangeConfig(config)) {
    return /** @type {MultiExchangeConfig} */ (config);
  }

  // Convert flat config to multi-exchange format
  const { schedulerInterval, ...exchangeConfig } = config;

  return {
    exchanges: {
      coinbase: {
        ...DEFAULTS,
        ...exchangeConfig,
      },
      gemini: {
        ...DEFAULTS,
        productId: 'BTCUSD',
        enabled: false,
        dryRun: true,
      },
    },
    global: {
      ...GLOBAL_DEFAULTS,
      schedulerInterval: schedulerInterval || GLOBAL_DEFAULTS.schedulerInterval,
    },
  };
};

/**
 * Extract base currency from product ID.
 * Handles all exchange formats: BTC-USDC (Coinbase), CRO_USD (Crypto.com), BTCUSD (Gemini).
 * @param {string} [productId]
 * @returns {string} Base currency (e.g., 'BTC', 'ETH', 'CRO')
 */
const getBaseCurrency = (productId) => {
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
};

/**
 * Extract quote currency from product ID.
 * @param {string} productId
 * @returns {string} Quote currency (e.g., 'USDC', 'USD')
 */
const getQuoteCurrency = (productId) => {
  if (!productId) return 'USD';
  if (productId.includes('-')) return productId.split('-')[1];
  if (productId.includes('_')) return productId.split('_')[1];
  const upper = productId.toUpperCase();
  if (upper.endsWith('USDC')) return 'USDC';
  if (upper.endsWith('USDT')) return 'USDT';
  if (upper.endsWith('USD')) return 'USD';
  const match = upper.match(/^(.+?)(EUR|GBP|SGD|BTC|ETH)$/);
  if (match) return match[2];
  return 'USD';
};

/**
 * Check whether a productId trades the same base asset as a fund's pair. A
 * fund's pair IS its identity, so a productId supplied at creation (POST
 * /api/:exchange/funds) or update (PUT /api/:exchange/config) must trade the
 * same base asset as the pair — a quote-only difference (e.g. USD -> USDC)
 * is allowed. `checkFundProduct` in config-utils.js is its only caller, so
 * the identity rule can't drift between entry points.
 *
 * @param {string} pair
 * @param {string} productId
 * @returns {{ ok: boolean, pairBase: string, incomingBase: string }}
 */
const productIdMatchesPair = (pair, productId) => {
  const pairBase = getBaseCurrency(pair);
  const incomingBase = getBaseCurrency(productId);
  return { ok: pairBase === incomingBase, pairBase, incomingBase };
};

/** Keys that stay at the exchange level (shared across all funds on that exchange) */
const EXCHANGE_LEVEL_KEYS = new Set([
  'pairs',
  'schedulerInterval',
  'aggressivenessPresets',
]);

/** Credential-bearing global sections stay on the destination during restore. */
const GLOBAL_SECRET_KEYS = Object.freeze(['notifications', 'sentinel']);

/** Global-only sections that portable backups carry. */
const GLOBAL_PORTABLE_SECTION_KEYS = Object.freeze(['backup', 'aggressivenessPresets', 'updown', 'arbitrage']);

/**
 * Top-level marker of a complete data/config.json. Files without it are the
 * pre-#2534 sparse override format, read through `materializeLegacyConfig`.
 * The marker exists only on disk: the reader strips it and the writer adds it.
 */
const CONFIG_FORMAT_KEY = 'configFormat';
const CONFIG_FORMAT_VERSION = 2;

/** Pre-#2534 exchange-level fund deletion tombstones (#441). */
const LEGACY_DELETED_PAIRS_KEY = 'deletedPairs';
/** Pre-#2534 marker for restored global sections that replaced, not merged onto, the base. */
const LEGACY_REPLACED_SECTIONS_KEY = 'replacedGlobalSections';

/**
 * Drop a legacy exchange block's tombstoned funds and the tombstone list.
 * @param {Object} block
 * @returns {Object}
 */
const applyLegacyTombstones = (block) => {
  const { [LEGACY_DELETED_PAIRS_KEY]: tombstones, ...rest } = block;
  const deleted = new Set(Array.isArray(tombstones) ? tombstones : []);
  if (rest.pairs && typeof rest.pairs === 'object') {
    return { ...rest, pairs: Object.fromEntries(Object.entries(rest.pairs).filter(([pair]) => !deleted.has(pair))) };
  }
  // A legacy flat block holds one fund, identified by its productId.
  return deleted.has(rest.productId || DEFAULTS.productId) ? { ...normalizeExchangeBlock(rest), pairs: {} } : rest;
};

/**
 * Resolve a pre-#2534 sparse override into the complete configuration it
 * described: the override deep-merged onto the base it was stored against,
 * with restored global sections replacing (not merging onto) the base and
 * tombstoned funds removed. A seed is resolved with an empty override, since
 * it can carry tombstones too. Used only to read and upgrade that legacy format.
 * @param {Object} base - Base configuration the override was relative to
 * @param {Object} override - Legacy sparse override
 * @returns {Record<string, any>} Complete configuration
 */
const materializeLegacyConfig = (base, override) => {
  const config = deepMerge(base, override);
  delete config[LEGACY_REPLACED_SECTIONS_KEY];
  delete config[CONFIG_FORMAT_KEY];
  const replaced = override[LEGACY_REPLACED_SECTIONS_KEY];
  const sections = Array.isArray(replaced) ? GLOBAL_PORTABLE_SECTION_KEYS.filter((key) => replaced.includes(key)) : [];
  if (sections.length) {
    config.global = { ...config.global };
    for (const key of sections) {
      if (Object.hasOwn(override.global ?? {}, key)) config.global[key] = override.global[key];
      else delete config.global[key];
    }
  }
  for (const [exchange, block] of Object.entries(config.exchanges ?? {})) {
    if (block && typeof block === 'object' && Object.hasOwn(block, LEGACY_DELETED_PAIRS_KEY)) {
      config.exchanges[exchange] = applyLegacyTombstones(block);
    }
  }
  return config;
};

/** Global-only sections stay out of fund configs, which API routes can return verbatim. */
const GLOBAL_KEYS_EXCLUDED_FROM_FUND_CONFIG = Object.freeze([
  ...GLOBAL_SECRET_KEYS,
  ...GLOBAL_PORTABLE_SECTION_KEYS,
]);

/**
 * Copy of `global` with the secret-bearing/excluded sub-objects removed,
 * safe to spread into a fund config.
 * @param {Object|undefined} globalConfig
 * @returns {Object}
 */
const omitExcludedGlobals = (globalConfig) => {
  const safe = { ...(globalConfig || {}) };
  for (const key of GLOBAL_KEYS_EXCLUDED_FROM_FUND_CONFIG) delete safe[key];
  return safe;
};

/**
 * Resolve one fund's effective settings from a raw fund block.
 *
 * Pure counterpart of `getFundConfig` (which adds interval normalization on
 * top): DEFAULTS < non-excluded globals < the fund's own block. Shared with
 * `buildConfigSnapshot` so an archived snapshot materializes exactly the
 * values a reader would have seen (issue #430).
 *
 * @param {Object|undefined} globalConfig - The config's `global` block
 * @param {Object|undefined} fundBlock - Raw per-pair block
 * @returns {ExchangeConfig & Partial<Pick<import('../types').GlobalConfig, 'schedulerInterval'|'simpleDcaEnabled'>>} Effective fund settings
 */
const resolveFundConfig = (globalConfig, fundBlock) => ({
  ...DEFAULTS,
  ...omitExcludedGlobals(globalConfig),
  ...(fundBlock || {}),
});

/**
 * Resolve one fund's effective regime settings from a raw fund block.
 *
 * Pure counterpart of `getRegimeConfig`, including the on-disk migration of
 * the pre-rename exposure cap key.
 *
 * @param {Object|undefined} fundBlock - Raw per-pair block
 * @returns {Object} Effective regime settings
 */
const resolveRegimeConfig = (fundBlock) => {
  const merged = { ...REGIME_DEFAULTS, ...(fundBlock?.regime || {}) };
  delete merged[LEGACY_CELESTIAL_FLAG];
  for (const key of RETIRED_REGIME_SETTINGS) delete merged[key];
  // Migrate old config key from disk
  const _oldKey = 'max' + 'BtcExposure'; // constructed to avoid refactoring scripts
  if (_oldKey in merged) {
    merged.maxAssetExposure = merged[_oldKey];
    delete merged[_oldKey];
  }
  return merged;
};

/**
 * Mask a secret for display: first 6 chars + '...' + last 4 chars.
 * @param {unknown} [secret]
 * @returns {string}
 */
const maskSecret = (secret) => typeof secret === 'string' && secret
  ? `${secret.slice(0, 6)}...${secret.slice(-4)}`
  : '';

/**
 * Detect a previously-masked secret being echoed back by a client
 * (round-trip guard). Real Telegram bot tokens never contain '...'.
 * @param {*} value
 * @returns {boolean}
 */
const isMaskedSecret = (value) => typeof value === 'string' && value.includes('...');

/**
 * Normalize an exchange block to its `{ pairs, ...exchangeLevelFields }` form.
 * If the block is in legacy flat format, synthesizes `pairs[productId]` from
 * the flat fund-level fields. The original block is NOT mutated.
 *
 * @param {Object} exchangeBlock - Raw exchange config block
 * @returns {Object} { pairs: {pair: fundBlock}, ...exchangeLevelFields }
 */
const normalizeExchangeBlock = (exchangeBlock) => {
  if (!exchangeBlock || typeof exchangeBlock !== 'object') {
    return { pairs: {} };
  }
  if (exchangeBlock.pairs && typeof exchangeBlock.pairs === 'object') {
    // Already in nested form. Clone each pair block too: loadRawConfig
    // returns the shared cache, and updateRegimeConfig assigns
    // `normalized.pairs[pair].regime` in place, so a config write throw must not
    // leave the cache showing a value disk doesn't have (#113).
    const pairsCopy = {};
    for (const [p, block] of Object.entries(exchangeBlock.pairs)) {
      pairsCopy[p] = (block && typeof block === 'object') ? { ...block } : block;
    }
    return { ...exchangeBlock, pairs: pairsCopy };
  }
  // Legacy flat → synthesize a single-fund pairs map
  const productId = exchangeBlock.productId || DEFAULTS.productId;
  const fundBlock = {};
  const exchangeLevel = {};
  for (const [key, value] of Object.entries(exchangeBlock)) {
    if (EXCHANGE_LEVEL_KEYS.has(key)) {
      exchangeLevel[key] = value;
    } else {
      fundBlock[key] = value;
    }
  }
  return { ...exchangeLevel, pairs: { [productId]: fundBlock } };
};

module.exports = {
  LEGACY_CELESTIAL_FLAG,
  LEGACY_AUTO_AGGRESSIVENESS_FLAG,
  RETIRED_REGIME_SETTINGS,
  DEFAULTS,
  REGIME_DEFAULTS,
  GLOBAL_DEFAULTS,
  EXCHANGE_LEVEL_KEYS,
  CONFIG_FORMAT_KEY,
  CONFIG_FORMAT_VERSION,
  PAIR_RE,
  STRICT_PAIR_RE,
  GLOBAL_SECRET_KEYS,
  GLOBAL_PORTABLE_SECTION_KEYS,
  materializeLegacyConfig,
  GLOBAL_KEYS_EXCLUDED_FROM_FUND_CONFIG,
  omitExcludedGlobals,
  deepMerge,
  isMultiExchangeConfig,
  normalizeToMultiExchange,
  normalizeExchangeBlock,
  resolveFundConfig,
  resolveRegimeConfig,
  getBaseCurrency,
  getQuoteCurrency,
  productIdMatchesPair,
  maskSecret,
  isMaskedSecret,
  MERGE_PROXIMITY_BOUNDS,
  DEFAULT_MAX_USDC_DEPLOYED,
};
