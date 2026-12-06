// @ts-check
const fs = require('node:fs');
const path = require('node:path');
const { SCORECARD_DIR, recordSource } = require('./scorecard');
const { parseJsonlRecords } = require('./scorecard-maintenance');
const { buildScorecardAnalysis, isScorecardOutcomeIncluded } = require('./scorecard-analytics');

const NEWLINE = 0x0a;

/** Only a legacy (pre-#2059) outcome lacks indicatorTfResults; the analytics then scores it from the prediction's timeframes. */
const hasLegacyOutcome = (records) => records.some((record) => record?.type === 'outcome'
  && isScorecardOutcomeIncluded(record)
  && !record.indicatorTfResults);

/**
 * The fields the analysis reads from one journal row, or nothing for a row it ignores.
 * Prediction timeframes are kept only for a day holding a legacy outcome; otherwise
 * they are dead weight in the cache.
 */
const trimRecord = (record, keepTimeframes) => {
  if (!record) return [record];
  if (record.type === 'outcome') {
    // Keep a minimal first-wins key for discarded outcomes: analytics
    // dedupes raw history before applying the inclusion predicate.
    if (!isScorecardOutcomeIncluded(record)) {
      return [{
        type: record.type,
        predictionId: record.predictionId,
        window: record.window,
        priceSource: record.priceSource,
        trainingOnly: record.trainingOnly,
        compositeDirection: record.compositeDirection,
      }];
    }
    return [{
      type: record.type,
      predictionId: record.predictionId,
      window: record.window,
      priceSource: record.priceSource,
      compositeDirection: record.compositeDirection,
      alignedIndicators: record.alignedIndicators,
      indicatorTfResults: record.indicatorTfResults,
      priceChangeBps: record.priceChangeBps,
      predictionTs: record.predictionTs,
      ts: record.ts,
      compositeCorrect: record.compositeCorrect,
      indicatorResults: record.indicatorResults,
      tfResults: record.tfResults,
      contractOutcome: record.contractOutcome,
      contractRange: record.contractRange,
      perpCorrect: record.perpCorrect,
    }];
  }
  if (record.type === 'prediction') {
    const prediction = {
      type: record.type,
      id: record.id,
      priceSource: record.priceSource,
      compositeDirection: record.compositeDirection,
      contract: record.contract ? { range: record.contract.range } : undefined,
    };
    if (keepTimeframes) prediction.timeframes = record.timeframes;
    return [prediction];
  }
  if (record.type === 'weights') {
    return [{ type: record.type, ts: record.ts, weights: record.weights, priceSource: record.priceSource }];
  }
  if (record.type === 'perp_fill') return [record];
  return [];
};
const trimRecords = (records, keepTimeframes) => records.flatMap((record) => trimRecord(record, keepTimeframes));

/**
 * Rows of a byte range: those on complete lines, and the unterminated rest (an append
 * still in flight, or a torn one). Splitting on the newline byte is safe in UTF-8.
 * @param {Buffer} bytes
 */
const splitRows = (bytes) => {
  const cut = bytes.lastIndexOf(NEWLINE) + 1;
  const complete = parseJsonlRecords(bytes.subarray(0, cut).toString('utf8'));
  const rest = parseJsonlRecords(bytes.subarray(cut).toString('utf8'));
  return { cut, complete, rest, legacy: hasLegacyOutcome(complete) || hasLegacyOutcome(rest) };
};

/**
 * @typedef {{stat: () => Promise<import('node:fs').Stats>, readFile: () => Promise<Buffer>,
 *   read: (buffer: Buffer, offset: number, length: number, position: number) => Promise<{bytesRead: number}>,
 *   close: () => Promise<void>}} JournalHandle
 * @param {string} [directory]
 * @param {{readdir: (directory: string) => Promise<string[]>, stat: (file: string) => Promise<import('node:fs').Stats>,
 *   open: (file: string, flags: string) => Promise<JournalHandle>}} [storage]
 */
