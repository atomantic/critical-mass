// @ts-check
/**
 * Candle Aggregator
 *
 * Builds multi-timeframe OHLCV candles from raw price ticks.
 * Ticks -> 1m candles -> aggregated into 3m, 5m, 15m, 1h via ring buffers.
 */

const TIMEFRAMES = {
  '1m': { intervalMs: 60_000, maxCandles: 180 },
  '3m': { intervalMs: 180_000, maxCandles: 160 },
  '5m': { intervalMs: 300_000, maxCandles: 180 },
  '15m': { intervalMs: 900_000, maxCandles: 180 },
  '1h':  { intervalMs: 3_600_000,   maxCandles: 220 },
  '10m': { intervalMs: 600_000,      maxCandles: 180 },
  '30m': { intervalMs: 1_800_000,    maxCandles: 120 },
  '2h':  { intervalMs: 7_200_000,    maxCandles: 100 },
  '4h':  { intervalMs: 14_400_000,   maxCandles: 60  },
  '1d':  { intervalMs: 86_400_000,   maxCandles: 365 },
  '1w':  { intervalMs: 604_800_000,  maxCandles: 52  },
};

const TIMEFRAME_KEYS = Object.keys(TIMEFRAMES);

const WEEK_MS = TIMEFRAMES['1w'].intervalMs;
// Unix epoch (1970-01-01) was Thursday; offset to Monday 1970-01-05T00:00:00Z so 1w buckets align to Monday 00:00 UTC.
const WEEK_OFFSET_MS = 4 * 86_400_000;

/**
 * Floor a timestamp to the start of its candle interval.
 * Weekly (1w) buckets align to Monday 00:00 UTC instead of Thursday 00:00 UTC.
 * @param {number} timestamp - Unix ms timestamp
 * @param {number} intervalMs - Candle interval in milliseconds
 * @returns {number} Floored timestamp
 */
const floorTimestamp = (timestamp, intervalMs) => {
  const offset = intervalMs === WEEK_MS ? WEEK_OFFSET_MS : 0;
  return Math.floor((timestamp - offset) / intervalMs) * intervalMs + offset;
};

/**
 * Create a new empty candle
 * @param {number} price - Opening price
 * @param {number} timestamp - Candle open timestamp (floored)
 * @param {number} volume - Initial volume
 * @returns {{open: number, high: number, low: number, close: number, volume: number, timestamp: number}}
 */
const newCandle = (price, timestamp, volume = 0) => ({
  open: price,
  high: price,
  low: price,
  close: price,
  volume,
  timestamp,
});

/**
 * Create a candle aggregator instance
 * @returns {{processTick: (price: number, timestamp: number, volume?: number) => string[], pushMinute: (candle: {timestamp: number, open: number, high: number, low: number, close: number, volume: number}) => string[], getCandles: (timeframe: string) => Array<{open: number, high: number, low: number, close: number, volume: number, timestamp: number}>, seedCandles: (timeframe: string, candles: Array<{open: number, high: number, low: number, close: number, volume: number, timestamp: number}>, now?: number, opts?: {boundaryInclusive?: boolean, seededAsOf?: number}) => void, getCurrentCandle: (timeframe: string) => {open: number, high: number, low: number, close: number, volume: number, timestamp: number} | null}}
 */
