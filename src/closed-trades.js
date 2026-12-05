// @ts-check
/**
 * Closed Trades Ledger (legacy, read-only in production)
 *
 * Aggregated records of completed sell trades with their matched buy costs.
 * The engine stopped writing closed-trades.json in issue #2736: no sale, fill
 * correction or start-up rebuild calls record(), migrateFromFills() or the
 * apply*Correction() writers any more. Entry-tranche recovery still loads an
 * existing file read-only. The module goes in a later release; it is never a
 * P&L source.
 */

const { pairCycleFills } = require('../shared/cycle-pairing.mjs');
const fs = require('fs');
const path = require('path');
const { resolveFundDataDir } = require('./fund-paths');
const { atomicWriteSync } = require('./durable-write');
const { quarantineFile } = require('./state-file-quarantine');
const { createContextLogger } = require('./logger');
const { roundAsset, roundUSDC } = require('./volatility-utils');

/**
 * Dedup key for a closed trade. Keyed on sellOrderId ALONE — each sell order
 * closes exactly one cycle's worth of buys and has one aggregate record. (A
 * true partial body-TP fill normally re-places its residual under a NEW
 * orderId; when a second booking keeps the same orderId, record() updates the
 * existing aggregate instead of creating a second record.) Keying on
 * `sellOrderId:qtySold` instead let the live path (qtySold = size over the
 * newly-ingested fills) and migrateFromFills (qtySold = size over ALL rows for
 * the orderId) compute different qtys for the same sell → different keys →
 * the same trade recorded twice, double-counting totalPnl (issue #108).
 *
 * Fallback to `sellOrderId:qtySold:timestamp` only when sellOrderId is missing
 * (legacy/manual rows) so distinct unlinked trades aren't collapsed into one.
 * @param {{sellOrderId?: string|null, qtySold?: number, timestamp?: number}} trade
 * @returns {string}
 */
const dedupKeyFor = (trade) =>
  trade.sellOrderId
    ? `${trade.sellOrderId}`
    : `${trade.sellOrderId}:${trade.qtySold?.toFixed(8)}:${trade.timestamp}`;

/**
 * @typedef {Object} ClosedTrade
 * @property {string} sellOrderId
 * @property {number} timestamp
 * @property {number} recordedAt
 * @property {number} qtySold
 * @property {number} sellProceeds
 * @property {number} sellFees
 * @property {number} costBasis
 * @property {number} buyAvgPrice
 * @property {number} pnl
 * @property {number} holdbackAsset - reserves booked (≥ 0)
 * @property {number} [reservesSoldAsset] - reserves a stale TP sold beyond its body (#770)
 * @property {boolean} isPartial
 * @property {string|null} bodyId
 * @property {string|null} bodyTier
 * @property {string|null} cycleId
 * @property {string[]} buyOrderIds
 * @property {string} source
 * @property {string[]} [appliedBuyCorrections] - buy-correction ids already applied
 * @property {number} [buyCorrectionCostRemainder] - unrounded cost carried between buy corrections
 * @property {number} [buyCorrectionPnlRemainder] - unrounded pnl carried between buy corrections
 * @property {string[]} [appliedSellCorrections] - sell-correction ids already applied
 * @property {number} [sellCorrectionProceedsRemainder] - unrounded proceeds carried between sell corrections
 * @property {number} [sellCorrectionFeesRemainder] - unrounded fees carried between sell corrections
 * @property {number} [sellCorrectionPnlRemainder] - unrounded pnl carried between sell corrections
 */

const getClosedTradesPath = (exchange, pair) => {
  return path.join(resolveFundDataDir(exchange, pair), 'closed-trades.json');
};

/**
 * Create closed trades ledger instance
 * @param {string} exchange
 * @param {string} [pair]
 * @returns {Object}
 */
