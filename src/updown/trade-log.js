'use strict';

/**
 * UpDown trade log: persistence (corrupt-file detection, .tmp recovery hint,
 * id allocation), trade-record construction and summary statistics.
 * No Express dependency — routes validate input, call this, and shape responses.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const { findInvalidUpdownTradesReason } = require('../storage/persisted-payload-validation');
const { APP_SOURCE } = require('./app-order-history');
const { writeJSONAsync: defaultWriteJSONAsync } = require('../shared-utils');

const toPercent2 = (n) => Math.round(n * 10000) / 100;
const cents = (n) => Math.round(n * 100) / 100;
const hashRevision = (content) => crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
const EMPTY_REVISION = hashRevision('[]');

/**
 * @param {{ path: string, writeJSON?: (path: string, data: any) => void | Promise<any>, writeJSONAsync?: (path: string, data: any) => Promise<any> }} deps
 */
const createTradeLog = ({ path: tradesPath, writeJSON, writeJSONAsync }) => {
  const persist = writeJSONAsync ?? writeJSON ?? defaultWriteJSONAsync;
  /** @type {{ signature: string, data: { trades: any[], nextId: number }, revision: string, summary: ReturnType<typeof summarize> | null } | null} */
  let cache = null;
  let writeEpoch = 0;
  /** @type {{ signature: string, epoch: number, promise: Promise<{ signature: string, data: { trades: any[], nextId: number }, revision: string, summary: ReturnType<typeof summarize> | null }> } | null} */
  let inFlight = null;

  /** @param {fs.Stats} stat */
  const fileSignature = (stat) => `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;

  // Writes are async, so each read-modify-write must finish before the next one
  // reads. Without this, two requests at once could reuse an id or drop a trade.
  /** @type {Promise<unknown>} */
  let tail = Promise.resolve();
  /**
   * @template {any[]} A
   * @template R
   * @param {(...args: A) => Promise<R>} mutate
   * @returns {(...args: A) => Promise<R>}
   */
  const serialized = (mutate) => (...args) => {
    const run = tail.then(() => mutate(...args));
    tail = run.catch(() => {});
    return run;
  };

  /**
   * @param {any} err
   * @param {boolean} tmpExists
   */
  const formatCorruptError = (err, tmpExists) => {
    const tmpPath = `${tradesPath}.tmp`;
    return new Error(
      `Trades file is corrupted or incomplete: ${err.message}. ` +
      `Please restore from backup or repair ${tradesPath}.` +
      (tmpExists ? ` A recovery file may exist at ${tmpPath}.` : '')
    );
  };

  /** @param {string} content */
  const parseContent = (content) => {
    if (!content.trim()) return { data: { trades: [], nextId: 1 }, revision: EMPTY_REVISION };
    const data = JSON.parse(content);
    const reason = findInvalidUpdownTradesReason(data);
    if (reason) throw new Error(reason);
    return { data, revision: hashRevision(content) };
  };

  const parseFile = () => {
    const content = fs.readFileSync(tradesPath, 'utf8');
    try {
      return parseContent(content);
    } catch (err) {
      const tmpExists = fs.existsSync(`${tradesPath}.tmp`);
      throw formatCorruptError(err, tmpExists);
    }
  };

  const parseFileAsync = async () => {
    const content = await fs.promises.readFile(tradesPath, 'utf8');
    try {
      return parseContent(content);
    } catch (err) {
      const tmpExists = await fs.promises.access(`${tradesPath}.tmp`).then(() => true, () => false);
      throw formatCorruptError(err, tmpExists);
    }
  };

  const readEntry = () => {
    // Missing or empty file is OK — return default. Corrupt file is an error.
    const stat = fs.statSync(tradesPath, { throwIfNoEntry: false });
    if (stat) {
      const signature = fileSignature(stat);
      if (cache?.signature === signature) return cache;
      const { data, revision } = parseFile();
      cache = { signature, data, revision, summary: null };
      return cache;
    }
    cache = null;
    // Fallback for unit tests that mock fs.existsSync/readFileSync without fs.statSync.
    if (fs.existsSync(tradesPath)) {
      const { data, revision } = parseFile();
      return { signature: '', data, revision, summary: null };
    }
    return { signature: '', data: { trades: [], nextId: 1 }, revision: EMPTY_REVISION, summary: null };
  };

  /**
   * @param {boolean} [retried]
   * @returns {Promise<{ signature: string, data: { trades: any[], nextId: number }, revision: string, summary: ReturnType<typeof summarize> | null }>}
   */
  const readEntryAsync = async (retried = false) => {
    const startEpoch = writeEpoch;
    let stat;
    try {
      stat = await fs.promises.stat(tradesPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
      if (writeEpoch === startEpoch) cache = null;
      // Fallback for unit tests that mock fs.existsSync/readFileSync without fs.promises.stat.
      if (fs.existsSync(tradesPath)) {
        const { data, revision } = parseFile();
        return { signature: '', data, revision, summary: null };
      }
      return { signature: '', data: { trades: [], nextId: 1 }, revision: EMPTY_REVISION, summary: null };
    }

    if (writeEpoch !== startEpoch && !retried) return readEntryAsync(true);

    const signature = fileSignature(stat);
    if (cache?.signature === signature && writeEpoch === startEpoch) return cache;
    if (inFlight && inFlight.signature === signature && inFlight.epoch === startEpoch) {
      return inFlight.promise;
    }

    const loadPromise = (async () => {
      let parsed;
      try {
        parsed = await parseFileAsync();
      } catch (err) {
        if (err?.code === 'ENOENT') {
          if (writeEpoch === startEpoch) cache = null;
          return { signature: '', data: { trades: [], nextId: 1 }, revision: EMPTY_REVISION, summary: null };
        }
        throw err;
      }
      const entry = { signature, data: parsed.data, revision: parsed.revision, summary: null };
      if (writeEpoch === startEpoch) {
        cache = entry;
      }
      return entry;
    })();

    const flight = { signature, epoch: startEpoch, promise: loadPromise };
    if (writeEpoch === startEpoch) {
      inFlight = flight;
    }
    try {
      return await loadPromise;
    } finally {
      if (inFlight === flight) inFlight = null;
    }
  };

  /**
   * Persist `nextData` and populate `cache` directly only when the default
   * atomic writer (`writeJSONAsync`) returned the published file's `fs.Stats`
   * and the post-write `stat(tradesPath)` proves `tradesPath` still resolves
   * to that exact published inode (same `dev`, `ino`, `size`, `mtimeMs`).
   * Custom writers or interleaved external replacements clear `cache = null`
   * so the next read re-reads and hashes the on-disk bytes.
   * @param {{ trades: any[], nextId: number }} nextData
   */
  const persistAndRefreshCache = async (nextData) => {
    const epoch = ++writeEpoch;
    inFlight = null;
    let publishedStat;
    try {
      publishedStat = await persist(tradesPath, nextData);
    } catch (err) {
      cache = null;
      throw err;
    }
    if (
      writeEpoch === epoch &&
      persist === defaultWriteJSONAsync &&
      publishedStat &&
      typeof publishedStat.dev === 'number' &&
      typeof publishedStat.ino === 'number' &&
      publishedStat.ino > 0 &&
      typeof publishedStat.size === 'number' &&
      typeof publishedStat.mtimeMs === 'number'
    ) {
      const serializedData = JSON.stringify(nextData, null, 2);
      if (publishedStat.size === Buffer.byteLength(serializedData, 'utf8')) {
        try {
          const stat = await fs.promises.stat(tradesPath);
          if (
            writeEpoch === epoch &&
            stat.dev === publishedStat.dev &&
            stat.ino === publishedStat.ino &&
            stat.size === publishedStat.size &&
            stat.mtimeMs === publishedStat.mtimeMs
          ) {
            cache = {
              signature: fileSignature(stat),
              data: nextData,
              revision: hashRevision(serializedData),
              summary: null,
            };
            return;
          }
        } catch {
          // Missing file (e.g. virtual-fs test mocks) or transient stat error: clear cache.
        }
      }
    }
    if (writeEpoch === epoch) cache = null;
  };

  const read = () => readEntry().data;

  const readAsync = async () => (await readEntryAsync()).data;

  const list = () => read().trades || [];

  const summarize = (trades) => {
    let totalCost = 0;
    let totalReturn = 0;
    let totalPnl = 0;
    let totalFees = 0;
    let wins = 0;
    let losses = 0;
    let upCount = 0;
    let upWins = 0;
    let downCount = 0;
    let downWins = 0;
    let appSourcedCount = 0;

    for (let i = 0; i < trades.length; i++) {
      const t = trades[i];
      totalCost += t.cost || 0;
      totalReturn += t.returnAmount || 0;
      totalPnl += t.pnl || 0;
      totalFees += t.fees || 0;
      const isWin = t.pnl > 0;
      if (isWin) wins++;
      else if (t.pnl <= 0) losses++;
      if (t.direction === 'up') {
        upCount++;
        if (isWin) upWins++;
      } else if (t.direction === 'down') {
        downCount++;
        if (isWin) downWins++;
      }
      if (t.source === APP_SOURCE) appSourcedCount++;
    }

    return {
      totalCost,
      totalReturn,
      totalPnl,
      wins,
      losses,
      count: trades.length,
      upWinRate: upCount > 0 ? toPercent2(upWins / upCount) : null,
      downWinRate: downCount > 0 ? toPercent2(downWins / downCount) : null,
      upCount,
      downCount,
      // Only app-imported trades record fees; manual ones have no fee data.
      totalFees,
      appSourcedCount,
    };
  };

  const snapshot = () => {
    const entry = readEntry();
    const trades = entry.data.trades || [];
    if (!entry.summary) entry.summary = summarize(trades);
    return { trades, summary: entry.summary, revision: entry.revision };
  };

  const snapshotAsync = async () => {
    const entry = await readEntryAsync();
    const trades = entry.data.trades || [];
    if (!entry.summary) entry.summary = summarize(trades);
    return { trades, summary: entry.summary, revision: entry.revision };
  };

  const summary = () => snapshot().summary;

  const has = (id) => list().some(t => t.id === id);
  const get = (id) => list().find(t => t.id === id) || null;
  const getAsync = async (id) => ((await readAsync()).trades || []).find(t => t.id === id) || null;

  /**
   * Build, persist and return a new trade. Input values are pre-validated/parsed.
   * @param {{date?: string, cost: number, returnAmount: number, note?: string,
   *   direction?: string, exitTime: string|null, boughtAtMs?: number|undefined}} input
   * @param {{ctx?: any, getPriceAt?: (ms: number) => number|null|undefined}} [opts]
   */
  const add = async (input, { ctx = {}, getPriceAt } = {}) => {
    const { date, cost, returnAmount, note, direction: bodyDirection, exitTime, boughtAtMs } = input;
    const data = await readAsync();

    // UP-only: SELL is CLOSE, never a DOWN entry.
    const signalDirection = ctx.latestSignal?.type?.includes('BUY') ? 'up' : null;
    const inferredDirection = bodyDirection || ctx.position?.direction || ctx.contract?.direction || signalDirection;
    const manualOverride = bodyDirection && signalDirection ? bodyDirection !== signalDirection : false;

    const maxId = data.trades.reduce((max, trade) => (
      Number.isInteger(trade?.id) && trade.id > max ? trade.id : max
    ), 0);
    const id = Math.max(Number.isSafeInteger(data.nextId) ? data.nextId : 0, maxId + 1);
    if (!Number.isSafeInteger(id)) throw new Error('UpDown trade IDs are exhausted');

    const trade = {
      id,
      date: date || new Date().toISOString().slice(0, 10),
      cost,
      returnAmount,
      pnl: cents(returnAmount - cost),
      note: note ?? '',
      direction: inferredDirection || null,
      // Without an operator buy time, entryTime/btcPriceAtEntry are the log
      // moment (usually after the exit) — entryTimeSource says which.
      entryTime: new Date(boughtAtMs ?? Date.now()).toISOString(),
      entryTimeSource: boughtAtMs != null ? 'operator' : 'logged',
      loggedAt: new Date().toISOString(),
      exitTime,
      btcPriceAtEntry: boughtAtMs != null
        ? (getPriceAt?.(boughtAtMs) ?? null)
        : (ctx.lastPrice || null),
      btcPriceAtExit: null,
      contract: ctx.contract?.target ? {
        target: ctx.contract.target,
        stop: ctx.contract.stop,
        range: ctx.contract.range,
        direction: ctx.contract.direction,
        expiry: ctx.contract.expiry,
      } : null,
      signal: ctx.latestSignal ? {
        type: ctx.latestSignal.type,
        score: ctx.latestSignal.score,
        confidence: ctx.latestSignal.confidence,
      } : null,
      manualOverride,
      // The venue that priced btcPriceAtEntry (absent = Coinbase, pre-stamping).
      ...(ctx.priceSource ? { priceSource: ctx.priceSource } : {}),
    };
    const nextData = { ...data, trades: [...data.trades, trade], nextId: trade.id + 1 };
    await persistAndRefreshCache(nextData);
    return trade;
  };

  /**
   * Apply a pre-validated patch. Returns the updated trade, or null if not found.
   * @param {number} id
   * @param {{date?: string, cost?: number, returnAmount?: number, note?: string,
   *   direction?: string|null, exitTime?: string, btcPriceAtExit?: number, boughtAtMs?: number|null}} patch
   *   null clears direction, or an operator-entered buy time; other fields ignore it.
   * @param {{ctx?: any, getPriceAt?: (ms: number) => number|null|undefined}} [opts]
   */
  const update = async (id, patch, { ctx = {}, getPriceAt } = {}) => {
    const data = await readAsync();
    const idx = data.trades.findIndex(t => t.id === id);
    if (idx === -1) return null;
    const trade = { ...data.trades[idx] };
    // Clearing goes back to the log moment, as if no buy time had been given.
    // A logged or app-imported entry time was never the operator's to clear.
    const clearBoughtAt = patch.boughtAtMs === null && trade.entryTimeSource === 'operator';
    // The form holds only minutes and resends the stored buy time on every edit,
    // so an unchanged minute keeps the stored price instead of re-pricing it.
    const sameBuyMinute = patch.boughtAtMs != null
      && trade.entryTimeSource === 'operator'
      && trade.btcPriceAtEntry != null
      && trade.entryTime != null
      && Math.floor(Date.parse(trade.entryTime) / 60000) === Math.floor(patch.boughtAtMs / 60000);
    if ((patch.boughtAtMs != null && !sameBuyMinute) || clearBoughtAt) {
      const entryMs = patch.boughtAtMs ?? (trade.loggedAt ? Date.parse(trade.loggedAt) : null);
      trade.entryTime = entryMs != null ? new Date(entryMs).toISOString() : null;
      trade.entryTimeSource = clearBoughtAt ? 'logged' : 'operator';
      trade.btcPriceAtEntry = entryMs != null ? (getPriceAt?.(entryMs) ?? null) : null;
      // Re-priced on the active venue; an edit that keeps the entry keeps its source.
      if (ctx.priceSource) trade.priceSource = ctx.priceSource;
    }
    for (const field of ['date', 'cost', 'returnAmount', 'note', 'direction', 'exitTime', 'btcPriceAtExit']) {
      if (patch[field] != null) trade[field] = patch[field];
    }
    if (patch.direction === null) trade.direction = null;
    // Rounded like the app-history importer, so an edit that keeps cost and
    // return unchanged leaves pnl byte-identical and a re-import stays a no-op.
    trade.pnl = cents(trade.returnAmount - trade.cost);
    const nextTrades = data.trades.slice();
    nextTrades[idx] = trade;
    await persistAndRefreshCache({ ...data, trades: nextTrades });
    return trade;
  };

  /** @returns {Promise<boolean>} true if a trade was removed */
  const remove = async (id) => {
    const data = await readAsync();
    const idx = data.trades.findIndex(t => t.id === id);
    if (idx === -1) return false;
    const nextTrades = data.trades.slice();
    nextTrades.splice(idx, 1);
    await persistAndRefreshCache({ ...data, trades: nextTrades });
    return true;
  };

  return { list, snapshot, snapshotAsync, summary, summarize, has, get, getAsync, add: serialized(add), update: serialized(update), remove: serialized(remove) };
};

module.exports = { createTradeLog };
