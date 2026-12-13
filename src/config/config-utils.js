// @ts-check
/**
 * Configuration Utilities
 *
 * Handles loading, validation, and normalization of multi-exchange configuration.
 * Supports backward compatibility with single-exchange config format.
 */

const { DEFAULT_AGGRESSIVENESS_PRESETS } = require('./regime-preset-contract');
const { createNotificationSettings, NOTIFICATION_DEFAULTS } = require('./settings/notification');
const { createAggressivenessSettings } = require('./settings/aggressiveness');
const { createBackupSettings, BACKUP_INTERVAL_BOUNDS } = require('./settings/backup');
const { createUpDownSettings, UPDOWN_PRICE_SOURCES, UPDOWN_DEFAULTS } = require('./settings/updown');
const { createSentinelSettings, SENTINEL_DEFAULTS, SENTINEL_POLL_INTERVAL_BOUNDS, SENTINEL_MAX_ALERTS_BOUNDS } = require('./settings/sentinel');
const { createArbitrageSettings, ARBITRAGE_DEFAULTS } = require('./settings/arbitrage');
const fs = require('fs');
const { atomicWriteSync } = require('../storage/durable-write');
const path = require('path');
const pathsModule = require('./paths');
const fundPaths = require('./fund-paths');
const { acquireLock, acquireLockAsync, readLockOwner } = require('../storage/file-lock');
const { createContextLogger } = require('../logger');
const { shouldAutoResumeRegime } = require('../shared-utils');
const configReader = require('./config-reader');
const { reportReloadFailure } = configReader;
const { validateRegimeConfig } = require('./config-validator');

/**
 * Normalize interval config for backwards compatibility.
 * Handles both old (daysToSpread) and new (intervalsToSpread) formats.
 * @template {Partial<ExchangeConfig> & {daysToSpread?: number}} T
 * @param {T} config - Configuration object
 * @returns {T & Pick<ExchangeConfig, 'intervalsToSpread'|'intervalType'>} Normalized configuration
 */
const normalizeIntervalConfig = (config) => ({
  ...config,
  intervalsToSpread: config.intervalsToSpread || config.daysToSpread || 60,
  intervalType: config.intervalType || 'daily',
});

/**
 * Detect retained accounting files before a removed pair is re-added.
 * @param {string} exchange
 * @param {string} pair - Validated fund identifier
 */
const getRetainedFundStateConflict = (exchange, pair) => {
  const fundDir = fundPaths.resolveFundDataDir(exchange, pair);
  if (!fundPaths.FUND_STATE_FILENAMES.some((name) => fs.existsSync(path.join(fundDir, name)))) return null;
  const message = `Fund data for ${exchange}/${pair} already exists at data/${exchange}/${pair}/. Move or archive that directory (or choose another pair) before re-adding.`;
  return Object.assign(new Error(message), { code: 'FUND_STATE_EXISTS' });
};
const {
  USER_CONFIG_FILE,
  getUserConfigFile,
  resolveBaseConfigFile,
  LEGACY_BASE_SNAPSHOT_FILENAME,
  readStoredConfig,
  invalidateConfigCache,
  _resetConfigCacheForTests,
} = configReader;
const {
  DEFAULTS,
  REGIME_DEFAULTS,
  GLOBAL_DEFAULTS,
  EXCHANGE_LEVEL_KEYS,
  CONFIG_FORMAT_KEY,
  CONFIG_FORMAT_VERSION,
  LEGACY_CELESTIAL_FLAG,
  LEGACY_TP_UPDATE_THRESHOLD,
  PAIR_RE,
  STRICT_PAIR_RE,
  GLOBAL_SECRET_KEYS,
  GLOBAL_PORTABLE_SECTION_KEYS,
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
} = require('./config-schema');

const configLogger = createContextLogger({ module: 'config-utils' });

const loadRawConfig = () => configReader.loadRawConfig({ onReloadFailed: reportReloadFailure });

/** @param {string} exchange */
const getDefaultPair = (exchange) => configReader.getDefaultPair(exchange, reportReloadFailure);

/**
 * @typedef {import('../types').ExchangeConfig} ExchangeConfig
 * @typedef {import('../types').GlobalConfig} GlobalConfig
 * @typedef {import('../types').MultiExchangeConfig} MultiExchangeConfig
 * @typedef {import('../types').RegimeStrategyConfig} RegimeStrategyConfig
 */

const CONFIG_LOCK_DIR = '.config-write.lock';

// A lock left by a crashed writer is reclaimed once the OS reports its PID gone,
// so a killed save never wedges later config writes (#2532). A live owner is
// never displaced; the bounded wait fails closed if it does not finish.
const configLockBusyError = (lockPath) => {
  const owner = readLockOwner(lockPath);
  return new Error(`Config write lock busy: ${CONFIG_LOCK_DIR} (${owner ? `owner pid ${owner.pid}` : 'no recognized owner'}); see UPGRADE.md`);
};

