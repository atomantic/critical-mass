// @ts-check
// One process-local owner for intent identity, retention and deferred removals.
// Callers require this module directly; no facade re-exports it.
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { resolveFundDataDir } = require('../config/fund-paths');
const { atomicWrite, atomicWriteSync } = require('./durable-write');
const { acquireLock, acquireLockAsync } = require('./file-lock');
const { PLACEMENT_INTENTS_FILENAME, parsePlacementIntentsDocument } = require('./placement-intent-document');

// ============================================================================
// Durable placement intents (issue #472)
// ============================================================================

/**
 * A placement intent is a durable record that we are ABOUT TO dispatch an order
 * POST. It is written before the request leaves the process and removed only
 * once the outcome is definitively known (accepted and tracked, or positively
 * rejected/never-received). Anything else — a crash inside the dispatch window,
 * an ambiguous outcome we could not reconcile — leaves the row on disk, and a
 * surviving row blocks every new placement for that fund until an operator
 * resolves it. That is what stops the next tick from committing the same
 * capital twice against an order that may already be live but untracked.
 *
 * Intents are stored per fund (exchange + pair), so an unresolved intent on one
 * fund never blocks another fund, and never stops monitoring, fill processing,
 * cancels or lifecycle operations on its own fund.
 */
const PLACEMENT_INTENT_STATUS = Object.freeze({
  /** Persisted pre-dispatch; the request may or may not have reached the exchange. */
  DISPATCHING: 'dispatching',
  /** Dispatched, outcome ambiguous, and reconciliation was impossible or inconclusive. */
  UNRESOLVED: 'unresolved',
});

/**
 * Identifies this process instance (regenerated on every module load, so a
 * restart — even one that reuses the pid — always gets a fresh value).
 *
 * A `dispatching` row stamped with OUR instance id is an in-flight placement
 * this process is still awaiting; it must not block a concurrent unrelated
 * placement in the same process (e.g. a TP sell while an entry bid is in the
 * air). A `dispatching` row stamped with any other instance id was written by a
 * process that died in the dispatch window — nothing will ever resolve it, so
 * it blocks immediately. Using instance identity rather than a wall-clock grace
 * period is deliberate: a crash-and-restart can complete in under a second, and
 * any age-based rule would wave that exact case through.
 */
const PROCESS_INSTANCE_ID = randomUUID();

/**
 * Get the placement-intent file path for a fund.
 * @param {string} [exchange] - Exchange name (default: coinbase)
 * @param {string} [pair] - Pair name; defaults to the exchange's default pair
 * @returns {string} Path to the placement intents file
 */
const getPlacementIntentsFile = (exchange = 'coinbase', pair) =>
  path.join(resolveFundDataDir(exchange, pair), PLACEMENT_INTENTS_FILENAME);

/**
 * Per-file stat-keyed cache for `placement-intents.json` so periodic stopped-fund
 * status ticks (`describePlacementIntents`) do not re-read and re-parse disk
 * every second when the file is unchanged. Read-modify-write mutations under
 * `withPlacementIntentsLock` always read fresh from disk and invalidate this cache.
 * @type {Map<string, {signature: string, intents: Array<Object>}>}
 */
const placementIntentsCache = new Map();

/**
 * Stat signature for a placement intents file, or null when missing.
 * Combines mtimeMs, size, ctimeMs, and ino so both atomic replacements and
 * same-size in-place rewrites invalidate the cache.
 * @param {string} file
 * @returns {string | null}
 */
