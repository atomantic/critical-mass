// @ts-check
/**
 * Dry-Run State Persistence
 *
 * Saves and loads dry-run simulation state to survive server restarts.
 *
 * State lives with every other per-fund artifact, at
 * `data/<exchange>/<pair>/dry-run-state.json` — inside the mounted data
 * directory, so it survives a container recreate, lands in backups and comes
 * back from a restore. It used to live at `<app root>/dry-run-state.json`:
 * outside the volume, outside backups, and shared by every engine process,
 * which made concurrent read-modify-write saves lose each other's updates
 * (issue #531). One file per fund means each process only ever writes the
 * funds it owns, so no cross-process merge and no lock is needed.
 */

const fs = require('node:fs');
const path = require('node:path');
const { resolveFundDataDir, getFundDataDir } = require('../config/fund-paths');
const { atomicWriteSync } = require('../storage/durable-write');
const { statSignature, statSignatureAsync } = require('../storage/fund-state-storage');
const { quarantineFile } = require('../storage/state-file-quarantine');
const { fundKey: composeFundKey } = require('../shared-utils');
const { createContextLogger } = require('../logger');

const dryRunStateLogger = createContextLogger();

const STATE_FILENAME = 'dry-run-state.json';
const SAVE_DEBOUNCE_MS = 5000; // Debounce saves to avoid excessive disk writes

/** @type {NodeJS.Timeout|null} */
let pendingSave = null;
let lastSaveTime = 0;
/** @type {Map<string, {exchange: string, pair: string|undefined, state: DryRunStateSnapshot}>} */
const pendingStates = new Map();
/**
 * What this process last saved to each state file (`body` leaves out
 * `savedAt`), so an unchanged periodic save skips the synchronous fsynced
 * write (#3632).
 * @type {Map<string, {signature: string, body: string}>}
 */
const lastSaved = new Map();

/**
 * @typedef {Object} DryRunExecutorState
 * @property {Array} pendingOrders - Pending orders array
 * @property {Array} filledOrders - Filled orders array
 * @property {number} [simulatedRealizedPnL] - Legacy pre-body USD realized, folded into simulatedBodyRealizedPnL on import; never written
 * @property {number} [simulatedRealizedAssetPnL] - Legacy pre-body BTC realized (holdback), folded into simulatedBodyRealizedBtcPnL on import; never written
 * @property {number} simulatedTotalBought - Total BTC bought
 * @property {number} simulatedTotalSold - Total BTC sold
 * @property {number} orderIdCounter - Order ID counter
 * @property {number} [simulatedBodyRealizedPnL] - USD realized on closed bodies
 * @property {number} [simulatedBodyRealizedBtcPnL] - Base currency realized on closed bodies
 * @property {Array<{bodyId: string, tpOrderId: string, assetQty: number, tpPrice: number, costBasis?: number, bodyAssetQty?: number}>} [bodyTpOrders] - Persisted body take-profit tracking
 */

/**
 * @typedef {Object} DryRunStateSnapshot
 * @property {boolean} isDryRun - Whether dry-run mode is enabled
 * @property {DryRunExecutorState} executor - Executor state
 * @property {import('../types').RegimePositionState} position - Position state
 * @property {Object<string, number>} [configOverrides] - Paper-tuned config values (never written to config.json)
 * @property {ReturnType<ReturnType<typeof import('../regime/tp-optimizer').createTpOptimizer>['exportState']>} [tpOptimizer]
 * @property {ReturnType<ReturnType<typeof import('../regime/size-optimizer').createSizeOptimizer>['exportState']>} [sizeOptimizer]
 */

/** @typedef {DryRunStateSnapshot & {savedAt: number}} ExchangeDryRunState */

/**
 * On-disk envelope for one fund. `state: null` is written by clearState; readers
 * treat it the same as a missing file.
 * @typedef {Object} FundStateFile
 * @property {number} version - State version for migration
 * @property {ExchangeDryRunState|null} state - The fund's state, or null when cleared
 */

const STATE_VERSION = 1;

/** Shared envelope for normal writes and cleared state.
 * @param {ExchangeDryRunState|null} [state]
 */
const serializeFundState = (state = null) => JSON.stringify({ version: STATE_VERSION, state }, null, 2);

// Compose the key identifying a fund in logs.
// Legacy single-fund installations stored state under bare exchange names;
// callers that pass no pair still get that form so their log context is stable.
const fundKey = (exchange, pair) => (pair ? composeFundKey(exchange, pair) : exchange);

/**
 * Resolve the per-fund state file PATH without creating anything. Read side.
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {string}
 */
