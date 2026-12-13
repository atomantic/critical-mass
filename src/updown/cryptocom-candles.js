// @ts-check
'use strict';

/**
 * Candles on the Crypto.com BTC index, with Crypto.com BTC_USD trade volume: the one
 * Crypto.com candle engine. UpDown reads it when its price source is Crypto.com, and the
 * Up dip paper books and operator contract always do. Same contract as the shared candle
 * cache: completed candles only, the timeframes and buffer caps of candle-aggregator.js.
 *
 * Minutes finalize in order, 2s after they end, bucketed by exchange time:
 * - OHLC from the index values when there are at least 30, else from the BTC_USD
 *   REST candle, flagged `substitute`.
 * - Volume from the trades when the trade socket covered the whole minute (and we
 *   were subscribed for all of it), else from the REST candle.
 * - A minute that needs its REST candle and still has none after two minutes of
 *   asking (and at least two minutes after it ended) is a gap: it is left out. Giving
 *   up is not progress, so later minutes do not wait afresh; a poll after a pause (a
 *   wake from sleep) asks afresh for two minutes, and catches up forward, 300 minutes a request.
 * - With a Coinbase witness (`getCoinbaseMinute`), every 1m bar carries `coinbase`:
 *   the extremes Coinbase saw that minute, `{low, high, complete}`, or null when
 *   unknown. An index bar takes it from the gateway's 1s bars. A substitute, which
 *   the Up dip books trust on a bound touch only with Coinbase's word, waits for a
 *   complete one (the 1s bars, else a Coinbase REST candle) until it would be given up on;
 *   Coinbase is asked only for a substitute the 1s bars do not cover.
 *
 * Seeded like candle-cache.js: BTC_USD REST candles at the Coinbase seed depths,
 * promoted in-progress buckets with the boundary minute netted out, then the
 * derived timeframes. A seeded bucket whose every minute was recorded from the
 * index (data/btc-feed/index-*.jsonl, at least 30 samples) takes its OHLC from
 * those minutes and keeps the REST volume. Seeded minutes without one are BTC_USD
 * prices and are flagged `substitute`. With a witness, Coinbase is asked for the seeded
 * minutes too; if it does not answer, `getCandles` serves the seed anyway and
 * `getWitnessedCandles` (the Up dip books, which replay those minutes) waits up to two
 * minutes more for it.
 *
 * After a gap, once no minute is waiting, the buffers are refilled so the indicators
 * do not read old prices as recent. Live bars stay as they were outside the buckets a
 * gap touched: a touched bucket whose every minute is in the 1m buffer again is rebuilt
 * from them, any other takes the exchange's bar. A minute the exchange still omits is
 * asked for again, backing off, until it is older than one 1m request reaches. A book
 * that already stepped past the filled minutes ignores them.
 */

const path = require('path');
const { CANDLE_FETCH_TIMEOUT_MS } = require('../timing-constants');
const { createCandleAggregator, floorTimestamp, TIMEFRAMES, TIMEFRAME_KEYS } = require('../storage/candle-aggregator');
const { seedDerivedTimeframes, aggregateCandles } = require('../storage/candle-cache');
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
const COINBASE_LIMIT = 300;
const COINBASE_URL = 'https://api.coinbase.com/api/v3/brokerage/market/products/BTC-USD/candles?granularity=ONE_MINUTE';

/** @typedef {import('./cryptocom-index-io').Candle} Candle */
/** @typedef {import('./cryptocom-index-io').IndexMinute} IndexMinute */
/** @typedef {{open: number, high: number, low: number, close: number, openTs: number, closeTs: number, count: number}} RecordedBucket */
/** @typedef {{low: number, high: number, complete: boolean}} Witness what Coinbase saw in a minute; a "no" counts only if complete */
/** @typedef {Candle & {coinbase?: Witness | null}} WitnessedCandle a 1m bar as served, with Coinbase's word when the witness is on */

