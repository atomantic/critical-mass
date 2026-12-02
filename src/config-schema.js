// @ts-check
/** Pure configuration defaults and transformations shared by readers, validators and backups. */

/**
 * @typedef {import('./types').ExchangeConfig} ExchangeConfig
 * @typedef {import('./types').MultiExchangeConfig} MultiExchangeConfig
 */

const { REGIME_DEFAULTS, MERGE_PROXIMITY_BOUNDS } = require('../shared/regime-fields.mjs');
const DEFAULT_MAX_USDC_DEPLOYED = REGIME_DEFAULTS.maxUsdcDeployed;
// Legacy input remains readable for the engine's startup warning.
const LEGACY_CELESTIAL_FLAG = 'celestialEnabled';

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

/**
 * Compute the diff between base and modified config.
 * Returns only keys/values that differ from base (user overrides).
 * @param {Object} base - Base configuration
 * @param {Object} modified - Modified configuration
 * @param {Object} [selected] - Existing explicit overrides to retain, even if equal
 * @returns {Object} Differences and retained selections
 */
const computeDiff = (base, modified, selected = {}) => {
  const diff = {};
  for (const key of Object.keys(modified)) {
    const baseVal = base[key];
    const modVal = modified[key];
    if (modVal && typeof modVal === 'object' && !Array.isArray(modVal) &&
        baseVal && typeof baseVal === 'object' && !Array.isArray(baseVal)) {
      const nested = computeDiff(baseVal, modVal, selected[key] && typeof selected[key] === 'object' ? selected[key] : {});
      if (Object.keys(nested).length) diff[key] = nested;
    } else if (Object.hasOwn(selected, key) || JSON.stringify(baseVal) !== JSON.stringify(modVal)) {
      diff[key] = modVal;
    }
  }
  return diff;
};

/**
 * Default configuration values
 * @type {ExchangeConfig}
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

/** Global default configuration. */
const GLOBAL_DEFAULTS = {
  simpleDcaEnabled: false,
  schedulerInterval: 30000,
  backup: {
    enabled: true,
    intervalMs: 24 * 60 * 60 * 1000, // 24 hours
    maxBackups: 7,
    fundStateIntervalMs: 60 * 60 * 1000, // 1 hour; small state snapshots close the recovery gap
    fundStateMaxBackups: 24, // retain one day of hourly fund-state recovery points
    includePriceCache: false, // price caches are ~45MB per exchange, can be regenerated
  },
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
 * @param {string} productId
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
 * is allowed. Shared by both routes (and by `addFund`'s defensive check) so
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
  'deletedPairs',
  'schedulerInterval',
  'aggressivenessPresets',
]);

/**
 * Exchange-level key holding fund deletion tombstones (issue #441).
 *
 * `saveConfig` persists only `computeDiff(base, merged)`, and `computeDiff`
 * walks `Object.keys(modified)` — so a pair *removed* from the merged tree is
 * simply absent from the diff, not recorded as deleted, and the next
 * `deepMerge(base, userDiff)` restores it from the base `config.json`. Making
 * `computeDiff` emit a marker for every missing base key would be wrong: the
 * config editor deliberately drops unknown/dead `regime` keys on the way
 * through and they must stay inert in base rather than be tombstoned
 * (tests/exchange-routes-config.test.js).
 *
 * So the tombstone is narrow and explicit: a string array of deleted pair
 * names stored at the exchange level. It lives OUTSIDE `pairs` on purpose —
 * every writer round-trips the block through `normalizeExchangeBlock`, which
 * filters tombstoned pairs out of `pairs` but carries the marker list through
 * untouched, so no ordinary save can resurrect a deleted fund. It is a plain
 * JSON array, so `loadRawConfig`/`deepMerge` (arrays are replaced wholesale)
 * round-trip it without any format awareness, and older builds reading a
 * tombstoned `data/config.json` just see an unknown key rather than throwing.
 */
const DELETED_PAIRS_KEY = 'deletedPairs';

/**
 * Read an exchange block's deletion tombstones, tolerating absent/garbage values.
 * @param {Object} [exchangeBlock]
 * @returns {string[]} Deleted pair names (possibly empty)
 */
const getDeletedPairs = (exchangeBlock) => {
  const list = exchangeBlock?.[DELETED_PAIRS_KEY];
  return Array.isArray(list) ? list.filter((p) => typeof p === 'string' && p) : [];
};

/**
 * Drop a pair's tombstone so a legitimate re-add isn't suppressed. Returns the
 * block unchanged (same reference) when there is nothing to clear, so ordinary
 * saves never introduce a `deletedPairs` key. Keeps an emptied list as `[]`
 * rather than deleting the key — the diff has to be able to override a
 * tombstone that lives in the base config.
 * @param {Object} exchangeBlock
 * @param {string} pair
 * @returns {Object}
 */
const clearDeletedPair = (exchangeBlock, pair) => {
  const list = getDeletedPairs(exchangeBlock);
  if (!list.includes(pair)) return exchangeBlock;
  return { ...exchangeBlock, [DELETED_PAIRS_KEY]: list.filter((p) => p !== pair) };
};