const getStateFile = (exchange, pair) => path.join(resolveFundDataDir(exchange, pair), STATE_FILENAME);

/**
 * Read + validate one fund's on-disk envelope.
 * @param {string} stateFile - Path to the fund's state file
 * @param {string} key - Fund key, for log context
 * @param {{info: Function, warn: Function, error: Function}} logger - Context logger
 * @returns {ExchangeDryRunState|null} The fund's state, or null when absent/cleared/unusable
 */
const readFundStateFile = (stateFile, key, logger) => {
  /** @type {FundStateFile} */
  let payload;
  // A corrupt state file must not crash the process — this also runs from a
  // debounced setTimeout flush. Quarantine it rather than leaving it in place
  // for the next save to overwrite, so the operator can still recover it.
  let text;
  try {
    text = fs.readFileSync(stateFile, 'utf8');
  } catch (err) {
    // Transient read failure: the file may be perfectly valid, so leave it alone.
    if (err.code !== 'ENOENT') {
      logger.error(`❌ [${key}] Dry-run state read failed (${err.message}) — file left in place`, {
        fundKey: key,
        stateFile,
        error: err.message,
      });
    }
    return null;
  }
  try {
    payload = JSON.parse(text);
  } catch (err) {
    const quarantinePath = quarantineFile(stateFile, logger);
    logger.warn(`⚠️ [${key}] Dry-run state unreadable (${err.message}) — quarantined to ${quarantinePath ? path.basename(quarantinePath) : '(rename failed)'}, starting fresh`, {
      fundKey: key,
      stateFile,
      quarantinePath,
      error: err.message,
    });
    return null;
  }

  // Version check for future migrations
  if (payload?.version !== STATE_VERSION) {
    // Parseable but unrecognized (newer build, hand edit): keep it, since the
    // next flush rewrites the file as the current version.
    const quarantinePath = quarantineFile(stateFile, logger);
    logger.warn(`⚠️ [${key}] Dry-run state version mismatch (${payload?.version} vs ${STATE_VERSION}), starting fresh`, {
      fundKey: key,
      stateFile,
      quarantinePath,
      actualVersion: payload?.version ?? null,
      expectedVersion: STATE_VERSION,
    });
    return null;
  }

  return payload.state ?? null;
};

/**
 * Write one fund's envelope atomically (temp file + rename), creating the fund
 * directory if needed. A torn write can no longer strand unparseable JSON, and
 * it can never take another fund down with it.
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Pair name
 * @param {ExchangeDryRunState|null} [state] - State to persist, or null to clear it
 * @returns {string} The file written
 */
const writeFundStateFile = (exchange, pair, state = null) => {
  const stateFile = path.join(getFundDataDir(exchange, pair), STATE_FILENAME);
  // Forgotten first: after a clear or a failed write the next save must write.
  lastSaved.delete(stateFile);
  atomicWriteSync(stateFile, serializeFundState(state));
  peekCache.delete(stateFile);
  return stateFile;
};

/**
 * Flush every queued fund in `pendingStates` to its own file, stamping each
 * with `now`, then empty the queue. Shared by the debounce timer, the immediate
 * save branch, and forceSave so none of them can strand a fund that was queued
 * by an earlier debounced call (#159). A fund whose file already holds the same
 * state is skipped and keeps its older `savedAt`.
 * @param {{force?: boolean}} [options] - `force` writes unchanged funds too
 * @returns {string[]} keys of the funds written
 */
const flushPendingStates = ({ force = false } = {}) => {
  const now = Date.now();
  const written = [];
  for (const [key, { exchange, pair, state }] of pendingStates) {
    const stateFile = getStateFile(exchange, pair);
    const body = JSON.stringify({ ...state, savedAt: undefined });
    const saved = lastSaved.get(stateFile);
    if (!force && saved?.body === body && saved.signature === statSignature(stateFile)) continue;

    writeFundStateFile(exchange, pair, { ...state, savedAt: now });
    const signature = statSignature(stateFile);
    if (signature !== null) lastSaved.set(stateFile, { signature, body });
    written.push(key);
  }
  pendingStates.clear();
  return written;
};

/**
 * Load dry-run state for a fund (exchange + pair).
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Pair name
 * @returns {ExchangeDryRunState|null}
 */