const createScorecardJournalReader = (directory = SCORECARD_DIR, storage = fs.promises) => {
  // The admin page re-polls this endpoint every 30 seconds and a day's journal is
  // ~10MB (measured 2026-12), so reads are async and the newest days are cached by
  // (inode, size, mtime): a cached, unchanged day costs one stat(). Today's journal
  // grows several times a minute; it is append-only, so a grown file (same inode) reads
  // only the bytes after the last complete row it parsed. Anything else (a maintenance
  // rewrite, a shrink) reads the whole file again. Only the newest MAX_CACHED_DAYS
  // journals are kept, which covers the full 30-day view and bounds memory. A changed
  // day is read through one open handle, whose own stat is the signature, so a rename
  // in between cannot pair one file's identity with another's bytes; an append after
  // that stat is read on the next poll.
  const MAX_CACHED_DAYS = 31;
  // file (YYYY-MM-DD.jsonl) -> { sig, ino, size, offset, keepTimeframes, complete, rest, records }
  const dayRecordCache = new Map();
  let lastAnalysis = null; // { key: file signature, result } for the most recent request

  /** Bytes [position, position + length) of an open file, fewer if it ends sooner. */
  const readBytes = async (handle, position, length) => {
    const bytes = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(bytes, filled, length - filled, position + filled);
      if (!bytesRead) break;
      filled += bytesRead;
    }
    return bytes.subarray(0, filled);
  };

  const readWhole = async (handle) => {
    const { cut, complete, rest, legacy } = splitRows(await handle.readFile());
    return { offset: cut, keepTimeframes: legacy, complete: trimRecords(complete, legacy), rest: trimRecords(rest, legacy) };
  };

  /** Rows appended since `cached` was read, or null when the file must be read whole. */
  const readAppended = async (handle, cached, size) => {
    // Start one byte early: the row before the new bytes must still end there, or the file was rewritten.
    const from = cached.offset - (cached.offset > 0 ? 1 : 0);
    const bytes = await readBytes(handle, from, size - from);
    if (cached.offset > 0 && bytes[0] !== NEWLINE) return null;
    const { cut, complete, rest, legacy } = splitRows(bytes.subarray(cached.offset - from));
    // A legacy outcome needs the timeframes of predictions already trimmed.
    if (legacy && !cached.keepTimeframes) return null;
    const { keepTimeframes } = cached;
    return {
      offset: cached.offset + cut,
      keepTimeframes,
      // A new array: overlapping requests may both extend the same cached entry.
      complete: cached.complete.concat(trimRecords(complete, keepTimeframes)),
      rest: trimRecords(rest, keepTimeframes),
    };
  };

  const signature = ({ ino, size, mtimeMs }) => `${ino}:${size}:${mtimeMs}`;

  /** A changed day, read through one handle so its identity, size and bytes are one file's. */
  const readChanged = async (handle, cached) => {
    const stat = await handle.stat();
    const grown = cached && cached.ino === stat.ino && stat.size > cached.size;
    const day = (grown && await readAppended(handle, cached, stat.size)) || await readWhole(handle);
    const records = day.rest.length ? day.complete.concat(day.rest) : day.complete;
    return { ...day, sig: signature(stat), ino: stat.ino, size: stat.size, records };
  };

  const readDayRecords = async (file) => {
    const filePath = path.join(directory, file);
    const cached = dayRecordCache.get(file);
    if (cached && cached.sig === signature(await storage.stat(filePath))) return { sig: cached.sig, records: cached.records };
    const handle = await storage.open(filePath, 'r');
    const entry = await readChanged(handle, cached).finally(() => handle.close());
    dayRecordCache.set(file, entry);
    // Evict the oldest journal date (file names sort chronologically) rather than
    // the least recently used: a 30-day request reads oldest-first, so LRU would
    // push out the recent days before reaching them and re-read all 31 files.
    while (dayRecordCache.size > MAX_CACHED_DAYS) {
      let oldest = null;
      for (const key of dayRecordCache.keys()) if (oldest === null || key < oldest) oldest = key;
      dayRecordCache.delete(oldest);
    }
    return { sig: entry.sig, records: entry.records };
  };

  const readJSONLFiles = async (from, to) => {
    let entries;
    try {
      entries = await storage.readdir(directory);
    } catch (err) {
      if (err.code === 'ENOENT') return { records: [], signature: '' };
      throw err;
    }
    const fromStr = from.toISOString().slice(0, 10);
    const toStr = to.toISOString().slice(0, 10);
    const files = entries
      .filter(f => f.endsWith('.jsonl'))
      .sort()
      .filter(f => {
        const dateStr = f.replace('.jsonl', '');
        return dateStr >= fromStr && dateStr <= toStr;
      });
    const records = [];
    const sigs = [];
    for (const file of files) {
      const day = await readDayRecords(file);
      sigs.push(`${file}@${day.sig}`);
      for (const rec of day.records) records.push(rec);
    }
    return { records, signature: sigs.join('|') };
  };

  const read = async (from, to, priceSource) => {
    const { records, signature } = await readJSONLFiles(from, to);
    // buildScorecardAnalysis is pure over the records, and the records are fully
    // determined by the in-range files' names + size + mtime.
    const key = `${priceSource}|${signature}`;
    if (!lastAnalysis || lastAnalysis.key !== key) {
      lastAnalysis = { key, result: { ...buildScorecardAnalysis(records.filter((rec) => recordSource(rec) === priceSource)), priceSource } };
    }
    return lastAnalysis.result;
  };
  // Exposed for tests: the per-day cache is the thing whose retained size matters.
  read.cachedDayRecords = () => dayRecordCache;
  return read;
};

module.exports = { createScorecardJournalReader };