/**
 * @template T
 * @param {string} dataDir
 * @param {() => T} action
 * @param {number} [timeoutMs]
 * @returns {T}
 */
const withConfigWriteLock = (dataDir, action, timeoutMs = 5000) => {
  const lockPath = path.join(dataDir, CONFIG_LOCK_DIR);
  const release = acquireLock(lockPath, {
    waitMs: timeoutMs,
    pollMs: 20,
    onReclaim: (pid) => configLogger.warn(`Reclaimed config write lock ${lockPath} from dead pid ${pid}`),
  });
  if (!release) throw configLockBusyError(lockPath);
  try { return action(); } finally { release(); }
};

/**
 * Async counterpart of `withConfigWriteLock` that waits via `acquireLockAsync`
 * without blocking the Node.js event loop.
 * @template T
 * @param {string} dataDir
 * @param {() => T | Promise<T>} action
 * @param {number} [timeoutMs]
 * @returns {Promise<T>}
 */
const withConfigWriteLockAsync = async (dataDir, action, timeoutMs = 5000) => {
  const lockPath = path.join(dataDir, CONFIG_LOCK_DIR);
  const release = await acquireLockAsync(lockPath, {
    waitMs: timeoutMs,
    pollMs: 20,
    onReclaim: (pid) => configLogger.warn(`Reclaimed config write lock ${lockPath} from dead pid ${pid}`),
  });
  if (!release) throw configLockBusyError(lockPath);
  try { return await action(); } finally { release(); }
};

/**
 * The on-disk form of a complete configuration: this build's format marker
 * first (never one carried in the payload), then the configuration itself.
 * @param {Object} config - Complete configuration
 * @returns {Object}
 */
const toStoredConfig = ({ [CONFIG_FORMAT_KEY]: _payloadFormat, ...config }) => ({ [CONFIG_FORMAT_KEY]: CONFIG_FORMAT_VERSION, ...config });

/**
 * Atomically replace data/config.json with `value` using owner-only permissions.
 * @param {Object} value - Object to persist
 * @param {string} [file] - Target path; defaults to the live data/config.json
 * @returns {void}
 */
const writeUserConfigFile = (value, file = getUserConfigFile()) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteSync(file, JSON.stringify(value, null, 2));
};

/** @typedef {{exchanges?: Record<string, Partial<ExchangeConfig>>, global?: Partial<GlobalConfig>, regime?: Partial<RegimeStrategyConfig>}} StoredConfigInput */

/**
 * Write `config` to data/config.json as the complete configuration. The
 * caller MUST already hold the config write lock (`withConfigWriteLock`) —
 * see `saveConfig`/`mutateConfig`.
 * @param {StoredConfigInput} config - Full configuration to save
 * @returns {void}
 */
const writeConfigLocked = (config) => {
  const stored = structuredClone(config);
  // The retired celestial flag stays readable for the engine's startup
  // warning until the next settings save drops it. Saved configs can contain
  // flat exchange funds, nested pairs, or a legacy flat single-exchange root.
  for (const block of Object.values(stored.exchanges || { coinbase: stored })) {
    delete block?.regime?.[LEGACY_CELESTIAL_FLAG];
    delete block?.regime?.[LEGACY_TP_UPDATE_THRESHOLD];
    for (const fund of Object.values(block?.pairs || {})) {
      delete fund?.regime?.[LEGACY_CELESTIAL_FLAG];
      delete fund?.regime?.[LEGACY_TP_UPDATE_THRESHOLD];
    }
  }
  writeUserConfigFile(toStoredConfig(stored));
  // Bust the cache so the next read picks up our write immediately, even
  // before the OS updates mtime.
  invalidateConfigCache();
};

/**
 * Save the complete configuration to data/config.json.
 *
 * Only the write is serialized: `config` was read before the lock, so a key
 * another process wrote in between is reverted. Read-modify-write callers
 * must use `mutateConfig` instead (issue #1396).
 * @param {StoredConfigInput} config - Full configuration to save
 * @returns {void}
 */
const saveConfig = (config) => withConfigWriteLock(pathsModule.DATA_DIR, () => {
  // Never replace a corrupt or newer-format file with the caller's copy,
  // which predates it: the fresh read throws instead.
  configReader.loadRawConfig({ fresh: true });
  writeConfigLocked(config);
});

/** Load a fresh deep clone for callers to edit without affecting the shared cache. */
const loadConfig = () => configReader.loadConfig({ onReloadFailed: reportReloadFailure });

/** Internal read-only view of the cached, deeply-frozen normalized config (no clone). */
const loadConfigReadOnly = () => configReader.loadConfigReadOnly({ onReloadFailed: reportReloadFailure });

/**
 * Read-only view of an exchange block's pair map. Nested blocks return
 * `block.pairs` directly without cloning every fund entry; legacy flat blocks
 * fall back to `normalizeExchangeBlock`.
 * @param {Record<string, any> | undefined} block
 * @returns {Record<string, any>}
 */