const loadState = (exchange, pair) => {
  const key = fundKey(exchange, pair);
  const logger = createContextLogger({ exchange, pair });
  const stateFile = getStateFile(exchange, pair);

  const fundState = fs.existsSync(stateFile) ? readFundStateFile(stateFile, key, logger) : null;

  if (!fundState) {
    logger.info(`ℹ️ [${key}] No saved dry-run state found`, { fundKey: key, stateFile });
    return null;
  }

  // Every save stamps `savedAt`, so a snapshot without one is damaged. Keep
  // the bytes aside (the next save would overwrite them) and start fresh. Age
  // is not checked: a paper position has no exchange orders that go stale.
  const { savedAt } = fundState;
  // `new Date` turns an out-of-range number into an invalid date, which
  // toISOString() below would throw on.
  if (typeof savedAt !== 'number' || Number.isNaN(new Date(savedAt).getTime())) {
    const quarantinePath = quarantineFile(stateFile, logger);
    logger.warn(`⚠️ [${key}] Dry-run state has no usable savedAt timestamp, starting fresh`, {
      fundKey: key,
      stateFile,
      quarantinePath,
      savedAt: fundState.savedAt ?? null,
    });
    return null;
  }

  logger.info(`📂 [${key}] Loaded dry-run state from ${new Date(savedAt).toISOString()}`, {
    fundKey: key,
    stateFile,
    savedAt,
  });
  return fundState;
};

const MAX_PEEK_CACHE_ENTRIES = 256;

/** @type {Map<string, {signature: string, state: ExchangeDryRunState|null}>} */
const peekCache = new Map();

/**
 * Bounded LRU-style insert into `peekCache` to prevent unbounded growth if funds
 * are removed from config.
 * @param {string} stateFile
 * @param {{signature: string, state: ExchangeDryRunState|null}} entry
 */
const setBoundedPeekCache = (stateFile, entry) => {
  if (peekCache.has(stateFile)) {
    peekCache.delete(stateFile);
  } else if (peekCache.size >= MAX_PEEK_CACHE_ENTRIES) {
    const oldest = peekCache.keys().next().value;
    if (oldest !== undefined) peekCache.delete(oldest);
  }
  peekCache.set(stateFile, entry);
};

/**
 * Check `peekCache` for a matching stat signature. Refreshes LRU order on a
 * hit (including cleared `state: null` entries) and evicts missing or stale
 * entries.
 * @param {string} stateFile
 * @param {string|null} signature
 * @returns {{hit: true, state: ExchangeDryRunState|null} | {hit: false, state: null}}
 */
const lookupPeekCache = (stateFile, signature) => {
  if (signature === null) {
    peekCache.delete(stateFile);
    return { hit: true, state: null };
  }
  const cached = peekCache.get(stateFile);
  if (cached && cached.signature === signature) {
    setBoundedPeekCache(stateFile, cached);
    return { hit: true, state: cached.state };
  }
  peekCache.delete(stateFile);
  return { hit: false, state: null };
};

/**
 * Parse raw dry-run state JSON for `peekState` / `peekStateAsync`, validate
 * `STATE_VERSION`, and cache valid envelopes (including cleared `state: null`).
 * Corrupt JSON or version mismatches return `null` without caching, logging,
 * or quarantining.
 * @param {string} stateFile
 * @param {string} signature
 * @param {string} text
 * @returns {ExchangeDryRunState|null}
 */
const parseAndCachePeekState = (stateFile, signature, text) => {
  /** @type {FundStateFile} */
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return null;
  }
  if (payload?.version !== STATE_VERSION) return null;
  const state = payload.state ?? null;
  setBoundedPeekCache(stateFile, { signature, state });
  return state;
};

/**
 * Read-only view of a fund's saved state for status display (#2648). Unlike
 * `loadState` it never quarantines or logs, and re-parses only when the file
 * changed, so the once-a-second stopped status stream stays cheap. The returned
 * object is shared: callers copy what they change.
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Pair name
 * @returns {ExchangeDryRunState|null}
 */
const peekState = (exchange, pair) => {
  const stateFile = getStateFile(exchange, pair);
  const signature = statSignature(stateFile);
  const cached = lookupPeekCache(stateFile, signature);
  if (cached.hit || signature === null) return cached.state;
  let text;
  try {
    text = fs.readFileSync(stateFile, 'utf8');
  } catch {
    return null;
  }
  return parseAndCachePeekState(stateFile, signature, text);
};

/**
 * Async counterpart of `peekState` for gateway GET routes. Checks stat metadata
 * before reading content, never caches missing or corrupt files, and shares
 * `peekCache` with `peekState`.
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Pair name
 * @returns {Promise<ExchangeDryRunState|null>}
 */
const peekStateAsync = async (exchange, pair) => {
  const stateFile = getStateFile(exchange, pair);
  const signature = await statSignatureAsync(stateFile);
  const cached = lookupPeekCache(stateFile, signature);
  if (cached.hit || signature === null) return cached.state;
  let text;
  try {
    text = await fs.promises.readFile(stateFile, 'utf8');
  } catch {
    return null;
  }
  return parseAndCachePeekState(stateFile, signature, text);
};

