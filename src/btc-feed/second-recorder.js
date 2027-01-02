// @ts-check
/**
 * Append-only per-second record of the latest Coinbase, Crypto.com index and
 * Crypto.com BTC_USD prices, one JSONL file per UTC day. It exists so the
 * operator's app fills and quotes can later be matched to the second against
 * each venue. Lines are buffered in memory and flushed in batched appends every
 * `flushIntervalMs` (default 15s) plus on explicit `flush()` / shutdown instead
 * of opening and closing the file every second. A second where no source ticked
 * is not written; a failed append costs that batch only.
 */

const fs = require('node:fs');
const path = require('node:path');
const { createLineAppender } = require('./append-line');

const DAY_MS = 86_400_000;
const MAX_QUEUED = 3600;
const DEFAULT_FLUSH_INTERVAL_MS = 15_000;
const FILE_RE = /^seconds-(\d{4}-\d{2}-\d{2})\.jsonl$/;

const defaultAppend = createLineAppender('btc-second-recorder');

/**
 * @param {{dir: string, logger: {warn: Function}, append?: (file: string, lines: string) => Promise<any>, unlink?: (file: string) => Promise<any>, now?: () => number, retentionDays?: number, flushIntervalMs?: number}} deps
 */
const createSecondRecorder = ({
  dir,
  logger,
  append = defaultAppend,
  unlink = (file) => fs.promises.unlink(file),
  now = Date.now,
  retentionDays = 30,
  flushIntervalMs = DEFAULT_FLUSH_INTERVAL_MS,
}) => {
  /** @type {{file: string, line: string}[]} */
  const queue = [];
  let paused = false;
  let dropped = 0;
  let drainCount = 0;
  /** @type {Promise<void> | null} */
  let writing = null;
  /** @type {NodeJS.Timeout | null} */
  let flushTimer = null;

  const clearFlushTimer = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const write = async (file, payload, count) => {
    try {
      await append(file, payload);
    } catch (err) {
      logger.warn(`⚠️ 📊 BTC second record append failed: ${err.message}`, { action: 'btc-second-append', error: err.message, lines: count });
    }
  };

  /** One warning when an overflow episode ends, with how many lines it cost. */
  const reportDropped = () => {
    if (!dropped) return;
    logger.warn(`⚠️ 📊 BTC second record queue overflowed: ${dropped} oldest line(s) dropped`, { action: 'btc-second-overflow', dropped });
    dropped = 0;
  };

  const scheduleFlush = () => {
    if (paused || writing || flushTimer !== null || !queue.length) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      pump();
    }, flushIntervalMs);
    flushTimer.unref?.();
  };

  const pump = () => {
    if (writing) return;
    if (paused && drainCount === 0) return;
    if (!queue.length) return reportDropped();
    clearFlushTimer();
    const first = queue[0];
    let end = 1;
    while (end < queue.length && queue[end].file === first.file) end++;
    const items = queue.splice(0, end);
    const payload = items.map((item) => item.line).join('');
    writing = write(first.file, payload, items.length).then(() => {
      writing = null;
      if (!queue.length) {
        reportDropped();
        return;
      }
      if (paused && drainCount === 0) return;
      if (drainCount > 0 || flushIntervalMs <= 0 || queue[0].file !== first.file) {
        pump();
      } else {
        scheduleFlush();
      }
    });
  };

  /** @param {{t: number, coinbase: number | null, index: number | null, btcUsd: number | null}} row */
  const record = ({ t, coinbase, index, btcUsd }) => {
    if (coinbase === null && index === null && btcUsd === null) return;
    queue.push({
      file: path.join(dir, `seconds-${new Date(t).toISOString().slice(0, 10)}.jsonl`),
      line: `${JSON.stringify({ t, coinbase, index, btcUsd })}\n`,
    });
    if (queue.length > MAX_QUEUED) {
      queue.shift();
      if (!dropped++) logger.warn(`⚠️ 📊 BTC second record queue is full (${MAX_QUEUED}): dropping oldest lines until it drains`, { action: 'btc-second-overflow-start' });
    }
    if (flushIntervalMs <= 0) pump();
    else scheduleFlush();
  };

  const drain = async () => {
    clearFlushTimer();
    drainCount++;
    try {
      pump();
      while (writing) await writing;
    } finally {
      drainCount--;
    }
  };

  /** Flush all currently buffered lines to disk immediately (e.g. on shutdown). */
  const flush = async () => {
    clearFlushTimer();
    if (paused) {
      await writing;
      return;
    }
    await drain();
  };

  /** Flush pre-pause buffered lines and stop appending; resolves once idle. Later lines are held until resume(). */
  const pause = async () => {
    if (paused) {
      await writing;
      return;
    }
    paused = true;
    await drain();
  };

  const resume = () => {
    paused = false;
    if (queue.length) pump();
  };

  /** Delete second files older than the retention window; index files are never touched. @returns {Promise<number>} files deleted */
  const prune = async () => {
    const cutoff = Math.floor(now() / DAY_MS) * DAY_MS - retentionDays * DAY_MS;
    let names;
    try {
      names = await fs.promises.readdir(dir);
    } catch (err) {
      if (err.code !== 'ENOENT') logger.warn(`⚠️ 📊 BTC second record prune failed: ${err.message}`, { error: err.message });
      return 0;
    }
    let deleted = 0;
    for (const name of names) {
      const day = FILE_RE.exec(name)?.[1];
      if (!day || Date.parse(`${day}T00:00:00Z`) >= cutoff) continue;
      try {
        await unlink(path.join(dir, name));
        deleted++;
      } catch (err) {
        logger.warn(`⚠️ 📊 BTC second record prune could not delete ${name}: ${err.message}`, { error: err.message });
      }
    }
    return deleted;
  };

  return { record, flush, pause, resume, prune };
};

module.exports = { createSecondRecorder, DEFAULT_FLUSH_INTERVAL_MS };
