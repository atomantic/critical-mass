// @ts-check
/**
 * Long-Term Candle Store
 *
 * Maintains a multi-year history of daily candles per (exchange, productId)
 * to back the long-term depression score (Phase 1 of auto-aggressiveness).
 *
 * Design notes:
 * - Disk-cached for immediate availability; revalidate history once per instance
 * - Incremental refresh: only fetches the gap between cache tail and now
 * - Adapter-agnostic via the standard `getCandles` interface, with per-adapter
 *   pagination quirks handled inline (Coinbase 350-candle limit, Gemini ~500
 *   candle hard cap, Crypto.com large-window OK)
 * - Failures are non-fatal: stale cache is preferred over no signal
 *
 * @typedef {import('../types').Candle} Candle
 */

const fs = require('fs');
const { createAsyncJsonWriter } = require('./async-json-writer');
const path = require('path');
const { DATA_DIR } = require('../config/paths');
const { createContextLogger } = require('../logger');

const candleCacheWriter = createAsyncJsonWriter({
  labelPrefix: 'long-term-candles',
  space: 0,
  mode: 0o666,
});

/**
 * Merge `incoming` candles into `existing`, keyed by timestamp, last-write-wins.
 * Unlike `filter(!has(timestamp))`, this REPLACES a same-timestamp candle, so a
 * boundary bucket re-fetched as complete overwrites the earlier partial (#206).
 * @template {{timestamp: number}} T
 * @param {T[]} existing - Existing cached candles
 * @param {T[]} incoming - New candles to merge (win on timestamp collision)
 * @returns {T[]} Merged candles (ascending by timestamp)
 */
const upsertCandles = (existing, incoming) => {
  const byTs = new Map((existing || []).map(c => [c.timestamp, c]));
  for (const c of (incoming || [])) byTs.set(c.timestamp, c);
  return Array.from(byTs.values()).sort((a, b) => a.timestamp - b.timestamp);
};

/**
 * Context logger for the long-term daily-candle store. Every scope here owns a
 * concrete (exchange, productId) pair, so both travel as structured context.
 * @param {string} [exchange] - Exchange the store belongs to
 * @param {string} [productId] - Trading pair being cached
 * @returns {{info: (message: string, data?: Object) => void, warn: (message: string, data?: Object) => void, error: (message: string, data?: Object) => void}} Context logger
 */
const storeLogger = (exchange, productId) => createContextLogger({
  module: 'long-term-candle-store',
  exchange,
  pair: productId,
});

const SECONDS_PER_DAY = 86400;
const COINBASE_PAGE_DAYS = 300; // Stay under Coinbase's 350-candle hard limit
const DAILY_WINDOW_CONCURRENCY = 3;

/**
 * Get the on-disk cache path for a (exchange, productId).
 * @param {string} exchange
 * @param {string} productId
 * @returns {string}
 */
const cachePath = (exchange, productId) => {
  // Normalize productId for filesystem (BTC-USDC → btc-usdc)
  const safeId = productId.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  return path.join(DATA_DIR, exchange, `long-term-candles-${safeId}.json`);
};

/**
 * Load cached candles from disk. Returns empty array if missing/corrupt.
 * @param {string} exchange
 * @param {string} productId
 * @returns {Candle[]}
 */
const loadCache = (exchange, productId) => {
  const file = cachePath(exchange, productId);
  if (!fs.existsSync(file)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(raw?.candles)) return [];
    return raw.candles;
  } catch (err) {
    storeLogger(exchange, productId).warn(`⚠️ 🗓️ [${exchange}] long-term cache load failed for ${productId}: ${err.message}`, {
      action: 'cache-load',
      file,
      error: err.message,
    });
    return [];
  }
};

/**
 * Save candles to disk atomically via the coalescing async writer (write tmp + rename).
 * Non-fatal: logs and resolves on write failure so stale cache remains usable.
 * @param {string} exchange
 * @param {string} productId
 * @param {Candle[]} candles
 * @returns {Promise<void>}
 */
const saveCache = async (exchange, productId, candles) => {
  const file = cachePath(exchange, productId);
  let logged = false;
  /** @param {Error} err */
  const logSaveError = (err) => {
    if (logged) return;
    logged = true;
    storeLogger(exchange, productId).warn(`⚠️ 🗓️ [${exchange}] long-term cache save failed for ${productId}: ${err.message}`, {
      action: 'cache-save',
      file,
      error: err.message,
    });
  };
  try {
    candleCacheWriter.enqueue(
      file,
      {
        productId,
        lastUpdate: Date.now(),
        count: candles.length,
        candles,
      },
      { onError: logSaveError }
    );
    await candleCacheWriter.flush(file);
  } catch (err) {
    logSaveError(err instanceof Error ? err : new Error(String(err)));
  }
};