const getExchangePairs = (block) => {
  if (!block || typeof block !== 'object') return {};
  if (block.pairs && typeof block.pairs === 'object') return block.pairs;
  return normalizeExchangeBlock(block).pairs || {};
};

/**
 * Read-modify-write the configuration under the config write lock.
 *
 * The configuration is re-read from disk once the lock is held, bypassing the
 * mtime-keyed cache (a write by another engine or the gateway can land within
 * the same mtime tick), so `mutator` always edits the latest persisted state
 * and a concurrent writer's keys survive (issue #1396). A throw from `mutator`
 * writes nothing. A failed re-read leaves this process's last-good cache in
 * place and aborts the write rather than saving from a stale copy.
 *
 * The lock is not re-entrant: `mutator` must not call `saveConfig` or another
 * writer.
 * @param {(config: MultiExchangeConfig) => void} mutator - Edits `config` in place
 * @returns {MultiExchangeConfig} The configuration as written
 */
const mutateConfig = (mutator) => withConfigWriteLock(pathsModule.DATA_DIR, () => {
  const config = configReader.loadConfig({ fresh: true });
  mutator(config);
  writeConfigLocked(config);
  return config;
});

/**
 * Async counterpart of `mutateConfig` for HTTP routes and async services:
 * waits for the config write lock without blocking the event loop.
 * @param {(config: MultiExchangeConfig) => void} mutator - Edits `config` in place
 * @returns {Promise<MultiExchangeConfig>} The configuration as written
 */
const mutateConfigAsync = (mutator) => withConfigWriteLockAsync(pathsModule.DATA_DIR, () => {
  const config = configReader.loadConfig({ fresh: true });
  mutator(config);
  writeConfigLocked(config);
  return config;
});

// ============================================================================
// Multi-Pair (Fund) Helpers
//
// A "fund" is identified by (exchange, pair). One exchange can host multiple
// funds, each with its own productId, regime config, allocation, lifecycle,
// and on-disk state. The on-disk config supports two layouts for an
// exchange's block:
//
//   Legacy (single fund per exchange):
//     { exchanges: { coinbase: { productId, regime, ...flatFields } } }
//
//   Nested (multi-pair):
//     { exchanges: { coinbase: { pairs: {
//         "BTC-USDC": { productId, regime, ...flatFields },
//         "ETH-USDC": { productId, regime, ...flatFields },
//     } } } }
//
// All readers use `normalizeExchangeBlock` so both layouts present a uniform
// `pairs` map internally. Writers (addFund/updateFundConfig) auto-convert from
// legacy → nested when a second pair is added.
// ============================================================================

/**
 * Get all configured funds across all exchanges.
 * @returns {Array<{exchange: string, pair: string}>}
 */
const getConfiguredFunds = () => {
  const config = loadConfigReadOnly();
  const funds = [];
  for (const [exchange, block] of Object.entries(config.exchanges || {})) {
    const pairs = getExchangePairs(block);
    for (const pair of Object.keys(pairs)) {
      funds.push({ exchange, pair });
    }
  }
  return funds;
};

/**
 * Get all configured funds for a specific exchange.
 * @param {string} exchange
 * @returns {string[]} List of pair names
 */
const getFundsForExchange = (exchange) => {
  const config = loadConfigReadOnly();
  const block = config.exchanges?.[exchange];
  if (!block) return [];
  return Object.keys(getExchangePairs(block));
};

/**
 * Check for retained state before reusing a removed fund's identity.
 * @param {string} exchange
 * @param {string} pair
 */
const getFundStateConflict = (exchange, pair) => {
  // Leave configured duplicates and malformed identities to addFund.
  if (getFundsForExchange(exchange).includes(pair) || !STRICT_PAIR_RE.test(pair)) return null;
  return getRetainedFundStateConflict(exchange, pair);
};

/**
 * Resolve a requested pair to the exact configured fund key for an exchange.
 * The pair must be supplied in a supported format and name an existing fund.
 *
 * @param {string} exchange
 * @param {unknown} pair
 * @returns {{ pair: string | null, error: string | null }}
 */
const resolveConfiguredPair = (exchange, pair) => {
  if (pair === undefined || pair === null || pair === '') {
    return { pair: null, error: 'pair is required' };
  }

  if (typeof pair !== 'string' || !PAIR_RE.test(pair)) {
    return { pair: null, error: 'Invalid pair. Expected a configured pair such as BTC-USDC, BTC_USD, or ETHUSD' };
  }

  const normalized = pair.toUpperCase();
  const configuredPair = getFundsForExchange(exchange).find((fund) => fund.toUpperCase() === normalized);
  if (!configuredPair) {
    return { pair: null, error: `Unknown configured fund for ${exchange}: ${normalized}` };
  }
  return { pair: configuredPair, error: null };
};