const createClosedTrades = (exchange, pair) => {
  const logger = createContextLogger({ exchange, pair });
  /** @type {ClosedTrade[]} */
  const trades = [];
  /** @type {Set<string>} Aggregate keys (see dedupKeyFor — keyed on sellOrderId) */
  const dedupKeys = new Set();

  const load = () => {
    const filePath = getClosedTradesPath(exchange, pair);
    if (!fs.existsSync(filePath)) return false;

    // A transient read error leaves a valid file in place; only unparseable
    // content is quarantined.
    let text;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return false;
      logger.error(`❌ [${exchange}] Failed to read closed trades (file left in place): ${err.message}`, {
        filePath,
        error: err.message,
      });
      throw err;
    }

    try {
      const raw = JSON.parse(text);
      const arr = Array.isArray(raw) ? raw : [];
      trades.length = 0;
      dedupKeys.clear();
      for (const t of arr) {
        trades.push(t);
        dedupKeys.add(dedupKeyFor(t));
      }
      logger.info(`📋 [${exchange}] Loaded ${trades.length} closed trades`, {
        filePath,
        tradeCount: trades.length,
      });
      return true;
    } catch (err) {
      // Preserve the original bytes: migrateFromFills will persist() a rebuilt
      // file over this path, and per-sell records aren't reproducible from fills.
      const quarantinePath = quarantineFile(filePath, logger);
      logger.warn(`⚠️ [${exchange}] Failed to load closed trades: ${err.message}`, {
        filePath,
        quarantinePath,
        error: err.message,
      });
      return false;
    }
  };

  const persist = () => {
    const filePath = getClosedTradesPath(exchange, pair);
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    atomicWriteSync(filePath, JSON.stringify(trades, null, 2));
  };

  /**
   * Record a closed trade. New sell orders append a record. A booking that
   * adds newly-ingested execution to an existing sell order passes `additive`
   * so its quantities and realized values merge in place; a replay leaves the
   * existing record untouched.
   * @param {ClosedTrade} trade
   * @param {{additive?: boolean, persist?: boolean}} [options] - `persist: false`
   *   defers the disk write to the caller (batch callers persist once)
   * @returns {boolean} Whether the ledger changed (false for a replay)
   */
  const record = (trade, { additive = false, persist: shouldPersist = true } = {}) => {
    const key = dedupKeyFor(trade);
    if (dedupKeys.has(key)) {
      if (!additive) return false;

      const existing = trades.find(t => dedupKeyFor(t) === key);
      if (!existing) return false;

      const number = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
      const add = (field, round) => {
        existing[field] = round(number(existing[field]) + number(trade[field]));
      };

      add('qtySold', roundAsset);
      add('sellProceeds', roundUSDC);
      add('sellFees', roundUSDC);
      add('costBasis', roundUSDC);
      add('pnl', roundUSDC);
      add('holdbackAsset', roundAsset);

      const reservesSoldAsset = roundAsset(
        number(existing.reservesSoldAsset) + number(trade.reservesSoldAsset)
      );
      if (reservesSoldAsset > 0 || existing.reservesSoldAsset != null || trade.reservesSoldAsset != null) {
        existing.reservesSoldAsset = reservesSoldAsset;
      }

      if (Number.isFinite(Number(trade.timestamp))
        && (!Number.isFinite(Number(existing.timestamp)) || trade.timestamp > existing.timestamp)) {
        existing.timestamp = trade.timestamp;
      }
      if (Number.isFinite(Number(trade.recordedAt))
        && (!Number.isFinite(Number(existing.recordedAt)) || trade.recordedAt > existing.recordedAt)) {
        existing.recordedAt = trade.recordedAt;
      }
      if (Number.isFinite(Number(trade.buyAvgPrice))) existing.buyAvgPrice = trade.buyAvgPrice;
      if (trade.isPartial !== undefined) existing.isPartial = trade.isPartial;
      for (const field of ['bodyId', 'bodyTier', 'cycleId', 'source']) {
        if (trade[field] != null) existing[field] = trade[field];
      }
      existing.buyOrderIds = [...new Set([
        ...(existing.buyOrderIds || []),
        ...(trade.buyOrderIds || []),
      ])];

      if (shouldPersist) persist();
      return true;
    }
    dedupKeys.add(key);
    trades.push(trade);
    if (shouldPersist) persist();
    return true;
  };

  /** Correct consumed buy cost without changing booking quantities. */
  const applyBuyCorrection = (correction) => {
    const before = structuredClone(trades);
    let changed = false;
    for (const sell of correction.sells) {
      const trade = trades.find(row => row.sellOrderId === sell.sellOrderId);
      if (!trade || trade.appliedBuyCorrections?.includes(correction.id)) continue;
      const cost = trade.costBasis + sell.costDelta + (trade.buyCorrectionCostRemainder || 0);
      const pnl = trade.pnl - sell.costDelta + (trade.buyCorrectionPnlRemainder || 0);
      trade.costBasis = roundUSDC(cost);
      trade.pnl = roundUSDC(pnl);
      trade.buyCorrectionCostRemainder = cost - trade.costBasis;
      trade.buyCorrectionPnlRemainder = pnl - trade.pnl;
      if (trade.qtySold > 0) trade.buyAvgPrice = trade.costBasis / trade.qtySold;
      trade.appliedBuyCorrections = [...(trade.appliedBuyCorrections || []), correction.id];
      changed = true;
    }
    if (changed) {
      try { persist(); } catch (err) { trades.splice(0, trades.length, ...before); throw err; }
    }
  };

  /** Correct already-booked sell proceeds and fees without changing quantity or cost. */
  const applySellCorrection = (correction) => {
    const trade = trades.find(row => row.sellOrderId === correction.orderId);
    if (!trade || trade.appliedSellCorrections?.includes(correction.id)) return false;
    if (Math.abs(correction.auditProceedsDelta) <= 1e-12
      && Math.abs(correction.auditFeesDelta) <= 1e-12
      && Math.abs(correction.auditPnlDelta) <= 1e-12) return false;

    const before = structuredClone(trades);
    const proceeds = trade.sellProceeds + correction.auditProceedsDelta
      + (trade.sellCorrectionProceedsRemainder || 0);
    const fees = trade.sellFees + correction.auditFeesDelta
      + (trade.sellCorrectionFeesRemainder || 0);
    const pnl = trade.pnl + correction.auditPnlDelta
      + (trade.sellCorrectionPnlRemainder || 0);
    trade.sellProceeds = roundUSDC(proceeds);
    trade.sellFees = roundUSDC(fees);
    trade.pnl = roundUSDC(pnl);
    trade.sellCorrectionProceedsRemainder = proceeds - trade.sellProceeds;
    trade.sellCorrectionFeesRemainder = fees - trade.sellFees;
    trade.sellCorrectionPnlRemainder = pnl - trade.pnl;
    trade.appliedSellCorrections = [...(trade.appliedSellCorrections || []), correction.id];
    try { persist(); } catch (err) { trades.splice(0, trades.length, ...before); throw err; }
    return true;
  };

  const getAll = () => [...trades].sort((a, b) => a.timestamp - b.timestamp);
  const getTotalPnL = () => roundUSDC(trades.reduce((s, t) => s + (t.pnl || 0), 0));
  // Net of reserves a stale TP sold beyond its body (#770): that asset left
  // the reserves, and its proceeds are already in the trade's pnl.
  const getTotalHoldback = () => roundAsset(trades.reduce((s, t) => s + (t.holdbackAsset || 0) - (t.reservesSoldAsset || 0), 0));
  const getCount = () => trades.length;
  const getByCycleId = (cycleId) => trades.filter(t => t.cycleId === cycleId);

  /**
   * Backfill closed-trades from fill ledger.
   *
   * Idempotent: each generated entry carries a sellOrderId and is dedup'd
   * via record() (keyed on sellOrderId alone — see dedupKeyFor). Safe to
   * call on every engine startup — it'll only
   * add missing entries, leaving live engine-recorded entries untouched.
   *
   * This was originally a one-time migration gated on `trades.length === 0`,
   * but that gate failed to self-heal post-rectification scenarios where
   * closed-trades.json was cleared (or partially repopulated by post-rectify
   * sells) while the ledger had a fuller history. Now we always run and rely
   * on record()'s dedup.
   * @param {Object} fillLedger
   */
  const migrateFromFills = (fillLedger) => {
    const allFills = fillLedger.getAllFills();
    if (allFills.length === 0) return;

    // Some old buys name their body but have no TP order stamp. Resolve that
    // legacy link only if the body has one sell; multiple TPs need explicit
    // links or booking annotations to distinguish their costs and reserves.
    const sellForBody = new Map();
    const metadata = new Map();
    for (const fill of allFills) {
      if (fill.side !== 'sell') continue;
      if (fill.bodyId) {
        if (!sellForBody.has(fill.bodyId)) sellForBody.set(fill.bodyId, fill.orderId);
        else if (sellForBody.get(fill.bodyId) !== fill.orderId) sellForBody.set(fill.bodyId, null);
      }
      const previous = metadata.get(fill.orderId);
      metadata.set(fill.orderId, {
        tier: previous?.tier ?? fill.bodyTier,
        cycleId: previous?.cycleId ?? fill.cycleId,
        isPartial: Boolean(previous?.isPartial || fill.partialFill),
        foreign: Boolean(previous?.foreign || fill.untrackedSell),
      });
    }
    const linked = allFills.map(fill => {
      const sellOrderId = sellForBody.get(fill.bodyId);
      return fill.side === 'buy' && !fill.sellOrderId && !fill.consumedBy && sellOrderId
        ? { ...fill, sellOrderId } : fill;
    });
    let addedCount = 0;
    for (const sell of pairCycleFills(linked).sells.values()) {
      const meta = metadata.get(sell.orderId);
      if (meta.foreign || (sell.pnl == null && sell.costBasis == null)) continue;
      // A booking annotation remains authoritative even if linked buy rows
      // are missing (or arrived after the original sale).
      const pnl = sell.pnl ?? sell.proceeds - sell.costBasis;
      // Uncovered proceeds belong to the sale, but contribute neither P&L
      // nor cost to the covered part of a partly recovered sell.
      const costBasis = sell.pnlProceeds - pnl;
      if (record({
        sellOrderId: sell.orderId,
        timestamp: sell.timestamp,
        recordedAt: Date.now(),
        qtySold: sell.size,
        sellProceeds: roundUSDC(sell.proceeds),
        sellFees: roundUSDC(sell.fee),
        costBasis: roundUSDC(costBasis),
        buyAvgPrice: roundUSDC(sell.linkedSize > 0 ? sell.linkedCost / sell.linkedSize
          : sell.size > 0 ? costBasis / sell.size : 0),
        pnl: roundUSDC(pnl),
        holdbackAsset: roundAsset(sell.holdback),
        reservesSoldAsset: roundAsset(sell.reservesSold),
        isPartial: meta.isPartial,
        bodyId: sell.bodyId,
        bodyTier: meta.tier || null,
        cycleId: meta.cycleId || null,
        buyOrderIds: sell.buyKeys.filter(key => !key.startsWith('__noorder__:')),
        source: 'migration',
      }, { persist: false })) addedCount += 1;
    }

    // One write, and none at all when the file already holds every trade.
    if (addedCount > 0) persist();
    if (trades.length > 0) {
      logger.info(`📋 [${exchange}] Migrated ${trades.length} closed trades from fill ledger (P&L: $${getTotalPnL().toFixed(2)})`, {
        tradeCount: trades.length,
        totalPnl: getTotalPnL(),
        source: 'fill-ledger',
      });
    }
  };

  return {
    load,
    persist,
    record,
    getAll,
    getTotalPnL,
    getTotalHoldback,
    getCount,
    getByCycleId,
    migrateFromFills,
    applyBuyCorrection,
    applySellCorrection,
  };
};

module.exports = {
  createClosedTrades,
  getClosedTradesPath,
};