const createCandleAggregator = () => {
  /** @type {Record<string, Array<{open: number, high: number, low: number, close: number, volume: number, timestamp: number}>>} */
  const buffers = {};
  /** @type {Record<string, {open: number, high: number, low: number, close: number, volume: number, timestamp: number} | null>} */
  const current = {};
  // Volume of the in-progress 1m bucket as it appeared in the most recent 1m REST seed.
  // Used to net out the boundary minute when a directly-fetched higher-timeframe REST
  // seed (which already includes it) later has that 1m bucket rolled up. Captured from
  // the SEED (not live current['1m']) on purpose: live ticks carry ticker volume — e.g.
  // 24h rolling volume (server.js) — which is not comparable to per-bucket REST volume,
  // so subtracting it would clamp the higher-tf seed to zero (issue #145).
  /** @type {{timestamp: number, volume: number} | null} */
  let boundary1mSeed = null;
  // Exchange timestamps of the earliest/latest trade that set open/close on current['1m']
  // and on the most recently finalized 1m candle, so out-of-order trades cannot overwrite
  // close with an older print or lose a late trade from the just-finalized minute.
  let cur1mOpenTs = Infinity;
  let cur1mCloseTs = -Infinity;
  let last1mOpenTs = Infinity;
  let last1mCloseTs = -Infinity;

  for (const tf of TIMEFRAME_KEYS) {
    buffers[tf] = [];
    current[tf] = null;
  }

  /**
   * Push a completed candle into the ring buffer for a timeframe
   * @param {string} tf - Timeframe key
   * @param {{open: number, high: number, low: number, close: number, volume: number, timestamp: number}} candle
   */
  const pushCandle = (tf, candle) => {
    const buf = buffers[tf];
    const tail = buf[buf.length - 1];
    if (tail && tail.timestamp === candle.timestamp) {
      // Replace rather than append — never emit two candles with the same
      // timestamp (issue #145 backstop; the primary fix promotes the in-progress
      // seeded bucket to `current` in seedCandles, but this guards any seed that
      // bypasses that path).
      buf[buf.length - 1] = candle;
    } else {
      buf.push(candle);
    }
    const max = TIMEFRAMES[tf].maxCandles;
    if (buf.length > max) {
      buf.splice(0, buf.length - max);
    }
  };

  /**
   * Try to aggregate a newly completed 1m candle into higher timeframes
   * @param {{open: number, high: number, low: number, close: number, volume: number, timestamp: number}} oneMinCandle
   * @returns {string[]} List of timeframes that completed a candle
   */
  const aggregateUp = (oneMinCandle) => {
    const completed = [];

    for (const tf of TIMEFRAME_KEYS) {
      if (tf === '1m') continue;

      const intervalMs = TIMEFRAMES[tf].intervalMs;
      const candleStart = floorTimestamp(oneMinCandle.timestamp, intervalMs);
      const cur = current[tf];
      let flushed = false;

      if (!cur || cur.timestamp !== candleStart) {
        // New candle period started - finalize old one if exists
        if (cur) {
          pushCandle(tf, cur);
          completed.push(tf);
          flushed = true;
        }
        current[tf] = newCandle(oneMinCandle.open, candleStart, oneMinCandle.volume);
        const c = current[tf];
        c.high = oneMinCandle.high;
        c.low = oneMinCandle.low;
        c.close = oneMinCandle.close;
      } else {
        // Update existing candle
        if (oneMinCandle.high > cur.high) cur.high = oneMinCandle.high;
        if (oneMinCandle.low < cur.low) cur.low = oneMinCandle.low;
        cur.close = oneMinCandle.close;
        cur.volume += oneMinCandle.volume;
      }

      // Emit the higher-TF bucket immediately on its closing 1m bar (zero lag).
      const active = current[tf];
      if (active && oneMinCandle.timestamp + TIMEFRAMES['1m'].intervalMs === active.timestamp + intervalMs) {
        pushCandle(tf, active);
        current[tf] = null;
        if (!flushed) completed.push(tf);
      }
    }

    return completed;
  };

  /**
   * Fold an out-of-order late trade into the just-finalized 1m candle and any
   * containing higher-timeframe candle without rewinding current['1m'].
   * @param {number} price
   * @param {number} timestamp
   * @param {number} volume
   * @param {number} candleStart
   */
  const amendLastCompletedMinute = (price, timestamp, volume, candleStart) => {
    const buf1m = buffers['1m'];
    const idx1m = buf1m.length - 1;
    const prev1m = idx1m >= 0 ? buf1m[idx1m] : null;
    if (!prev1m || prev1m.timestamp !== candleStart) return;

    const openUpdated = timestamp < last1mOpenTs;
    const closeUpdated = timestamp >= last1mCloseTs;
    const next1m = {
      ...prev1m,
      open: openUpdated ? price : prev1m.open,
      high: Math.max(prev1m.high, price),
      low: Math.min(prev1m.low, price),
      close: closeUpdated ? price : prev1m.close,
      volume: prev1m.volume + volume,
    };
    if (openUpdated) last1mOpenTs = timestamp;
    if (closeUpdated) last1mCloseTs = timestamp;
    buf1m[idx1m] = next1m;

    const minuteMs = TIMEFRAMES['1m'].intervalMs;
    for (const tf of TIMEFRAME_KEYS) {
      if (tf === '1m') continue;
      const intervalMs = TIMEFRAMES[tf].intervalMs;
      const higherStart = floorTimestamp(candleStart, intervalMs);
      const curHigher = current[tf];
      if (curHigher && curHigher.timestamp === higherStart) {
        if (price > curHigher.high) curHigher.high = price;
        if (price < curHigher.low) curHigher.low = price;
        curHigher.volume += volume;
        if (openUpdated && candleStart === higherStart) curHigher.open = next1m.open;
        if (closeUpdated) curHigher.close = next1m.close;
        continue;
      }
      const buf = buffers[tf];
      const idx = buf.length - 1;
      const prevHigher = idx >= 0 ? buf[idx] : null;
      if (prevHigher && prevHigher.timestamp === higherStart) {
        const isClosingMinute = candleStart + minuteMs === higherStart + intervalMs;
        buf[idx] = {
          ...prevHigher,
          open: (openUpdated && candleStart === higherStart) ? next1m.open : prevHigher.open,
          high: Math.max(prevHigher.high, price),
          low: Math.min(prevHigher.low, price),
          close: (closeUpdated && isClosingMinute) ? next1m.close : prevHigher.close,
          volume: prevHigher.volume + volume,
        };
      }
    }
  };

  /**
   * Process a price tick and build candles
   * @param {number} price - Current price
   * @param {number} timestamp - Tick timestamp (ms)
   * @param {number} [volume=0] - Tick volume
   * @returns {string[]} List of timeframes that completed a new candle
   */
  const processTick = (price, timestamp, volume = 0) => {
    const completedTimeframes = [];
    const intervalMs = TIMEFRAMES['1m'].intervalMs;
    const candleStart = floorTimestamp(timestamp, intervalMs);
    const cur1m = current['1m'];
    // Never rewind current['1m'] backwards when an out-of-order late trade lands
    // from an already-finalized minute; fold it into the just-finalized bar if it matches.
    if (cur1m && candleStart < cur1m.timestamp) {
      amendLastCompletedMinute(price, timestamp, volume, candleStart);
      return completedTimeframes;
    }

    if (!cur1m || cur1m.timestamp !== candleStart) {
      // New 1m candle - finalize old one
      if (cur1m) {
        pushCandle('1m', cur1m);
        last1mOpenTs = cur1mOpenTs;
        last1mCloseTs = cur1mCloseTs;
        completedTimeframes.push('1m');
        // Aggregate the completed 1m candle into higher timeframes
        const higherCompleted = aggregateUp(cur1m);
        completedTimeframes.push(...higherCompleted);
      }
      current['1m'] = newCandle(price, candleStart, volume);
      cur1mOpenTs = timestamp;
      cur1mCloseTs = timestamp;
    } else {
      // Update current 1m candle in exchange-timestamp order for open/close
      if (price > cur1m.high) cur1m.high = price;
      if (price < cur1m.low) cur1m.low = price;
      if (timestamp < cur1mOpenTs) {
        cur1m.open = price;
        cur1mOpenTs = timestamp;
      }
      if (timestamp >= cur1mCloseTs) {
        cur1m.close = price;
        cur1mCloseTs = timestamp;
      }
      cur1m.volume += volume;
    }

    return completedTimeframes;
  };

  /**
   * Append a finished 1m candle (e.g. built from an external 1m feed) and roll it up
   * into the higher timeframes through the same path as live ticks. Candles at or before
   * the last completed 1m timestamp are ignored. A skipped minute leaves no bar.
   * @param {{timestamp: number, open: number, high: number, low: number, close: number, volume: number}} candle
   * @returns {string[]} List of timeframes that completed a candle
   */
  const pushMinute = (candle) => {
    const buf = buffers['1m'];
    const tail = buf[buf.length - 1];
    if (tail && candle.timestamp <= tail.timestamp) return [];
    const minute = {
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
      volume: candle.volume,
      timestamp: candle.timestamp,
    };
    pushCandle('1m', minute);
    last1mOpenTs = minute.timestamp;
    last1mCloseTs = minute.timestamp + TIMEFRAMES['1m'].intervalMs - 1;
    return aggregateUp(minute);
  };

  /**
   * Get completed candles for a timeframe (oldest first)
   * @param {string} timeframe - Timeframe key (1m, 3m, 5m, 15m, 1h)
   * @returns {Array<{open: number, high: number, low: number, close: number, volume: number, timestamp: number}>}
   */
  const getCandles = (timeframe) => {
    if (!TIMEFRAMES[timeframe]) return [];
    return [...buffers[timeframe]];
  };

  /**
   * Get the current in-progress candle for a timeframe
   * @param {string} timeframe
   * @returns {{open: number, high: number, low: number, close: number, volume: number, timestamp: number} | null}
   */
  const getCurrentCandle = (timeframe) => {
    if (!current[timeframe]) return null;
    return { ...current[timeframe] };
  };

  /**
   * Seed historical candles for a timeframe (e.g., on startup from exchange API)
   * @param {string} timeframe - Timeframe key
   * @param {Array<{open: number, high: number, low: number, close: number, volume: number, timestamp: number}>} candles - Oldest first
   * @param {number} [now=Date.now()] - Current time, used to detect the in-progress bucket
   * @param {{boundaryInclusive?: boolean, seededAsOf?: number}} [opts] - `boundaryInclusive: true` marks a
   *   directly-fetched seed whose in-progress higher-timeframe candle already includes the
   *   live 1m boundary bucket's partial volume (see the deduction below). Derived seeds —
   *   built from already-completed candles — must leave this false. `seededAsOf` records
   *   when a 1m REST seed was fetched so older late trades do not overwrite the REST close.
   */
  const seedCandles = (timeframe, candles, now = Date.now(), { boundaryInclusive = false, seededAsOf } = {}) => {
    if (!TIMEFRAMES[timeframe] || !candles?.length) return;
    const { maxCandles, intervalMs } = TIMEFRAMES[timeframe];
    const seeded = candles.slice(-maxCandles);
    // The seed fetch usually includes the still-open bucket as a partial candle.
    // Promote it to `current` (instead of leaving it in the completed buffer) so
    // live ticks continue that same candle — otherwise aggregation starts a fresh
    // candle for the same timestamp and emits a duplicate at the seed/live
    // boundary, and the live candle under-reports ticks before service start
    // (issue #145).
    const newest = seeded[seeded.length - 1];
    const isInProgress = !!newest && newest.timestamp === floorTimestamp(now, intervalMs);
    // seedAll() runs non-blocking after the live tick listener is wired (server.js),
    // so ticks may have already built current[tf] while this fetch was pending. Never
    // destroy that live in-progress candle (issue #145).
    const existing = current[timeframe];
    if (isInProgress) {
      const promoted = { ...newest };
      // A directly-fetched higher-timeframe seed already aggregates the in-progress 1m
      // bucket's volume up to fetch time. aggregateUp later rolls the FULL 1m candle into
      // this same candle, so deduct the boundary minute now to avoid counting it twice
      // (which spikes volume-derived signals). Use the 1m REST SEED's volume (captured
      // below) — the same data source as this higher-tf REST seed, hence comparable — NOT
      // live current['1m'].volume, which carries non-comparable ticker volume (24h rolling,
      // per server.js) that would clamp the seed to zero. Only volume double-counts (roll-up
      // uses max/min/overwrite for high/low/close); derived seeds exclude the boundary
      // minute and pass boundaryInclusive=false. (issue #145)
      // Only deduct when the seeded boundary minute is STILL the in-progress 1m bucket:
      // that's exactly when aggregateUp will later roll its full volume into this candle.
      // If live ticks already advanced 1m to a newer minute (seeding spanned a minute
      // boundary), the seeded minute has already rolled up — deducting it would subtract
      // an already-counted minute and undercount the higher timeframe.
      if (boundaryInclusive && timeframe !== '1m' && boundary1mSeed &&
          current['1m'] && current['1m'].timestamp === boundary1mSeed.timestamp &&
          floorTimestamp(boundary1mSeed.timestamp, intervalMs) === promoted.timestamp) {
        promoted.volume = Math.max(0, promoted.volume - boundary1mSeed.volume);
      }
      buffers[timeframe] = seeded.slice(0, -1);
      if (!existing || existing.timestamp < promoted.timestamp) {
        // No live candle yet (the common case), or it's older than the seed's bucket —
        // promote the seed snapshot.
        current[timeframe] = promoted;
        if (timeframe === '1m') {
          cur1mOpenTs = promoted.timestamp;
          cur1mCloseTs = Number.isFinite(seededAsOf) ? /** @type {number} */ (seededAsOf) : promoted.timestamp;
        }
      } else if (existing.timestamp === promoted.timestamp) {
        // Same in-progress bucket built by ticks during the non-blocking seed: keep the
        // live candle (its close is newest) but fold in the seed's TRUE bucket open
        // (earliest) and extremes. Take the seed's per-bucket REST volume outright, NOT
        // max(): the seed covers the full bucket [bucket-start, fetch] — a superset of the
        // live partial's [service-start, now] — so it's the authoritative bucket volume,
        // and the live value may be non-comparable ticker volume (24h rolling, per
        // server.js) that max() would wrongly preserve (issue #145; see issue #161).
        existing.open = promoted.open;
        existing.high = Math.max(existing.high, promoted.high);
        existing.low = Math.min(existing.low, promoted.low);
        existing.volume = promoted.volume;
        if (timeframe === '1m') cur1mOpenTs = promoted.timestamp;
      }
      // else: live already advanced past the seed's bucket — keep it untouched.
    } else {
      buffers[timeframe] = seeded;
      // Seed carries no in-progress bucket (its newest candle is completed). Keep a live
      // current ONLY if it's newer than that newest completed seed — i.e. genuinely the
      // open bucket the seed didn't cover. A live current at/before the newest completed
      // seed overlaps seeded data (e.g. the fetch crossed a candle boundary after ticks
      // started the partial); clear it so the backstop doesn't later replace the complete
      // seeded candle with the live partial (issue #145).
      if (!existing || existing.timestamp <= newest.timestamp) {
        current[timeframe] = null;
        if (timeframe === '1m') {
          cur1mOpenTs = Infinity;
          cur1mCloseTs = -Infinity;
        }
      }
    }
    // Record the 1m REST boundary volume from THIS seed so later higher-tf seeds can
    // deduct it (comparable REST value, immune to live ticker-volume corruption), and
    // pin the completed 1m tail timestamps so late trades cannot rewrite its REST open/close.
    if (timeframe === '1m') {
      const tail = buffers['1m'][buffers['1m'].length - 1];
      if (tail) {
        last1mOpenTs = tail.timestamp;
        last1mCloseTs = tail.timestamp + TIMEFRAMES['1m'].intervalMs;
      } else {
        last1mOpenTs = Infinity;
        last1mCloseTs = -Infinity;
      }
      boundary1mSeed = isInProgress ? { timestamp: newest.timestamp, volume: newest.volume } : null;
    }
  };

  return { processTick, pushMinute, getCandles, seedCandles, getCurrentCandle };
};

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
 * Aggregate source candles into larger timeframe buckets by floor-aligning timestamps.
 * Input order does not matter (Coinbase and Gemini answer newest-first) and the source
 * bars are not modified.
 * @param {Array<{open: number, high: number, low: number, close: number, volume: number, timestamp: number}>} sourceCandles
 * @param {number} targetIntervalMs
 * @returns {Array<{open: number, high: number, low: number, close: number, volume: number, timestamp: number}>} Oldest first
 */