/**
 * Resolve a possibly-omitted pair to a concrete fund pair, or throw.
 * The single DCA-side "pair or default pair" resolver: an explicit (non-empty)
 * pair wins, else the exchange's default configured pair. It never invents a
 * placeholder name, so a missing fund fails loudly instead of pointing path
 * lookups at a non-existent `data/<exchange>/default`. Does not validate an
 * explicit pair against config (use `resolveConfiguredPair` for untrusted
 * route/IPC input).
 * @param {string} exchange
 * @param {string} [pair]
 * @returns {string}
 * @throws {Error} When no pair is given and the exchange has no default fund
 */
const requireFundPair = (exchange, pair) => {
  const resolved = pair || getDefaultPair(exchange);
  if (!resolved) throw new Error(`No configured fund pair for ${exchange}`);
  return resolved;
};

/**
 * Get the merged configuration for a specific fund (exchange + pair).
 * Resolves the fund's pair-level block, merges with DEFAULTS, and applies
 * interval normalization. If pair is omitted, falls back to the default pair.
 *
 * @param {string} exchange
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {ExchangeConfig & Partial<Pick<GlobalConfig, 'schedulerInterval'|'simpleDcaEnabled'>>} Fund configuration with defaults applied
 */
const getFundConfig = (exchange, pair) => {
  const config = loadConfigReadOnly();
  const pairs = getExchangePairs(config.exchanges?.[exchange]);
  const resolvedPair = pair || Object.keys(pairs)[0];
  const fundBlock = pairs[resolvedPair] || {};

  return normalizeIntervalConfig(resolveFundConfig(config.global, fundBlock));
};

/**
 * Whether the fund runs on paper: the same `dryRun === true` the engine reads
 * from the fund config. A pair with no config block has no engine to run on
 * paper, so it is not a dry-run fund.
 * @param {string} exchange
 * @param {string} pair
 * @returns {boolean}
 */
const isDryRunFund = (exchange, pair) => {
  const config = loadConfigReadOnly();
  const pairs = getExchangePairs(config.exchanges?.[exchange]);
  const fundBlock = pairs[pair];
  if (!fundBlock) return false;
  if (Object.hasOwn(fundBlock, 'dryRun')) return fundBlock.dryRun === true;
  const globalBlock = /** @type {Record<string, unknown> | undefined} */ (config.global);
  if (globalBlock && Object.hasOwn(globalBlock, 'dryRun')) return globalBlock.dryRun === true;
  return DEFAULTS.dryRun === true;
};

/**
 * Funds meant to be trading now: those whose regime running flag is set (the
 * flag Start sets and Stop clears). A stored fund-level `enabled` does not
 * count; it only governed the removed Simple DCA engine. This is the set whose
 * failures degrade the /api/health roll-up.
 * @returns {Array<{exchange: string, pair: string}>}
 */
const getRequiredFunds = () => {
  const config = loadConfigReadOnly();
  const funds = [];
  for (const [exchange, block] of Object.entries(config.exchanges || {})) {
    const pairs = getExchangePairs(block);
    for (const pair of Object.keys(pairs)) {
      if (shouldAutoResumeRegime(exchange, pair)) {
        funds.push({ exchange, pair });
      }
    }
  }
  return funds;
};

/**
 * Get list of all configured exchanges
 * @returns {string[]} List of exchange names
 */
const getConfiguredExchanges = () => {
  const config = loadConfigReadOnly();
  return Object.keys(config.exchanges || {});
};

/**
 * @param {string} exchange
 * @param {string} pair
 * @param {(fundBlock: Object, isNewExchange: boolean) => Object} mutator
 * @returns {(config: MultiExchangeConfig) => void}
 */
const applyFundBlockMutation = (exchange, pair, mutator) => (config) => {
  if (!config.exchanges) config.exchanges = {};

  // Seed DEFAULTS for brand-new exchange entries (preserves legacy behavior:
  // creating a new exchange block starts from DEFAULTS).
  const isNew = !config.exchanges[exchange];
  const block = isNew ? { ...DEFAULTS } : config.exchanges[exchange];

  // If the block is in legacy flat form AND the target pair is the legacy
  // pair (or no pairs map exists yet), update in place to avoid converting
  // the on-disk schema unnecessarily. Otherwise convert to nested.
  const isLegacy = !block.pairs || typeof block.pairs !== 'object';
  const legacyPair = block.productId || DEFAULTS.productId;

  if (isLegacy && pair === legacyPair) {
    // Update flat fields directly — keep legacy layout
    config.exchanges[exchange] = mutator(block, isNew);
  } else {
    // Convert to nested form (idempotent if already nested)
    const normalized = normalizeExchangeBlock(block);
    const fundBlock = normalized.pairs[pair] || {};
    normalized.pairs[pair] = mutator(fundBlock, isNew);
    config.exchanges[exchange] = normalized;
  }
};

/**
 * Load → seed/normalize → mutate a single fund block → save. The shared write
 * topology behind `updateFundConfig` and `updateRegimeConfig` (issue #689), so
 * the `isNew` / seed-DEFAULTS / legacy-flat handling cannot diverge.
 *
 * @param {string} exchange
 * @param {string} pair - Pair name
 * @param {(fundBlock: Object, isNewExchange: boolean) => Object} mutator -
 *   Receives the current fund block (DEFAULTS-seeded when the exchange entry
 *   is brand-new) and returns its full replacement.
 * @returns {MultiExchangeConfig} Updated full configuration
 */
