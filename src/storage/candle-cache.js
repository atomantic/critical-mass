// @ts-check
/**
 * Candle Cache
 *
 * Shared per-exchange candle cache. Manages one CandleAggregator per exchange,
 * seeds Coinbase BTC history from the public Exchange API, and feeds live IPC ticks.
 */

const timersPromises = require('node:timers/promises');
const { createCandleAggregator, floorTimestamp } = require('./candle-aggregator');
const { createContextLogger } = require('../logger');
const { CANDLE_FETCH_TIMEOUT_MS } = require('../timing-constants');

/**
 * Context logger for the shared candle cache. Seed logs identify the exchange,
 * and the BTC pair is baked into the URL.
 * @param {string} [exchange] - Exchange the cache operation belongs to
 * @returns {{info: (message: string, data?: Object) => void, warn: (message: string, data?: Object) => void, error: (message: string, data?: Object) => void}} Context logger
 */
const cacheLogger = (exchange) => createContextLogger({ module: 'candle-cache', exchange });

const SEED_MAX_RETRIES = 5;
const SEED_RETRY_INTERVAL_MS = 5_000;
// After the fast boot attempts are exhausted, keep retrying the timeframes that are still
// empty on an unref'd timer, doubling the delay up to a 15 minute cap (issue #1381).
const SEED_BACKGROUND_INITIAL_MS = 30_000;
const SEED_BACKGROUND_MAX_MS = 15 * 60_000;
// A silence this long on a feed that ticks continuously (BTC on Coinbase) means minutes of
// bars are missing. The cache reseeds so indicators never read across the hole.
const FEED_GAP_RESEED_MS = 120_000;
// Only exchanges seeded from REST are repairable; every other feed keeps its live bars.
const GAP_RESEED_EXCHANGES = new Set(['coinbase']);

/**
 * Seed configs: timeframe → { hours of history, API granularity }
 */
const SEED_TIMEFRAMES = [
  { tf: '1m',  hours: 3,    coinbaseGranularity: 60 },
  { tf: '5m',  hours: 15,   coinbaseGranularity: 300 },
  { tf: '15m', hours: 45,   coinbaseGranularity: 900 },
  { tf: '1h',  hours: 220,  coinbaseGranularity: 3600 },
  { tf: '1d',  hours: 8760, coinbaseGranularity: 86400 },
];

const COINBASE_EXCHANGE_URL = 'https://api.exchange.coinbase.com';
const SEED_FETCH_CONCURRENCY = 3;

/**
 * Run an async worker over `items` with at most `concurrency` in-flight calls,
 * preserving result order.
 * @template T, R
 * @param {T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
const mapWithConcurrency = async (items, concurrency, fn) => {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await fn(items[idx], idx);
    }
  }));
  return results;
};

/**
 * Build the 300-candle page windows for a timeframe.
 * @param {string} tf - aggregator timeframe key
 * @param {number} hours - hours of history
 * @param {number} granularity - seconds per candle
 * @param {number} [nowMs=Date.now()]
 * @returns {Array<{tf: string, granularity: number, pageStartMs: number, pageEndMs: number}>}
 */
const buildCoinbasePages = (tf, hours, granularity, nowMs = Date.now()) => {
  const totalCandles = Math.ceil((hours * 3600) / granularity);
  const COINBASE_MAX = 300;
  const pages = Math.ceil(totalCandles / COINBASE_MAX);
  const windows = [];
  for (let page = 0; page < pages; page++) {
    const pageEndMs = nowMs - page * COINBASE_MAX * granularity * 1000;
    const pageStartMs = Math.max(
      pageEndMs - COINBASE_MAX * granularity * 1000,
      nowMs - hours * 3_600_000,
    );
    windows.push({ tf, granularity, pageStartMs, pageEndMs });
  }
  return windows;
};

/**
 * Fetch one 300-candle page from Coinbase public Exchange API.
 * @param {{tf: string, granularity: number, pageStartMs: number, pageEndMs: number}} page
 * `ok` is false when the request failed or the reply was not a list, so callers can tell
 * a failed page apart from a page that genuinely has no candles.
 * @returns {Promise<{candles: Array<{open: number, high: number, low: number, close: number, volume: number, timestamp: number}>, fetchedAt: number, ok: boolean}>}
 */
