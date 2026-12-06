// @ts-check
// Filesystem persistence only. Domain defaults/migrations are supplied by
// regime-state-store and dca-state; this module never requires either (including during startup).
const fs = require('fs');
const path = require('path');
const { resolveFundDataDir } = require('../config/fund-paths');
const { createContextLogger } = require('../logger');
const { atomicWriteSync } = require('./durable-write');
const { quarantineFile } = require('./state-file-quarantine');

/** @typedef {import('../types').BotState} BotState */
/** @typedef {import('../types').RegimePositionState} RegimePositionState */
/** @typedef {import('../types').RegimeState} RegimeState */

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
};

/**
 * Last-known `_saveVersion` per resolved `regime-state.json` path, paired with
 * the file's stat signature (mtimeNs + ctimeNs + size + ino). Avoids reading
 * and parsing the entire state file on every save when nothing external
 * modified it, while still re-reading and enforcing monotonic versions if
 * another process or operator wrote to the file.
 * @type {Map<string, {signature: string, version: number}>}
 */
const knownSaveVersion = new Map();
const MAX_KNOWN_SAVE_VERSIONS = 256;

/**
 * Record the known on-disk `_saveVersion` for `file` under `signature`.
 * @param {string} file
 * @param {string|null} signature
 * @param {number} version
 */
const rememberSaveVersion = (file, signature, version) => {
  if (signature === null) {
    knownSaveVersion.delete(file);
    return;
  }
  knownSaveVersion.delete(file);
  if (knownSaveVersion.size >= MAX_KNOWN_SAVE_VERSIONS) {
    const oldest = knownSaveVersion.keys().next().value;
    if (oldest !== undefined) knownSaveVersion.delete(oldest);
  }
  knownSaveVersion.set(file, { signature, version });
};

/**
 * Load a regime bundle using the supplied defaults and migrations.
 * @param {string} exchange
 * @param {string|undefined} pair
 * @param {{createInitialRegimePositionState: Function, createInitialRegimeState: Function, migrateLegacyPositionFields: Function, migrateRegimePosition: Function}} domain
 * @param {boolean} [fileExists] - Existence already checked by the cached reader.
 * @returns {Object}
 */
const loadRegimeState = (exchange, pair, {
  createInitialRegimePositionState, createInitialRegimeState,
  migrateLegacyPositionFields, migrateRegimePosition,
}, fileExists) => {
  const stateFile = getRegimeStateFile(exchange, pair);
  const logger = createContextLogger({ exchange, pair });

  if (!(fileExists ?? fs.existsSync(stateFile))) {
    knownSaveVersion.delete(stateFile);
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
  rememberSaveVersion(stateFile, signature, data.position?._saveVersion || 0);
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
 * Save regime state to file
 * @param {RegimePositionState} position - Position state
 * @param {RegimeState} regime - Regime state
 * @param {string} exchange - Exchange name
 * @param {Object} [tpOptimizer] - Optional TP optimizer state
 * @param {Object} [sizeOptimizer] - Optional Size optimizer state
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @deprecated Use saveFundRegimeState(exchange, pair, state) for fund-scoped writes.
 */
const saveRegimeState = (position, regime, exchange = 'coinbase', tpOptimizer = null, sizeOptimizer = null, pair) => {
  const stateFile = getRegimeStateFile(exchange, pair);
  const dir = path.dirname(stateFile);
  const logger = createContextLogger({ exchange, pair });

  fs.mkdirSync(dir, { recursive: true });

  let diskVersion = 0;
  if (!fs.existsSync(stateFile)) {
    knownSaveVersion.delete(stateFile);
  } else {
    const signature = statSignature(stateFile);
    const cached = knownSaveVersion.get(stateFile);
    if (signature !== null && cached && cached.signature === signature) {
      diskVersion = cached.version;
    } else {
      try {
        diskVersion = readStateObject(stateFile, 'regime-state').position?._saveVersion || 0;
      } catch (err) {
        knownSaveVersion.delete(stateFile);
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

  const nextVersion = Math.max(position._saveVersion || 0, diskVersion) + 1;
  const stateData = { position: { ...position, _saveVersion: nextVersion }, regime };
  if (tpOptimizer) {
    stateData.tpOptimizer = tpOptimizer;
  }
  if (sizeOptimizer) {
    stateData.sizeOptimizer = sizeOptimizer;
  }

  atomicWriteSync(stateFile, JSON.stringify(stateData, null, 2));
  readOnlyRegimeCache.delete(stateFile);
  position._saveVersion = nextVersion;
  rememberSaveVersion(stateFile, statSignature(stateFile), nextVersion);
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

/**
 * Read-only counterpart of loadRegimeState for status builders. Returns a deep
 * clone of the cached parse. Missing and corrupt files are never cached.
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
    return loadRegimeState(exchange, pair, domain, false);
  }

  const cached = readOnlyRegimeCache.get(stateFile);
  if (cached && cached.signature === signature && now - cached.loadedAt < READ_ONLY_REGIME_MAX_AGE_MS) {
    return structuredClone(cached.state);
  }

  readOnlyRegimeCache.delete(stateFile);
  const state = loadRegimeState(exchange, pair, domain, true);
  // A removed/unpolled fund never looks itself up again, so nothing could drop
  // its entry lazily (and a fund removed through config keeps its state dir).
  // Every live stopped fund re-reads at least once per max age, so anything
  // untouched for several max-ages is abandoned: sweep it on each insert.
  for (const [file, entry] of readOnlyRegimeCache) {
    if (now - entry.loadedAt >= READ_ONLY_REGIME_ABANDONED_MS) readOnlyRegimeCache.delete(file);
  }
  readOnlyRegimeCache.set(stateFile, { signature, loadedAt: now, state });
  return structuredClone(state);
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
  getStateFile, loadState, saveState, getRegimeStateFile, loadRegimeState, saveRegimeState,
  loadRegimeStateReadOnly, evictReadOnlyRegimeState, readOnlyRegimeCacheSize,
};
