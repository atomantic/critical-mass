// @ts-check
'use strict';

/**
 * UpDown candles on the Crypto.com BTC index, with Crypto.com BTC_USD trade volume.
 * Same contract as the shared candle cache: completed candles only, the timeframes
 * and buffer caps of candle-aggregator.js.
 *
 * Minutes finalize in order, 2s after they end, bucketed by exchange time:
 * - OHLC from the index values when there are at least 30, else from the BTC_USD
 *   REST candle, flagged `substitute`.
 * - Volume from the trades when the trade socket covered the whole minute (and we
 *   were subscribed for all of it), else from the REST candle.
 * - A minute that needs its REST candle and still has none 2 minutes after it ends
 *   is a gap: it is left out, and later minutes wait at most that long.
 *
 * Seeded like candle-cache.js: BTC_USD REST candles at the Coinbase seed depths,
 * promoted in-progress buckets with the boundary minute netted out, then the
 * derived timeframes. A seeded bucket whose every minute was recorded from the
 * index (data/btc-feed/index-*.jsonl, at least 30 samples) takes its OHLC from
 * those minutes and keeps the REST volume. Seeded minutes without one are BTC_USD
 * prices and are flagged `substitute`.
 */

const path = require('path');
const { createCandleAggregator, TIMEFRAME_KEYS } = require('../candle-aggregator');
const { seedDerivedTimeframes } = require('../candle-cache');
const {
  MINUTE_MS, DAY_MS, CRYPTOCOM_SEED_TIMEFRAMES: SEEDED, MIN_INDEX_VALUES, FINALIZE_DELAY_MS, GIVE_UP_MS,
  FETCH_INTERVAL_MS, SEED_RETRY_MS, POLL_MS, MAX_PAGE, floorMinute, fetchBtcUsd,
  listRecordedIndexFiles, readRecordedIndexFile, accumulateIndexSample,
} = require('./cryptocom-index-io');

/** 1m first: the higher seeds net out the boundary minute it records. */
const SEED_TFS = /** @type {Array<keyof typeof SEEDED>} */ (Object.keys(SEEDED));
/**
 * The btc-feed watchdog calls the trade socket stalled 30s after its last trade and backdates
 * the outage. A minute whose last trade came more than 28s before its end is held until that
 * verdict is in (last trade + 30s + 2s) before its coverage is trusted.
 */
const QUIET_MS = 28_000;
const STALL_MS = 30_000;
/** A failed seed retries after 30s, doubling per failure to 15 min, back to 30s once one succeeds. */
const SEED_RETRY_MAX_MS = 15 * 60_000;
/** A seeded timeframe needs at least this share of its bars, or the attempt fails. */
const MIN_SEED_SHARE = 0.9;
const STATUS_MINUTES = 60;
/** Index and trades kept before seeding; the seed covers anything older. */
const UNSEEDED_KEEP_MS = 5 * MINUTE_MS;

/** @typedef {import('./cryptocom-index-io').Candle} Candle */
/** @typedef {import('./cryptocom-index-io').IndexMinute} IndexMinute */
/** @typedef {{open: number, high: number, low: number, close: number, openTs: number, closeTs: number, count: number}} RecordedBucket */

/**
 * The index recorder puts each minute in its UTC day file. Fold each deduplicated day
 * into the fetched seed windows, counting all valid minutes read.
 *
 * Only the UTC days the intraday seeds reach are read (about 10 for the 1h seed's 220
 * hours), never the 1d seed's year: index files are never pruned, and a year of them is
 * ~525,600 rows to parse on every boot. A daily bucket before that keeps its BTC_USD OHLC.
 * @param {string} dir
 * @param {Candle[][]} fetched
 */
const readRecordedBuckets = async (dir, fetched) => {
  const windows = SEED_TFS.map((tf, i) => {
    const span = SEEDED[tf][0];
    const candles = fetched[i];
    return {
      span,
      from: candles[0].timestamp,
      until: candles[candles.length - 1].timestamp + span,
      buckets: /** @type {Map<number, RecordedBucket>} */ (new Map()),
    };
  });
  const intradayFrom = Math.min(...windows.filter((window) => window.span < DAY_MS).map((window) => window.from));
  const from = Math.floor(intradayFrom / DAY_MS) * DAY_MS;
  let recordedMinutes = 0;
  for (const name of (await listRecordedIndexFiles(dir, from)).sort()) {
    const day = await readRecordedIndexFile(path.join(dir, name), from);
    recordedMinutes += day.size;
    for (const { t, open, high, low, close } of day.values()) {
      for (const window of windows) {
        if (t < window.from || t >= window.until) continue;
        const timestamp = Math.floor(t / window.span) * window.span;
        const bucket = window.buckets.get(timestamp);
        if (!bucket) {
          window.buckets.set(timestamp, { open, high, low, close, openTs: t, closeTs: t, count: 1 });
          continue;
        }
        if (t < bucket.openTs) {
          bucket.open = open;
          bucket.openTs = t;
        }
        if (t > bucket.closeTs) {
          bucket.close = close;
          bucket.closeTs = t;
        }
        if (high > bucket.high) bucket.high = high;
        if (low < bucket.low) bucket.low = low;
        bucket.count++;
      }
    }
  }
  return { buckets: windows.map((window) => window.buckets), recordedMinutes };
};

