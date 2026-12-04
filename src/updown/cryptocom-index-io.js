// @ts-check
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { CANDLE_FETCH_TIMEOUT_MS } = require('../timing-constants');

const MINUTE_MS = 60_000;
const DAY_MS = 1440 * MINUTE_MS;
/** Fetched timeframe -> [bucket ms, bars seeded, Crypto.com name]: 1m 3h, 5m 15h, 15m 45h, 1h 220h, 1d 365d. */
const CRYPTOCOM_SEED_TIMEFRAMES = /** @type {const} */ ({
  '1m': [MINUTE_MS, 180, '1m'],
  '5m': [5 * MINUTE_MS, 180, '5m'],
  '15m': [15 * MINUTE_MS, 180, '15m'],
  '1h': [60 * MINUTE_MS, 220, '1h'],
  '1d': [DAY_MS, 365, '1D'],
});
const MIN_INDEX_VALUES = 30;
/** Values and trades can arrive a moment after their second. */
const FINALIZE_DELAY_MS = 2_000;
const GIVE_UP_MS = 120_000;
const FETCH_INTERVAL_MS = 20_000;
const SEED_RETRY_MS = 30_000;
const POLL_MS = 1_000;
const MAX_PAGE = 300;
const CANDLE_URL = 'https://api.crypto.com/exchange/v1/public/get-candlestick?instrument_name=BTC_USD';

/**
 * @typedef {{timestamp: number, open: number, high: number, low: number, close: number, volume: number, substitute?: true}} Candle
 * @typedef {{open: number, high: number, low: number, close: number, n: number}} IndexMinute
 * @typedef {{t: number, open: number, high: number, low: number, close: number, samples: number}} RecordedMinute
 */

/** @param {number} ms */
const floorMinute = (ms) => Math.floor(ms / MINUTE_MS) * MINUTE_MS;

/**
 * Crypto.com BTC_USD candles, oldest first: windows of up to 300 bars walked back from
 * `endTs`, each with `start_ts = end_ts - n × span`. Throws on a failed page; a short
 * history comes back short, for the caller to judge.
 * @param {keyof typeof CRYPTOCOM_SEED_TIMEFRAMES} tf
 * @param {{count: number, endTs?: number}} opts
 * @returns {Promise<Candle[]>}
 */
const fetchBtcUsd = async (tf, { count, endTs = Date.now() }) => {
  const [span, , apiTimeframe] = CRYPTOCOM_SEED_TIMEFRAMES[tf];
  /** @type {Map<number, Candle>} */
  const byTime = new Map();
  for (let left = count, end = endTs; left > 0; left -= MAX_PAGE) {
    const n = Math.min(MAX_PAGE, left);
    const start = end - n * span;
    const res = await fetch(`${CANDLE_URL}&timeframe=${apiTimeframe}&count=${n}&start_ts=${start}&end_ts=${end}`, { signal: AbortSignal.timeout(CANDLE_FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`BTC_USD ${tf} candles: HTTP ${res.status}`);
    const data = (await res.json())?.result?.data;
    for (const c of Array.isArray(data) ? data : []) {
      const bar = { timestamp: c.t, open: parseFloat(c.o), high: parseFloat(c.h), low: parseFloat(c.l), close: parseFloat(c.c), volume: parseFloat(c.v) };
      if (Object.values(bar).every(Number.isFinite)) byTime.set(bar.timestamp, bar);
    }
    // The next window ends 1ms before this one's oldest whole bucket, so windows never overlap.
    end = Math.floor(start / span) * span + span - 1;
  }
  return [...byTime.values()].sort((x, y) => x.timestamp - y.timestamp).slice(-count);
};

/**
 * Recorded index files from the UTC day containing `from` on. A missing directory is no history.
 * @param {string} dir
 * @param {number} from
 */
const listRecordedIndexFiles = async (dir, from) => {
  let names;
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const first = `index-${new Date(Math.floor(from / DAY_MS) * DAY_MS).toISOString().slice(0, 10)}.jsonl`;
  return names.filter((n) => /^index-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n) && n >= first);
};

/**
 * Recorded index minutes with at least 30 samples. The last valid row for a minute wins.
 * @param {string} file
 * @param {number} from
 * @param {Map<number, RecordedMinute>} [byTime]
 */
const readRecordedIndexFile = async (file, from, byTime = new Map()) => {
  for (const line of (await fs.readFile(file, 'utf8')).split('\n')) {
    try {
      const m = JSON.parse(line);
      if (m.t >= from && m.samples >= MIN_INDEX_VALUES && [m.t, m.open, m.high, m.low, m.close].every(Number.isFinite)) byTime.set(m.t, m);
    } catch { /* blank or torn line */ }
  }
  return byTime;
};

/**
 * Recorded index minutes with at least 30 samples from `from` on, oldest first.
 * @param {string} dir
 * @param {number} from
 * @returns {Promise<RecordedMinute[]>}
 */
const readRecordedIndexMinutes = async (dir, from) => {
  /** @type {Map<number, RecordedMinute>} */
  const byTime = new Map();
  for (const name of await listRecordedIndexFiles(dir, from)) {
    await readRecordedIndexFile(path.join(dir, name), from, byTime);
  }
  return [...byTime.values()].sort((a, b) => a.t - b.t);
};

/**
 * Accumulate finite samples into OHLC, ignoring minutes before the caller's cutoff.
 * @param {Map<number, IndexMinute>} liveMap
 * @param {number} value
 * @param {number} timestamp
 * @param {number} minTimestamp
 */
const accumulateIndexSample = (liveMap, value, timestamp, minTimestamp) => {
  if (!Number.isFinite(value) || !Number.isFinite(timestamp)) return;
  const t = floorMinute(timestamp);
  if (t < minTimestamp) return;
  const minute = liveMap.get(t);
  if (!minute) {
    liveMap.set(t, { open: value, high: value, low: value, close: value, n: 1 });
    return;
  }
  minute.high = Math.max(minute.high, value);
  minute.low = Math.min(minute.low, value);
  minute.close = value;
  minute.n++;
};

module.exports = {
  MINUTE_MS, DAY_MS, CRYPTOCOM_SEED_TIMEFRAMES, MIN_INDEX_VALUES, FINALIZE_DELAY_MS, GIVE_UP_MS,
  FETCH_INTERVAL_MS, SEED_RETRY_MS, POLL_MS, MAX_PAGE, floorMinute, fetchBtcUsd,
  listRecordedIndexFiles, readRecordedIndexFile, readRecordedIndexMinutes, accumulateIndexSample,
};
