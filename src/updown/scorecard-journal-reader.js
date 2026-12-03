// @ts-check
const fs = require('node:fs');
const path = require('node:path');
const { SCORECARD_DIR, recordSource } = require('./scorecard');
const { parseJsonlRecords } = require('./scorecard-maintenance');
const { buildScorecardAnalysis, isScorecardOutcomeIncluded } = require('./scorecard-analytics');

const createScorecardJournalReader = (directory = SCORECARD_DIR, storage = fs.promises) => {
  // The admin page re-polls this endpoint every 30 seconds and a day's journal is
  // ~10MB (measured 2026-12), so reads are async and the newest days are cached by (size, mtime):
  // a cached, unchanged closed day costs one stat() instead of a read +
  // JSON.parse on the gateway event loop. Only the newest MAX_CACHED_DAYS
  // journals are kept, which covers the full 30-day view and bounds memory. Stat happens
  // before the read, so a cached entry is never older than its signature; an
  // append in between just forces a re-read next poll.
  const MAX_CACHED_DAYS = 31;
  const dayRecordCache = new Map(); // file (YYYY-MM-DD.jsonl) -> { sig, records }
  let lastAnalysis = null; // { key: file signature, result } for the most recent request

  const readDayRecords = async (file) => {
    const filePath = path.join(directory, file);
    const { size, mtimeMs } = await storage.stat(filePath);
    const sig = `${size}:${mtimeMs}`;
    const cached = dayRecordCache.get(file);
    if (cached && cached.sig === sig) return { sig, records: cached.records };
    const parsed = parseJsonlRecords(await storage.readFile(filePath, 'utf-8'));
    // Only a legacy (pre-#2059) outcome lacks indicatorTfResults, and the analytics
    // then scores it from the prediction's timeframes. Keep those timeframes only
    // for a day holding such an outcome; otherwise they are dead weight in the cache.
    const keepTimeframes = parsed.some((record) => record?.type === 'outcome'
      && isScorecardOutcomeIncluded(record)
      && !record.indicatorTfResults);
    const records = parsed
      .flatMap((record) => {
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
      });
    dayRecordCache.set(file, { sig, records });
    // Evict the oldest journal date (file names sort chronologically) rather than
    // the least recently used: a 30-day request reads oldest-first, so LRU would
    // push out the recent days before reaching them and re-read all 31 files.
    while (dayRecordCache.size > MAX_CACHED_DAYS) {
      let oldest = null;
      for (const key of dayRecordCache.keys()) if (oldest === null || key < oldest) oldest = key;
      dayRecordCache.delete(oldest);
    }
    return { sig, records };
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