const fetchCoinbasePage = async ({ tf, granularity, pageStartMs, pageEndMs }) => {
  const url = `${COINBASE_EXCHANGE_URL}/products/BTC-USD/candles?granularity=${granularity}&start=${new Date(pageStartMs).toISOString()}&end=${new Date(pageEndMs).toISOString()}`;
  let res, raw;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(CANDLE_FETCH_TIMEOUT_MS) });
    raw = await res.json().catch(() => null);
  } catch {
    res = null;
    raw = null;
  }
  const fetchedAt = Date.now();
  if (!res?.ok) {
    cacheLogger('coinbase').warn(`⚠️ 🕯️ candle-cache: coinbase ${tf} fetch failed status=${res?.status}`, {
      action: 'seed-fetch',
      timeframe: tf,
      status: res?.status,
    });
    return { candles: [], fetchedAt, ok: false };
  }
  if (!Array.isArray(raw)) return { candles: [], fetchedAt, ok: false };
  if (!raw.length) return { candles: [], fetchedAt, ok: true };

  // Coinbase: [timestamp, low, high, open, close, volume] newest-first
  const candles = raw.map(c => ({
    timestamp: c[0] * 1000,
    open: c[3],
    high: c[2],
    low: c[1],
    close: c[4],
    volume: c[5],
  }));
  return { candles, fetchedAt, ok: true };
};

/**
 * Aggregate source candles into larger timeframe buckets by floor-aligning timestamps.
 * @param {Array<{open: number, high: number, low: number, close: number, volume: number, timestamp: number}>} sourceCandles
 * @param {number} targetIntervalMs
 * @returns {Array<{open: number, high: number, low: number, close: number, volume: number, timestamp: number}>}
 */
const aggregateCandles = (sourceCandles, targetIntervalMs) => {
  if (!sourceCandles?.length) return [];
  const buckets = new Map();
  for (const c of sourceCandles) {
    const key = floorTimestamp(c.timestamp, targetIntervalMs);
    const existing = buckets.get(key);
    if (existing) {
      if (c.high > existing.high) existing.high = c.high;
      if (c.low < existing.low) existing.low = c.low;
      existing.close = c.close;
      existing.volume += c.volume;
    } else {
      buckets.set(key, { open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume, timestamp: key });
    }
  }
  return [...buckets.values()].sort((a, b) => a.timestamp - b.timestamp);
};

/**
 * Derive intermediate timeframes from seeded candle data.
 * @param {ReturnType<typeof createCandleAggregator>} agg
 * @param {number} [now=Date.now()] - Reference time; all derivations happen at one instant
 *   after the fetches, so a single sample is correct (unlike the per-fetch direct seeds).
 * @returns {number} total derived candles
 */
const seedDerivedTimeframes = (agg, now = Date.now()) => {
  const derivations = [
    { source: '1m',  target: '3m',  intervalMs: 180_000 },
    { source: '1m',  target: '10m', intervalMs: 600_000 },
    { source: '5m',  target: '30m', intervalMs: 1_800_000 },
    { source: '1h',  target: '2h',  intervalMs: 7_200_000 },
    { source: '1h',  target: '4h',  intervalMs: 14_400_000 },
    { source: '1d',  target: '1w',  intervalMs: 604_800_000 },
  ];
  let derived = 0;
  for (const { source, target, intervalMs } of derivations) {
    // Include the source's in-progress (current) bucket ONLY for sources coarser than
    // 1m: their open bucket holds pre-start sub-bucket data that live 1m roll-up can't
    // reconstruct, so without it the derived in-progress candle is short on volume/high/
    // low. A 1m source's in-progress bucket is the base bucket — aggregateUp rolls it
    // into the target live anyway, so folding it here would double-count (and live 1m
    // carries 24h ticker volume per server.js, making the spike large). Those coarser
    // source currents were already boundary-deducted when directly seeded, so the derived
    // bucket stays boundary-exclusive and live roll-up adds the boundary once — no
    // boundaryInclusive deduction needed here (issue #145).
    const sourceCandles = agg.getCandles(source);
    const sourceCurrent = source === '1m' ? null : agg.getCurrentCandle(source);
    const all = sourceCurrent ? [...sourceCandles, sourceCurrent] : sourceCandles;
    const targetCandles = aggregateCandles(all, intervalMs);
    if (targetCandles.length) {
      agg.seedCandles(target, targetCandles, now);
      derived += targetCandles.length;
      cacheLogger().info(`ℹ️ 🕯️ candle-cache: derived ${targetCandles.length} ${target} candles from ${source}`, {
        action: 'seed-derive',
        timeframe: target,
        sourceTimeframe: source,
        candles: targetCandles.length,
      });
    }
  }
  return derived;
};