const aggregateCandles = (sourceCandles, targetIntervalMs) => {
  if (!sourceCandles?.length) return [];
  const buckets = new Map();
  // Oldest first, so a bucket takes its first bar's open and its last bar's close.
  for (const c of [...sourceCandles].sort((a, b) => a.timestamp - b.timestamp)) {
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
  return [...buckets.values()];
};

/** Window behind the live volatility metrics: 4 h of 1-minute candles (#2913). */
const METRICS_WINDOW_SEC = 14400;
/** A warm refresh re-reads this far behind the newest held bar, to replace the forming one. */
const METRICS_OVERLAP_SEC = 180;
/** A newest bar older than this is refetched as a whole window. */
const METRICS_MAX_LAG_MS = 300_000;

/**
 * @param {{timestamp: number}[]} bars - Oldest first
 * @param {number} barMs
 * @returns {boolean} No bar is missing between them
 */
const isUnbroken = (bars, barMs) => bars.every((c, i) => i === 0 || c.timestamp - bars[i - 1].timestamp <= barMs);

/**
 * Held bars with a freshly read tail merged in, or null when the two do not connect.
 * The tail must re-read the newest held bar: otherwise its unfinished close stays in
 * use, and an empty or older-only reply would pass the held bars off as a fresh read.
 * @template {{timestamp: number}} T
 * @param {T[]} held - Oldest first, not empty
 * @param {T[]} tail - Any order
 * @param {number} barMs
 * @returns {T[] | null} Oldest first
 */
const joinTail = (held, tail, barMs) => {
  const newest = held[held.length - 1].timestamp;
  if (!tail.some(c => c.timestamp === newest)) return null;
  const merged = upsertCandles(held, tail);
  return isUnbroken(merged.filter(c => c.timestamp >= newest), barMs) ? merged : null;
};

/**
 * A rolling 4 h window of 1-minute candles for one fund, for the live volatility
 * metrics. The first refresh reads the whole window; later ones read only the tail
 * and fall back to the whole window when the tail does not join up with what is held.
 * Only a whole, unbroken window is held, so a short reply is asked for again on the
 * next refresh instead of shortening the metrics for hours. The 5-minute candles are
 * derived from the same bars.
 */
const createRollingCandleWindow = () => {
  /** @type {import('../types').Candle[]} */
  let bars = [];
  /** @type {{adapter: object, productId: string} | null} */
  let source = null;
  let generation = 0;

  /** Forget the held bars (engine / service stop). A fetch in flight is not stored. */
  const reset = () => {
    bars = [];
    source = null;
    generation += 1;
  };

  /**
   * Both arrays are copies, oldest first, and empty when the exchange returned nothing
   * or reset() ran during the fetch. A failed fetch rejects and leaves the held window
   * untouched.
   * @param {{getCandles: (productId: string, start: number, end: number, granularity: string) => Promise<import('../types').Candle[]>, closedCandlesOnly?: boolean}} adapter
   * @param {string} productId
   * @returns {Promise<{candles1m: import('../types').Candle[], candles5m: import('../types').Candle[]}>}
   */
  const refresh = async (adapter, productId) => {
    if (source?.adapter !== adapter || source?.productId !== productId) {
      reset();
      source = { adapter, productId };
    }
    const run = generation;
    const held = bars;
    const now = Math.floor(Date.now() / 1000);
    const windowStart = now - METRICS_WINDOW_SEC;

    /** @param {number} start */
    const fetchFrom = async (start) => {
      const result = await adapter.getCandles(productId, start, now, 'ONE_MINUTE');
      // Gemini ignores start/end and returns its whole history, so trim here.
      return Array.isArray(result) ? upsertCandles([], result.filter(c => c.timestamp >= start * 1000)) : [];
    };

    /** @type {import('../types').Candle[] | null} */
    let next = null;
    const newest = held[held.length - 1]?.timestamp;
    if (newest !== undefined && now * 1000 - newest <= METRICS_MAX_LAG_MS) {
      const tail = await fetchFrom(Math.max(windowStart, Math.floor(newest / 1000) - METRICS_OVERLAP_SEC));
      // No tail is no news: report nothing rather than recompute from the held bars.
      // After a stop, do not go on to ask for the whole window.
      if (!tail.length || run !== generation) return { candles1m: [], candles5m: [] };
      next = joinTail(held, tail, TIMEFRAMES['1m'].intervalMs)?.filter(c => c.timestamp >= windowStart * 1000) ?? null;
    }
    next ??= await fetchFrom(windowStart);
    // A run that outlived a stop must not overwrite what the next run computed.
    if (run !== generation) return { candles1m: [], candles5m: [] };
    // Whole: it reaches back to the window start (give or take a minute) without holes.
    const reachesStart = next.length > 0
      && next[0].timestamp < windowStart * 1000 + 2 * TIMEFRAMES['1m'].intervalMs;
    if (reachesStart && isUnbroken(next, TIMEFRAMES['1m'].intervalMs)) bars = next;

    const fiveMinutes = TIMEFRAMES['5m'].intervalMs;
    // Matching each exchange's own 5m query: it starts at the first bucket opening
    // inside the window, and a closed-bars-only feed omits the unfinished bucket.
    const closedUntil = adapter.closedCandlesOnly && next.length
      ? next[next.length - 1].timestamp + TIMEFRAMES['1m'].intervalMs
      : Infinity;

    return {
      candles1m: next.map(c => ({ ...c })),
      candles5m: aggregateCandles(next, fiveMinutes)
        .filter(c => c.timestamp >= windowStart * 1000 && c.timestamp + fiveMinutes <= closedUntil),
    };
  };

  return { refresh, reset };
};

module.exports = {
  createCandleAggregator,
  createRollingCandleWindow,
  aggregateCandles,
  upsertCandles,
  joinTail,
  isUnbroken,
  floorTimestamp,
  TIMEFRAMES,
  TIMEFRAME_KEYS,
};