/**
 * Seeded buckets with every minute recorded take the recorded OHLC; volume stays REST.
 * @param {Candle[]} candles
 * @param {number} span
 * @param {Map<number, RecordedBucket> | undefined} buckets
 */
const withRecorded = (candles, span, buckets) => {
  return candles.map((c) => {
    const b = buckets?.get(c.timestamp);
    return b?.count === span / MINUTE_MS ? { ...c, open: b.open, high: b.high, low: b.low, close: b.close } : c;
  });
};

/**
 * @param {{
 *   subscribeIndex: (fn: (s: {value: number, timestamp: number}) => void) => () => void,
 *   subscribeTrades: (fn: (t: {price: number, qty: number, side: 'buy'|'sell', timestamp: number, id: string}) => void) => () => void,
 *   getTradeCoverage: (minuteStart: number) => boolean,
 *   DATA_DIR?: string,
 *   fetchCandles?: (tf: keyof typeof SEEDED, opts: {count: number, endTs: number}) => Promise<Candle[]>,
 *   now?: () => number,
 *   logger: {info: Function, warn: Function},
 * }} deps
 */
const createCryptocomCandles = ({ subscribeIndex, subscribeTrades, getTradeCoverage, DATA_DIR = '', fetchCandles = fetchBtcUsd, now = Date.now, logger }) => {
  /** @type {ReturnType<typeof createCandleAggregator> | null} set once every timeframe is seeded */
  let agg = null;
  /** @type {Map<number, IndexMinute>} */
  const live = new Map();
  /** @type {Map<number, {qty: number, ids: Set<string>, last: number}>} trade volume by minute; ids drop replayed trades */
  const trades = new Map();
  /** @type {Map<number, Candle>} REST 1m candles fetched for minutes still waiting */
  const rest = new Map();
  /** 1m timestamps in the buffer whose OHLC is BTC_USD, not the index. */
  const substitutes = new Set();
  /** @type {Array<'index' | 'substitute' | 'gap'>} the last 60 finalized minutes */
  let outcomes = [];
  /** @type {{value: number, at: number} | null} */
  let lastPrice = null;
  /** Next minute to finalize. */
  let next = 0;
  let subscribedAt = 0;
  let lastSeedAt = -Infinity;
  let seedFailures = 0;
  let lastFetchAt = -Infinity;
  /** Exchange time of the last trade in minutes already settled or dropped. */
  let lastTradeTs = -Infinity;
  let running = false;
  let generation = 0;
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  /** @type {Array<() => void>} */
  let unsubscribes = [];
  /** @type {Promise<void> | null} */
  let polling = null;

  /** @param {{value: number, timestamp: number}} sample */
  const onIndex = ({ value, timestamp }) => {
    if (!Number.isFinite(value) || !Number.isFinite(timestamp)) return;
    lastPrice = { value, at: now() };
    accumulateIndexSample(live, value, timestamp, agg ? next : -Infinity);
  };

  /** @param {{qty: number, timestamp: number, id: string}} trade */
  const onTrade = ({ qty, timestamp, id }) => {
    if (!(qty > 0) || !Number.isFinite(timestamp)) return;
    const t = floorMinute(timestamp);
    if (agg && t < next) return;
    let m = trades.get(t);
    if (!m) trades.set(t, m = { qty: 0, ids: new Set(), last: -Infinity });
    // The socket replays recent trades after every (re)connect.
    if (m.ids.has(id)) return;
    m.ids.add(id);
    m.qty += qty;
    m.last = Math.max(m.last, timestamp);
  };

  /** @param {number} t */
  const forgetTrades = (t) => {
    const m = trades.get(t);
    if (m) lastTradeTs = Math.max(lastTradeTs, m.last);
    trades.delete(t);
  };

  /** Forget index, trades and REST candles for minutes before `t`. */
  const dropBefore = (t) => {
    for (const key of trades.keys()) if (key < t) forgetTrades(key);
    for (const map of [live, rest]) for (const key of map.keys()) if (key < t) map.delete(key);
  };

  /** @param {() => Promise<Candle[]>} request */
  const quietly = async (request) => {
    try {
      return await request();
    } catch (err) {
      logger.warn(`⚠️ 🕯️ BTC_USD candle request failed: ${err.message}`, { action: 'cryptocom-candles-fetch', error: err.message });
      return [];
    }
  };

  const seedRetryMs = () => Math.min(SEED_RETRY_MS * 2 ** Math.max(0, seedFailures - 1), SEED_RETRY_MAX_MS);

  /** Fetch all five timeframes and seed them against one instant, as candle-cache.js does. */
  const seed = async (mine) => {
    const startedAt = now();
    if (startedAt - lastSeedAt < seedRetryMs()) return;
    lastSeedAt = startedAt;
    /** Request failures, collected for one warning per attempt. @type {Set<string>} */
    const errors = new Set();
    const fetched = await Promise.all(SEED_TFS.map((tf) => fetchCandles(tf, { count: SEEDED[tf][1], endTs: startedAt }).catch((err) => {
      errors.add(err.message);
      return /** @type {Candle[]} */ ([]);
    })));
    if (mine !== generation) return;
    const short = SEED_TFS.map((tf, i) => ({ tf, got: fetched[i].length, wanted: SEEDED[tf][1] }))
      .filter(({ got, wanted }) => got < wanted * MIN_SEED_SHARE);
    if (short.length) {
      seedFailures++;
      const failed = errors.size ? ` (${[...errors].join('; ')})` : '';
      logger.warn(`⚠️ 🕯️ Crypto.com candles short: ${short.map(({ tf, got, wanted }) => `${tf} ${got}/${wanted}`).join(', ')}${failed}; retrying in ${seedRetryMs() / 1000}s`, { action: 'cryptocom-candles-seed', short, errors: [...errors] });
      return;
    }
    const at = now();
    // A minute that ended mid-fetch is complete in some seeds and in progress in others.
    if (floorMinute(at) !== floorMinute(startedAt)) {
      lastSeedAt = -Infinity;
      return;
    }
    let recorded;
    try {
      recorded = await readRecordedBuckets(path.join(DATA_DIR, 'btc-feed'), fetched);
    } catch (err) {
      logger.warn(`⚠️ 🕯️ Recorded index minutes could not be read: ${err.message}`, { action: 'cryptocom-candles-seed', error: err.message });
    }
    if (mine !== generation) return;
    const seeded = createCandleAggregator();
    SEED_TFS.forEach((tf, i) => seeded.seedCandles(tf, withRecorded(fetched[i], SEEDED[tf][0], recorded?.buckets[i]), at, { boundaryInclusive: true }));
    seedDerivedTimeframes(seeded, at);
    const seededMinutes = seeded.getCandles('1m');
    if (!seededMinutes.length) return;
    const recorded1m = recorded?.buckets[0];
    for (const c of seededMinutes) if (recorded1m?.get(c.timestamp)?.openTs !== c.timestamp) substitutes.add(c.timestamp);
    agg = seeded;
    seedFailures = 0;
    next = seededMinutes[seededMinutes.length - 1].timestamp + MINUTE_MS;
    dropBefore(next);
    logger.info(`ℹ️ 🕯️ Crypto.com candles seeded; live from ${new Date(next).toISOString()}`, { action: 'cryptocom-candles-seed', next, recordedMinutes: recorded?.recordedMinutes ?? 0 });
  };

  /** @param {number} t @param {'index' | 'substitute' | 'gap'} outcome */
  const settle = (t, outcome) => {
    outcomes.push(outcome);
    if (outcomes.length > STATUS_MINUTES) outcomes.shift();
    live.delete(t);
    forgetTrades(t);
    rest.delete(t);
    next = t + MINUTE_MS;
    const oldest = /** @type {ReturnType<typeof createCandleAggregator>} */ (agg).getCandles('1m')[0]?.timestamp ?? next;
    for (const s of substitutes) if (s < oldest) substitutes.delete(s);
  };

  /** Finalize due minutes in order. Returns whether one waits for its REST candle. */
  const finalizeDue = () => {
    const minuteAgg = /** @type {ReturnType<typeof createCandleAggregator>} */ (agg);
    const at = now();
    while (at >= next + MINUTE_MS + FINALIZE_DELAY_MS) {
      const t = next;
      const index = live.get(t);
      const fromIndex = Boolean(index && index.n >= MIN_INDEX_VALUES);
      const covered = t >= subscribedAt && getTradeCoverage(t);
      // A quiet minute may be a stall the watchdog has not called yet: ask again once it has.
      const lastTrade = trades.get(t)?.last ?? lastTradeTs;
      if (covered && lastTrade < t + MINUTE_MS - QUIET_MS && at < lastTrade + STALL_MS + FINALIZE_DELAY_MS) return false;
      const candle = rest.get(t);
      if (!(fromIndex && covered) && !candle) {
        if (at < t + MINUTE_MS + GIVE_UP_MS) return true;
        logger.warn(`⚠️ 🕯️ Crypto.com minute ${new Date(t).toISOString()} has no ${fromIndex ? 'volume' : 'price'}: left out`, { action: 'cryptocom-candles-gap', minute: t });
        settle(t, 'gap');
        continue;
      }
      const ohlc = /** @type {IndexMinute | Candle} */ (fromIndex ? index : candle);
      minuteAgg.pushMinute({
        timestamp: t, open: ohlc.open, high: ohlc.high, low: ohlc.low, close: ohlc.close,
        volume: covered ? trades.get(t)?.qty ?? 0 : /** @type {Candle} */ (candle).volume,
      });
      if (!fromIndex) substitutes.add(t);
      settle(t, fromIndex ? 'index' : 'substitute');
    }
    return false;
  };

  /** REST 1m candles from the waiting minute on; one fetched before it was due is unfinished. */
  const fetchRest = async (mine) => {
    const asked = now();
    if (asked - lastFetchAt < FETCH_INTERVAL_MS) return;
    lastFetchAt = asked;
    const count = Math.min(MAX_PAGE, Math.round((floorMinute(asked) - next) / MINUTE_MS) + 2);
    const fetched = await quietly(() => fetchCandles('1m', { count, endTs: asked }));
    if (mine !== generation) return;
    for (const c of fetched) if (c.timestamp >= next && c.timestamp + MINUTE_MS + FINALIZE_DELAY_MS <= asked) rest.set(c.timestamp, c);
  };

  const run = async () => {
    const mine = generation;
    if (!agg) {
      dropBefore(floorMinute(now()) - UNSEEDED_KEEP_MS);
      await seed(mine);
    }
    if (mine !== generation || !agg) return;
    if (!finalizeDue()) return;
    await fetchRest(mine);
    if (mine === generation) finalizeDue();
  };

  /** Advance once; calls made while one is running share it. */
  const poll = () => {
    if (!running) return Promise.resolve();
    if (!polling) {
      const current = run().finally(() => { if (polling === current) polling = null; });
      polling = current;
    }
    return polling;
  };

  /** @param {{timer?: boolean}} [options] */
  const start = ({ timer: useTimer = true } = {}) => {
    if (running) return;
    running = true;
    subscribedAt = now();
    unsubscribes = [subscribeIndex(onIndex), subscribeTrades(onTrade)];
    if (!useTimer) return;
    const tick = () => poll().catch((err) => logger.warn(`⚠️ 🕯️ Crypto.com candles failed: ${err.message}`, { action: 'cryptocom-candles', error: err.message }));
    timer = setInterval(tick, POLL_MS);
    timer.unref?.();
    tick();
  };

  const stop = () => {
    if (!running) return;
    running = false;
    generation++;
    if (timer) clearInterval(timer);
    timer = null;
    for (const unsubscribe of unsubscribes) unsubscribe();
    unsubscribes = [];
    polling = null;
    agg = null;
    live.clear();
    trades.clear();
    rest.clear();
    substitutes.clear();
    outcomes = [];
    lastPrice = null;
    lastSeedAt = -Infinity;
    lastFetchAt = -Infinity;
    lastTradeTs = -Infinity;
  };

  /** @param {string} tf @returns {Candle[]} completed candles, oldest first */
  const getCandles = (tf) => {
    if (!agg) return [];
    const candles = agg.getCandles(tf);
    return tf === '1m' ? candles.map((c) => (substitutes.has(c.timestamp) ? { ...c, substitute: /** @type {true} */ (true) } : c)) : candles;
  };

  const count = (outcome) => outcomes.filter((o) => o === outcome).length;

  return {
    start, stop, poll, getCandles,
    getAllCandles: () => Object.fromEntries(TIMEFRAME_KEYS.map((tf) => [tf, getCandles(tf)])),
    isSeeded: () => agg !== null,
    getLastPrice: () => lastPrice,
    isSubstituteLatest: () => {
      const latest = agg?.getCandles('1m').at(-1);
      return Boolean(latest && substitutes.has(latest.timestamp));
    },
    getStatus: () => ({ seeded: agg !== null, substitutesLastHour: count('substitute'), gapsLastHour: count('gap') }),
  };
};

module.exports = { createCryptocomCandles, fetchBtcUsd };
