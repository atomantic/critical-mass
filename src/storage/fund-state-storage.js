// @ts-check
// Filesystem persistence only. Domain defaults/migrations are supplied by
// regime-state-store and dca-state; this module never requires either (including during startup).
const fs = require('node:fs');
const path = require('node:path');
const { resolveFundDataDir } = require('../config/fund-paths');
const { createContextLogger } = require('../logger');
const { atomicWriteSync } = require('./durable-write');
const { quarantineFile } = require('./state-file-quarantine');
const { deepFreeze } = require('../value-guards');

/** @typedef {import('../types').BotState} BotState */

/** Read an existing state file without silently resetting damaged accounting.
 * @param {string} file
 * @param {string} kind
 */
const readStateObject = (file, kind) => {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${kind} file at ${file} is corrupted or unreadable: ${err.message}. Repair or move the file aside before starting.`, { cause: err });
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${kind} file at ${file} did not parse to an object (got ${data === null ? 'null' : Array.isArray(data) ? 'array' : typeof data}). Repair or move the file aside before starting.`);
  }
  return data;
};

/** Async counterpart of `readStateObject` for gateway GET routes.
 * @param {string} file
 * @param {string} kind
 * @returns {Promise<Record<string, any>>}
 */
const readStateObjectAsync = async (file, kind) => {
  let data;
  try {
    data = JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch (err) {
    throw new Error(`${kind} file at ${file} is corrupted or unreadable: ${err.message}. Repair or move the file aside before starting.`, { cause: err });
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${kind} file at ${file} did not parse to an object (got ${data === null ? 'null' : Array.isArray(data) ? 'array' : typeof data}). Repair or move the file aside before starting.`);
  }
  return data;
};

/**
 * Get state file path for a fund (exchange + pair).
 * Read-only path resolution — does NOT create the directory. Callers that
 * write should ensure the directory exists themselves (via mkdirSync), or
 * use getFundDataDir which creates it as a side effect.
 * @param {string} exchange - Exchange name (default: coinbase)
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {string} Path to state file
 */
const getStateFile = (exchange = 'coinbase', pair) => {
  return path.join(resolveFundDataDir(exchange, pair), 'state.json');
};

/**
 * Get regime state file path for a fund (exchange + pair).
 * Read-only path resolution — does NOT create the directory.
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {string} Path to regime state file
 */
const getRegimeStateFile = (exchange = 'coinbase', pair) => {
  return path.join(resolveFundDataDir(exchange, pair), 'regime-state.json');
};

/**
 * Read DCA state with domain initialization/migration supplied by the facade.
 * Paths are resolved on every call; reads never persist migration results.
 * @param {Object} config
 * @param {string} exchange
 * @param {string|undefined} pair
 * @param {{createInitialState: Function, migrateState: Function}} domain
 * @returns {Object}
 */
const loadState = (config, exchange, pair, { createInitialState, migrateState }) => {
  const stateFile = getStateFile(exchange, pair);

  if (!fs.existsSync(stateFile)) {
    return createInitialState(config);
  }

  return migrateState(readStateObject(stateFile, 'state'));
};

const MAX_READ_ONLY_DCA_CACHE_ENTRIES = 256;

/**
 * Bounded stat-keyed cache for async read-only DCA `state.json` loads.
 * @type {Map<string, {signature: string, state: Object}>}
 */
const readOnlyDcaStateCache = new Map();

/**
 * Read DCA state asynchronously with stat-keyed caching. Checks stat metadata
 * before reading so concurrent writes never pin stale content under a newer
 * signature. Missing and corrupt files are never cached.
 * Callers must not mutate the returned deeply-frozen state object.
 * @param {Object} config
 * @param {string} exchange
 * @param {string|undefined} pair
 * @param {{createInitialState: Function, migrateState: Function}} domain
 * @returns {Promise<Object>}
 */
const loadStateAsync = async (config, exchange, pair, { createInitialState, migrateState }) => {
  const stateFile = getStateFile(exchange, pair);

  const signature = await statSignatureAsync(stateFile);
  if (signature === null) {
    readOnlyDcaStateCache.delete(stateFile);
    return createInitialState(config);
  }

  const cached = readOnlyDcaStateCache.get(stateFile);
  if (cached && cached.signature === signature) {
    readOnlyDcaStateCache.delete(stateFile);
    readOnlyDcaStateCache.set(stateFile, cached);
    return cached.state;
  }

  readOnlyDcaStateCache.delete(stateFile);
  let data;
  try {
    data = await readStateObjectAsync(stateFile, 'state');
  } catch (err) {
    if (/** @type {any} */ (err?.cause)?.code === 'ENOENT') {
      return createInitialState(config);
    }
    throw err;
  }
  const state = deepFreeze(migrateState(data));
  if (readOnlyDcaStateCache.size >= MAX_READ_ONLY_DCA_CACHE_ENTRIES) {
    const oldest = readOnlyDcaStateCache.keys().next().value;
    if (oldest !== undefined) readOnlyDcaStateCache.delete(oldest);
  }
  readOnlyDcaStateCache.set(stateFile, { signature, state });
  return state;
};

/**
 * Save state to file
 * @param {BotState} state - State to save
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {void}
 */
const saveState = (state, exchange = 'coinbase', pair) => {
  const stateFile = getStateFile(exchange, pair);
  const dir = path.dirname(stateFile);
  fs.mkdirSync(dir, { recursive: true });
  atomicWriteSync(stateFile, JSON.stringify(state, null, 2));
  readOnlyDcaStateCache.delete(stateFile);
};

/**
 * Stat signature at which each `regime-state.json` was last known to be
 * readable. A save re-reads only a file that changed since, so that a damaged
 * one is quarantined before being overwritten.
 * @type {Map<string, string>}
 */
const knownGoodSignature = new Map();

/**
 * What this process last saved to each `regime-state.json`, so an unchanged
 * save skips the synchronous fsynced write (#3632). Kept apart from
 * `knownGoodSignature`, which a read of an externally edited file refreshes.
 * @type {Map<string, {signature: string, payload: string}>}
 */
const lastSaved = new Map();

/** @param {string} file @param {string|null} signature */
const rememberGoodSignature = (file, signature) => {
  if (signature !== null) knownGoodSignature.set(file, signature);
};

/**
 * Build and migrate a regime state bundle from parsed JSON data.
 * @param {string} exchange
 * @param {string|undefined} pair
 * @param {string} stateFile
 * @param {Record<string, any>} data
 * @param {{createInitialRegimePositionState: Function, createInitialRegimeState: Function, migrateLegacyPositionFields: Function, migrateRegimePosition: Function}} domain
 */
const buildRegimeStateFromData = (exchange, pair, stateFile, data, {
  createInitialRegimePositionState, createInitialRegimeState,
  migrateLegacyPositionFields, migrateRegimePosition,
}) => {
  const logger = createContextLogger({ exchange, pair });
  const legacyMissingDeposited = data.position?.depositedCapital == null;
  migrateLegacyPositionFields(data);

  const position = { ...createInitialRegimePositionState(), ...data.position };

  migrateRegimePosition(position, { exchange, pair, stateFile, logger, legacyMissingDeposited });

  return {
    position,
    regime: { ...createInitialRegimeState(), ...data.regime },
    tpOptimizer: data.tpOptimizer || null,
    sizeOptimizer: data.sizeOptimizer || null,
  };
};

/**
 * Load a regime bundle using the supplied defaults and migrations.
 * @param {string} exchange
 * @param {string|undefined} pair
 * @param {{createInitialRegimePositionState: Function, createInitialRegimeState: Function, migrateLegacyPositionFields: Function, migrateRegimePosition: Function}} domain
 * @param {boolean} [fileExists] - Existence already checked by the cached reader.
 * @returns {Object}
 */
const loadRegimeState = (exchange, pair, domain, fileExists) => {
  const { createInitialRegimePositionState, createInitialRegimeState } = domain;
  const stateFile = getRegimeStateFile(exchange, pair);

  if (!(fileExists ?? fs.existsSync(stateFile))) {
    return {
      position: createInitialRegimePositionState(),
      regime: createInitialRegimeState(),
      tpOptimizer: null,
      sizeOptimizer: null,
    };
  }

  // Stat BEFORE reading: a write landing between the two leaves the recorded
  // signature older than disk, so the next save re-reads rather than skipping.
  const signature = statSignature(stateFile);
  const data = readStateObject(stateFile, 'regime-state');
  rememberGoodSignature(stateFile, signature);
  return buildRegimeStateFromData(exchange, pair, stateFile, data, domain);
};

/**
 * Save the named state bundle for one explicitly identified fund.
 * @param {string} exchange - Exchange name
 * @param {string} pair - Required pair name
 * @param {{position: Record<string, any>, regime: Object|null, tpOptimizer?: Object|null, sizeOptimizer?: Object|null}} state - Fund state bundle
 * @param {{force?: boolean}} [options] - `force` writes even when the file already holds this payload
 */
const saveFundRegimeState = (exchange, pair, { position, regime, tpOptimizer = null, sizeOptimizer = null }, { force = false } = {}) => {
  if (!pair) throw new Error('saveFundRegimeState requires an explicit pair');
  const stateFile = getRegimeStateFile(exchange, pair);
  const dir = path.dirname(stateFile);
  const logger = createContextLogger({ exchange, pair });

  fs.mkdirSync(dir, { recursive: true });

  if (fs.existsSync(stateFile)) {
    const signature = statSignature(stateFile);
    if (signature === null || knownGoodSignature.get(stateFile) !== signature) {
      try {
        readStateObject(stateFile, 'regime-state');
      } catch (err) {
        const quarantinePath = quarantineFile(stateFile, logger);
        if (!quarantinePath) {
          throw new Error(`Cannot save regime state: unreadable file at ${stateFile} could not be quarantined. Repair the file or quarantine permissions, then retry.`, { cause: err });
        }
        logger.warn(`⚠️ Regime state unreadable — quarantined to ${path.basename(quarantinePath)} before overwrite`, {
          stateFile, quarantinePath, error: err.message,
        });
      }
    }
  }

  const stateData = { position, regime };
  if (tpOptimizer) {
    stateData.tpOptimizer = tpOptimizer;
  }
  if (sizeOptimizer) {
    stateData.sizeOptimizer = sizeOptimizer;
  }

  const payload = JSON.stringify(stateData, null, 2);
  const saved = lastSaved.get(stateFile);
  if (!force && saved?.payload === payload && saved.signature === statSignature(stateFile)) return;

  // Forgotten until the write succeeds, so a failed one is always retried.
  lastSaved.delete(stateFile);
  atomicWriteSync(stateFile, payload);
  readOnlyRegimeCache.delete(stateFile);
  const signature = statSignature(stateFile);
  rememberGoodSignature(stateFile, signature);
  if (signature !== null) lastSaved.set(stateFile, { signature, payload });
};

// ---------------------------------------------------------------------------
// Read-only parsed regime-state cache (status path for stopped funds)
// ---------------------------------------------------------------------------

/**
 * Upper bound on how long a cached parse may be served without re-reading,
 * even when the stat signature is unchanged. The signature (nanosecond
 * mtime + ctime, size, inode) already catches an operator edit, including an
 * atomic rename-replace (new inode) and a same-size in-place rewrite (ctime
 * moves on every write and is not settable from userspace, unlike mtime). The
 * max-age is the backstop for filesystems with coarse timestamp granularity.
 */
const READ_ONLY_REGIME_MAX_AGE_MS = 10_000;
/** An entry untouched this long belongs to a fund nobody polls (e.g. removed); swept on the next insert. */
const READ_ONLY_REGIME_ABANDONED_MS = 6 * READ_ONLY_REGIME_MAX_AGE_MS;

/**
 * One entry per fund file (keyed by absolute path), so the map is bounded by
 * fund count.
 * @type {Map<string, {signature: string, loadedAt: number, state: Object}>}
 */
const readOnlyRegimeCache = new Map();

/** @param {string} file @returns {string|null} stat signature, or null when the file is missing/unreadable */
const statSignature = (file) => {
  try {
    const st = fs.statSync(file, { bigint: true });
    return `${st.mtimeNs}:${st.ctimeNs}:${st.size}:${st.ino}`;
  } catch {
    return null;
  }
};

/** @param {string} file @returns {Promise<string|null>} async stat signature, or null when the file is missing/unreadable */
const statSignatureAsync = async (file) => {
  try {
    const st = await fs.promises.stat(file, { bigint: true });
    return `${st.mtimeNs}:${st.ctimeNs}:${st.size}:${st.ino}`;
  } catch {
    return null;
  }
};

/**
 * Read-only counterpart of loadRegimeState for status builders. Returns a
 * deeply frozen cached reference without cloning; callers MUST NOT mutate the
 * returned object. Missing and corrupt files are never cached.
 * @param {string} exchange
 * @param {string|undefined} pair
 * @param {{createInitialRegimePositionState: Function, createInitialRegimeState: Function, migrateLegacyPositionFields: Function, migrateRegimePosition: Function}} domain
 * @param {{now?: number}} [options]
 * @returns {Object}
 */
const loadRegimeStateReadOnly = (exchange, pair, domain, { now = Date.now() } = {}) => {
  const stateFile = getRegimeStateFile(exchange, pair);

  // Stat BEFORE reading: a write landing between the two leaves the cached
  // signature older than the content, so the next call re-reads (never the
  // reverse, which would pin stale content under a fresh signature).
  const signature = statSignature(stateFile);
  if (signature === null) {
    readOnlyRegimeCache.delete(stateFile);
    return deepFreeze(loadRegimeState(exchange, pair, domain, false));
  }

  const cached = readOnlyRegimeCache.get(stateFile);
  if (cached && cached.signature === signature && now - cached.loadedAt < READ_ONLY_REGIME_MAX_AGE_MS) {
    return cached.state;
  }

  readOnlyRegimeCache.delete(stateFile);
  const state = deepFreeze(loadRegimeState(exchange, pair, domain, true));
  // A removed/unpolled fund never looks itself up again, so nothing could drop
  // its entry lazily (and a fund removed through config keeps its state dir).
  // Every live stopped fund re-reads at least once per max age, so anything
  // untouched for several max-ages is abandoned: sweep it on each insert.
  for (const [file, entry] of readOnlyRegimeCache) {
    if (now - entry.loadedAt >= READ_ONLY_REGIME_ABANDONED_MS) readOnlyRegimeCache.delete(file);
  }
  readOnlyRegimeCache.set(stateFile, { signature, loadedAt: now, state });
  return state;
};

/**
 * Async, read-only counterpart of `loadRegimeStateReadOnly` for gateway GET routes.
 * Shares `readOnlyRegimeCache`, checks stat metadata before reading content,
 * and never caches missing or corrupt files.
 * @param {string} exchange
 * @param {string|undefined} pair
 * @param {{createInitialRegimePositionState: Function, createInitialRegimeState: Function, migrateLegacyPositionFields: Function, migrateRegimePosition: Function}} domain
 * @param {{now?: number}} [options]
 * @returns {Promise<Object>}
 */
const loadRegimeStateReadOnlyAsync = async (exchange, pair, domain, { now = Date.now() } = {}) => {
  const stateFile = getRegimeStateFile(exchange, pair);

  const signature = await statSignatureAsync(stateFile);
  if (signature === null) {
    readOnlyRegimeCache.delete(stateFile);
    return deepFreeze({
      position: domain.createInitialRegimePositionState(),
      regime: domain.createInitialRegimeState(),
      tpOptimizer: null,
      sizeOptimizer: null,
    });
  }

  const cached = readOnlyRegimeCache.get(stateFile);
  if (cached && cached.signature === signature && now - cached.loadedAt < READ_ONLY_REGIME_MAX_AGE_MS) {
    return cached.state;
  }

  readOnlyRegimeCache.delete(stateFile);
  let data;
  try {
    data = await readStateObjectAsync(stateFile, 'regime-state');
  } catch (err) {
    if (/** @type {any} */ (err?.cause)?.code === 'ENOENT') {
      return deepFreeze({
        position: domain.createInitialRegimePositionState(),
        regime: domain.createInitialRegimeState(),
        tpOptimizer: null,
        sizeOptimizer: null,
      });
    }
    throw err;
  }
  rememberGoodSignature(stateFile, signature);
  const state = deepFreeze(buildRegimeStateFromData(exchange, pair, stateFile, data, domain));
  for (const [file, entry] of readOnlyRegimeCache) {
    if (now - entry.loadedAt >= READ_ONLY_REGIME_ABANDONED_MS) readOnlyRegimeCache.delete(file);
  }
  readOnlyRegimeCache.set(stateFile, { signature, loadedAt: now, state });
  return state;
};

/**
 * Drop the read-only cache entry for a fund (it started running, or was
 * removed). Safe to call for a fund that has no entry.
 * @param {string} exchange
 * @param {string|undefined} pair
 * @returns {boolean} whether an entry was dropped
 */
const evictReadOnlyRegimeState = (exchange, pair) =>
  readOnlyRegimeCache.delete(getRegimeStateFile(exchange, pair));

/** @returns {number} number of cached fund files (for tests/diagnostics) */
const readOnlyRegimeCacheSize = () => readOnlyRegimeCache.size;

module.exports = {
  getStateFile, loadState, loadStateAsync, saveState, getRegimeStateFile, loadRegimeState, saveFundRegimeState,
  loadRegimeStateReadOnly, loadRegimeStateReadOnlyAsync, evictReadOnlyRegimeState, readOnlyRegimeCacheSize, statSignature, statSignatureAsync,
};