/** Credential-bearing global sections stay on the destination during restore. */
const GLOBAL_SECRET_KEYS = Object.freeze(['notifications', 'sentinel']);

/** Global-only sections that portable backups carry. */
const GLOBAL_PORTABLE_SECTION_KEYS = Object.freeze(['backup', 'aggressivenessPresets', 'updown', 'arbitrage']);

/** Override-file metadata for restored sections that must not inherit base fields. */
const REPLACED_GLOBAL_SECTIONS = 'replacedGlobalSections';

/** @param {Object} override */
const getReplacedGlobalSections = (override) => {
  const sections = override[REPLACED_GLOBAL_SECTIONS];
  return Array.isArray(sections) ? GLOBAL_PORTABLE_SECTION_KEYS.filter(key => sections.includes(key)) : [];
};

/**
 * Apply the on-disk override, removing the replacement metadata from the
 * effective configuration. A marked section omitted from the override is absent.
 * @param {Object} base
 * @param {Object} override
 * @returns {Object}
 */
const mergeConfig = (base, override) => {
  const config = deepMerge(base, override);
  delete config[REPLACED_GLOBAL_SECTIONS];
  const sections = getReplacedGlobalSections(override);
  if (sections.length) {
    config.global = { ...config.global };
    for (const key of sections) {
      if (Object.hasOwn(override.global ?? {}, key)) config.global[key] = override.global[key];
      else delete config.global[key];
    }
  }
  return config;
};

/**
 * Diff the effective config for storage, retaining any restored section
 * replacements across subsequent settings changes.
 * @param {Object} base
 * @param {Object} config
 * @param {Object} [selected]
 * @returns {Object}
 */
const computeConfigOverride = (base, config, selected = {}) => {
  const persistedConfig = structuredClone(config);
  for (const block of Object.values(persistedConfig.exchanges || { coinbase: persistedConfig })) {
    // Saved configs can contain either flat exchange funds or nested pairs.
    delete block?.regime?.[LEGACY_CELESTIAL_FLAG];
    for (const fund of Object.values(block?.pairs || {})) {
      delete fund?.regime?.[LEGACY_CELESTIAL_FLAG];
    }
  }
  const override = computeDiff(base, persistedConfig, selected);
  const sections = getReplacedGlobalSections(selected);
  if (sections.length) {
    override[REPLACED_GLOBAL_SECTIONS] = sections;
    for (const key of sections) {
      if (Object.hasOwn(config.global ?? {}, key)) {
        override.global ??= {};
        override.global[key] = config.global[key];
      }
    }
  }
  return override;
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
 * @returns {ExchangeConfig} Effective fund settings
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
 * @param {string} [secret]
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
    // Already in nested form — return a copy that also clones each pair block
    // (the comment used to say "shallow copy" but returned the LIVE cached
    // object). loadRawConfig returns the shared _configCache, and callers mutate
    // the normalized result before saveConfig: updateFundConfig replaces
    // pairs[pair] (a one-level pairs clone would suffice) but updateRegimeConfig
    // does `normalized.pairs[pair].regime = merged` IN PLACE — so the inner pair
    // objects must be cloned too, or a saveConfig throw leaves the cache showing
    // the new value while disk doesn't (#113 / review).
    // Tombstoned pairs are filtered out here (the single read chokepoint) but
    // the `deletedPairs` marker list rides along in the spread, so writers that
    // save the normalized block back keep the deletion (#441).
    const deleted = new Set(getDeletedPairs(exchangeBlock));
    const pairsCopy = {};
    for (const [p, block] of Object.entries(exchangeBlock.pairs)) {
      if (deleted.has(p)) continue;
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
  return {
    ...exchangeLevel,
    pairs: getDeletedPairs(exchangeBlock).includes(productId)
      ? {}
      : { [productId]: fundBlock },
  };
};

module.exports = {
  LEGACY_CELESTIAL_FLAG,
  DEFAULTS,
  REGIME_DEFAULTS,
  GLOBAL_DEFAULTS,
  EXCHANGE_LEVEL_KEYS,
  DELETED_PAIRS_KEY,
  PAIR_RE,
  STRICT_PAIR_RE,
  GLOBAL_SECRET_KEYS,
  GLOBAL_PORTABLE_SECTION_KEYS,
  REPLACED_GLOBAL_SECTIONS,
  getReplacedGlobalSections,
  mergeConfig,
  computeConfigOverride,
  GLOBAL_KEYS_EXCLUDED_FROM_FUND_CONFIG,
  omitExcludedGlobals,
  deepMerge,
  computeDiff,
  isMultiExchangeConfig,
  normalizeToMultiExchange,
  normalizeExchangeBlock,
  resolveFundConfig,
  resolveRegimeConfig,
  getBaseCurrency,
  getQuoteCurrency,
  productIdMatchesPair,
  getDeletedPairs,
  clearDeletedPair,
  maskSecret,
  isMaskedSecret,
  MERGE_PROXIMITY_BOUNDS,
  DEFAULT_MAX_USDC_DEPLOYED,
};
