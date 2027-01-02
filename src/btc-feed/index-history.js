// @ts-check
/**
 * Append-only record of completed 1m index bars, one JSONL file per UTC day.
 * Crypto.com serves no usable index history, so this is the only copy. Only a
 * minute seen from its open to its end without a hole is written: one joined
 * part-way (at boot or after a reconnect), one cut short or holed by a disconnect or
 * stall, and one still open at shutdown are not. A failed append costs that minute only.
 */

const path = require('node:path');
const { createLineAppender } = require('./append-line');

const MINUTE_MS = 60_000;
const MAX_QUEUED = 1440;
/**
 * The index ticks about once a second: a minute whose first value came later than
 * this after its open, or whose last came earlier than this before its end, missed
 * part of the minute.
 */
const EDGE_MS = 2000;
/** Values a few seconds apart are normal; a longer silence inside a minute is a disconnect or stall. */
const MAX_GAP_MS = 5000;

const defaultAppend = createLineAppender('btc-index-history');

/**
 * @param {{dir: string, logger: {warn: Function}, append?: (file: string, line: string) => Promise<any>}} deps
 */
const createIndexHistory = ({ dir, logger, append = defaultAppend }) => {
  /** @type {{t: number, open: number, high: number, low: number, close: number, samples: number} | null} */
  let current = null;
  /** Exchange times of the samples in `current`, in arrival order. */
  let times = /** @type {number[]} */ ([]);
  const queue = [];
  let paused = false;
  /** @type {Promise<void> | null} */
  let writing = null;

  const write = async (bar) => {
    const file = path.join(dir, `index-${new Date(bar.t).toISOString().slice(0, 10)}.jsonl`);
    try {
      await append(file, `${JSON.stringify(bar)}\n`);
    } catch (err) {
      logger.warn(`⚠️ 📊 BTC index history append failed: ${err.message}`, { action: 'btc-index-append', error: err.message });
    }
  };

  const pump = () => {
    if (paused || writing || !queue.length) return;
    writing = write(queue.shift()).then(() => {
      writing = null;
      pump();
    });
  };

  /**
   * Whether `current` was seen whole, judged in exchange-time order: a disconnect can
   * end a minute early, hole it, or have the reconnect join the next one late.
   */
  const seenWhole = () => {
    const at = times.sort((a, b) => a - b);
    const { t } = /** @type {NonNullable<typeof current>} */ (current);
    return at[0] - t <= EDGE_MS && t + MINUTE_MS - at[at.length - 1] <= EDGE_MS
      && at.every((ms, i) => i === 0 || ms - at[i - 1] <= MAX_GAP_MS);
  };

  /** @param {{value: number, timestamp: number}} sample */
  const add = ({ value, timestamp }) => {
    const t = Math.floor(timestamp / MINUTE_MS) * MINUTE_MS;
    if (current && t < current.t) return;
    if (current && t === current.t) {
      current.high = Math.max(current.high, value);
      current.low = Math.min(current.low, value);
      current.samples++;
      // A value arriving late keeps its place: the open is the earliest, the close the latest.
      if (timestamp < Math.min(...times)) current.open = value;
      if (timestamp >= Math.max(...times)) current.close = value;
      times.push(timestamp);
      return;
    }
    if (current && seenWhole()) {
      queue.push(current);
      if (queue.length > MAX_QUEUED) queue.shift();
    }
    current = { t, open: value, high: value, low: value, close: value, samples: 1 };
    times = [timestamp];
    pump();
  };

  /** Stop appending; resolves once no append is in flight. Completed minutes are held. */
  const pause = async () => {
    paused = true;
    await writing;
  };

  const resume = () => {
    paused = false;
    pump();
  };

  return { add, pause, resume };
};

module.exports = { createIndexHistory };