const mutateFundBlock = (exchange, pair, mutator) => mutateConfig(applyFundBlockMutation(exchange, pair, mutator));
/**
 * Async counterpart of `mutateFundBlock`.
 * @param {string} exchange
 * @param {string} pair
 * @param {(fundBlock: Object, isNewExchange: boolean) => Object} mutator
 * @returns {Promise<MultiExchangeConfig>}
 */
const mutateFundBlockAsync = (exchange, pair, mutator) => mutateConfigAsync(applyFundBlockMutation(exchange, pair, mutator));

const PRODUCT_ID_REQUIRED = 'productId must be a non-empty string';

/**
 * The one fund product-identity rule: a fund's pair IS its identity, so its
 * productId must be a non-empty string trading the same base asset
 * (quote-only differences, e.g. USD -> USDC, are fine). Every config write
 * path (PUT /config, POST /funds, updateFundConfig, addFund) calls this
 * before it writes anything (#685).
 *
 * @param {string} exchange
 * @param {string} pair
 * @param {unknown} productId
 * @returns {string[]} An empty array when the productId is acceptable.
 */
const checkFundProduct = (exchange, pair, productId) => {
  if (typeof productId !== 'string' || !productId.trim()) return [PRODUCT_ID_REQUIRED];
  const { ok, pairBase, incomingBase } = productIdMatchesPair(pair, productId);
  if (ok) return [];
  return [`productId "${productId}" (${incomingBase}) does not match fund ${exchange}/${pair} (${pairBase}); a fund's traded asset must match its pair`];
};

const applyFundConfigUpdate = (exchange, pair, updates) => (block, isNew) => {
  const hasProductId = Object.hasOwn(updates, 'productId') && updates.productId !== undefined;
  if (hasProductId) {
    // Only existing funds have a traded asset to protect (#685); a new block
    // still needs a usable productId.
    const errors = checkFundProduct(exchange, pair, updates.productId);
    const [message] = isNew ? errors.filter(error => error === PRODUCT_ID_REQUIRED) : errors;
    if (message) throw Object.assign(new Error(message), { status: 400 });
  }
  // A regime block in the updates is merged into the stored one: a full save
  // carries only the operator's edits, never engine-owned values such as a
  // take-profit credited maxUsdcDeployed or correction metadata (#1395).
  if (updates.regime) return { ...block, ...updates, regime: { ...(block.regime || {}), ...updates.regime } };
  return { ...block, ...updates };
};

/**
 * Update fund-level configuration for a specific (exchange, pair).
 * Auto-converts the exchange's block from legacy flat → nested if needed.
 *
 * @param {string} exchange
 * @param {string} pair - Pair name
 * @param {Partial<ExchangeConfig>} updates - Fund-level config updates
 * @returns {MultiExchangeConfig} Updated full configuration
 */
const updateFundConfig = (exchange, pair, updates) => mutateFundBlock(exchange, pair, applyFundConfigUpdate(exchange, pair, updates));

/**
 * Async counterpart of `updateFundConfig` using `acquireLockAsync`.
 * @param {string} exchange
 * @param {string} pair
 * @param {Partial<ExchangeConfig>} updates
 * @returns {Promise<MultiExchangeConfig>}
 */
const updateFundConfigAsync = (exchange, pair, updates) => mutateFundBlockAsync(exchange, pair, applyFundConfigUpdate(exchange, pair, updates));

/**
 * Validate inputs and build the `addFund` / `addFundAsync` config mutator. The
 * duplicate and retained-state checks run inside it, under the config write
 * lock, so a concurrent add of the same pair is refused instead of overwriting.
 * @param {string} exchange
 * @param {string} pair
 * @param {Partial<ExchangeConfig>} [initialConfig]
 * @returns {(config: MultiExchangeConfig) => void}
 */
