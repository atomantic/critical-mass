// @ts-check
const fs = require('node:fs');
const path = require('node:path');
const { SCORECARD_DIR, recordSource } = require('./scorecard');
const { parseJsonlRecords } = require('./scorecard-maintenance');
const {
  isScorecardOutcomeIncluded,
  createDayAggregate,
  foldRecordsIntoDayAggregate,
  buildDayAggregate,
  mergeDayAggregates,
  finalizeScorecardAnalysis,
} = require('./scorecard-analytics');

const NEWLINE = 0x0a;
const MAX_ANALYSIS_CACHE_ENTRIES = 8;
const MAX_PREFIX_CACHE_ENTRIES = 3;

/**
 * Bounded LRU cache backed by Map insertion order.
 * @template V
 * @param {number} maxEntries
 */
const createLruCache = (maxEntries) => {
  /** @type {Map<string, V>} */
  const map = new Map();
  return {
    /** @param {string} key */
    get: (key) => {
      if (!map.has(key)) return undefined;
      const value = map.get(key);
      map.delete(key);
      map.set(key, value);
      return value;
    },
    /**
     * @param {string} key
     * @param {V} value
     */
    set: (key, value) => {
      if (map.has(key)) map.delete(key);
      map.set(key, value);
      if (map.size > maxEntries) {
        const oldestKey = map.keys().next().value;
        if (oldestKey !== undefined) map.delete(oldestKey);
      }
    },
  };
};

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
        baselineOnly: record.baselineOnly,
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
  // file (YYYY-MM-DD.jsonl) -> { sig, ino, size, offset, keepTimeframes, complete, rest, records, completeAggregates }
  const dayRecordCache = new Map();
  // Single-flight map coalescing concurrent reads of the same file.
  const inFlightDayReads = new Map();
  // Bounded multi-range LRU cache keyed by `${priceSource}|${signature}`.
  const analysisCache = createLruCache(MAX_ANALYSIS_CACHE_ENTRIES);
  // Bounded LRU cache for merged immutable historical prefix (days[0..n-2]).
  const prefixAggregateCache = createLruCache(MAX_PREFIX_CACHE_ENTRIES);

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

  const signature = ({ ino, size, mtimeMs }) => `${ino}:${size}:${mtimeMs}`;

  const readWhole = async (handle, stat) => {
    const { cut, complete, rest, legacy } = splitRows(await handle.readFile());
    const trimmedComplete = trimRecords(complete, legacy);
    const trimmedRest = trimRecords(rest, legacy);
    return {
      offset: cut,
      keepTimeframes: legacy,
      complete: trimmedComplete,
      rest: trimmedRest,
      records: trimmedRest.length ? trimmedComplete.concat(trimmedRest) : trimmedComplete,
      sig: signature(stat),
      ino: stat.ino,
      size: stat.size,
      completeAggregates: new Map(),
    };
  };

  /** Rows appended since `cached` was read, or null when the file must be read whole. */
  const readAppended = async (handle, cached, stat) => {
    // Start one byte early: the row before the new bytes must still end there, or the file was rewritten.
    const from = cached.offset - (cached.offset > 0 ? 1 : 0);
    const bytes = await readBytes(handle, from, stat.size - from);
    if (cached.offset > 0 && bytes[0] !== NEWLINE) return null;
    const { cut, complete, rest, legacy } = splitRows(bytes.subarray(cached.offset - from));
    // A legacy outcome needs the timeframes of predictions already trimmed.
    if (legacy && !cached.keepTimeframes) return null;
    const { keepTimeframes } = cached;
    const newComplete = trimRecords(complete, keepTimeframes);
    const newRest = trimRecords(rest, keepTimeframes);
    // Single-flight coalescing guarantees no concurrent reader extends this entry.
    for (const rec of newComplete) cached.complete.push(rec);
    if (newComplete.length > 0 && cached.completeAggregates.size > 0) {
      for (const [priceSource, agg] of cached.completeAggregates) {
        const sourceRecords = newComplete.filter((rec) => recordSource(rec) === priceSource);
        if (sourceRecords.length > 0) foldRecordsIntoDayAggregate(agg, sourceRecords);
      }
    }
    cached.offset = cached.offset + cut;
    cached.rest = newRest;
    cached.records = newRest.length ? cached.complete.concat(newRest) : cached.complete;
    cached.sig = signature(stat);
    cached.ino = stat.ino;
    cached.size = stat.size;
    return cached;
  };

  /** A changed day, read through one handle so its identity, size and bytes are one file's. */
  const readChanged = async (handle, cached) => {
    const stat = await handle.stat();
    const grown = cached && cached.ino === stat.ino && stat.size > cached.size;
    return (grown && await readAppended(handle, cached, stat)) || await readWhole(handle, stat);
  };

  const readDayRecords = (file) => {
    const existing = inFlightDayReads.get(file);
    if (existing) return existing;
    const promise = (async () => {
      const filePath = path.join(directory, file);
      const cached = dayRecordCache.get(file);
      let handle;
      try {
        if (cached && cached.sig === signature(await storage.stat(filePath))) return cached;
        handle = await storage.open(filePath, 'r');
      } catch (err) {
        // The journal was pruned or archived after the directory listing: it is gone, not unreadable.
        if (err?.code !== 'ENOENT') throw err;
        dayRecordCache.delete(file);
        return null;
      }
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
      return entry;
    })().finally(() => {
      inFlightDayReads.delete(file);
    });
    inFlightDayReads.set(file, promise);
    return promise;
  };

  /** Return this day's cached partial aggregate for `priceSource`, with any unterminated `rest` applied non-mutatingly. */
  const getDayAggregate = (entry, priceSource) => {
    let completeAgg = entry.completeAggregates.get(priceSource);
    if (!completeAgg) {
      completeAgg = buildDayAggregate(entry.complete.filter((rec) => recordSource(rec) === priceSource));
      entry.completeAggregates.set(priceSource, completeAgg);
    }
    if (entry.rest.length === 0) return completeAgg;
    const restForSource = entry.rest.filter((rec) => recordSource(rec) === priceSource);
    if (restForSource.length === 0) return completeAgg;
    const restAgg = buildDayAggregate(restForSource, completeAgg.seenKeys);
    return mergeDayAggregates([completeAgg, restAgg]).aggregate;
  };

  const readJSONLFiles = async (from, to) => {
    let entries;
    try {
      entries = await storage.readdir(directory);
    } catch (err) {
      if (err.code === 'ENOENT') return { days: [], signature: '' };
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
    const days = [];
    for (const file of files) {
      const entry = await readDayRecords(file);
      // null: the journal vanished after the listing, so it contributes no day.
      if (entry) days.push({ file, entry });
    }
    // Build signatures synchronously after all awaits so each day's signature matches
    // the exact state of its cached partial aggregate.
    const sigs = days.map(({ file, entry }) => `${file}@${entry.sig}`);
    return { days, sigs, signature: sigs.join('|') };
  };

  const read = async (from, to, priceSource) => {
    const { days, sigs = [], signature: rangeSig } = await readJSONLFiles(from, to);
    const key = `${priceSource}|${rangeSig}`;
    const cachedResult = analysisCache.get(key);
    if (cachedResult) return cachedResult;

    let analysis;
    if (days.length === 0) {
      analysis = finalizeScorecardAnalysis(createDayAggregate());
    } else if (days.length === 1) {
      analysis = finalizeScorecardAnalysis(getDayAggregate(days[0].entry, priceSource));
    } else {
      const prefixKey = `${priceSource}|${sigs.slice(0, -1).join('|')}`;
      let prefixAgg = prefixAggregateCache.get(prefixKey);
      if (!prefixAgg) {
        const prefixInputs = days.slice(0, -1).map(({ entry }) => ({
          aggregate: getDayAggregate(entry, priceSource),
          getRecords: () => entry.records.filter((rec) => recordSource(rec) === priceSource),
        }));
        prefixAgg = mergeDayAggregates(prefixInputs, {
          collectSeenKeys: true,
          collectPredictions: true,
        }).aggregate;
        prefixAggregateCache.set(prefixKey, prefixAgg);
      }
      const lastEntry = days[days.length - 1].entry;
      const lastInput = {
        aggregate: getDayAggregate(lastEntry, priceSource),
        getRecords: () => lastEntry.records.filter((rec) => recordSource(rec) === priceSource),
      };
      const { aggregate, predictionMaps } = mergeDayAggregates([prefixAgg, lastInput], {
        collectSeenKeys: false,
        collectPredictions: false,
      });
      analysis = finalizeScorecardAnalysis(aggregate, predictionMaps);
    }

    const result = { ...analysis, priceSource };
    analysisCache.set(key, result);
    return result;
  };
  // Exposed for tests: the per-day cache is the thing whose retained size matters.
  read.cachedDayRecords = () => dayRecordCache;
  return read;
};

module.exports = { createScorecardJournalReader };
