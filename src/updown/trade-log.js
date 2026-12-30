'use strict';

/**
 * UpDown trade log: persistence (corrupt-file detection, .tmp recovery hint,
 * id allocation), trade-record construction and summary statistics.
 * No Express dependency — routes validate input, call this, and shape responses.
 */

const crypto = require('crypto');
const fs = require('fs');
const { APP_SOURCE } = require('./app-order-history');
const { writeJSONAsync: defaultWriteJSONAsync } = require('../shared-utils');

const toPercent2 = (n) => Math.round(n * 10000) / 100;
const cents = (n) => Math.round(n * 100) / 100;
const hashRevision = (content) => crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
const EMPTY_REVISION = hashRevision('[]');

/**
 * @param {{ path: string, writeJSON?: (path: string, data: any) => void | Promise<void>, writeJSONAsync?: (path: string, data: any) => Promise<void> }} deps
 */
const createTradeLog = ({ path: tradesPath, writeJSON, writeJSONAsync }) => {
  const persist = writeJSONAsync ?? writeJSON ?? defaultWriteJSONAsync;
  /** @type {{ signature: string, data: { trades: any[], nextId: number }, revision: string, summary: ReturnType<typeof summarize> | null } | null} */
  let cache = null;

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

  const parseFile = () => {
    const content = fs.readFileSync(tradesPath, 'utf8');
    if (content && content.trim() !== '') {
      try {
        return { data: JSON.parse(content), revision: hashRevision(content) };
      } catch (err) {
        const tmpPath = `${tradesPath}.tmp`;
        const tmpExists = fs.existsSync(tmpPath);
        throw new Error(
          `Trades file is corrupted or incomplete: ${err.message}. ` +
          `Please restore from backup or repair ${tradesPath}.` +
          (tmpExists ? ` A recovery file may exist at ${tmpPath}.` : '')
        );
      }
    }
    return { data: { trades: [], nextId: 1 }, revision: EMPTY_REVISION };
  };

  const readEntry = () => {
    // Missing or empty file is OK — return default. Corrupt file is an error.
    const stat = fs.statSync(tradesPath, { throwIfNoEntry: false });
    if (stat) {
      const signature = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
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

  const read = () => readEntry().data;

  const list = () => read().trades || [];

  const summarize = (trades) => {
    const sum = (key) => trades.reduce((s, t) => s + (t[key] || 0), 0);
    const upTrades = trades.filter(t => t.direction === 'up');
    const downTrades = trades.filter(t => t.direction === 'down');
    const upWins = upTrades.filter(t => t.pnl > 0).length;
    const downWins = downTrades.filter(t => t.pnl > 0).length;
    return {
      totalCost: sum('cost'),
      totalReturn: sum('returnAmount'),
      totalPnl: sum('pnl'),
      wins: trades.filter(t => t.pnl > 0).length,
      losses: trades.filter(t => t.pnl <= 0).length,
      count: trades.length,
      upWinRate: upTrades.length > 0 ? toPercent2(upWins / upTrades.length) : null,
      downWinRate: downTrades.length > 0 ? toPercent2(downWins / downTrades.length) : null,
      upCount: upTrades.length,
      downCount: downTrades.length,
      // Only app-imported trades record fees; manual ones have no fee data.
      totalFees: sum('fees'),
      appSourcedCount: trades.filter(t => t.source === APP_SOURCE).length,
    };
  };

  const snapshot = () => {
    const entry = readEntry();
    const trades = entry.data.trades || [];
    if (!entry.summary) entry.summary = summarize(trades);
    return { trades, summary: entry.summary, revision: entry.revision };
  };

  const summary = () => snapshot().summary;

  const has = (id) => list().some(t => t.id === id);
  const get = (id) => list().find(t => t.id === id) || null;

  /**
   * Build, persist and return a new trade. Input values are pre-validated/parsed.
   * @param {{date?: string, cost: number, returnAmount: number, note?: string,
   *   direction?: string, exitTime: string|null, boughtAtMs?: number|undefined}} input
   * @param {{ctx?: any, getPriceAt?: (ms: number) => number|null|undefined}} [opts]
   */
  const add = async (input, { ctx = {}, getPriceAt } = {}) => {
    const { date, cost, returnAmount, note, direction: bodyDirection, exitTime, boughtAtMs } = input;
    const data = read();

    // UP-only: SELL is CLOSE, never a DOWN entry.
    const signalDirection = ctx.latestSignal?.type?.includes('BUY') ? 'up' : null;
    const inferredDirection = bodyDirection || ctx.position?.direction || ctx.contract?.direction || signalDirection;
    const manualOverride = bodyDirection && signalDirection ? bodyDirection !== signalDirection : false;

    const trade = {
      id: data.nextId || (data.trades.length + 1),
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
    await persist(tradesPath, nextData);
    cache = null;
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
    const data = read();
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
    await persist(tradesPath, { ...data, trades: nextTrades });
    cache = null;
    return trade;
  };

  /** @returns {Promise<boolean>} true if a trade was removed */
  const remove = async (id) => {
    const data = read();
    const idx = data.trades.findIndex(t => t.id === id);
    if (idx === -1) return false;
    const nextTrades = data.trades.slice();
    nextTrades.splice(idx, 1);
    await persist(tradesPath, { ...data, trades: nextTrades });
    cache = null;
    return true;
  };

  return { list, snapshot, summary, summarize, has, get, add: serialized(add), update: serialized(update), remove: serialized(remove) };
};

module.exports = { createTradeLog };