/**
 * Deduplicate candles by timestamp (last row wins) and sort oldest-first.
 * @template {{timestamp: number}} T
 * @param {Array<T|null|undefined>} candles
 * @returns {T[]}
 */
const dedupeAndSort = (candles) => {
  /**
   * @param {T|null|undefined} c
   * @returns {c is T}
   */
  const hasTimestamp = (c) => Boolean(c?.timestamp);
  return upsertCandles([], candles.filter(hasTimestamp));
};

/**
 * Fetch a daily-candle window from the adapter, paginating as needed.
 * Each adapter has different limits, so we page in 300-day chunks
 * (safe for Coinbase, fine for the others which return more per call).
 * @param {Object} adapter - Exchange adapter with getCandles method
 * @param {string} productId
 * @param {number} startSec - Start timestamp in seconds
 * @param {number} endSec - End timestamp in seconds
 * @param {() => boolean} isCurrent - Whether the refresh can still fetch pages
 * @returns {Promise<Candle[]>}
 */
const fetchDailyWindow = async (adapter, productId, startSec, endSec, isCurrent) => {
  /** @type {Array<{start: number, end: number}>} */
  const chunks = [];
  let cursor = startSec;
  while (cursor < endSec) {
    const pageEnd = Math.min(cursor + COINBASE_PAGE_DAYS * SECONDS_PER_DAY, endSec);
    chunks.push({ start: cursor, end: pageEnd });
    cursor = pageEnd;
  }
  if (!chunks.length || !isCurrent()) return [];

  /** @type {Array<Candle[]|undefined>} */
  const results = new Array(chunks.length);
  let nextIndex = 0;
  let firstFailedIndex = chunks.length;
  const workerCount = Math.min(DAILY_WINDOW_CONCURRENCY, chunks.length);

  await Promise.all(Array.from({ length: workerCount }, async (_, workerIdx) => {
    // Yield a microtask for secondary workers so a synchronous stop() right after
    // start() cancels queued pages before they dispatch.
    if (workerIdx > 0) await Promise.resolve();
    while (nextIndex < firstFailedIndex && isCurrent()) {
      const idx = nextIndex++;
      const { start, end } = chunks[idx];
      try {
        const page = await adapter.getCandles(productId, start, end, 'ONE_DAY');
        if (Array.isArray(page) && page.length) {
          results[idx] = page;
        }
      } catch (err) {
        if (idx < firstFailedIndex) firstFailedIndex = idx;
        storeLogger(adapter?.name, productId).warn(`⚠️ 🗓️ long-term page fetch failed (${start}→${end}): ${err.message}`, {
          action: 'page-fetch',
          startSec: start,
          endSec: end,
          error: err.message,
        });
        // Bail on launching further pages — only the contiguous prefix before the
        // first failed chunk is merged so no multi-hundred-day gap is persisted.
        break;
      }
    }
  }));

  /** @type {Candle[]} */
  const out = [];
  for (let i = 0; i < firstFailedIndex; i++) {
    const page = results[i];
    if (page) out.push(...page);
  }
  return dedupeAndSort(out);
};

/**
 * Create a long-term candle store for a single (exchange, productId) pair.
 *
 * Lifecycle:
 *   1. `loadFromDisk()` — pull cached candles if any (called automatically on first refresh)
 *   2. `refresh()` — fetch the missing window from adapter, dedupe, persist
 *   3. `getCandles()` — synchronous accessor used by depression-score code
 *   4. `start()` / `stop()` — kick off periodic refresh on a slow cadence (default 1h)
 *
 * @param {string} exchange
 * @param {Object} adapter - Exchange adapter
 * @param {string} productId
 * @param {Object} [options]
 * @param {number} [options.lookbackDays=365] - Target history depth
 * @param {number} [options.refreshIntervalMs=3600000] - Background refresh cadence
 * @param {number} [options.windowDays] - A shorter window for `getWindowCandles` (default: the lookback)
 * @returns {Object}
 */