const applyAddFund = (exchange, pair, initialConfig = {}) => {
  if (!exchange || typeof exchange !== 'string') {
    throw Object.assign(new Error('exchange is required'), { code: 'FUND_INVALID' });
  }
  if (!pair || typeof pair !== 'string') {
    throw Object.assign(new Error('pair is required'), { code: 'FUND_INVALID' });
  }
  // Accept three formats:
  //   BASE-QUOTE (Coinbase, e.g. BTC-USDC)
  //   BASE_QUOTE (Crypto.com, e.g. BTC_USD)
  //   BASEQUOTE  (Gemini, e.g. BTCUSD)
  // The actual product validity is checked downstream via adapter.getProductIncrements.
  if (!STRICT_PAIR_RE.test(pair)) {
    throw Object.assign(new Error(`Invalid pair format: ${pair} (expected e.g. BTC-USDC, ETHUSD, BTC_USD)`), { code: 'FUND_INVALID' });
  }
  // Defensive invariant: a fund's pair IS its identity, so a supplied
  // productId must trade the same base asset (quote-only differences, e.g.
  // USD -> USDC, are fine). POST /api/:exchange/funds already enforces this
  // at the request boundary, but that's an easy check to route around —
  // this repeats it here so no other caller can recreate the mismatch.
  if (initialConfig.productId !== undefined && initialConfig.productId !== null) {
    const [message] = checkFundProduct(exchange, pair, initialConfig.productId);
    if (message) throw Object.assign(new Error(message), { status: 400 });
  }

  // Build the new fund block
  const block = {
    dryRun: true,           // safer default
    productId: pair,        // pair IS the productId
    ...initialConfig,
  };
  const write = applyFundBlockMutation(exchange, pair, applyFundConfigUpdate(exchange, pair, block));

  return (config) => {
    if (Object.hasOwn(getExchangePairs(config.exchanges?.[exchange]), pair)) {
      throw Object.assign(new Error(`Fund ${exchange}/${pair} already exists`), { code: 'FUND_EXISTS' });
    }
    // Removing a fund deliberately preserves its financial history. Refuse to
    // reuse that identity while durable fund state remains, even for callers
    // that bypass the HTTP route. Operational files such as chart buffers and
    // placement intents do not carry the retired fund's accounting state.
    const stateConflict = getRetainedFundStateConflict(exchange, pair);
    if (stateConflict) throw stateConflict;
    write(config);
  };
};

/**
 * Add a new fund (exchange + pair). The exchange must already exist (i.e.
 * an adapter is configured for it). Refuses to overwrite an existing fund.
 *
 * @param {string} exchange
 * @param {string} pair
 * @param {Partial<ExchangeConfig>} initialConfig - Initial fund config (productId, dryRun, regime, etc.)
 * @returns {MultiExchangeConfig} Updated full configuration
 * @throws {Error} If the exchange is unknown or the fund already exists
 */
const addFund = (exchange, pair, initialConfig = {}) =>
  mutateConfig(applyAddFund(exchange, pair, initialConfig));

/**
 * Async counterpart of `addFund` using `acquireLockAsync`.
 * @param {string} exchange
 * @param {string} pair
 * @param {Partial<ExchangeConfig>} [initialConfig]
 * @returns {Promise<MultiExchangeConfig>}
 */
const addFundAsync = async (exchange, pair, initialConfig = {}) =>
  mutateConfigAsync(applyAddFund(exchange, pair, initialConfig));

const applyRemoveFund = (exchange, pair) => (config) => {
  const block = config.exchanges?.[exchange];
  if (!block) {
    throw Object.assign(new Error(`Exchange ${exchange} not found`), { code: 'FUND_NOT_FOUND' });
  }

  // Checked against the config re-read under the lock (#1396), not a
  // separate cached read, so a concurrent removal can't empty the exchange.
  const normalized = normalizeExchangeBlock(block);
  const existing = Object.keys(normalized.pairs || {});
  if (!existing.includes(pair)) {
    throw Object.assign(new Error(`Fund ${exchange}/${pair} not found`), { code: 'FUND_NOT_FOUND' });
  }
  if (existing.length === 1) {
    throw Object.assign(new Error(`Cannot remove the last remaining fund on ${exchange}`), { code: 'FUND_LAST_REMAINING' });
  }

  delete normalized.pairs[pair];
  config.exchanges[exchange] = normalized;
};

/**
 * Remove a fund (exchange + pair). Refuses to remove the last remaining fund
 * on an exchange — at least one fund must remain. Use this only after the
 * fund has been closed (lifecycle = closed) and its on-disk state archived
 * elsewhere; this function only mutates config, not state files.
 *
 * @param {string} exchange
 * @param {string} pair
 * @returns {MultiExchangeConfig} Updated full configuration
 */
const removeFund = (exchange, pair) => mutateConfig(applyRemoveFund(exchange, pair));

/**
 * Async counterpart of `removeFund` using `acquireLockAsync`.
 * @param {string} exchange
 * @param {string} pair
 * @returns {Promise<MultiExchangeConfig>}
 */
const removeFundAsync = (exchange, pair) => mutateConfigAsync(applyRemoveFund(exchange, pair));

/**
 * Guard shared by every explicit-pair fund writer (issue #689): a caller that
 * resolves `pair` first (as every current caller does — see
 * `resolveConfiguredPair`) can never trip this, but a bare `undefined` no
 * longer silently falls through to a 2-arg legacy-dispatch interpretation —
 * it throws immediately instead of writing the wrong fund or dropping the
 * update on the floor.
 * @param {string} fnName - Name to quote in the thrown message
 * @param {unknown} pair
 * @throws {TypeError} When `pair` is not a non-empty string
 */
const requirePairString = (fnName, pair) => {
  if (typeof pair !== 'string' || !pair) {
    throw new TypeError(`${fnName} requires a non-empty string pair — got ${JSON.stringify(pair)}. Use the exchange-level alias for the default fund instead.`);
  }
};

