// @ts-check
/**
 * Shared disk reader for data/config.json, the complete operator configuration.
 * @typedef {(diagnostic: ReturnType<typeof jsonReadError>, configFile: string) => void} ReloadFailureHandler
 * @typedef {{fresh?: boolean, onReloadFailed?: ReloadFailureHandler}} ReadOptions
 */

const fs = require('fs');
const path = require('path');
const pathsModule = require('./paths');
const { jsonReadError } = require('../storage/json-diagnostics');
const { CONFIG_FORMAT_KEY, CONFIG_FORMAT_VERSION, deepMerge, materializeLegacyConfig, normalizeToMultiExchange } = require('./config-schema');
const { isPlainObject } = require('../value-guards');
const { createContextLogger } = require('../logger');

const configReloadLogger = createContextLogger({ module: 'config-utils' });

/**
 * @param {ReturnType<typeof import('../storage/json-diagnostics').jsonReadError>} diagnostic
 * @param {string} configFile
 */
const reportReloadFailure = (diagnostic, configFile) => {
  configReloadLogger.warn(`⚠️ [config] reload failed (${diagnostic.message}) — STILL USING LAST-GOOD CONFIG; repair ${configFile}`, {
    error: diagnostic.message,
    code: diagnostic.code,
    configFile,
    usingLastGoodConfig: true,
  });
};

const BASE_CONFIG_FILE = path.join(__dirname, '..', '..', 'config.json');
const EXAMPLE_CONFIG_FILE = path.join(__dirname, '..', '..', 'config.example.json');
const getUserConfigFile = () => path.join(pathsModule.DATA_DIR, 'config.json');
// Preserve the exported path snapshot for callers that use it as metadata;
// file I/O below resolves the current centralized data root at call time so
// isolated test processes can redirect user config without touching live data.
const USER_CONFIG_FILE = getUserConfigFile();

// Resolve the seed config. config.json is git-ignored (it holds the operator's
// real allocations/capital), so a fresh clone won't have one — fall back to
// the committed config.example.json so the app boots out of the box with safe
// dry-run defaults. A complete data/config.json never consults it.
const resolveBaseConfigFile = () =>
  fs.existsSync(BASE_CONFIG_FILE) ? BASE_CONFIG_FILE : EXAMPLE_CONFIG_FILE;

/** Pre-#2534 record of the base a sparse data/config.json was last resolved against. */
const LEGACY_BASE_SNAPSHOT_FILENAME = 'config-base.snapshot.json';
/** @param {string} userConfigFile */
const legacySnapshotFileFor = (userConfigFile) => path.join(path.dirname(userConfigFile), LEGACY_BASE_SNAPSHOT_FILENAME);