const createLongTermCandleStore = (exchange, adapter, productId, options = {}) => {
  const logger = storeLogger(exchange, productId);
  const lookbackDays = Math.max(60, options.lookbackDays || 365);
  const refreshIntervalMs = Math.max(60_000, options.refreshIntervalMs || 3_600_000);
  /** @param {number|undefined} days */
  const clampWindow = (days) => Math.min(lookbackDays, Math.max(60, days || lookbackDays));
  let windowDays = clampWindow(options.windowDays);

  /** @type {Candle[]} */
  let candles = [];
  // The window view: the candles a store with a `windowDays` lookback would
  // hold. Its cutoff moves only when that store would trim (load and refresh).
  let windowCutoffMs = -Infinity;
  /** @type {{source: Candle[], cutoff: number, candles: Candle[]}|null} */
  let windowView = null;
  let lastRefresh = 0;
  /** @type {Promise<{added: number, total: number}>|null} */
  let refreshInFlight = null;
  /** @type {NodeJS.Timeout|null} */
  let refreshTimer = null;
  let refreshGeneration = 0;
  let loaded = false;
  let revalidateHistory = false;

  /**
   * Trim cache to the configured lookback window so it doesn't grow unbounded.
   */
  const trim = () => {
    if (!candles.length) return;
    const now = Date.now();
    const cutoffMs = now - lookbackDays * SECONDS_PER_DAY * 1000;
    candles = candles.filter(c => c.timestamp >= cutoffMs);
    windowCutoffMs = now - windowDays * SECONDS_PER_DAY * 1000;
  };

  /**
   * Load cache from disk (idempotent).
   */
  const loadFromDisk = () => {
    if (loaded) return;
    candles = dedupeAndSort(loadCache(exchange, productId));
    trim();
    loaded = true;
    revalidateHistory = candles.length > 0;
    if (candles.length) {
      logger.info(`ℹ️ 🗓️ [${exchange}] long-term candles loaded from disk: ${candles.length} candles for ${productId}`, {
        action: 'load-from-disk',
        candles: candles.length,
      });
    }
  };

  /**
   * Internal refresh implementation. Always returns a settled promise.
   * @returns {Promise<{added: number, total: number}>}
   */
  const doRefresh = async () => {
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const fullStartSec = nowSec - lookbackDays * SECONDS_PER_DAY;

      // Detect an "underfilled" cache: we expect at least 80% of the
      // lookback window to be populated. If we have far fewer (e.g. a
      // previous fetch silently truncated due to an adapter bug), force a
      // full re-fetch instead of just topping up the latest day. This
      // recovers gracefully from prior partial caches.
      const expectedMin = Math.floor(lookbackDays * 0.8);
      const isUnderfilled = candles.length < expectedMin;

      // Determine the start of the fetch window:
      // - Once after loading disk history, revalidate older frozen snapshots
      // - If cache is underfilled, refetch the full window
      // - Else if cache has data, fetch from the day before the most recent
      //   candle (re-fetching the latest day handles partial-day candles)
      // - Otherwise, fetch the full lookback window
      let fetchStartSec = fullStartSec;
      if (candles.length && !isUnderfilled && !revalidateHistory) {
        const lastTsSec = Math.floor(candles[candles.length - 1].timestamp / 1000);
        fetchStartSec = Math.max(fullStartSec, lastTsSec - SECONDS_PER_DAY);
      } else if (isUnderfilled && candles.length) {
        logger.info(`ℹ️ 🗓️ [${exchange}] long-term cache underfilled (${candles.length}/${expectedMin}+ for ${productId}) — forcing full re-fetch`, {
          action: 'refresh',
          candles: candles.length,
          expectedMin,
          refetch: 'full',
        });
      }

      if (fetchStartSec >= nowSec - SECONDS_PER_DAY / 2 && candles.length && !isUnderfilled && !revalidateHistory) {
        // Cache is fresh and complete — nothing to do
        lastRefresh = Date.now();
        return { added: 0, total: candles.length };
      }

      // Attempt legacy-history recovery once per loaded instance, even if a
      // page is unavailable. Cached rows remain the fallback.
      revalidateHistory = false;
      const generation = refreshGeneration;
      const isCurrent = () => generation === refreshGeneration;
      const fetched = await fetchDailyWindow(adapter, productId, fetchStartSec, nowSec, isCurrent);
      // A replacement store may already own this cache after hot-reload.
      if (!isCurrent()) return { added: 0, total: candles.length };
      if (!fetched.length) {
        logger.warn(`⚠️ 🗓️ [${exchange}] long-term refresh returned 0 candles for ${productId} (cache=${candles.length})`, {
          action: 'refresh',
          fetched: 0,
          cached: candles.length,
        });
        lastRefresh = Date.now();
        return { added: 0, total: candles.length };
      }

      const beforeCount = candles.length;
      candles = dedupeAndSort([...candles, ...fetched]);
      trim();
      await saveCache(exchange, productId, candles);
      const added = candles.length - beforeCount;
      lastRefresh = Date.now();
      logger.info(`ℹ️ 🗓️ [${exchange}] long-term refresh ${productId}: +${added} candles (total=${candles.length}, ${lookbackDays}d window)`, {
        action: 'refresh',
        added,
        total: candles.length,
        lookbackDays,
      });
      return { added, total: candles.length };
    } catch (err) {
      logger.warn(`⚠️ 🗓️ [${exchange}] long-term refresh failed for ${productId}: ${err.message}`, {
        action: 'refresh',
        error: err.message,
      });
      return { added: 0, total: candles.length };
    }
  };

  /**
   * Refresh the cache: fetch the gap between last cached candle and now.
   * If a refresh is already in flight, returns the same promise so callers
   * can `await` until it actually settles (instead of getting back a stale
   * "0 added" result while the real fetch is still running).
   * @returns {Promise<{added: number, total: number}>}
   */
  const refresh = () => {
    loadFromDisk();
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = doRefresh().finally(() => { refreshInFlight = null; });
    return refreshInFlight;
  };

  /**
   * Start periodic refresh (slow cadence — daily candles change once a day).
   */
  const start = () => {
    if (refreshTimer) return;
    // Kick off an initial refresh immediately, then on the interval
    refresh().catch(() => {});
    refreshTimer = setInterval(() => { refresh().catch(() => {}); }, refreshIntervalMs);
  };

  /**
   * Stop periodic refresh.
   */
  const stop = () => {
    refreshGeneration += 1;
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  };

  /**
   * Get current candles (synchronous, returns reference — do not mutate).
   * @returns {Candle[]}
   */
  const getCandles = () => candles;

  /**
   * Candles inside the window (all of them when the window is the lookback),
   * as a store whose lookback is the window would hold them. The same array
   * until the candles or the cutoff change. Do not mutate.
   * @returns {Candle[]}
   */
  const getWindowCandles = () => {
    if (windowDays >= lookbackDays) return candles;
    if (!windowView || windowView.source !== candles || windowView.cutoff !== windowCutoffMs) {
      const cutoff = windowCutoffMs;
      windowView = { source: candles, cutoff, candles: candles.filter(c => c.timestamp >= cutoff) };
    }
    return windowView.candles;
  };

  /**
   * Change the window. It is cut from now, as a new store loading its cache would.
   * @param {number} days
   */
  const setWindowDays = (days) => {
    const next = clampWindow(days);
    if (next === windowDays) return;
    windowDays = next;
    windowCutoffMs = Date.now() - windowDays * SECONDS_PER_DAY * 1000;
  };

  /**
   * Get cache stats for diagnostics.
   * `health` reflects whether the cache is at expected fullness:
   *   - 'full': ≥80% of lookback window populated
   *   - 'partial': 30%–80% (usable but suboptimal)
   *   - 'sparse': <30% (signal may be unreliable)
   *   - 'empty': 0 candles
   * @returns {{count: number, lastRefresh: number, lookbackDays: number, oldest: number|null, newest: number|null, expectedMin: number, health: string, coveragePct: number}}
   */
  const getStats = () => {
    const expectedMin = Math.floor(lookbackDays * 0.8);
    const coveragePct = lookbackDays > 0 ? (candles.length / lookbackDays) * 100 : 0;
    let health = 'full';
    if (candles.length === 0) health = 'empty';
    else if (candles.length < lookbackDays * 0.3) health = 'sparse';
    else if (candles.length < expectedMin) health = 'partial';
    return {
      count: candles.length,
      lastRefresh,
      lookbackDays,
      oldest: candles[0]?.timestamp || null,
      newest: candles[candles.length - 1]?.timestamp || null,
      expectedMin,
      health,
      coveragePct,
    };
  };

  return {
    loadFromDisk,
    refresh,
    start,
    stop,
    getCandles,
    getWindowCandles,
    setWindowDays,
    getStats,
  };
};

module.exports = {
  createLongTermCandleStore,
  upsertCandles,
  // Exported for testing
  dedupeAndSort,
  cachePath,
};