const statPlacementIntents = (file) => {
  let st;
  try {
    st = fs.statSync(file);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  return `${st.mtimeMs}:${st.size ?? 0}:${st.ctimeMs ?? 0}:${st.ino ?? 0}`;
};

/**
 * Uncached disk read used inside the placement-intents write lock so
 * read-modify-write never relies on a cached snapshot.
 * @param {string} file
 * @returns {Array<Object>}
 */
const loadPlacementIntentsFresh = (file) => {
  if (!fs.existsSync(file)) return [];
  return parsePlacementIntentsDocument(fs.readFileSync(file, 'utf8'), file);
};

/** @type {Set<Promise<unknown>>} */
const pendingAsyncIo = new Set();

/**
 * Track an in-flight non-timer `fs.promises` operation so virtual-clock test
 * harnesses can let real threadpool I/O finish before advancing fake timers.
 * @template T
 * @param {Promise<T>} promise
 * @returns {Promise<T>}
 */
const trackAsyncIo = (promise) => {
  pendingAsyncIo.add(promise);
  const cleanup = () => { pendingAsyncIo.delete(promise); };
  promise.then(cleanup, cleanup);
  return promise;
};

/**
 * Wait until all currently in-flight placement-intent `fs.promises` operations
 * settle. Never waits on timers or locks, so it cannot deadlock virtual clocks.
 * @returns {Promise<void>}
 */
const waitForPendingPlacementIntentIo = async () => {
  while (pendingAsyncIo.size > 0) {
    await Promise.allSettled([...pendingAsyncIo]);
  }
};

/**
 * Uncached async disk read used inside the placement-intents async write lock
 * so read-modify-write never relies on a cached snapshot or blocks the event loop.
 * @param {string} file
 * @returns {Promise<Array<Object>>}
 */
const loadPlacementIntentsFreshAsync = (file) => trackAsyncIo((async () => {
  let raw;
  try {
    raw = await fs.promises.readFile(file, 'utf8');
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') return [];
    throw err;
  }
  return parsePlacementIntentsDocument(raw, file);
})());

/**
 * Drop cached placement intents (for a single fund when `exchange` is provided,
 * or all funds when omitted).
 * @param {string} [exchange]
 * @param {string} [pair]
 * @returns {void}
 */
const invalidatePlacementIntentsCache = (exchange, pair) => {
  if (exchange === undefined) {
    placementIntentsCache.clear();
    return;
  }
  placementIntentsCache.delete(getPlacementIntentsFile(exchange, pair));
};

/**
 * Read every persisted placement intent for a fund.
 * Reuses the parsed list while the file's stat signature is unchanged; missing
 * and unreadable/corrupt files are never cached.
 * @param {string} [exchange] - Exchange name
 * @param {string} [pair] - Pair name
 * @returns {Array<Object>} Persisted intents (empty when the file does not exist)
 */
const loadPlacementIntents = (exchange = 'coinbase', pair) => {
  const file = getPlacementIntentsFile(exchange, pair);
  // Stat BEFORE reading: a write landing between stat and read leaves the
  // cached signature older than the content so the next read refreshes.
  let signature;
  try {
    signature = statPlacementIntents(file);
  } catch (err) {
    placementIntentsCache.delete(file);
    throw err;
  }
  if (signature === null) {
    placementIntentsCache.delete(file);
    return [];
  }
  const cached = placementIntentsCache.get(file);
  if (cached && cached.signature === signature) {
    return cached.intents.length === 0 ? [] : structuredClone(cached.intents);
  }
  placementIntentsCache.delete(file);
  const intents = parsePlacementIntentsDocument(fs.readFileSync(file, 'utf8'), file);
  placementIntentsCache.set(file, { signature, intents });
  return intents.length === 0 ? [] : structuredClone(intents);
};

/**
 * Write the intent list for a fund (atomic rename, like every other state file).
 * @param {Array<Object>} intents - Intents to persist
 * @param {string} [exchange] - Exchange name
 * @param {string} [pair] - Pair name
 * @returns {void}
 */
const savePlacementIntents = (intents, exchange = 'coinbase', pair) => {
  const file = getPlacementIntentsFile(exchange, pair);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  placementIntentsCache.delete(file);
  try {
    atomicWriteSync(file, JSON.stringify({ version: 1, intents }, null, 2));
  } finally {
    placementIntentsCache.delete(file);
  }
};

/**
 * Async counterpart of `savePlacementIntents` using `fs.promises.mkdir` and
 * `atomicWrite` so durability flushes do not block the event loop.
 * @param {Array<Object>} intents - Intents to persist
 * @param {string} [exchange] - Exchange name
 * @param {string} [pair] - Pair name
 * @returns {Promise<void>}
 */
const savePlacementIntentsAsync = (intents, exchange = 'coinbase', pair) => trackAsyncIo((async () => {
  const file = getPlacementIntentsFile(exchange, pair);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  placementIntentsCache.delete(file);
  try {
    await atomicWrite(file, JSON.stringify({ version: 1, intents }, null, 2));
  } finally {
    placementIntentsCache.delete(file);
  }
})());

// The intents file is shared by the gateway and engine processes, and each
// mutation is load -> change -> atomic rewrite (with an fsync). Without a lock
// two processes interleaving in that window lose one writer's change. The lock
// is an owner directory beside the file (a dead owner is reclaimed); async
// callers use `withPlacementIntentsLockAsync` so contention never freezes the
// event loop with `Atomics.wait()`.
const INTENT_LOCK_TIMEOUT_MS = 10_000;
const INTENT_LOCK_POLL_MS = 5;

/**
 * Placement-intent files whose lock is currently held asynchronously in this
 * process. Guarding synchronous lock acquisition with this set avoids a 10s
 * main-thread `Atomics.wait()` self-deadlock that would starve the libuv
 * continuation needed to release the lock.
 * @type {Set<string>}
 */
const activeAsyncLockFiles = new Set();

const releaseIntentsLockSafe = (lock, release) => {
  // The write already committed: a failed release must not report it as failed.
  try { release(); } catch (error) { console.warn(`Could not release placement intents lock ${lock}: ${error.message}`); }
};

/**
 * @template T
 * @param {string} file
 * @param {() => T} fn
 * @returns {T}
 */
const withPlacementIntentsLock = (file, fn) => {
  if (activeAsyncLockFiles.has(file)) {
    throw new Error('Cannot synchronously acquire placement-intents lock while held asynchronously in this process');
  }
  const lock = `${file}.lock`;
  const release = acquireLock(lock, { waitMs: INTENT_LOCK_TIMEOUT_MS, pollMs: INTENT_LOCK_POLL_MS });
  if (!release) throw new Error(`placement intents lock ${lock} still held after ${INTENT_LOCK_TIMEOUT_MS / 1000}s; refusing to write without it`);
  try { return fn(); } finally { releaseIntentsLockSafe(lock, release); }
};

/** @type {Map<string, Promise<void>>} */
const inProcessLockQueues = new Map();

/**
 * Async counterpart of `withPlacementIntentsLock` using non-blocking backoff.
 * Same-process callers queue in FIFO order before touching the directory lock
 * so concurrent ladder placement workers hand off immediately instead of
 * colliding on the 5ms+ exponential filesystem lock poll.
 * @template T
 * @param {string} file
 * @param {() => T | Promise<T>} fn
 * @returns {Promise<T>}
 */
const withPlacementIntentsLockAsync = async (file, fn) => {
  const prev = inProcessLockQueues.get(file) ?? Promise.resolve();
  /** @type {() => void} */
  let releaseQueue = () => {};
  const current = new Promise((resolve) => { releaseQueue = () => resolve(undefined); });
  const tail = prev.then(() => current, () => current);
  inProcessLockQueues.set(file, tail);
  await prev;
  try {
    const lock = `${file}.lock`;
    const release = await acquireLockAsync(lock, { waitMs: INTENT_LOCK_TIMEOUT_MS, pollMs: INTENT_LOCK_POLL_MS });
    if (!release) throw new Error(`placement intents lock ${lock} still held after ${INTENT_LOCK_TIMEOUT_MS / 1000}s; refusing to write without it`);
    activeAsyncLockFiles.add(file);
    try {
      return await fn();
    } finally {
      activeAsyncLockFiles.delete(file);
      releaseIntentsLockSafe(lock, release);
    }
  } finally {
    releaseQueue();
    if (inProcessLockQueues.get(file) === tail) inProcessLockQueues.delete(file);
  }
};

/**
 * @param {{exchange?: string, pair?: string, productId?: string, action?: string, side?: string, price?: number, size?: number, sizeUsdc?: number, clientOrderId?: string, bodyId?: string, ladderIndex?: number, dcaSellCoverage?: import('../types').DcaSellCoverage}} descriptor
 */
const buildPlacementIntentRecord = (descriptor) => {
  const { exchange = 'coinbase', pair, ...rest } = descriptor ?? {};
  const now = Date.now();
  return {
    exchange,
    pair,
    intent: {
      clientOrderId: null,
      reason: null,
      ...rest,
      id: randomUUID(),
      instanceId: PROCESS_INSTANCE_ID,
      status: PLACEMENT_INTENT_STATUS.DISPATCHING,
      exchange,
      pair: pair ?? null,
      createdAt: now,
      updatedAt: now,
    },
  };
};

/**
 * Persist a pending placement intent BEFORE the order POST is dispatched,
 * atomically verifying under one async lock acquisition that no blocking intent
 * exists. Prevents a concurrent caller from marking an intent unresolved between
 * the pre-check and the persist write across an `await` boundary. Callers should
 * flush deferred removals beforehand so they never re-enter the lock.
 *
 * THROWS if the write fails, and the caller must let that propagate without
 * submitting: an order dispatched with no durable record is precisely the case
 * (crash between dispatch and response) this guards against.
 * `mayPassBlocking` lets a caller proceed past blocking intents it has judged
 * harmless for this placement; it is evaluated against the fresh, locked read.
 * @param {{exchange?: string, pair?: string, productId?: string, action?: string, side?: string, price?: number, size?: number, sizeUsdc?: number, clientOrderId?: string, bodyId?: string, ladderIndex?: number, dcaSellCoverage?: import('../types').DcaSellCoverage}} descriptor
 * @param {{mayPassBlocking?: ((blocking: Array<Object>) => boolean)|null}} [options]
 * @returns {Promise<{blocked: true, blocking: Array<Object>} | {blocked: false, intent: Object, passed: Array<Object>}>}
 */
const recordPlacementIntentIfUnblockedAsync = async (descriptor, { mayPassBlocking = null } = {}) => {
  const { exchange, pair, intent } = buildPlacementIntentRecord(descriptor);
  const file = getPlacementIntentsFile(exchange, pair);
  return withPlacementIntentsLockAsync(file, async () => {
    const existing = await loadPlacementIntentsFreshAsync(file);
    const blocking = existing.filter(isBlockingPlacementIntent);
    if (blocking.length > 0 && !mayPassBlocking?.(blocking)) return { blocked: /** @type {const} */ (true), blocking };
    await savePlacementIntentsAsync([...existing, intent], exchange, pair);
    return { blocked: /** @type {const} */ (false), intent, passed: blocking };
  });
};

const applyIntentPatchLockedAsync = async (file, exchange, pair, intentId, patch) => {
  const intents = await loadPlacementIntentsFreshAsync(file);
  const index = intents.findIndex(i => i?.id === intentId);
  if (index === -1) return null;

  const updated = intents.map((intent, i) => (i === index ? { ...intent, ...patch, updatedAt: Date.now() } : intent));
  await savePlacementIntentsAsync(updated, exchange, pair);
  return updated[index];
};

/**
 * Apply a patch to one persisted intent.
 * @param {string} exchange - Exchange name
 * @param {string|undefined} pair - Pair name
 * @param {string} intentId - Intent id
 * @param {Object} patch - Fields to merge
 * @returns {Promise<Object|null>} Updated intent, or null when it no longer exists
 */
const updatePlacementIntentAsync = (exchange, pair, intentId, patch) => {
  const file = getPlacementIntentsFile(exchange, pair);
  return withPlacementIntentsLockAsync(file, () => applyIntentPatchLockedAsync(file, exchange, pair, intentId, patch));
};

const buildUnresolvedPatch = (details = {}) => ({
  status: PLACEMENT_INTENT_STATUS.UNRESOLVED,
  clientOrderId: details.clientOrderId ?? null,
  reason: details.reason ?? null,
  ...(details.orderId ? { orderId: details.orderId } : {}),
  ...(Number.isFinite(details.baseSize) && details.baseSize > 0 ? { baseSize: details.baseSize } : {}),
});

/**
 * Mark a dispatched intent as unresolved — the outcome was ambiguous and
 * reconciliation was impossible (no client order id, no lookup capability) or
 * inconclusive (the lookup itself failed). The row now blocks new placements
 * for this fund in EVERY process until an operator resolves it.
 * @param {string} exchange - Exchange name
 * @param {string|undefined} pair - Pair name
 * @param {string} intentId - Intent id
 * @param {{clientOrderId?: string|null, reason?: string|null, orderId?: string|null, baseSize?: number}} [details] - What we know about the dispatch
 * @returns {Promise<Object|null>} Updated intent, or null when it no longer exists
 */
const markPlacementIntentUnresolvedAsync = (exchange, pair, intentId, details = {}) =>
  updatePlacementIntentAsync(exchange, pair, intentId, buildUnresolvedPatch(details));

/**
 * Mark multiple dispatched intents as unresolved in a single locked read-modify-write.
 * @param {string} exchange - Exchange name
 * @param {string|undefined} pair - Pair name
 * @param {Array<{intentId: string, clientOrderId?: string|null, reason?: string|null, orderId?: string|null, baseSize?: number}>} entries - Intents to mark unresolved
 * @returns {Promise<Array<Object>>} Updated intents
 */
const markPlacementIntentsUnresolvedAsync = async (exchange, pair, entries) => {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const byId = new Map();
  for (const entry of entries) {
    if (entry?.intentId) byId.set(entry.intentId, entry);
  }
  if (byId.size === 0) return [];
  const file = getPlacementIntentsFile(exchange, pair);
  return withPlacementIntentsLockAsync(file, async () => {
    const intents = await loadPlacementIntentsFreshAsync(file);
    const now = Date.now();
    /** @type {Array<Object>} */
    const updatedRows = [];
    const next = intents.map((intent) => {
      const entry = intent?.id ? byId.get(intent.id) : null;
      if (!entry) return intent;
      const patched = { ...intent, ...buildUnresolvedPatch(entry), updatedAt: now };
      updatedRows.push(patched);
      return patched;
    });
    if (updatedRows.length === 0) return [];
    await savePlacementIntentsAsync(next, exchange, pair);
    return updatedRows;
  });
};

/**
 * Intent ids this process must treat as blocking even though their row may
 * still read as its own in-flight dispatch. Used when an accepted order's
 * handoff to its owner failed AND the follow-up write marking the row
 * unresolved may also have failed (e.g. the disk is refusing writes): without
 * this, the row would stay non-blocking for the rest of this process's life
 * and the fund could buy again on top of an order nobody owns (issue #963).
 * A restart needs no help — a foreign instance's dispatching row blocks.
 * @type {Set<string>}
 */
const retainedIntentIds = new Set();

/**
 * Keep an intent blocking in this process regardless of its persisted status.
 * Pure in-memory and cannot fail, so callers do it before attempting any write.
 * @param {string} intentId - Intent id to retain
 * @returns {void}
 */
const retainPlacementIntentInProcess = (intentId) => {
  if (intentId) retainedIntentIds.add(intentId);
};

const applyResolveIntentLocked = (file, exchange, pair, intentId) => {
  const intents = loadPlacementIntentsFresh(file);
  const removed = intents.find(i => i?.id === intentId);
  if (!removed) return null;

  savePlacementIntents(intents.filter(i => i?.id !== intentId), exchange, pair);
  retainedIntentIds.delete(intentId);
  return removed;
};

/**
 * Remove an intent whose outcome is now definitively known.
 *
 * Returns null when the row was already gone. That no-op-on-second-call is what
 * makes adoption exactly-once: whoever removes the row owns the recovery, and a
 * duplicate callback (or a double-clicked operator reconcile) finds nothing.
 * @param {string} exchange - Exchange name
 * @param {string|undefined} pair - Pair name
 * @param {string} intentId - Intent id
 * @returns {Object|null} The removed intent, or null if it was already resolved
 */
const resolvePlacementIntent = (exchange, pair, intentId) => {
  const file = getPlacementIntentsFile(exchange, pair);
  return withPlacementIntentsLock(file, () => applyResolveIntentLocked(file, exchange, pair, intentId));
};

const applyResolveIntentLockedAsync = async (file, exchange, pair, intentId) => {
  const intents = await loadPlacementIntentsFreshAsync(file);
  const removed = intents.find(i => i?.id === intentId);
  if (!removed) return null;

  await savePlacementIntentsAsync(intents.filter(i => i?.id !== intentId), exchange, pair);
  retainedIntentIds.delete(intentId);
  return removed;
};

/**
 * Async counterpart of `resolvePlacementIntent` using `acquireLockAsync` and
 * non-blocking file I/O.
 * @param {string} exchange
 * @param {string|undefined} pair
 * @param {string} intentId
 * @returns {Promise<Object|null>}
 */
const resolvePlacementIntentAsync = (exchange, pair, intentId) => {
  const file = getPlacementIntentsFile(exchange, pair);
  return withPlacementIntentsLockAsync(file, () => applyResolveIntentLockedAsync(file, exchange, pair, intentId));
};

/**
 * Remove multiple resolved intents in a single locked read-modify-write.
 * @param {string} exchange
 * @param {string|undefined} pair
 * @param {Array<string>} intentIds
 * @returns {Promise<Array<Object>>} Removed intents
 */
const resolvePlacementIntentsAsync = async (exchange, pair, intentIds) => {
  if (!Array.isArray(intentIds) || intentIds.length === 0) return [];
  const idSet = new Set(intentIds.filter(Boolean));
  if (idSet.size === 0) return [];
  const file = getPlacementIntentsFile(exchange, pair);
  return withPlacementIntentsLockAsync(file, async () => {
    const intents = await loadPlacementIntentsFreshAsync(file);
    /** @type {Array<Object>} */
    const removed = [];
    const remaining = [];
    for (const intent of intents) {
      if (intent?.id && idSet.has(intent.id)) removed.push(intent);
      else remaining.push(intent);
    }
    if (removed.length === 0) return [];
    await savePlacementIntentsAsync(remaining, exchange, pair);
    for (const intent of removed) retainedIntentIds.delete(intent.id);
    return removed;
  });
};

/**
 * Intents whose outcome this process knows is definitive (accepted and handed
 * off, or rejected) but whose removal write failed — typically a full disk.
 * Left alone, the row reads as our own in-flight dispatch until the process
 * restarts, then as a foreign dispatch that blocks the fund until exchange
 * reconciliation searches for it, though this process already knew the outcome.
 * Removal is retried on every blocking check until a write succeeds.
 * @type {Map<string, {exchange: string, pair: string|null}>}
 */
const deferredIntentRemovals = new Map();

/**
 * Queue a definitively-resolved intent for removal once the disk accepts writes.
 * Pure in-memory and cannot fail, so callers do it after a failed removal.
 * @param {string} exchange - Exchange name
 * @param {string|undefined} pair - Pair name
 * @param {string} intentId - Intent id to remove later
 * @returns {void}
 */
const deferPlacementIntentRemoval = (exchange, pair, intentId) => {
  if (intentId) deferredIntentRemovals.set(intentId, { exchange, pair: pair ?? null });
};

/**
 * Retry queued removals for one fund. A write that still fails stays queued.
 * @param {string} exchange - Exchange name
 * @param {string|undefined} pair - Pair name
 * @returns {void}
 */
const flushDeferredIntentRemovals = (exchange, pair) => {
  if (activeAsyncLockFiles.has(getPlacementIntentsFile(exchange, pair))) return;
  for (const [intentId, fund] of deferredIntentRemovals) {
    if (fund.exchange !== exchange || fund.pair !== (pair ?? null)) continue;
    try {
      resolvePlacementIntent(exchange, pair, intentId);
      deferredIntentRemovals.delete(intentId);
    } catch {
      // Disk still refusing writes (or the file is unreadable); retry next check.
    }
  }
};

/**
 * Whether a persisted intent blocks new placements from THIS process.
 * @param {Object|null} intent - Persisted intent
 * @returns {boolean} True when the intent must block
 */
const isBlockingPlacementIntent = (intent) => {
  if (!intent) return false;
  if (retainedIntentIds.has(intent.id)) return true;
  // Our own in-flight dispatch is the only non-blocking shape. Anything else —
  // unresolved, a foreign instance's dispatch, an unrecognised status — blocks.
  return !(intent.status === PLACEMENT_INTENT_STATUS.DISPATCHING && intent.instanceId === PROCESS_INSTANCE_ID);
};

/**
 * Load placement intents for a fund, returning a synthetic unreadable-intent
 * fallback row instead of throwing when the file is corrupt or unreadable.
 * @param {string} exchange - Exchange name
 * @param {string|undefined} pair - Pair name
 * @param {number} timestamp - Timestamp for the synthetic row
 * @returns {{ intents: Array<Object> } | { unreadableRow: Object }}
 */
const loadPlacementIntentsOrUnreadableRow = (exchange, pair, timestamp) => {
  try {
    return { intents: loadPlacementIntents(exchange, pair) };
  } catch (err) {
    return {
      unreadableRow: {
        id: 'unreadable-intent-file',
        status: PLACEMENT_INTENT_STATUS.UNRESOLVED,
        exchange,
        pair: pair ?? null,
        action: 'unknown',
        reason: err.message,
        createdAt: timestamp,
        updatedAt: timestamp,
        clientOrderId: null,
      },
    };
  }
};

/**
 * Intents that must block any new placement for this fund right now.
 * A corrupt/unreadable intent file yields a synthetic blocking row rather than
 * throwing, so the caller fails closed (refuse to place) instead of crashing a
 * timer-driven tick — monitoring and fill processing keep running.
 * Retries any deferred removals for the fund first.
 * @param {string} [exchange] - Exchange name
 * @param {string} [pair] - Pair name
 * @returns {Array<Object>} Blocking intents
 */
const getBlockingPlacementIntents = (exchange = 'coinbase', pair) => {
  flushDeferredIntentRemovals(exchange, pair);
  const result = loadPlacementIntentsOrUnreadableRow(exchange, pair, Date.now());
  if ('unreadableRow' in result) return [result.unreadableRow];
  return result.intents.filter(isBlockingPlacementIntent);
};

/**
 * Operator-facing view of a fund's intents: every persisted row, annotated with
 * how old it is and whether it needs an operator. `needsAttention` is exactly
 * the blocking rule — a row the caller's process can still resolve by itself (a
 * placement it has in the air right now) is reported but not flagged, and
 * anything else is holding the fund's placements and needs a decision.
 * @param {string} [exchange] - Exchange name
 * @param {string} [pair] - Pair name
 * @param {number} [now] - Clock override for tests
 * @returns {Array<Object>} Annotated intents
 */
const describePlacementIntents = (exchange = 'coinbase', pair, now = Date.now()) => {
  const result = loadPlacementIntentsOrUnreadableRow(exchange, pair, now);
  if ('unreadableRow' in result) {
    return [{
      ...result.unreadableRow,
      ageMs: 0,
      needsAttention: true,
      recoveryHint: 'Repair or move aside the placement-intents.json file for this fund; placements stay blocked until it parses.',
    }];
  }

  return result.intents.map((intent) => ({
    ...intent,
    ageMs: Math.max(0, now - (intent?.createdAt ?? now)),
    needsAttention: isBlockingPlacementIntent(intent),
    recoveryHint: buildPlacementIntentHint(intent),
  }));
};

/**
 * Human recovery instruction for an unresolved intent.
 * @param {Object} intent - Persisted intent
 * @returns {string} Instruction for the operator
 */
const buildPlacementIntentHint = (intent) => {
  const what = `${intent?.side ?? 'order'} ${intent?.size ?? '?'} @ ${intent?.price ?? 'market'}`;
  return intent?.clientOrderId
    ? `The running engine automatically checks the exchange for client order id ${intent.clientOrderId} (${what}) and retries inconclusive lookups. Manual adoption or discard is available if automatic recovery cannot establish the outcome.`
    : `No client order id was recorded. A running regime engine searches the exchange's open orders and fills for ${what} placed around ${new Date(intent?.createdAt ?? Date.now()).toISOString()} and adopts or clears it automatically. If it stays unresolved, or this is a DCA fund, check the exchange yourself, cancel any duplicate, then discard this intent.`;
};

module.exports = {
  getPlacementIntentsFile,
  PLACEMENT_INTENT_STATUS,
  PROCESS_INSTANCE_ID,
  loadPlacementIntents,
  invalidatePlacementIntentsCache,
  savePlacementIntents,
  recordPlacementIntentIfUnblockedAsync,
  updatePlacementIntentAsync,
  markPlacementIntentUnresolvedAsync,
  markPlacementIntentsUnresolvedAsync,
  retainPlacementIntentInProcess,
  resolvePlacementIntent,
  resolvePlacementIntentAsync,
  resolvePlacementIntentsAsync,
  deferPlacementIntentRemoval,
  isBlockingPlacementIntent,
  getBlockingPlacementIntents,
  describePlacementIntents,
  waitForPendingPlacementIntentIo,
};