/** Coinbase BTC-USD 1m extremes for minutes from..to inclusive, at most the newest 300; empty on a bad answer. */
const fetchCoinbaseMinutes = async (from, to) => {
  const start = Math.max(from, to - (COINBASE_LIMIT - 1) * MINUTE_MS);
  const res = await fetch(`${COINBASE_URL}&start=${start / 1000}&end=${to / 1000}&limit=${COINBASE_LIMIT}`, { signal: AbortSignal.timeout(CANDLE_FETCH_TIMEOUT_MS) });
  const data = res.ok ? (await res.json())?.candles : null;
  if (!Array.isArray(data)) return [];
  return data
    .map((c) => ({ timestamp: Number(c.start) * 1000, low: parseFloat(c.low), high: parseFloat(c.high) }))
    .filter((c) => [c.timestamp, c.low, c.high].every(Number.isFinite));
};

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
 * One timeframe's bars after a refill: the live ones, except in the buckets a gap
 * touched. A touched bucket whose every minute so far is in `minutes` is rebuilt from
 * them; any other takes the refill seed's bar, if it has one.
 * @param {Candle[]} live the timeframe's bars, the in-progress one last
 * @param {Candle[]} fresh the refill seed's bars for it, the same way
 * @param {number} span
 * @param {Iterable<number>} gaps minutes left out
 * @param {Map<number, Candle>} minutes every 1m bar the refill has, by start
 * @param {number} end the first minute not complete yet
 */
const refillBars = (live, fresh, span, gaps, minutes, end) => {
  const bars = new Map(live.map((c) => [c.timestamp, c]));
  const seeded = new Map(fresh.map((c) => [c.timestamp, c]));
  for (const start of new Set([...gaps].map((t) => floorTimestamp(t, span)))) {
    const own = [];
    for (let t = start; t < Math.min(start + span, end); t += MINUTE_MS) own.push(minutes.get(t));
    const bar = own.every(Boolean) ? aggregateCandles(/** @type {Candle[]} */ (own), span)[0] : seeded.get(start);
    if (bar) bars.set(start, bar);
  }
  return [...bars.values()].sort((a, b) => a.timestamp - b.timestamp);
};

/**
 * @param {{
 *   subscribeIndex: (fn: (s: {value: number, timestamp: number}) => void) => () => void,
 *   subscribeTrades: (fn: (t: {price: number, qty: number, side: 'buy'|'sell', timestamp: number, id: string}) => void) => () => void,
 *   getTradeCoverage: (minuteStart: number) => boolean,
 *   getCoinbaseMinute?: ((timestamp: number) => Witness | null) | null,
 *   fetchCoinbase?: (from: number, to: number) => Promise<Array<{timestamp: number, low: number, high: number}>>,
 *   DATA_DIR?: string,
 *   fetchCandles?: (tf: keyof typeof SEEDED, opts: {count: number, endTs: number}) => Promise<Candle[]>,
 *   now?: () => number,
 *   logger: {info: Function, warn: Function},
 * }} deps `getCoinbaseMinute` turns the Coinbase witness on.
 */