const _statSig = (file) => {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size ?? 0}:${st.ctimeMs ?? 0}:${st.ino ?? 0}`;
  } catch {
    return '0:0:0:0';
  }
};

/**
 * Recursively freeze objects and arrays so the shared read-only config cache
 * cannot be mutated accidentally by internal accessors.
 * @template T
 * @param {T} value
 * @returns {T}
 */
const deepFreeze = (value) => {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) {
    if (child && typeof child === 'object') deepFreeze(child);
  }
  return value;
};

/**
 * Parse a config file that must hold a JSON object, or return null when it
 * does not exist. Every other failure, including an unreadable file, becomes
 * a sanitized `jsonReadError` diagnostic tagged with the file's logical name.
 * @param {string} file
 * @param {string} label - Logical name for diagnostics
 * @returns {Record<string, any> | null}
 */
const readOptionalConfigObject = (file, label) => {
  let text;
  let value;
  try {
    try {
      fs.statSync(file);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    text = fs.readFileSync(file, 'utf8');
    value = JSON.parse(text);
    if (!isPlainObject(value)) throw new Error('Expected a configuration object');
  } catch (error) {
    throw Object.assign(jsonReadError(error, label, text), { configFile: label });
  }
  return value;
};

/**
 * Read the stored configuration from explicit paths.
 *
 * A data/config.json carrying the format marker is complete and is returned
 * without consulting any other file; a format this build does not know is
 * refused. Anything else predates #2534 and resolves exactly as the pre-#2534
 * startup did. That startup kept every value its recorded base snapshot held
 * (written even without an override), adopted only settings the current base
 * newly introduced, and then applied the sparse override. Legacy markers
 * (fund deletion tombstones, replaced sections) are applied, so none reach
 * the complete file.
 *
 * @param {{userConfigFile: string, baseConfigFile: string}} paths
 * @returns {{config: Record<string, any>, source: 'complete' | 'legacy' | 'seed' | 'empty'}}
 *   `empty` means no stored configuration and no seed: there is nothing to persist.
 * @throws {Error} A `jsonReadError` diagnostic naming the unreadable file
 */
const readStoredConfig = ({ userConfigFile, baseConfigFile }) => {
  const stored = readOptionalConfigObject(userConfigFile, 'user config');
  if (stored && Object.hasOwn(stored, CONFIG_FORMAT_KEY)) {
    const { [CONFIG_FORMAT_KEY]: format, ...config } = stored;
    if (format === CONFIG_FORMAT_VERSION) return { config, source: 'complete' };
    // A newer build's format is not a legacy override; reading it as one
    // would merge the seed back in. Never print a non-integer value: a
    // misplaced object there could hold credentials.
    const found = Number.isInteger(format) ? format : `a ${format === null ? 'null' : typeof format}`;
    throw Object.assign(new Error(`user config: unsupported ${CONFIG_FORMAT_KEY} ${found} (expected ${CONFIG_FORMAT_VERSION}); upgrade critical-mass`), {
      code: 'ERR_CONFIG_FORMAT', configFile: 'user config',
    });
  }
  const snapshot = readOptionalConfigObject(legacySnapshotFileFor(userConfigFile), 'legacy base snapshot');
  const current = readOptionalConfigObject(baseConfigFile, 'base config');
  if (!stored && !snapshot && !current) return { config: {}, source: 'empty' };
  const base = snapshot ? deepMerge(current ?? {}, snapshot) : current ?? {};
  return { config: materializeLegacyConfig(base, stored ?? {}), source: stored || snapshot ? 'legacy' : 'seed' };
};

// In-process cache for the stored config and its deeply-frozen normalized view.
// Invalidated when the stat signature (mtimeMs/size/ctimeMs/ino) of any file it
// was read from changes, so external edits (e.g. from another process) are
// picked up automatically. Once a complete config (configFormat === 2) is
// loaded, only data/config.json is statted on cache checks — legacy root
// config.json and config-base.snapshot.json are skipped.
/** @type {Record<string, any> | null} */
let _configCache = null;
/** @type {import('../types').MultiExchangeConfig | null} */
let _normalizedCache = null;
/** @type {string|null} */
let _configCacheKey = null;
/** @type {'complete' | 'legacy' | 'seed' | 'empty' | null} */
let _configCacheSource = null;
/** @type {string|null} */
let _configCacheUserFile = null;
// Throttle the "reload failed" warning to once per failure episode. Because
// _configCacheKey is intentionally left stale on failure (to force a retry every
// call), a persistently-broken config would otherwise re-warn on every tick
// across every process/timer. Logged once on entering the failed state; reset on
// the next clean load (#185 review).
let _configReloadFailedLogged = false;

/**
 * Drop the in-process config cache so the next read comes from disk.
 *
 * Normally the stat-keyed cache self-invalidates, but a backup restore
 * rewrites `config.json` wholesale and must not depend on filesystem timestamp
 * resolution to be observed — the gateway would keep serving (and re-saving)
 * the pre-restore config (issue #429).
 */
const invalidateConfigCache = () => {
  _configCache = null;
  _normalizedCache = null;
  _configCacheKey = null;
  _configCacheSource = null;
  _configCacheUserFile = null;
  _configReloadFailedLogged = false;
};

/**
 * Test-only alias for `invalidateConfigCache`. Tests that mock
 * `fs.existsSync`/`fs.readFileSync` should call this between cases since
 * the cache key is based on `fs.statSync` (which the tests don't
 * mock, so the cache would otherwise stick across cases).
 */
const _resetConfigCacheForTests = invalidateConfigCache;

/**
 * Load the raw stored configuration (see `readStoredConfig`).
 * @param {ReadOptions} [options]
 *   A fresh read bypasses the cache and rejects a corrupt file, as required before a write.
 * @returns {Record<string, any>} Raw configuration object
 */
const loadRawConfig = ({ fresh = false, onReloadFailed } = {}) => {
  const userConfigFile = getUserConfigFile();
  const completeKey = `${userConfigFile}|${_statSig(userConfigFile)}`;
  if (
    !fresh &&
    _configCache &&
    _configCacheSource === 'complete' &&
    _configCacheUserFile === userConfigFile &&
    _configCacheKey === completeKey
  ) {
    return _configCache;
  }

  const paths = { userConfigFile, baseConfigFile: resolveBaseConfigFile() };
  const legacyKey = [
    completeKey,
    `${paths.baseConfigFile}|${_statSig(paths.baseConfigFile)}`,
    `${legacySnapshotFileFor(userConfigFile)}|${_statSig(legacySnapshotFileFor(userConfigFile))}`,
  ].join('|');
  if (!fresh && _configCache && _configCacheSource !== 'complete' && _configCacheKey === legacyKey) {
    return _configCache;
  }
  // Guard the read: loadRawConfig runs inside setInterval/setTimeout callbacks
  // (server.js exchange refresh, regime-engine updateMetrics →
  // handleTpAdjustment), so a thrown SyntaxError is an uncaught exception that
  // KILLS the whole gateway/engine — taking down live trading with no recovery
  // (observed on a transient empty/partial read). On a read failure with a
  // last-good cache in hand, keep running on it; only a cold-start failure (no
  // cache yet) rethrows so the operator repairs before the engine boots on the
  // wrong config — mirroring fill-ledger.js's cold-start contract (#185).
  let config;
  let source;
  try {
    ({ config, source } = readStoredConfig(paths));
  } catch (diagnostic) {
    if (!fresh && _configCache) {
      // Leave _configCacheKey stale so the next call retries the read and picks
      // up the repaired file immediately once it parses cleanly again. Warn once
      // per episode (not every tick) — a persistently-broken config edit would
      // otherwise flood every process's log. Operators must still notice their
      // change didn't take effect; the engine keeps running on last-good config.
      if (!_configReloadFailedLogged && onReloadFailed) {
        onReloadFailed(diagnostic, diagnostic.configFile);
        _configReloadFailedLogged = true;
      }
      return _configCache;
    }
    throw diagnostic;
  }
  const frozenRaw = deepFreeze(config);
  const frozenNormalized = deepFreeze(normalizeToMultiExchange(frozenRaw));
  _configReloadFailedLogged = false; // clean load — re-arm the failure warning
  _configCache = frozenRaw;
  _normalizedCache = frozenNormalized;
  _configCacheSource = source;
  _configCacheUserFile = userConfigFile;
  _configCacheKey = source === 'complete' ? completeKey : legacyKey;
  return frozenRaw;
};

/**
 * Get the deeply-frozen normalized config without cloning. Callers MUST NOT
 * mutate the returned object; use `loadConfig()` when a mutable copy is needed.
 * @param {ReadOptions} [options]
 * @returns {import('../types').MultiExchangeConfig}
 */
const loadConfigReadOnly = (options) => {
  const raw = loadRawConfig(options);
  if (_normalizedCache && raw === _configCache) return _normalizedCache;
  return deepFreeze(normalizeToMultiExchange(raw));
};

/**
 * Get a mutable copy of the normalized config. A rejected fresh read leaves
 * the last-good cache available to ordinary readers.
 * @param {ReadOptions} [options]
 */
const loadConfig = (options) => {
  const previous = _configCache;
  const previousNormalized = _normalizedCache;
  const previousKey = _configCacheKey;
  const previousSource = _configCacheSource;
  const previousUserFile = _configCacheUserFile;
  const previousWarning = _configReloadFailedLogged;
  try {
    return structuredClone(loadConfigReadOnly(options));
  } catch (error) {
    if (options?.fresh) {
      _configCache = previous;
      _normalizedCache = previousNormalized;
      _configCacheKey = previousKey;
      _configCacheSource = previousSource;
      _configCacheUserFile = previousUserFile;
      _configReloadFailedLogged = previousWarning;
    }
    throw error;
  }
};

/**
 * Get the default pair for an exchange. For legacy flat config this is the
 * exchange's productId; for nested config it is the first key in `pairs`.
 *
 * @param {string} exchange - Exchange name
 * @param {ReloadFailureHandler} [onReloadFailed]
 * @returns {string|null} Default pair name, or null if exchange has no funds
 */
const getDefaultPair = (exchange, onReloadFailed) => {
  const config = loadConfigReadOnly({ onReloadFailed });
  const block = config.exchanges?.[exchange];
  if (!block) return null;
  if (block.pairs && typeof block.pairs === 'object') {
    const keys = Object.keys(block.pairs);
    return keys.length > 0 ? keys[0] : null;
  }
  return block.productId || null;
};

module.exports = {
  USER_CONFIG_FILE,
  getUserConfigFile,
  resolveBaseConfigFile,
  LEGACY_BASE_SNAPSHOT_FILENAME,
  readStoredConfig,
  invalidateConfigCache,
  _resetConfigCacheForTests,
  loadRawConfig,
  loadConfigReadOnly,
  loadConfig,
  getDefaultPair,
  reportReloadFailure,
};