/**
 * Enable or disable a specific fund.
 * @param {string} exchange - Exchange name
 * @param {string} pair - Pair name
 * @param {boolean} enabled
 * @returns {MultiExchangeConfig} Updated configuration
 * @throws {TypeError} When `pair` is not a non-empty string
 */
const setFundEnabled = (exchange, pair, enabled) => {
  requirePairString('setFundEnabled', pair);
  return updateFundConfig(exchange, pair, { enabled });
};

/**
 * Enable or disable the default fund of an exchange (legacy single-fund alias).
 * @param {string} exchange - Exchange name
 * @param {boolean} enabled
 * @returns {MultiExchangeConfig} Updated configuration
 */
const setExchangeEnabled = (exchange, enabled) => {
  const pair = getDefaultPair(exchange) || DEFAULTS.productId;
  return updateFundConfig(exchange, pair, { enabled });
};

/**
 * Get global configuration
 * @returns {GlobalConfig & typeof GLOBAL_DEFAULTS} Global configuration
 */
const getGlobalConfig = () => {
  const config = loadConfigReadOnly();
  return {
    ...GLOBAL_DEFAULTS,
    ...config.global,
  };
};

/**
 * Get regime strategy configuration for a specific fund (exchange + pair).
 * If pair is omitted, falls back to the exchange's default fund.
 *
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {RegimeStrategyConfig} Regime configuration with defaults applied
 */
const getRegimeConfig = (exchange, pair) => {
  const config = loadConfigReadOnly();
  const pairs = getExchangePairs(config.exchanges?.[exchange]);
  const resolvedPair = pair || Object.keys(pairs)[0];
  return resolveRegimeConfig(pairs[resolvedPair]);
};

/**
 * Update regime configuration for a specific fund (exchange + pair).
 *
 * Explicit 3-arg signature only (issue #689) — the old `typeof pairOrUpdates
 * === 'string'` overload let an unresolved `pair` (e.g. `undefined`) silently
 * fall through to the legacy 2-arg interpretation, which read `updates` from
 * the wrong argument and wrote to the wrong fund. Every current caller
 * already resolves `pair` first (`fundRoute` or `resolveConfiguredPair`),
 * so this only turns a latent trap for a future caller into an immediate
 * `TypeError`.
 *
 * @param {string} exchange - Exchange name
 * @param {string} pair - Pair name
 * @param {Partial<RegimeStrategyConfig>} updates - Regime config updates
 * @returns {MultiExchangeConfig} Updated full configuration
 * @throws {TypeError} When `pair` is not a non-empty string
 */
const updateRegimeConfig = (exchange, pair, updates) => {
  requirePairString('updateRegimeConfig', pair);
  return mutateFundBlock(exchange, pair, (block) => ({
    ...block,
    regime: { ...(block.regime || {}), ...(updates || {}) },
  }));
};

// Settings share fund writes' lock and fresh read through mutateConfig / mutateConfigAsync,
// while reads use the cached read-only view without cloning the whole config.
const { getNotificationConfig, updateNotificationConfig, updateNotificationConfigAsync } = createNotificationSettings({
  loadConfig: loadConfigReadOnly, mutateConfig, mutateConfigAsync, logger: configLogger,
});
const { getAggressivenessPresets, updateAggressivenessPresets, updateAggressivenessPresetsAsync } = createAggressivenessSettings({
  loadConfig: loadConfigReadOnly, mutateConfig, mutateConfigAsync, configLogger, validateRegimeConfig,
});
const { getBackupConfig, updateBackupConfig, updateBackupConfigAsync } = createBackupSettings({
  loadConfig: loadConfigReadOnly, mutateConfig, mutateConfigAsync, logger: configLogger,
});
const { getSentinelConfig, updateSentinelConfig, updateSentinelConfigAsync } = createSentinelSettings({
  loadConfig: loadConfigReadOnly, mutateConfig, mutateConfigAsync, logger: configLogger,
});
const { getUpDownConfig, setUpDownPriceSource, setUpDownPriceSourceAsync } = createUpDownSettings({
  loadConfig: loadConfigReadOnly, mutateConfig, mutateConfigAsync,
});
const { getArbitrageConfig, updateArbitrageConfig, updateArbitrageConfigAsync } = createArbitrageSettings({
  loadConfig: loadConfigReadOnly, mutateConfig, mutateConfigAsync, logger: configLogger,
});

/**
 * Make data/config.json the complete configuration before anything loads
 * funds. Run once per gateway/engine start, under the config write lock.
 *
 * - A fresh install: seed it from the base config.json (or the shipped
 *   config.example.json). Later edits to either never reach this install.
 *   With neither file, refuse rather than persist an empty configuration.
 * - A pre-#2534 install (sparse override and/or base snapshot): write the
 *   configuration it resolves to (see `readStoredConfig`), so the install
 *   keeps running exactly what it ran before the upgrade.
 * - Complete: nothing to do.
 *
 * The retired base snapshot is removed only after the complete file is
 * durable; a crash in between leaves a complete file and the next start
 * finishes the removal. A corrupt file fails closed without being replaced.
 * @param {{dataDir?: string, baseConfigFile?: string}} [paths] - Overrides for tests
 * @returns {{source: 'complete' | 'legacy' | 'seed' | 'empty'}}
 */