/**
 * Create the shared candle cache
 * @param {{maxRetries?: number, retryIntervalMs?: number, backgroundInitialMs?: number, backgroundMaxMs?: number, feedGapReseedMs?: number}} [options] - Retry and gap tuning (tests inject small values)
 * @returns {{
 *   processTick: (exchange: string, price: number, timestamp: number, volume?: number) => void,
 *   processTrade: (exchange: string, price: number, timestamp: number, volume?: number) => void,
 *   getCandles: (exchange: string, tf: string) => Array,
 *   getCurrentCandle: (exchange: string, tf: string) => {open: number, high: number, low: number, close: number, volume: number, timestamp: number} | null,
 *   isSeeded: (exchange: string) => boolean,
 *   seedAll: () => Promise<void>,
 *   invalidate: (options?: {reseed?: boolean}) => Promise<void>,
 *   stop: () => void,
 * }}
 */
const createCandleCache = ({
  maxRetries = SEED_MAX_RETRIES,
  retryIntervalMs = SEED_RETRY_INTERVAL_MS,
  backgroundInitialMs = SEED_BACKGROUND_INITIAL_MS,
  backgroundMaxMs = SEED_BACKGROUND_MAX_MS,
  feedGapReseedMs = FEED_GAP_RESEED_MS,
} = {}) => {
  /** @type {Map<string, ReturnType<typeof createCandleAggregator>>} */
  const aggregators = new Map();

  // Per-exchange rolling-24h-volume baseline. Exchange ticker volume (`volume24h`)
  // is the rolling 24-hour total, NOT the volume traded since the last tick, so we
  // feed the aggregator the delta since the previous tick — clamped to >= 0 to absorb
  // the rolling window shedding older trades (day rollover) or a stale baseline after a
  // feed gap. The first tick after start or reseed has no baseline and contributes 0
  // incremental volume. A non-positive reading (e.g. Gemini L2 sends volume24h: 0, or a
  // transient parse glitch) contributes 0 and never overwrites a good baseline. (issue #161)
  /** @type {Map<string, number>} */
  const lastVolume24h = new Map();
  // While a live trade stream feeds real per-trade volume via processTrade(),
  // suppress rolling-24h volume deltas from processTick() for that exchange so
  // live candles keep exact trade volume and never drop to 0 on 24h window rolloff.
  // Keep lastVolume24h refreshed only by volume booked via processTrade, and settle
  // any unbooked excess that persists past TRADE_GAP_MS (second-bars' 10s acceptance
  // window) or on resume after a >10s gap without letting tickers disturb trade OHLC.
  const TRADE_STREAM_ACTIVE_MS = 30_000;
  const TRADE_GAP_MS = 10_000;
  /** @type {Map<string, number>} */
  const lastTradeAt = new Map();
  /** @type {Map<string, number>} */
  const tradeVolumeSinceBaseline = new Map();
  /** @type {Set<string>} */
  const oweFallback = new Set();
  /** Timestamp when persistent unbooked ticker excess was first seen while streamActive. @type {Map<string, number>} */
  const excessSinceAt = new Map();
  /** Timestamp immediately after the last 1m REST fetch per exchange; trades older than this are already in REST volume. @type {Map<string, number>} */
  const seeded1mAsOf = new Map();

  // Per-exchange set of directly-fetched timeframes that came back with candles, so a retry
  // only re-fetches the ones still empty (issue #1381).
  /** @type {Map<string, Set<string>>} */
  const seededTimeframes = new Map();
  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  const backgroundTimers = new Map();
  // Bumped by invalidate()/stop() so in-flight retry loops from an older generation bail out.
  let generation = 0;
  // Newest tick or trade timestamp per exchange, whichever feed delivered it.
  /** @type {Map<string, number>} */
  const lastFeedAt = new Map();
  // Exchanges whose gap reseed is still running its fast attempts: a second gap cannot stack another.
  /** @type {Set<string>} */
  const gapReseeding = new Set();

  /**
   * Get or create an aggregator for an exchange
   * @param {string} exchange
   * @returns {ReturnType<typeof createCandleAggregator>}
   */
  const getOrCreate = (exchange) => {
    let agg = aggregators.get(exchange);
    if (!agg) {
      agg = createCandleAggregator();
      aggregators.set(exchange, agg);
    }
    return agg;
  };

  /**
   * Seed Coinbase history into the aggregator
   * @param {string} exchange
   * @param {Set<string>} [onlyTimeframes] - Restrict the fetch to these timeframes (retry of the empty ones)
   * @returns {Promise<number>} total candles seeded
   */
  const seedFromPublicAPI = async (exchange, onlyTimeframes) => {
    const agg = getOrCreate(exchange);
    const gen = generation;
    // Reseed is a fresh start for live volume — drop any stale 24h baseline so the first
    // live tick after seeding contributes 0 increment instead of a huge bogus delta (issue #161).
    // A partial retry leaves the baseline alone: live ticks have been running since the boot.
    if (!onlyTimeframes) {
      lastVolume24h.delete(exchange);
      tradeVolumeSinceBaseline.delete(exchange);
      oweFallback.delete(exchange);
      excessSinceAt.delete(exchange);
    }
    let totalSeeded = 0;

    // Fetch every timeframe FIRST, then seed them all against a single post-fetch `now`.
    // One shared reference keeps the promoted in-progress buckets consistent across
    // timeframes — a per-fetch `now` could promote current['5m'] to a later bucket than
    // current['1m'], which aggregateUp then rewinds, producing out-of-order/duplicate
    // candles. Capturing it AFTER the fetches (not once up front) also keeps it fresh, so
    // a slow fetch can't misclassify the in-progress bucket as completed (issue #145).
    const targetTimeframes = SEED_TIMEFRAMES.filter(({ tf }) => !onlyTimeframes || onlyTimeframes.has(tf));
    const fetchStartMs = Date.now();
    /** @type {Array<{tf: string, granularity: number, pageStartMs: number, pageEndMs: number}>} */
    const pageJobs = [];
    for (const { tf, hours, coinbaseGranularity } of targetTimeframes) {
      pageJobs.push(...buildCoinbasePages(tf, hours, coinbaseGranularity, fetchStartMs));
    }

    const pageResults = await mapWithConcurrency(pageJobs, SEED_FETCH_CONCURRENCY, fetchCoinbasePage);

    /** @type {Map<string, {candles: Array<{open: number, high: number, low: number, close: number, volume: number, timestamp: number}>, fetchedAt: number, failed: boolean}>} */
    const byTf = new Map();
    for (let i = 0; i < pageJobs.length; i++) {
      const { tf } = pageJobs[i];
      const { candles, fetchedAt, ok } = pageResults[i];
      let entry = byTf.get(tf);
      if (!entry) {
        entry = { candles: [], fetchedAt: 0, failed: false };
        byTf.set(tf, entry);
      }
      // A timeframe is all or nothing: one failed page (e.g. the newest daily page) would
      // leave history with a hole that isSeeded() would never report, so drop the whole
      // timeframe and let the retry loop fetch it again.
      if (!ok) entry.failed = true;
      if (candles.length > 0) entry.candles.push(...candles);
      if (fetchedAt > entry.fetchedAt) entry.fetchedAt = fetchedAt;
    }

    const fetched = [];
    for (const { tf } of targetTimeframes) {
      const entry = byTf.get(tf);
      if (!entry || entry.failed || entry.candles.length === 0) continue;
      // Deduplicate by timestamp and sort oldest-first
      const seen = new Set();
      const candles = entry.candles
        .filter(c => { if (seen.has(c.timestamp)) return false; seen.add(c.timestamp); return true; })
        .sort((a, b) => a.timestamp - b.timestamp);
      if (candles.length > 0) fetched.push({ tf, candles, fetchedAt: entry.fetchedAt });
    }

    const now = Date.now();
    for (const { tf, candles, fetchedAt } of fetched) {
      // Directly-fetched seeds include the in-progress 1m bucket's partial volume, so mark
      // them boundaryInclusive to net out the later 1m roll-up (issue #145).
      agg.seedCandles(tf, candles, now, {
        boundaryInclusive: true,
        ...(tf === '1m' ? { seededAsOf: fetchedAt } : {}),
      });
      totalSeeded += candles.length;
      // An invalidate() mid-fetch orphaned this aggregator; don't credit the new generation.
      if (gen === generation) {
        if (tf === '1m') seeded1mAsOf.set(exchange, fetchedAt);
        let done = seededTimeframes.get(exchange);
        if (!done) seededTimeframes.set(exchange, done = new Set());
        done.add(tf);
      }
      cacheLogger(exchange).info(`ℹ️ 🕯️ candle-cache: seeded ${candles.length} ${tf} candles for ${exchange}`, {
        action: 'seed',
        timeframe: tf,
        candles: candles.length,
      });
    }

    // Derive intermediate timeframes (10m, 30m, 2h, 4h) from seeded data, same `now`.
    if (fetched.length > 0 || !onlyTimeframes) totalSeeded += seedDerivedTimeframes(agg, now);

    return totalSeeded;
  };

  /**
   * Seed with retries. Runs `maxRetries` fast attempts (the returned promise settles after
   * them, so boot is never blocked), then hands off to an unref'd exponential-backoff timer
   * that keeps going until every timeframe has candles. Each attempt re-fetches only the
   * timeframes that are still empty (issue #1381).
   * @param {string} exchange
   * @returns {Promise<void>}
   */
  const seedWithRetry = async (exchange) => {
    const logger = cacheLogger(exchange);
    const gen = generation;
    const pending = () => {
      const done = seededTimeframes.get(exchange);
      return new Set(SEED_TIMEFRAMES.map(t => t.tf).filter(tf => !done?.has(tf)));
    };
    /** @returns {Promise<{seeded: number, missing: Set<string>}>} */
    const runAttempt = async () => {
      const missing = pending();
      const seeded = await seedFromPublicAPI(exchange, missing.size === SEED_TIMEFRAMES.length ? undefined : missing)
        .catch(() => 0);
      return { seeded, missing: pending() };
    };

    let retries = 0;
    while (true) {
      const { seeded, missing } = await runAttempt();
      if (gen !== generation) return;
      if (seeded > 0) {
        logger.info(`ℹ️ 🕯️ candle-cache: ${exchange} seeded ${seeded} candles total`, {
          action: 'seed-complete',
          candles: seeded,
        });
      }
      if (missing.size === 0) return;
      retries++;
      if (retries >= maxRetries) break;
      logger.warn(`⚠️ 🕯️ candle-cache: ${exchange} seed attempt ${retries}/${maxRetries} left ${[...missing].join(',')} empty, retrying in ${retryIntervalMs}ms`, {
        action: 'seed-retry',
        attempt: retries,
        maxAttempts: maxRetries,
        retryInMs: retryIntervalMs,
        missing: [...missing],
      });
      await timersPromises.setTimeout(retryIntervalMs, undefined, { ref: false });
      if (gen !== generation) return;
    }

    const stillMissing = [...pending()];
    logger.warn(`⚠️ 🕯️ candle-cache: ${exchange} seed incomplete after ${maxRetries} attempts (${stillMissing.join(',')} empty), retrying in the background with backoff`, {
      action: 'seed-failed',
      attempts: maxRetries,
      missing: stillMissing,
    });
    scheduleBackground(exchange, gen, backgroundInitialMs);
  };

  /**
   * Schedule one background retry for an exchange's still-empty timeframes. The timer is
   * unref'd so it never keeps the process alive, and is dropped by invalidate()/stop().
   * Each failed attempt logs once, then the delay doubles up to the cap.
   * @param {string} exchange
   * @param {number} gen - generation the retry chain belongs to
   * @param {number} delayMs
   */
  const scheduleBackground = (exchange, gen, delayMs) => {
    const timer = setTimeout(async () => {
      backgroundTimers.delete(exchange);
      if (gen !== generation) return;
      const done = seededTimeframes.get(exchange);
      const missing = new Set(SEED_TIMEFRAMES.map(t => t.tf).filter(tf => !done?.has(tf)));
      if (missing.size === 0) return;
      const seeded = await seedFromPublicAPI(exchange, missing).catch(() => 0);
      if (gen !== generation) return;
      const stillMissing = SEED_TIMEFRAMES.map(t => t.tf).filter(tf => !seededTimeframes.get(exchange)?.has(tf));
      if (seeded > 0) {
        cacheLogger(exchange).info(`ℹ️ 🕯️ candle-cache: ${exchange} background retry seeded ${seeded} candles`, {
          action: 'seed-background-complete',
          candles: seeded,
          missing: stillMissing,
        });
      }
      if (stillMissing.length === 0) return;
      const nextMs = Math.min(delayMs * 2, backgroundMaxMs);
      cacheLogger(exchange).warn(`⚠️ 🕯️ candle-cache: ${exchange} background seed retry left ${stillMissing.join(',')} empty, next retry in ${nextMs}ms`, {
        action: 'seed-background-retry',
        missing: stillMissing,
        retryInMs: nextMs,
      });
      scheduleBackground(exchange, gen, nextMs);
    }, delayMs);
    timer.unref();
    backgroundTimers.set(exchange, timer);
  };

  /**
   * Cancel every pending background retry and abandon in-flight retry loops.
   * Call on shutdown; invalidate() does this itself.
   */
  const stop = () => {
    generation++;
    for (const timer of backgroundTimers.values()) clearTimeout(timer);
    backgroundTimers.clear();
  };

  /**
   * Record a feed timestamp and, when the feed was silent past the gap threshold, drop that
   * exchange's bars and volume baseline and reseed from REST before the new tick is applied.
   * `isSeeded` is false until the seed lands, so UpDown pauses instead of scoring across the
   * hole, and the dropped baseline keeps the outage's 24h-volume delta out of the first bar.
   * One reseed per gap: the timestamp advances here, so the next tick sees no gap, and a
   * reseed still in its fast attempts is never started twice.
   * @param {string} exchange
   * @param {number} timestamp
   */
  const noteFeedTime = (exchange, timestamp) => {
    const prev = lastFeedAt.get(exchange);
    if (prev === undefined || timestamp > prev) lastFeedAt.set(exchange, timestamp);
    if (prev === undefined || timestamp - prev <= feedGapReseedMs) return;
    if (!GAP_RESEED_EXCHANGES.has(exchange) || gapReseeding.has(exchange)) return;
    cacheLogger(exchange).warn(`⚠️ 🕯️ candle-cache: ${exchange} feed silent for ${Math.round((timestamp - prev) / 1000)}s, reseeding to repair the candle gap`, {
      action: 'gap-reseed',
      gapMs: timestamp - prev,
    });
    stop();
    aggregators.delete(exchange);
    lastVolume24h.delete(exchange);
    lastTradeAt.delete(exchange);
    tradeVolumeSinceBaseline.delete(exchange);
    oweFallback.delete(exchange);
    excessSinceAt.delete(exchange);
    seeded1mAsOf.delete(exchange);
    seededTimeframes.delete(exchange);
    gapReseeding.add(exchange);
    seedWithRetry(exchange)
      .catch(() => {})
      .finally(() => gapReseeding.delete(exchange));
  };

  /**
   * Process a live individual trade with exact incremental trade volume.
   * Preferred over rolling-24h ticker deltas (`processTick`), which record 0
   * whenever a high-volume minute rolls off the 24h window.
   * @param {string} exchange
   * @param {number} price
   * @param {number} timestamp
   * @param {number} [volume=0] - Individual trade volume (base asset)
   */
  const processTrade = (exchange, price, timestamp, volume = 0) => {
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(timestamp)) return;
    const qty = Number.isFinite(volume) && volume >= 0 ? volume : 0;
    noteFeedTime(exchange, timestamp);
    const agg = getOrCreate(exchange);
    const prevTrade = lastTradeAt.get(exchange);
    if (prevTrade === undefined) {
      // Entering trade-stream mode for the first time: drop any pre-stream 24h baseline
      // so a later fallback cannot diff against a stale pre-stream total.
      lastVolume24h.delete(exchange);
      tradeVolumeSinceBaseline.delete(exchange);
      excessSinceAt.delete(exchange);
    } else if (timestamp - prevTrade > TRADE_GAP_MS) {
      // Resuming after a trade-stream gap longer than second-bars' 10s acceptance window:
      // keep the pre-gap baseline and let the next processTick settle any unbooked volume.
      oweFallback.add(exchange);
    }
    if (prevTrade === undefined || timestamp > prevTrade) {
      lastTradeAt.set(exchange, timestamp);
    }
    // Trades older than the 1m REST seed fetch are already included in REST volume.
    const asOf = seeded1mAsOf.get(exchange);
    const effectiveQty = (asOf !== undefined && timestamp < asOf) ? 0 : qty;
    if (lastVolume24h.has(exchange)) {
      tradeVolumeSinceBaseline.set(exchange, (tradeVolumeSinceBaseline.get(exchange) || 0) + effectiveQty);
    }
    agg.processTick(price, timestamp, effectiveQty);
  };

  /**
   * Process a live price tick for an exchange.
   * `volume24h` is the exchange's rolling 24-hour volume; the aggregator is fed the
   * incremental delta since the previous tick, not the raw 24h total (issue #161).
   * Skipped while a live trade stream (`processTrade`) is actively feeding the exchange,
   * advancing the 24h baseline only by volume actually booked via `processTrade` so an
   * outage fallback recovers any missed volume without double-counting.
   * @param {string} exchange
   * @param {number} price
   * @param {number} timestamp
   * @param {number} [volume24h=0] rolling 24-hour volume from the ticker
   */
  const processTick = (exchange, price, timestamp, volume24h = 0) => {
    if (Number.isFinite(timestamp)) noteFeedTime(exchange, timestamp);
    const lastTrade = lastTradeAt.get(exchange);
    const streamActive = lastTrade !== undefined && timestamp - lastTrade <= TRADE_STREAM_ACTIVE_MS;
    if (streamActive && !oweFallback.has(exchange)) {
      if (volume24h > 0) {
        const prev = lastVolume24h.get(exchange);
        const counted = tradeVolumeSinceBaseline.get(exchange) || 0;
        if (prev === undefined || volume24h < prev) {
          lastVolume24h.set(exchange, volume24h);
          tradeVolumeSinceBaseline.set(exchange, 0);
          excessSinceAt.delete(exchange);
        } else {
          const booked = Math.min(volume24h - prev, counted);
          let nextPrev = prev + booked;
          const remCounted = counted - booked;
          const excess = volume24h - nextPrev;
          if (excess > 0) {
            const firstAt = excessSinceAt.get(exchange);
            if (firstAt === undefined) {
              excessSinceAt.set(exchange, timestamp);
            } else if (timestamp - firstAt >= TRADE_GAP_MS) {
              // Unbooked volume persisted beyond the 10s late-trade window: settle it
              // onto the current candle using its existing close so ticker price cannot disturb OHLC.
              const agg = getOrCreate(exchange);
              const settlePrice = agg.getCurrentCandle('1m')?.close ?? price;
              agg.processTick(settlePrice, timestamp, excess);
              nextPrev += excess;
              excessSinceAt.delete(exchange);
            }
          } else {
            excessSinceAt.delete(exchange);
          }
          lastVolume24h.set(exchange, nextPrev);
          tradeVolumeSinceBaseline.set(exchange, remCounted);
        }
      }
      return;
    }
    const settlingGapOnActiveStream = streamActive && oweFallback.has(exchange);
    oweFallback.delete(exchange);
    excessSinceAt.delete(exchange);
    const agg = getOrCreate(exchange);
    const prev = lastVolume24h.get(exchange);
    const alreadyCounted = tradeVolumeSinceBaseline.get(exchange) || 0;
    // A non-positive reading means "no usable ticker volume this tick" — a parse glitch,
    // or an exchange like Gemini L2 that never reports it. Never let it overwrite a good
    // baseline: doing so would make the NEXT real reading a full-24h spike (the #161 bug).
    if (volume24h > 0) {
      lastVolume24h.set(exchange, volume24h);
      tradeVolumeSinceBaseline.set(exchange, 0);
    }
    // 0 increment when there's no baseline yet (first tick / post-reseed), no usable reading
    // this tick, or the rolling window shrank (day rollover / reconnect).
    const incremental = (prev === undefined || !(volume24h > 0)) ? 0 : Math.max(0, volume24h - prev - alreadyCounted);
    if (settlingGapOnActiveStream) {
      if (incremental > 0) {
        const settlePrice = agg.getCurrentCandle('1m')?.close ?? price;
        agg.processTick(settlePrice, timestamp, incremental);
      }
      return;
    }
    agg.processTick(price, timestamp, incremental);
  };

  /**
   * Get candles for a specific timeframe
   * @param {string} exchange
   * @param {string} tf
   * @returns {Array}
   */
  const getCandles = (exchange, tf) => {
    const agg = aggregators.get(exchange);
    return agg ? agg.getCandles(tf) : [];
  };

  /**
   * Get the current in-progress candle for a specific timeframe
   * @param {string} exchange
   * @param {string} tf
   * @returns {{open: number, high: number, low: number, close: number, volume: number, timestamp: number} | null}
   */
  const getCurrentCandle = (exchange, tf) => {
    const agg = aggregators.get(exchange);
    return agg ? agg.getCurrentCandle(tf) : null;
  };

  /**
   * Whether every directly-fetched timeframe has been seeded for an exchange.
   * Live ticks alone cannot rebuild long history (the 1h trend filter needs
   * ~200 candles), so consumers that act on signals must wait for this.
   * @param {string} exchange
   * @returns {boolean}
   */
  const isSeeded = (exchange) => {
    const done = seededTimeframes.get(exchange);
    return SEED_TIMEFRAMES.every(({ tf }) => done?.has(tf));
  };

  const seedAll = () => seedWithRetry('coinbase');

  /**
   * Drop every cached aggregator and volume baseline, then reseed from the
   * Coinbase public API.
   *
   * A backup restore replaces the data files the gateway serves from, but this
   * cache lives only in memory: without an explicit invalidation the dashboard
   * keeps being served candles accumulated BEFORE the restore, and the reseed
   * would never happen because the engines that feed it are deliberately left
   * stopped (issue #429).
   *
   * Reseeding is network work, so it is deliberately not awaited by the caller
   * holding the maintenance lock — the cache is empty (honest) the moment this
   * returns, and refills in the background. `reseed: false` drops the cache
   * without touching the network, which is what tests want.
   *
   * @param {{reseed?: boolean}} [options] - Whether to refill from the Coinbase public API
   * @returns {Promise<void>} Resolves when the reseed settles
   */
  const invalidate = ({ reseed = true } = {}) => {
    const cleared = aggregators.size;
    stop();
    aggregators.clear();
    lastVolume24h.clear();
    lastTradeAt.clear();
    lastFeedAt.clear();
    tradeVolumeSinceBaseline.clear();
    oweFallback.clear();
    excessSinceAt.clear();
    seeded1mAsOf.clear();
    seededTimeframes.clear();
    cacheLogger('all').info(`ℹ️ Candle cache invalidated: dropped ${cleared} aggregator(s), reseeding`, {
      action: 'invalidate',
      aggregators: cleared,
    });
    return reseed ? seedAll() : Promise.resolve();
  };

  return { processTick, processTrade, getCandles, getCurrentCandle, isSeeded, seedAll, invalidate, stop };
};

module.exports = { createCandleCache, seedDerivedTimeframes, aggregateCandles };