/**
 * Save dry-run state for a fund (exchange + pair).
 * @param {string} exchange - Exchange name
 * @param {DryRunStateSnapshot} exchangeState - State to save
 * @param {string} [pair] - Pair name
 */
const saveState = (exchange, exchangeState, pair) => {
  const key = fundKey(exchange, pair);
  const logger = createContextLogger({ exchange, pair });
  // Always store the latest state for this fund
  pendingStates.set(key, { exchange, pair, state: exchangeState });

  // Debounce saves
  const now = Date.now();
  if (now - lastSaveTime < SAVE_DEBOUNCE_MS) {
    // Schedule a save if not already pending
    if (!pendingSave) {
      pendingSave = setTimeout(() => {
        pendingSave = null;
        // A timer callback: a write error (ENOSPC/EACCES/EROFS) thrown here is
        // an uncaughtException that exits the engine process and every live
        // fund in it (#532). Unwritten funds stay queued for the next save.
        let fundCount;
        try {
          fundCount = flushPendingStates().length;
        } catch (err) {
          dryRunStateLogger.error(`❌ Debounced dry-run state save failed: ${err.message}`, {
            saveMode: 'debounced',
            error: err.message,
          });
          return;
        }
        lastSaveTime = Date.now();
        if (fundCount === 0) return;
        dryRunStateLogger.info(`💾 Dry-run state saved for ${fundCount} fund(s)`, {
          fundCount,
          saveMode: 'debounced',
        });
      }, SAVE_DEBOUNCE_MS);
    }
    return;
  }

  lastSaveTime = now;

  // Cancel any scheduled debounce flush: we're about to write synchronously, so
  // a stale timer would later flush an emptied pendingStates map (a no-op) while
  // believing it still had work to do.
  if (pendingSave) {
    clearTimeout(pendingSave);
    pendingSave = null;
  }

  // Flush EVERY queued fund (this one is already queued above), not just the
  // current key. Clearing pendingStates without writing them — the old behavior —
  // dropped any fund queued by an earlier debounced call (issue #159).
  const written = flushPendingStates();
  const fundCount = written.length;
  if (fundCount === 0) return;
  const subject = written.includes(key) ? `[${key}] Dry-run state saved` : 'Dry-run state saved for';
  logger.info(`💾 ${subject} (${fundCount} fund(s))`, {
    fundKey: key,
    stateFile: getStateFile(exchange, pair),
    fundCount,
    saveMode: 'immediate',
  });
};

/**
 * Clear dry-run state for a fund (exchange + pair).
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Pair name
 */
const clearState = (exchange, pair) => {
  const key = fundKey(exchange, pair);
  const logger = createContextLogger({ exchange, pair });

  // A debounced snapshot for this fund must not survive an explicit reset.
  // Otherwise the pending timer can flush the pre-reset state back to disk
  // after this deletion and resurrect simulated orders/P&L on restart.
  pendingStates.delete(key);
  if (pendingStates.size === 0 && pendingSave) {
    clearTimeout(pendingSave);
    pendingSave = null;
  }

  const stateFile = writeFundStateFile(exchange, pair, null);
  logger.info(`🗑️ [${key}] Dry-run state cleared`, { fundKey: key, stateFile });
};

/**
 * Force immediate save (bypass debounce)
 * @param {string} exchange - Exchange name
 * @param {DryRunStateSnapshot} exchangeState - State to save
 * @param {string} [pair] - Pair name
 */
const forceSave = (exchange, exchangeState, pair) => {
  const key = fundKey(exchange, pair);
  const logger = createContextLogger({ exchange, pair });
  if (pendingSave) {
    clearTimeout(pendingSave);
    pendingSave = null;
  }

  // Queue this fund's fresh snapshot, then flush the whole queue — cancelling the
  // timer above would otherwise strand any fund queued by an earlier debounced
  // call (issue #159). Setting it last lets it win over any stale queued entry.
  pendingStates.set(key, { exchange, pair, state: exchangeState });
  flushPendingStates({ force: true });
  logger.info(`💾 [${key}] Dry-run state force saved`, {
    fundKey: key,
    stateFile: getStateFile(exchange, pair),
    saveMode: 'forced',
  });
};

module.exports = {
  loadState,
  peekState,
  peekStateAsync,
  saveState,
  clearState,
  forceSave,
  getStateFile,
  STATE_FILENAME,
  serializeFundState,
};