const initializeConfig = ({ dataDir = pathsModule.DATA_DIR, baseConfigFile = resolveBaseConfigFile() } = {}) => (
  withConfigWriteLock(dataDir, () => {
    const userConfigFile = path.join(dataDir, 'config.json');
    const { config, source } = readStoredConfig({ userConfigFile, baseConfigFile });
    if (source === 'empty') {
      // Persisting an empty configuration would make a seed restored later
      // ineffective, so refuse until one exists.
      throw Object.assign(new Error(`Cannot create data/config.json: no ${path.basename(baseConfigFile)} to start from`), { code: 'ERR_CONFIG_SEED_MISSING' });
    }
    if (source !== 'complete') {
      // 0600 whatever the old override's mode: the complete file now carries
      // the base's credentials too.
      writeUserConfigFile(toStoredConfig(config), userConfigFile);
      invalidateConfigCache();
      configLogger.info(source === 'seed'
        ? '✅ [config] Created data/config.json from the base configuration; edit settings in the admin UI from now on'
        : '✅ [config] Upgraded data/config.json to store the complete configuration; base config edits no longer apply', { source });
    }
    fs.rmSync(path.join(dataDir, LEGACY_BASE_SNAPSHOT_FILENAME), { force: true });
    return { source };
  })
);

module.exports = {
  initializeConfig,
  CONFIG_LOCK_DIR,
  withConfigWriteLock,
  withConfigWriteLockAsync,
  toStoredConfig,
  BACKUP_INTERVAL_BOUNDS,
  loadConfig,
  saveConfig,
  mutateConfig,
  mutateConfigAsync,
  loadRawConfig,
  invalidateConfigCache,
  _resetConfigCacheForTests,
  getConfiguredExchanges,
  setExchangeEnabled,
  normalizeIntervalConfig,
  setFundEnabled,
  checkFundProduct,
  getGlobalConfig,
  isMultiExchangeConfig,
  normalizeToMultiExchange,
  // Multi-pair (fund) helpers
  normalizeExchangeBlock,
  getDefaultPair,
  getConfiguredFunds,
  getFundsForExchange,
  resolveConfiguredPair,
  requireFundPair,
  getRequiredFunds,
  getFundConfig,
  isDryRunFund,
  updateFundConfig,
  updateFundConfigAsync,
  addFund,
  addFundAsync,
  removeFund,
  removeFundAsync,
  // Regime strategy
  getRegimeConfig,
  updateRegimeConfig,
  // Notifications
  getNotificationConfig,
  updateNotificationConfig,
  updateNotificationConfigAsync,
  // Aggressiveness presets
  getAggressivenessPresets,
  updateAggressivenessPresets,
  updateAggressivenessPresetsAsync,
  DEFAULT_AGGRESSIVENESS_PRESETS,
  // Backups
  getBackupConfig,
  updateBackupConfig,
  updateBackupConfigAsync,
  // UpDown
  getUpDownConfig,
  setUpDownPriceSource,
  setUpDownPriceSourceAsync,
  UPDOWN_PRICE_SOURCES,
  UPDOWN_DEFAULTS,
  // Sentinel
  getSentinelConfig,
  updateSentinelConfig,
  updateSentinelConfigAsync,
  SENTINEL_DEFAULTS,
  SENTINEL_POLL_INTERVAL_BOUNDS,
  SENTINEL_MAX_ALERTS_BOUNDS,
  // Cross-pair arbitrage monitor
  getArbitrageConfig,
  updateArbitrageConfig,
  updateArbitrageConfigAsync,
  ARBITRAGE_DEFAULTS,
  DEFAULTS,
  GLOBAL_DEFAULTS,
  REGIME_DEFAULTS,
  MERGE_PROXIMITY_BOUNDS,
  NOTIFICATION_DEFAULTS,
  // Currency parsing
  getBaseCurrency,
  getQuoteCurrency,
  getFundStateConflict,
  USER_CONFIG_FILE,
  deepMerge,
  writeUserConfigFile,
  resolveBaseConfigFile,
  // Global section classification
  GLOBAL_SECRET_KEYS,
  GLOBAL_PORTABLE_SECTION_KEYS,
  GLOBAL_KEYS_EXCLUDED_FROM_FUND_CONFIG,
  // Secret handling
  maskSecret,
  isMaskedSecret,
  resolveFundConfig,
  resolveRegimeConfig,
  EXCHANGE_LEVEL_KEYS,
  omitExcludedGlobals,
  PAIR_RE,
  STRICT_PAIR_RE,
};