const createCryptocomCandles = ({
  subscribeIndex, subscribeTrades, getTradeCoverage, getCoinbaseMinute = null, fetchCoinbase = fetchCoinbaseMinutes,
  DATA_DIR = '', fetchCandles = fetchBtcUsd, now = Date.now, logger,
}) => {
  /** @type {ReturnType<typeof createCandleAggregator> | null} set once every timeframe is seeded */
  let agg = null;
  /** @type {Map<number, IndexMinute>} */
  const live = new Map();
  /** @type {Map<number, {qty: number, ids: Set<string>, last: number}>} trade volume by minute; ids drop replayed trades */
  const trades = new Map();
  /** @type {Map<number, Candle>} REST 1m candles fetched for minutes still waiting */
  const rest = new Map();
  /** @type {Map<number, Witness>} Coinbase REST minutes fetched for minutes still waiting */
  const restWitnesses = new Map();
  /** 1m timestamps in the buffer whose OHLC is BTC_USD, not the index. */
  const substitutes = new Set();
  /** @type {Map<number, Witness | null>} Coinbase's word on each 1m bar in the buffer, with a witness */
  const witnesses = new Map();
  /** @type {Array<'index' | 'substitute' | 'gap'>} the last 60 finalized minutes */
  let outcomes = [];
  /** @type {{value: number, at: number} | null} */
  let lastPrice = null;
  /** Next minute to finalize. */
  let next = 0;
  /** When the current run of waiting began; only progress ends it, not giving up. @type {number | null} */
  let waitingSince = null;
  /** Minutes left out, until a refill fills them or they are older than it reaches. */
  const gaps = new Set();
  let subscribedAt = 0;
  let lastSeedAt = -Infinity;
  /** When the seeded minutes began waiting for Coinbase's word, while they still do. @type {number | null} */
  let witnessPendingSince = null;
  let lastWitnessAt = -Infinity;
  let lastRunAt = -Infinity;
  let seedFailures = 0;
  let lastFetchAt = -Infinity;
  /** The last minute any 1m request has reached; later ones are not given up unasked. */
  let askedThrough = -Infinity;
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

  /** Forget index, trades and REST answers for minutes before `t`. */
  const dropBefore = (t) => {
    for (const key of trades.keys()) if (key < t) forgetTrades(key);
    for (const map of [live, rest, restWitnesses]) for (const key of map.keys()) if (key < t) map.delete(key);
  };

  /**
   * @template T
   * @param {string} what
   * @param {() => Promise<T[]>} request
   * @returns {Promise<T[]>}
   */
  const quietly = async (what, request) => {
    try {
      return await request();
    } catch (err) {
      logger.warn(`⚠️ 🕯️ ${what} candle request failed: ${err.message}`, { action: 'cryptocom-candles-fetch', error: err.message });
      return [];
    }
  };

  /** Coinbase's extremes by minute, for minutes that had ended when asked. */
  const fetchWitnesses = async (from, to) => {
    const asked = now();
    const bars = await quietly('Coinbase witness', () => fetchCoinbase(from, to));
    return new Map(bars.filter((c) => c.timestamp + MINUTE_MS <= asked)
      .map((c) => /** @type {[number, Witness]} */ ([c.timestamp, { low: c.low, high: c.high, complete: true }])));
  };

  const seedRetryMs = () => Math.min(SEED_RETRY_MS * 2 ** Math.max(0, seedFailures - 1), SEED_RETRY_MAX_MS);

  /**
   * Fetch all five timeframes and seed them against one instant, as candle-cache.js does.
   * With a buffer already live this refills the gaps (see refillBars); it runs only while
   * no minute is waiting, so the seed ends where the live bars do.
   */
  const seed = async (mine) => {
    const startedAt = now();
    if (startedAt - lastSeedAt < seedRetryMs()) return;
    lastSeedAt = startedAt;
    const refill = agg !== null;
    /** Request failures, collected for one warning per attempt. @type {Set<string>} */
    const errors = new Set();
    const [fetched, witnessed] = await Promise.all([
      Promise.all(SEED_TFS.map((tf) => fetchCandles(tf, { count: SEEDED[tf][1], endTs: startedAt }).catch((err) => {
        errors.add(err.message);
        return /** @type {Candle[]} */ ([]);
      }))),
      getCoinbaseMinute
        ? fetchWitnesses(floorMinute(startedAt) - SEEDED['1m'][1] * MINUTE_MS, floorMinute(startedAt) - MINUTE_MS)
        : Promise.resolve(/** @type {Map<number, Witness>} */ (new Map())),
    ]);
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
    if (floorMinute(at) !== floorMinute(startedAt) || (refill && floorMinute(at) !== next)) {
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
    const recorded1m = recorded?.buckets[0];
    const fetched1m = withRecorded(fetched[0], MINUTE_MS, recorded1m);
    /** @type {Map<number, Candle>} live bars, which a refill keeps */
    const kept = new Map((agg?.getCandles('1m') ?? []).map((c) => [c.timestamp, c]));
    const minutes = [...new Map([...fetched1m.map((c) => /** @type {[number, Candle]} */ ([c.timestamp, c])), ...kept]).values()]
      .sort((x, y) => x.timestamp - y.timestamp);
    const seeded = createCandleAggregator();
    seeded.seedCandles('1m', minutes, at, { boundaryInclusive: true });
    SEED_TFS.slice(1).forEach((tf, i) => seeded.seedCandles(tf, withRecorded(fetched[i + 1], SEEDED[tf][0], recorded?.buckets[i + 1]), at, { boundaryInclusive: true }));
    seedDerivedTimeframes(seeded, at);
    const seededMinutes = seeded.getCandles('1m');
    if (!seededMinutes.length) return;
    agg = agg ? refilled(agg, seeded, minutes, at) : seeded;
    const wasSubstitute = new Set(substitutes);
    const wasWitnessed = new Map(witnesses);
    substitutes.clear();
    witnesses.clear();
    for (const { timestamp: t } of seededMinutes) {
      const own = kept.has(t);
      if (own ? wasSubstitute.has(t) : recorded1m?.get(t)?.openTs !== t) substitutes.add(t);
      if (getCoinbaseMinute) witnesses.set(t, (own ? wasWitnessed.get(t) : witnessed.get(t)) ?? null);
    }
    if (refill) {
      // Done with a minute once it is filled, or older than one 1m request reaches: its
      // higher-timeframe buckets then took the exchange's bars.
      const reach = fetched[0][0].timestamp;
      const have = new Set(minutes.map((c) => c.timestamp));
      const filled = [...gaps].filter((t) => have.has(t)).length;
      const left = [...gaps].filter((t) => !have.has(t) && t >= reach);
      const expired = gaps.size - filled - left.length;
      gaps.clear();
      for (const t of left) gaps.add(t);
      seedFailures = left.length ? seedFailures + 1 : 0;
      const tail = `${expired ? `; ${expired} older than a 1m request reaches` : ''}${left.length ? `; ${left.length} still missing, retrying in ${seedRetryMs() / 1000}s` : ''}`;
      logger.info(`ℹ️ 🕯️ Crypto.com candles refilled ${filled} minute(s) after a gap${tail}`, { action: 'cryptocom-candles-refill', filled, expired, missing: left.length });
      return;
    }
    seedFailures = 0;
    // The Up dip books replay seeded minutes, so they wait a while for Coinbase's word.
    witnessPendingSince = getCoinbaseMinute && !witnessed.size ? startedAt : null;
    lastWitnessAt = startedAt;
    next = seededMinutes[seededMinutes.length - 1].timestamp + MINUTE_MS;
    dropBefore(next);
    logger.info(`ℹ️ 🕯️ Crypto.com candles seeded; live from ${new Date(next).toISOString()}`, { action: 'cryptocom-candles-seed', next, recordedMinutes: recorded?.recordedMinutes ?? 0 });
  };

  /**
   * The live aggregator with the refill seed folded in by refillBars, timeframe by timeframe.
   * @param {ReturnType<typeof createCandleAggregator>} live
   * @param {ReturnType<typeof createCandleAggregator>} fresh
   * @param {Candle[]} minutes the refill's 1m bars, the in-progress one last
   * @param {number} at
   */
  const refilled = (live, fresh, minutes, at) => {
    const merged = createCandleAggregator();
    merged.seedCandles('1m', minutes, at, { boundaryInclusive: true });
    const byStart = new Map(minutes.map((c) => [c.timestamp, c]));
    /** @param {ReturnType<typeof createCandleAggregator>} a @param {string} tf */
    const bars = (a, tf) => {
      const current = a.getCurrentCandle(tf);
      return current ? [...a.getCandles(tf), current] : a.getCandles(tf);
    };
    for (const tf of TIMEFRAME_KEYS) {
      if (tf === '1m') continue;
      // The seed's in-progress bars already leave out the boundary minute.
      merged.seedCandles(tf, refillBars(bars(live, tf), bars(fresh, tf), TIMEFRAMES[tf].intervalMs, gaps, byStart, next), at);
    }
    return merged;
  };

  /** Ask Coinbase again for the seeded minutes, until it answers or two minutes have passed. */
  const witnessSeed = async (mine) => {
    const at = now();
    if (at - /** @type {number} */ (witnessPendingSince) >= GIVE_UP_MS) {
      witnessPendingSince = null;
      logger.warn('⚠️ 🕯️ Coinbase did not confirm the seeded minutes; the Up dip books go on without it', { action: 'cryptocom-candles-witness' });
      return;
    }
    if (at - lastWitnessAt < FETCH_INTERVAL_MS) return;
    lastWitnessAt = at;
    const minutes = /** @type {ReturnType<typeof createCandleAggregator>} */ (agg).getCandles('1m');
    const witnessed = await fetchWitnesses(minutes[0].timestamp, minutes[minutes.length - 1].timestamp);
    if (mine !== generation || !witnessed.size) return;
    for (const [t, w] of witnessed) if (witnesses.has(t) && !witnesses.get(t)?.complete) witnesses.set(t, w);
    witnessPendingSince = null;
  };

  /**
   * @param {number} t
   * @param {'index' | 'substitute' | 'gap'} outcome
   * @param {boolean} progress whether the minute was settled on its data, not given up on
   */
  const settle = (t, outcome, progress) => {
    outcomes.push(outcome);
    if (outcomes.length > STATUS_MINUTES) outcomes.shift();
    live.delete(t);
    forgetTrades(t);
    rest.delete(t);
    restWitnesses.delete(t);
    next = t + MINUTE_MS;
    if (progress) waitingSince = null;
    const oldest = /** @type {ReturnType<typeof createCandleAggregator>} */ (agg).getCandles('1m')[0]?.timestamp ?? next;
    for (const s of substitutes) if (s < oldest) substitutes.delete(s);
    for (const w of witnesses.keys()) if (w < oldest) witnesses.delete(w);
  };

  /** Finalize due minutes in order. Returns whether one waits for an exchange answer. */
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
      waitingSince ??= at;
      const overdue = at >= t + MINUTE_MS + GIVE_UP_MS && at - waitingSince >= GIVE_UP_MS;
      const candle = rest.get(t);
      if (!(fromIndex && covered) && !candle) {
        if (!overdue || t > askedThrough) return true;
        logger.warn(`⚠️ 🕯️ Crypto.com minute ${new Date(t).toISOString()} has no ${fromIndex ? 'volume' : 'price'}: left out`, { action: 'cryptocom-candles-gap', minute: t });
        settle(t, 'gap', false);
        gaps.add(t);
        continue;
      }
      const seen = getCoinbaseMinute?.(t) ?? null;
      const coinbase = fromIndex || seen?.complete ? seen : restWitnesses.get(t) ?? seen;
      if (getCoinbaseMinute && !fromIndex && !coinbase?.complete && !overdue) return true;
      const ohlc = /** @type {IndexMinute | Candle} */ (fromIndex ? index : candle);
      minuteAgg.pushMinute({
        timestamp: t, open: ohlc.open, high: ohlc.high, low: ohlc.low, close: ohlc.close,
        volume: covered ? trades.get(t)?.qty ?? 0 : /** @type {Candle} */ (candle).volume,
      });
      if (!fromIndex) substitutes.add(t);
      if (getCoinbaseMinute) witnesses.set(t, coinbase);
      // Settling a substitute without Coinbase's word is giving up on it, not progress.
      settle(t, fromIndex ? 'index' : 'substitute', fromIndex || !getCoinbaseMinute || Boolean(coinbase?.complete));
    }
    return false;
  };

  /**
   * REST 1m candles from the waiting minute on; one fetched before it was due is
   * unfinished. One request pages forward at most MAX_PAGE minutes, so after a long
   * sleep nothing is left unasked.
   * @returns {Promise<number | null>} the last minute asked for, when later ended ones remain
   */
  const fetchRest = async (mine) => {
    const asked = now();
    if (asked - lastFetchAt < FETCH_INTERVAL_MS) return null;
    lastFetchAt = asked;
    const count = Math.min(MAX_PAGE, Math.round((floorMinute(asked) - next) / MINUTE_MS) + 2);
    const endTs = Math.min(asked, next + MAX_PAGE * MINUTE_MS - 1);
    askedThrough = floorMinute(endTs);
    // Coinbase is asked whenever a waiting minute will be a substitute it has no word on yet, so
    // every one is asked for in the request that brings its BTC_USD candle, even behind a minute
    // waiting for volume.
    const latest = floorMinute(asked) - MINUTE_MS;
    const ended = Math.min(latest, floorMinute(endTs));
    const unwitnessed = (t) => (live.get(t)?.n ?? 0) < MIN_INDEX_VALUES && !restWitnesses.has(t) && !getCoinbaseMinute?.(t)?.complete;
    let ask = false;
    for (let t = next; getCoinbaseMinute && t <= ended && !ask; t += MINUTE_MS) ask = unwitnessed(t);
    const [fetched, witnessed] = await Promise.all([
      quietly('BTC_USD', () => fetchCandles('1m', { count, endTs })),
      ask ? fetchWitnesses(next, ended) : Promise.resolve(new Map()),
    ]);
    if (mine !== generation) return null;
    for (const c of fetched) if (c.timestamp >= next && c.timestamp + MINUTE_MS + FINALIZE_DELAY_MS <= asked) rest.set(c.timestamp, c);
    for (const [t, w] of witnessed) if (t >= next) restWitnesses.set(t, w);
    return ended < latest ? ended : null;
  };

  const run = async () => {
    const mine = generation;
    const started = now();
    // A poll after a pause (the machine slept, the loop stalled) asks afresh before giving up:
    // a minute's two minutes of asking may have run out while nothing could ask.
    if (started - lastRunAt > FETCH_INTERVAL_MS) waitingSince = null;
    lastRunAt = started;
    if (!agg) {
      dropBefore(floorMinute(now()) - UNSEEDED_KEEP_MS);
      await seed(mine);
    }
    if (mine !== generation || !agg) return;
    if (witnessPendingSince !== null) {
      await witnessSeed(mine);
      if (mine !== generation) return;
    }
    let waiting = finalizeDue();
    while (waiting) {
      const through = await fetchRest(mine);
      if (mine !== generation) return;
      waiting = finalizeDue();
      // A whole page settled with more behind it: ask for the next one now.
      if (through === null || next <= through) break;
      lastFetchAt = -Infinity;
    }
    // Refill the gaps once every completed minute is in, so the seed ends where the live bars do.
    if (gaps.size && floorMinute(now()) === next) await seed(mine);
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
    restWitnesses.clear();
    substitutes.clear();
    witnesses.clear();
    outcomes = [];
    lastPrice = null;
    waitingSince = null;
    gaps.clear();
    lastSeedAt = -Infinity;
    witnessPendingSince = null;
    lastWitnessAt = -Infinity;
    lastRunAt = -Infinity;
    lastFetchAt = -Infinity;
    askedThrough = -Infinity;
    lastTradeTs = -Infinity;
  };

  /** @param {Candle} c @returns {WitnessedCandle} the 1m bar with its substitute flag and, with a witness, Coinbase's word */
  const describe1m = (c) => {
    const flagged = substitutes.has(c.timestamp) ? { ...c, substitute: /** @type {true} */ (true) } : c;
    return getCoinbaseMinute ? { ...flagged, coinbase: witnesses.get(c.timestamp) ?? null } : flagged;
  };

  /** @param {string} tf @returns {WitnessedCandle[]} completed candles, oldest first */
  const getCandles = (tf) => {
    if (!agg) return [];
    const candles = agg.getCandles(tf);
    return tf === '1m' ? candles.map(describe1m) : candles;
  };

  const count = (outcome) => outcomes.filter((o) => o === outcome).length;

  return {
    start, stop, poll, getCandles,
    /** getCandles once the seeded minutes have Coinbase's word or have waited two minutes for it. */
    getWitnessedCandles: (tf) => (witnessPendingSince === null ? getCandles(tf) : []),
    getAllCandles: () => Object.fromEntries(TIMEFRAME_KEYS.map((tf) => [tf, getCandles(tf)])),
    isSeeded: () => agg !== null,
    getLastPrice: () => lastPrice,
    isSubstituteLatest: () => {
      const latest = agg?.getCandles('1m').at(-1);
      return Boolean(latest && substitutes.has(latest.timestamp));
    },
    getStatus: () => ({
      seeded: agg !== null,
      /** Whether getWitnessedCandles still holds the seed back for Coinbase. */
      witnessPending: witnessPendingSince !== null,
      /** The minute held back waiting for an exchange answer, if any. */
      waitingFor: agg && now() >= next + MINUTE_MS + FINALIZE_DELAY_MS ? next : null,
      substitutesLastHour: count('substitute'),
      gapsLastHour: count('gap'),
    }),
  };
};

module.exports = { createCryptocomCandles, fetchBtcUsd };
