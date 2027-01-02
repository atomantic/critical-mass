// @ts-check
/**
 * Manual Trade Tracker
 *
 * Tracks manual trades made outside the regime engine (e.g., sell-first
 * rebalancing orders). Each manual trade pairs a sell with a recovery buy,
 * and the system monitors the buy order until it fills.
 *
 * Also records exchange orders the operator has identified as outside this
 * fund (`externalOrders`). The drift sweep skips those even when the ledger
 * holds a slice of the order, so a manual fill does not keep warning.
 *
 * State is persisted to data/<exchange>/<pair>/manual-trades.json.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { SIZE_EPSILON } = require('../../shared/cycle-pairing.mjs');
const { resolveFundDataDir } = require('../config/fund-paths');
const { atomicWriteSync } = require('../storage/durable-write');
const { quarantineFile } = require('../storage/state-file-quarantine');
const { createContextLogger } = require('../logger');
const { findInvalidManualTradesReason } = require('../storage/persisted-payload-validation');

/**
 * @typedef {Object} ManualTrade
 * @property {number} [buyQuoteAmount] - Quote amount of the buy fills
 * @property {string} id
 * @property {string|null} sellOrderId - null on buy-first trades
 * @property {number|null} sellPrice
 * @property {number|null} sellSize
 * @property {number|null} sellQuoteAmount
 * @property {number|null} sellTimestamp
 * @property {string[]} sellFillTradeIds
 * @property {string|null} buyOrderId
 * @property {number|null} buyPrice
 * @property {number|null} buySize
 * @property {number|null} buyPlacedAt
 * @property {number|null} buyFilledAt
 * @property {string[]} buyFillTradeIds
 * @property {RecoveryAttempt[]} [recoveryAttempts] - Sell-first only: every recovery buy placed or linked, oldest first
 * @property {{at:number, error:string|null, message:string}|null} [lastCheck] - Outcome of the most recent status check or recovery operation
 * @property {'sell_recorded'|'buy_pending'|'buy_cancelled'|'buy_recorded'|'tp_pending'|'completed'|'dismissed'} status
 * @property {'sell_first'|'buy_first'|'paired'} tradeType
 * @property {string|null} bodyId
 * @property {BodyIntent|null} bodyIntent
 * @property {RecoveryIntent|null} [recoveryIntent] - Sell-first only: recovery buy submitted (or about to be) whose outcome is not yet recorded
 * @property {number} [recoveryIntentSeq] - Sell-first only: recovery placements ever attempted; seeds each intent's client order id
 * @property {string} note
 * @property {number} createdAt
 * @property {number} updatedAt
 */

/**
 * Durable record of a buy-first import's body creation (issue #1022). Written
 * BEFORE the body is published anywhere, so a crash or a thrown publication
 * can always be resumed with the same body identity instead of being inferred
 * from a ledger bodyId alone.
 * @typedef {Object} BodyIntent
 * @property {string} bodyId - Stable id of the body this import creates
 * @property {Object|null} body - Complete body payload; dropped once committed
 * @property {'pending'|'committed'} phase
 * @property {number} createdAt
 * @property {number|null} committedAt
 */

/**
 * An exchange order the operator identified as outside this fund. The drift
 * sweep skips it even when the ledger already holds part of the order.
 * @typedef {Object} ExternalOrder
 * @property {string} orderId
 * @property {string} note
 * @property {number} recordedAt
 * @property {string} [clientOrderId]
 * @property {number} [exchangeSize]
 * @property {number} [ledgerSize]
 */

/**
 * Durable record of a sell-first recovery buy placement (issue #1058). Written
 * BEFORE the order is submitted, so a crash, restart or transport error between
 * the exchange accepting the order and the store recording it can never be
 * mistaken for "no buy placed": the intent blocks another placement until the
 * exchange is asked about its client order id.
 * @typedef {Object} RecoveryIntent
 * @property {string} clientOrderId - Deterministic id sent with the order
 * @property {number} attempt - 1-based placement sequence the id was derived from
 * @property {string} productId
 * @property {number} size
 * @property {number} price
 * @property {number} createdAt
 */

/**
 * Deterministic client order id for one recovery placement: UUID-shaped (every
 * adapter accepts it — Crypto.com caps client_oid at 36 characters) and derived
 * only from the trade id and attempt number, so it is reproducible from the
 * persisted record.
 * @param {string} tradeId
 * @param {number} attempt
 * @returns {string}
 */
const recoveryClientOrderId = (tradeId, attempt) => {
  const hex = crypto.createHash('sha256').update(`manual-recovery:${tradeId}:${attempt}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const INTENT_PHASE = Object.freeze({
  PENDING: 'pending',
  COMMITTED: 'committed',
});

/**
 * One recovery buy order for a sell-first trade (issue #1034). The attempt list
 * is append-only history: a terminal attempt keeps its order id and whatever
 * it executed, so a replacement only has to cover what is still missing.
 * @typedef {Object} RecoveryAttempt
 * @property {string} orderId
 * @property {'placed'|'linked'} kind
 * @property {number|null} price - Limit price when placed by us
 * @property {number|null} size - Planned quantity when placed by us
 * @property {number|null} startedAt
 * @property {'filled'|'cancelled'|null} outcome - null while the order may still be live
 * @property {string|null} exchangeStatus - Terminal status the exchange reported
 * @property {number} filledSize
 * @property {number} filledQuote
 * @property {string[]} fillTradeIds
 * @property {number|null} endedAt
 */

const STATUS = Object.freeze({
  SELL_RECORDED: 'sell_recorded',
  BUY_PENDING: 'buy_pending',
  // The recovery buy left the book without covering the whole sell (issue
  // #1034), or the sell grew after it completed (#3173). Terminal for that
  // order, but the trade itself stays recoverable: retryRecovery places/links
  // a replacement for the uncovered remainder.
  BUY_CANCELLED: 'buy_cancelled',
  BUY_RECORDED: 'buy_recorded',
  TP_PENDING: 'tp_pending',
  COMPLETED: 'completed',
  DISMISSED: 'dismissed',
});

/**
 * @param {{orderId: string, kind: 'placed'|'linked', price?: number|null, size?: number|null, startedAt?: number|null}} args
 * @returns {RecoveryAttempt}
 */
const newAttempt = ({ orderId, kind, price = null, size = null, startedAt = Date.now() }) => ({
  orderId,
  kind,
  price,
  size,
  startedAt,
  outcome: null,
  exchangeStatus: null,
  filledSize: 0,
  filledQuote: 0,
  fillTradeIds: [],
  endedAt: null,
});

/**
 * Give a record written before attempts were tracked an attempt list that
 * matches its legacy fields, so every reader can rely on it.
 * @param {ManualTrade} trade
 */
const normalizeRecoveryAttempts = (trade) => {
  if (trade.tradeType !== 'sell_first' || Array.isArray(trade.recoveryAttempts)) return;
  trade.recoveryAttempts = [];
  if (!trade.buyOrderId) return;
  const attempt = newAttempt({
    orderId: trade.buyOrderId,
    kind: trade.buyPlacedAt ? 'placed' : 'linked',
    price: trade.buyPlacedAt ? trade.buyPrice : null,
    size: trade.buyPlacedAt ? trade.buySize : null,
    startedAt: trade.buyPlacedAt || trade.updatedAt || null,
  });
  if (trade.status === STATUS.COMPLETED) {
    attempt.outcome = 'filled';
    attempt.filledSize = trade.buySize || 0;
    attempt.filledQuote = (trade.buySize || 0) * (trade.buyPrice || 0);
    attempt.fillTradeIds = trade.buyFillTradeIds || [];
    attempt.endedAt = trade.buyFilledAt || null;
  }
  trade.recoveryAttempts.push(attempt);
};

/**
 * Quantity and quote already recovered by a sell-first trade's terminal
 * attempts. A live attempt contributes nothing until it is confirmed terminal.
 * @param {ManualTrade} trade
 * @returns {{size:number, quote:number, tradeIds:string[]}}
 */
const getRecoveredTotals = (trade) => {
  const done = (trade.recoveryAttempts || []).filter((a) => a.outcome);
  return {
    size: done.reduce((sum, a) => sum + a.filledSize, 0),
    quote: done.reduce((sum, a) => sum + a.filledQuote, 0),
    tradeIds: done.flatMap((a) => a.fillTradeIds),
  };
};

/**
 * Sold quantity a sell-first trade still has to buy back, with float noise
 * removed so the adapter's floor-to-increment does not shave a satoshi.
 * @param {ManualTrade} trade
 * @returns {number}
 */
const getUncoveredSize = (trade) => {
  const remaining = (trade.sellSize || 0) - getRecoveredTotals(trade).size;
  return remaining > SIZE_EPSILON ? Math.round(remaining * 1e10) / 1e10 : 0;
};

const getStorePath = (exchange, pair) => {
  return path.join(resolveFundDataDir(exchange, pair), 'manual-trades.json');
};

/**
 * Whether a trade holds this buy, as its current buy or any recovery attempt.
 * @param {ManualTrade} trade
 * @param {string} orderId
 */
const tradeOwnsBuy = (trade, orderId) => trade.buyOrderId === orderId
  || (trade.recoveryAttempts || []).some((a) => a.orderId === orderId);

/**
 * @param {ManualTrade} trade
 * @param {string} buyOrderId
 */
const describeBuyOwner = (trade, buyOrderId) => `Buy order ${buyOrderId} already belongs to manual trade ${trade.id} (${trade.tradeType}, sell ${trade.sellOrderId || 'none'})`;

/**
 * Create manual trade store instance
 * @param {string} exchange
 * @param {string} [pair]
 * @returns {Object}
 */
const createManualTradeStore = (exchange, pair) => {
  const logger = createContextLogger({ exchange, pair });
  /** @type {Map<string, ManualTrade>} */
  const trades = new Map();
  /** @type {Set<string>} orderIds dismissed from the unaccounted fills view */
  const dismissedFillOrderIds = new Set();
  /** @type {Map<string, ExternalOrder>} orders known to be outside this fund */
  const externalOrders = new Map();

  const persist = () => {
    const filePath = getStorePath(exchange, pair);
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const data = {
      trades: Array.from(trades.values()),
      dismissedFillOrderIds: Array.from(dismissedFillOrderIds),
      externalOrders: Array.from(externalOrders.values()),
    };
    atomicWriteSync(filePath, JSON.stringify(data, null, 2));
  };

  /**
   * Deep copy of every in-memory store field, plus the live trade objects the
   * copies belong to, so a failed mutation can be undone in place.
   */
  const captureState = () => ({
    trades: Array.from(trades.entries(), ([id, trade]) => ({ id, trade, copy: structuredClone(trade) })),
    dismissed: Array.from(dismissedFillOrderIds),
    external: Array.from(externalOrders.entries(), ([orderId, row]) => ({ orderId, row: structuredClone(row) })),
  });

  /**
   * Put the store back to a captured state. Each trade object keeps its
   * identity, because callers hold trade references across the write.
   * @param {ReturnType<typeof captureState>} snapshot
   */
  const restoreState = (snapshot) => {
    trades.clear();
    for (const { id, trade, copy } of snapshot.trades) {
      for (const key of Object.keys(trade)) delete (/** @type {Record<string, unknown>} */ (trade))[key];
      Object.assign(trade, copy);
      trades.set(id, trade);
    }
    dismissedFillOrderIds.clear();
    for (const id of snapshot.dismissed) dismissedFillOrderIds.add(id);
    externalOrders.clear();
    for (const { orderId, row } of snapshot.external) externalOrders.set(orderId, row);
  };

  /**
   * Run a mutation that ends in persist(). If anything throws, including a
   * failed write, the in-memory store is restored to its pre-call state and the
   * error is rethrown, so the cache never diverges from manual-trades.json.
   * @template T
   * @param {() => T} mutate
   * @returns {T}
   */
  const mutateAndPersist = (mutate) => {
    const snapshot = captureState();
    try {
      return mutate();
    } catch (err) {
      restoreState(snapshot);
      throw err;
    }
  };

  /** @type {Map<string, Promise<void>>} */
  const orderLocks = new Map();

  const load = () => {
    const filePath = getStorePath(exchange, pair);
    if (!fs.existsSync(filePath)) return;

    // A read error (EIO/EMFILE/EACCES, read racing a rename) is transient and the
    // file is still valid: surface it without moving the file aside.
    let text;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return;
      logger.error(`❌ [${exchange}] Failed to read manual trades (file left in place): ${err.message}`, {
        filePath,
        error: err.message,
      });
      throw err;
    }

    try {
      const raw = JSON.parse(text);
      const invalidReason = findInvalidManualTradesReason(raw);
      if (invalidReason) throw new Error(`manual-trades.json ${invalidReason}`);
      // Build locally and commit only after the whole file validates.
      const loadedTrades = [];
      const loadedDismissed = [];
      const loadedExternal = [];
      if (Array.isArray(raw.trades)) {
        for (const t of raw.trades) {
          if (!t.tradeType) t.tradeType = 'sell_first';
          if (t.bodyId === undefined) t.bodyId = null;
          if (t.bodyIntent === undefined) t.bodyIntent = null;
          if (t.recoveryIntent === undefined) t.recoveryIntent = null;
          normalizeRecoveryAttempts(t);
          loadedTrades.push(t);
        }
      }
      if (Array.isArray(raw.dismissedFillOrderIds)) {
        loadedDismissed.push(...raw.dismissedFillOrderIds);
      }
      if (Array.isArray(raw.externalOrders)) {
        for (const row of raw.externalOrders) {
          if (row && typeof row.orderId === 'string' && row.orderId.trim()) loadedExternal.push(row);
        }
      }
      for (const t of loadedTrades) trades.set(t.id, t);
      for (const id of loadedDismissed) dismissedFillOrderIds.add(id);
      for (const row of loadedExternal) externalOrders.set(row.orderId, row);
      logger.info(`📋 [${exchange}] Loaded ${trades.size} manual trades, ${dismissedFillOrderIds.size} dismissed fills, ${externalOrders.size} external orders`, {
        filePath,
        tradeCount: trades.size,
        dismissedFillCount: dismissedFillOrderIds.size,
        externalOrderCount: externalOrders.size,
      });
    } catch (err) {
      // The next persist() would overwrite the file with an empty store.
      const quarantinePath = quarantineFile(filePath, logger);
      logger.warn(`⚠️ [${exchange}] Failed to load manual trades: ${err.message}`, {
        filePath,
        quarantinePath,
        error: err.message,
      });
    }
  };

  /**
   * Grow a sell-first trade to the fuller fill set a repeated import found
   * (#3173: the order was still filling when it was first imported). A live
   * recovery buy is left alone; a completed recovery that no longer covers the
   * sell becomes retryable for the rest. Nothing is placed here.
   * @param {ManualTrade} trade
   * @param {{sellPrice:number, sellSize:number, sellQuoteAmount:number, sellTimestamp:number, sellFillTradeIds:string[]}} totals
   */
  const refreshSellTotals = (trade, { sellPrice, sellSize, sellQuoteAmount, sellTimestamp, sellFillTradeIds }) => {
    // Replays of an unchanged sell are the common case: exit before any snapshot.
    if (trade.tradeType !== 'sell_first' || trade.status === STATUS.DISMISSED) return;
    const recordedSize = trade.sellSize || 0;
    if (!(sellSize > recordedSize + SIZE_EPSILON)) return;
    mutateAndPersist(() => {
      const now = Date.now();
      Object.assign(trade, { sellPrice, sellSize, sellQuoteAmount, sellTimestamp, sellFillTradeIds, updatedAt: now });
      // A record that already recovered this much has nothing to reopen for.
      if (trade.status === STATUS.COMPLETED && getUncoveredSize(trade) > 0) {
        trade.status = STATUS.BUY_CANCELLED;
        trade.buyFilledAt = null;
        trade.lastCheck = { at: now, error: null, message: `Sell grew from ${recordedSize} to ${sellSize}; ${getUncoveredSize(trade)} still to recover` };
      }
      persist();
    });
  };

  /**
   * Build a new ManualTrade record with shared defaults, store it, and persist.
   * @param {Object} params
   * @param {ManualTrade['status']} params.status
   * @param {ManualTrade['tradeType']} params.tradeType
   * @param {{sellOrderId: string, sellPrice: number, sellSize: number, sellQuoteAmount: number, sellTimestamp: number, sellFillTradeIds?: string[]}} [params.sell]
   * @param {{buyOrderId: string, buyPrice: number, buySize: number, buyTimestamp: number, buyFillTradeIds?: string[]}} [params.buy]
   * @param {string} [params.note]
   * @param {Pick<ManualTrade, 'recoveryAttempts'|'lastCheck'|'recoveryIntent'|'recoveryIntentSeq'>} [params.extra]
   * @returns {ManualTrade}
   */
  const createTradeRecord = ({ status, tradeType, sell, buy, note, extra }) => {
    const now = Date.now();
    /** @type {ManualTrade} */
    const trade = {
      id: crypto.randomUUID(),
      sellOrderId: sell ? sell.sellOrderId : null,
      sellPrice: sell ? sell.sellPrice : null,
      sellSize: sell ? sell.sellSize : null,
      sellQuoteAmount: sell ? sell.sellQuoteAmount : null,
      sellTimestamp: sell ? sell.sellTimestamp : null,
      sellFillTradeIds: sell?.sellFillTradeIds || [],
      buyOrderId: buy ? buy.buyOrderId : null,
      buyPrice: buy ? buy.buyPrice : null,
      buySize: buy ? buy.buySize : null,
      buyPlacedAt: buy ? buy.buyTimestamp : null,
      buyFilledAt: buy ? buy.buyTimestamp : null,
      buyFillTradeIds: buy?.buyFillTradeIds || [],
      status,
      tradeType,
      bodyId: null,
      bodyIntent: null,
      note: note || '',
      createdAt: now,
      updatedAt: now,
      ...extra,
    };

    trades.set(trade.id, trade);
    persist();
    return trade;
  };

  /**
   * createTradeRecord under a rollback snapshot. Callers already inside a
   * mutateAndPersist use createTradeRecord directly, so there is one snapshot.
   */
  const insertTradeRecord = (params) => mutateAndPersist(() => createTradeRecord(params));

  /**
   * Add a manual sell trade, or refresh the one already recorded for the order
   * @param {Object} sellData
   * @param {string} sellData.sellOrderId
   * @param {number} sellData.sellPrice
   * @param {number} sellData.sellSize
   * @param {number} sellData.sellQuoteAmount
   * @param {number} sellData.sellTimestamp
   * @param {string[]} sellData.sellFillTradeIds
   * @param {string} [sellData.note]
   * @returns {ManualTrade}
   */
  const addManualSell = (sellData) => {
    // Check if we already have a trade for this sell order
    for (const t of trades.values()) {
      if (t.sellOrderId === sellData.sellOrderId) {
        refreshSellTotals(t, sellData);
        return t; // Idempotent
      }
    }

    return insertTradeRecord({
      status: STATUS.SELL_RECORDED,
      tradeType: 'sell_first',
      sell: sellData,
      note: sellData.note,
      extra: {
        recoveryAttempts: [],
        lastCheck: null,
        recoveryIntent: null,
        recoveryIntentSeq: 0,
      },
    });
  };

  /**
   * Add a manual buy trade (buy-first flow)
   * @param {Object} buyData
   * @param {string} buyData.buyOrderId
   * @param {number} buyData.buyPrice
   * @param {number} buyData.buySize
   * @param {number} buyData.buyQuoteAmount
   * @param {number} buyData.buyTimestamp
   * @param {string[]} buyData.buyFillTradeIds
   * @param {string} [buyData.note]
   * @returns {ManualTrade}
   */
  const addManualBuy = (buyData) => {
    for (const t of trades.values()) {
      if (t.buyOrderId === buyData.buyOrderId) {
        return t; // Idempotent
      }
    }

    return insertTradeRecord({
      status: STATUS.BUY_RECORDED,
      tradeType: 'buy_first',
      buy: buyData,
      note: buyData.note,
    });
  };

  /**
   * Why a paired import of (buyOrderId, sellOrderId) would take an order
   * another manual record already owns, or null when it may proceed (issue
   * #1802). A paired import is a whole-order ownership claim: either leg
   * already held by a different record — a completed pair, a buy-first body
   * import, or a sell-first recovery (including any of its recovery attempts)
   * — is a conflict, never a re-link. The exact pair is allowed when it is a
   * retry (COMPLETED/DISMISSED) or the supported promotion of a matching
   * sell-first recovery whose only recovery order is this buy and that has no
   * unconfirmed placement in flight. Dismissed records the operator discarded
   * own nothing here; the ledger's own links still guard their orders.
   * @param {string} buyOrderId
   * @param {string} sellOrderId
   * @returns {string|null}
   */
  const findPairConflict = (buyOrderId, sellOrderId) => {
    for (const t of trades.values()) {
      if (t.buyOrderId === buyOrderId && t.sellOrderId === sellOrderId) {
        if (t.status === STATUS.COMPLETED || t.status === STATUS.DISMISSED) continue;
        if (t.recoveryIntent) {
          return `Manual trade ${t.id} has an unconfirmed recovery buy (client order id ${t.recoveryIntent.clientOrderId}); resolve it before importing this pair`;
        }
        const otherAttempt = (t.recoveryAttempts || []).find((a) => a.orderId !== buyOrderId);
        if (otherAttempt) {
          return `Manual trade ${t.id} also recovers sell ${sellOrderId} with buy ${otherAttempt.orderId}; a paired import cannot replace a multi-order recovery`;
        }
        continue;
      }
      if (t.status === STATUS.DISMISSED) continue;
      if (tradeOwnsBuy(t, buyOrderId)) return describeBuyOwner(t, buyOrderId);
      if (t.sellOrderId === sellOrderId) return `Sell order ${sellOrderId} already belongs to manual trade ${t.id} (${t.tradeType}, buy ${t.buyOrderId || 'none'})`;
    }
    return null;
  };

  /**
   * Why a buy-first import of this buy would give a body to asset another
   * record accounts for, or null (issue #3650). Only the buy's own buy_first
   * record may be retried. Dismissed records count too: dismissing clears no
   * ledger link, and addManualBuy would still return the dismissed record.
   * @param {string} buyOrderId
   * @returns {string|null}
   */
  const findBuyImportConflict = (buyOrderId) => {
    for (const t of trades.values()) {
      if (t.tradeType !== 'buy_first' && tradeOwnsBuy(t, buyOrderId)) {
        return `${describeBuyOwner(t, buyOrderId)}; it cannot be imported as a buy`;
      }
    }
    return null;
  };

  /**
   * Add a paired trade (both buy and sell already filled)
   * @param {Object} buyData
   * @param {Object} sellData
   * @param {string} [note]
   * @returns {ManualTrade}
   */
  const addPairedTrade = (buyData, sellData, note) => mutateAndPersist(() => {
    // Last line of defense (issue #1802): importPair checks this before any
    // ledger write, so reaching it with a conflict is a caller bug.
    const conflict = findPairConflict(buyData.buyOrderId, sellData.sellOrderId);
    if (conflict) throw new Error(conflict);

    // Idempotent by (buyOrderId, sellOrderId) — a retry returns the existing
    // record instead of creating a second paired-trade row for the same fills
    // (issue #691; mirrors addManualBuy/addManualSell's per-order idempotency).
    for (const t of trades.values()) {
      if (t.buyOrderId === buyData.buyOrderId && t.sellOrderId === sellData.sellOrderId) {
        if (t.status === STATUS.COMPLETED || t.status === STATUS.DISMISSED) {
          // COMPLETED: a genuine prior paired import of this exact pair —
          // nothing to do. DISMISSED: the operator explicitly dismissed this
          // pair — promoting it back to COMPLETED would silently resurrect a
          // record they chose to discard; leave it exactly as they left it.
          return t;
        }
        // A non-completed, non-dismissed record for this exact
        // (buyOrderId, sellOrderId) already exists — most likely
        // importSell's sell-first recovery flow created it (status
        // BUY_PENDING) while waiting on the recovery buy to fill, and the
        // operator has now imported the same pair directly via importPair,
        // which already fetched and linked both legs' fills. Promote it in
        // place instead of returning it unchanged (issue #726) — otherwise
        // it stays stuck at its old status forever despite nothing being
        // left to do.
        t.sellPrice = sellData.sellPrice;
        t.sellSize = sellData.sellSize;
        t.sellQuoteAmount = sellData.sellQuoteAmount;
        t.sellTimestamp = sellData.sellTimestamp;
        t.sellFillTradeIds = sellData.sellFillTradeIds || [];
        t.buyPrice = buyData.buyPrice;
        t.buySize = buyData.buySize;
        t.buyQuoteAmount = buyData.buyQuoteAmount;
        t.buyFilledAt = buyData.buyTimestamp;
        t.buyFillTradeIds = buyData.buyFillTradeIds || [];
        t.status = STATUS.COMPLETED;
        t.tradeType = 'paired';
        if (note) t.note = note;
        t.updatedAt = Date.now();
        persist();
        return t;
      }
    }

    return createTradeRecord({
      status: STATUS.COMPLETED,
      tradeType: 'paired',
      sell: sellData,
      buy: buyData,
      note,
    });
  });

  /**
   * Refresh a buy-first trade's recorded fill totals to match a fuller fill
   * set discovered on a retried import (issue #726 — the buy order was
   * still filling when the trade record was first written, so its
   * buyPrice/buySize/buyQuoteAmount/buyFillTradeIds reflected only the
   * fills seen at that time). Only called once a retry's extra fills have
   * actually been folded into the body they belong to, so the two never
   * drift apart.
   * @param {string} tradeId
   * @param {{buyPrice:number, buySize:number, buyQuoteAmount:number, buyFillTradeIds:string[]}} totals
   * @returns {ManualTrade|null}
   */
  const refreshBuyTotals = (tradeId, totals) => mutateAndPersist(() => {
    const trade = trades.get(tradeId);
    if (!trade) return null;

    trade.buyPrice = totals.buyPrice;
    trade.buySize = totals.buySize;
    trade.buyQuoteAmount = totals.buyQuoteAmount;
    trade.buyFillTradeIds = totals.buyFillTradeIds || trade.buyFillTradeIds;
    trade.updatedAt = Date.now();

    persist();
    return trade;
  });

  /**
   * Durably record the body a buy-first import is about to publish (issue
   * #1022). Must land before the body reaches the engine or regime-state.json
   * and before any ledger ownership is written, so every interruption after
   * this point resumes the SAME body instead of leaving ownership that no
   * body backs.
   * @param {string} tradeId
   * @param {Object} body - Complete body payload (deep-copied)
   * @returns {ManualTrade|null}
   */
  const recordBodyIntent = (tradeId, body) => {
    const trade = trades.get(tradeId);
    if (!trade) return null;

    const prior = { bodyIntent: trade.bodyIntent, updatedAt: trade.updatedAt };
    const now = Date.now();
    trade.bodyIntent = {
      bodyId: body.id,
      // JSON round-trip intentionally canonicalizes the in-memory copy to match
      // what persist() writes and load() restores (omitting undefined keys and
      // normalizing non-finite numbers to null) so immediate publication and
      // restart recovery always publish the exact same body (issue #1022).
      body: JSON.parse(JSON.stringify(body)),
      phase: INTENT_PHASE.PENDING,
      createdAt: now,
      committedAt: null,
    };
    trade.updatedAt = now;

    try {
      persist();
    } catch (err) {
      // An intent that never reached disk must not linger in memory, where
      // the next request's recovery would publish a body with no durable
      // record behind it.
      Object.assign(trade, prior);
      throw err;
    }
    return trade;
  };

  /**
   * Mark a buy-first trade as having a TP body placed. This is the commit
   * point of a body intent (issue #1022): callers reach it only once the body
   * is durable (or proven retired), so it also seals the intent as committed.
   * @param {string} tradeId
   * @param {string} bodyId
   * @returns {ManualTrade|null}
   */
  const markTpPlaced = (tradeId, bodyId) => mutateAndPersist(() => {
    const trade = trades.get(tradeId);
    if (!trade) return null;
    if (trade.status === STATUS.COMPLETED) return trade;

    const now = Date.now();
    trade.bodyId = bodyId;
    trade.status = STATUS.TP_PENDING;
    trade.bodyIntent = {
      bodyId,
      body: null,
      phase: INTENT_PHASE.COMMITTED,
      createdAt: trade.bodyIntent?.createdAt ?? now,
      committedAt: now,
    };
    trade.updatedAt = now;

    persist();
    return trade;
  });

  /**
   * Record a buy-first trade's closing TP fills and status in one write.
   * @param {string} tradeId
   * @param {Pick<ManualTrade, 'sellOrderId'|'sellPrice'|'sellSize'|'sellQuoteAmount'|'sellTimestamp'|'sellFillTradeIds'> & {message: string}} sellData
   * @returns {ManualTrade|null}
   */
  const completeTpTrade = (tradeId, { message, ...sellData }) => {
    const trade = trades.get(tradeId);
    if (trade?.tradeType !== 'buy_first' || trade.status !== STATUS.TP_PENDING) return null;

    const now = Date.now();
    /** @type {ManualTrade} */
    const completed = {
      ...trade,
      ...sellData,
      status: STATUS.COMPLETED,
      lastCheck: { at: now, error: null, message },
      updatedAt: now,
    };
    trades.set(tradeId, completed);
    try {
      persist();
    } catch (error) {
      trades.set(tradeId, trade);
      throw error;
    }
    return completed;
  };

  /**
   * Durably record a recovery buy about to be submitted (issue #1058). Must
   * land before placeLimitBuy is called: from then on the order may exist on
   * the exchange, and only this record lets a later request find it by client
   * order id instead of placing a second buy.
   * @param {string} tradeId
   * @param {{productId: string, size: number, price: number}} order
   * @returns {RecoveryIntent|null} The persisted intent
   */
  const recordRecoveryIntent = (tradeId, { productId, size, price }) => {
    const trade = trades.get(tradeId);
    if (!trade) return null;

    const prior = { recoveryIntent: trade.recoveryIntent, recoveryIntentSeq: trade.recoveryIntentSeq, updatedAt: trade.updatedAt };
    const now = Date.now();
    const attempt = (trade.recoveryIntentSeq || 0) + 1;
    trade.recoveryIntentSeq = attempt;
    trade.recoveryIntent = {
      clientOrderId: recoveryClientOrderId(trade.id, attempt),
      attempt,
      productId,
      size,
      price,
      createdAt: now,
    };
    trade.updatedAt = now;

    try {
      persist();
    } catch (err) {
      // An intent that never reached disk must not be submitted: the order
      // would have no durable record to reconcile from.
      Object.assign(trade, prior);
      throw err;
    }
    return trade.recoveryIntent;
  };

  /**
   * Drop a recovery intent the exchange positively confirmed it never holds
   * (clean rejection, or a client-id lookup that found no order / a cancelled
   * one with no executions), so a new placement may proceed.
   * @param {string} tradeId
   * @param {string} [message] - Recorded as the trade's lastCheck when given
   * @returns {ManualTrade|null}
   */
  const releaseRecoveryIntent = (tradeId, message) => mutateAndPersist(() => {
    const trade = trades.get(tradeId);
    if (!trade) return null;

    const now = Date.now();
    trade.recoveryIntent = null;
    if (message) trade.lastCheck = { at: now, error: null, message };
    trade.updatedAt = now;

    persist();
    return trade;
  });

  /**
   * Record a recovery buy order (newly placed, or adopted by client order id)
   * as the trade's live attempt.
   * Also resolves the trade's recovery intent in the same write, so there is
   * no moment on disk where the order is neither intended nor recorded.
   * @param {string} tradeId - Manual trade ID
   * @param {string} buyOrderId - Exchange order ID
   * @param {number} buyPrice - Limit price
   * @param {number} buySize - BTC quantity
   * @returns {ManualTrade|null}
   */
  const recordRecoveryBuy = (tradeId, buyOrderId, buyPrice, buySize) => mutateAndPersist(() => {
    const trade = trades.get(tradeId);
    if (!trade) return null;

    trade.recoveryIntent = null;
    const now = Date.now();
    normalizeRecoveryAttempts(trade);
    /** @type {RecoveryAttempt[]} */ (trade.recoveryAttempts).push(newAttempt({ orderId: buyOrderId, kind: 'placed', price: buyPrice, size: buySize, startedAt: now }));
    trade.buyOrderId = buyOrderId;
    trade.buyPrice = buyPrice;
    trade.buySize = buySize;
    trade.buyPlacedAt = now;
    trade.status = STATUS.BUY_PENDING;
    trade.lastCheck = null;
    trade.updatedAt = now;

    persist();
    return trade;
  });

  /**
   * Link an existing buy order (already placed on exchange) as the trade's
   * live attempt
   * @param {string} tradeId - Manual trade ID
   * @param {string} buyOrderId - Exchange order ID
   * @returns {ManualTrade|null}
   */
  const linkExistingBuy = (tradeId, buyOrderId) => mutateAndPersist(() => {
    const trade = trades.get(tradeId);
    if (!trade) return null;

    normalizeRecoveryAttempts(trade);
    /** @type {RecoveryAttempt[]} */ (trade.recoveryAttempts).push(newAttempt({ orderId: buyOrderId, kind: 'linked' }));
    trade.buyOrderId = buyOrderId;
    trade.status = STATUS.BUY_PENDING;
    trade.lastCheck = null;
    trade.updatedAt = Date.now();

    persist();
    return trade;
  });

  /**
   * Close the trade's live recovery attempt with the executions the exchange
   * confirmed for it, then settle the trade: COMPLETED once the caller says the
   * attempt covers the recovery or everything sold is recovered, otherwise
   * BUY_CANCELLED (recoverable).
   * The trade's buy totals always describe every attempt's executions together.
   * @param {string} tradeId - Manual trade ID
   * @param {Object} result
   * @param {'filled'|'cancelled'} result.outcome
   * @param {string} result.exchangeStatus - Status the exchange reported
   * @param {number} result.filledSize
   * @param {number} result.filledQuote
   * @param {string[]} result.fillTradeIds
   * @param {boolean} [result.completesRecovery] - The attempt covers the rest regardless of dust
   * @param {string} [result.message] - Recorded as the trade's lastCheck
   * @returns {ManualTrade|null}
   */
  const settleRecoveryAttempt = (tradeId, { outcome, exchangeStatus, filledSize, filledQuote, fillTradeIds, completesRecovery = false, message = '' }) => mutateAndPersist(() => {
    const trade = trades.get(tradeId);
    if (!trade) return null;
    normalizeRecoveryAttempts(trade);
    const attempt = /** @type {RecoveryAttempt[]} */ (trade.recoveryAttempts).find((a) => a.orderId === trade.buyOrderId && !a.outcome);
    if (!attempt) return null;

    const now = Date.now();
    Object.assign(attempt, { outcome, exchangeStatus, filledSize, filledQuote, fillTradeIds, endedAt: now });
    const recovered = getRecoveredTotals(trade);
    const complete = completesRecovery || getUncoveredSize(trade) === 0;

    trade.buyFillTradeIds = recovered.tradeIds;
    if (recovered.size > 0) {
      trade.buyPrice = recovered.quote / recovered.size;
      trade.buySize = recovered.size;
    }
    if (complete) trade.buyFilledAt = now;
    trade.status = complete ? STATUS.COMPLETED : STATUS.BUY_CANCELLED;
    trade.lastCheck = { at: now, error: null, message };
    trade.updatedAt = now;

    persist();
    return trade;
  });

  /**
   * Record the outcome of a status check or recovery operation that did not
   * change the trade's lifecycle, so the row can explain itself after a reload.
   * @param {string} tradeId
   * @param {{error?: string|null, message?: string}} check
   * @returns {ManualTrade|null}
   */
  const recordCheck = (tradeId, { error = null, message = '' }) => mutateAndPersist(() => {
    const trade = trades.get(tradeId);
    if (!trade) return null;

    trade.lastCheck = { at: Date.now(), error, message };
    persist();
    return trade;
  });

  /**
   * Dismiss fill order IDs from unaccounted fills view
   * @param {string[]} orderIds
   */
  const dismissFills = (orderIds) => mutateAndPersist(() => {
    for (const id of orderIds) {
      dismissedFillOrderIds.add(id);
    }
    persist();
  });

  /**
   * Restore dismissed fill order IDs, so the next unaccounted-fills scan and
   * drift sweep report them again. Only IDs getDismissedOrderIds offers are
   * restored: a tracked trade's own orders stay dismissed.
   * @param {string[]} orderIds
   * @returns {number} How many were restored
   */
  const undismissFills = (orderIds) => {
    const restorable = new Set(getDismissedOrderIds());
    const restored = orderIds.filter((id) => restorable.delete(id));
    for (const id of restored) dismissedFillOrderIds.delete(id);
    try {
      persist();
    } catch (err) {
      for (const id of restored) dismissedFillOrderIds.add(id);
      throw err;
    }
    return restored.length;
  };

  /**
   * Dismissed order IDs the operator can restore. A paired import dismisses its
   * own two orders, so IDs a tracked trade owns are left out.
   * @returns {string[]}
   */
  const getDismissedOrderIds = () => {
    const owned = new Set();
    for (const t of trades.values()) {
      if (t.status === STATUS.DISMISSED) continue;
      owned.add(t.sellOrderId).add(t.buyOrderId);
      for (const a of t.recoveryAttempts || []) owned.add(a.orderId);
    }
    return Array.from(dismissedFillOrderIds).filter((id) => !owned.has(id));
  };

  /**
   * Drop a tracked trade record, along with any dismissal of its two orders, in
   * one write. Ledger rows are the caller's concern.
   * @param {string} tradeId
   * @returns {ManualTrade|null} The removed record
   */
  const removeTrade = (tradeId) => {
    const trade = trades.get(tradeId);
    if (!trade) return null;

    const dismissed = [trade.sellOrderId, trade.buyOrderId].filter((id) => id && dismissedFillOrderIds.has(id));
    trades.delete(tradeId);
    for (const id of dismissed) dismissedFillOrderIds.delete(/** @type {string} */ (id));
    try {
      persist();
    } catch (err) {
      trades.set(tradeId, trade);
      for (const id of dismissed) dismissedFillOrderIds.add(/** @type {string} */ (id));
      throw err;
    }
    return trade;
  };

  /**
   * Check if a fill order ID has been dismissed
   * @param {string} orderId
   * @returns {boolean}
   */
  const isFillDismissed = (orderId) => {
    return dismissedFillOrderIds.has(orderId);
  };

  /**
   * Whether this exchange order was recorded as outside the fund.
   * @param {string} orderId
   * @returns {boolean}
   */
  const isExternalOrder = (orderId) => externalOrders.has(orderId);

  /**
   * Orders recorded as outside this fund, in recording order.
   * @returns {ExternalOrder[]}
   */
  const getExternalOrders = () => Array.from(externalOrders.values());

  /**
   * Remember exchange orders that are not this fund's. Idempotent per orderId:
   * a later record overlays the fields it supplies and keeps the rest.
   * @param {Array<Partial<ExternalOrder>>} rows
   * @returns {ExternalOrder[]}
   */
  const recordExternalOrders = (rows) => {
    if (!Array.isArray(rows) || rows.length === 0) return [];
    /** @type {Map<string, ExternalOrder>} */
    const staged = new Map();
    /** @type {ExternalOrder[]} */
    const recorded = [];
    for (const row of rows) {
      if (!row || typeof row.orderId !== 'string' || !row.orderId.trim()) {
        throw new Error('external order requires a string orderId');
      }
      /** @type {Partial<ExternalOrder>} */
      const existing = staged.get(row.orderId) || externalOrders.get(row.orderId) || {};
      /** @type {ExternalOrder} */
      const next = {
        ...existing,
        orderId: row.orderId,
        note: typeof row.note === 'string' ? row.note : (typeof existing.note === 'string' ? existing.note : ''),
        recordedAt: Number.isFinite(row.recordedAt)
          ? /** @type {number} */ (row.recordedAt)
          : (Number.isFinite(existing.recordedAt) ? /** @type {number} */ (existing.recordedAt) : Date.now()),
      };
      const clientOrderId = typeof row.clientOrderId === 'string' && row.clientOrderId
        ? row.clientOrderId
        : existing.clientOrderId;
      if (typeof clientOrderId === 'string' && clientOrderId) next.clientOrderId = clientOrderId;
      if (Number.isFinite(row.exchangeSize)) next.exchangeSize = row.exchangeSize;
      else if (Number.isFinite(existing.exchangeSize)) next.exchangeSize = existing.exchangeSize;
      if (Number.isFinite(row.ledgerSize)) next.ledgerSize = row.ledgerSize;
      else if (Number.isFinite(existing.ledgerSize)) next.ledgerSize = existing.ledgerSize;
      staged.set(row.orderId, next);
      recorded.push(next);
    }
    /** @type {Map<string, ExternalOrder | undefined>} */
    const prior = new Map();
    for (const [orderId, next] of staged) {
      prior.set(orderId, externalOrders.get(orderId));
      externalOrders.set(orderId, next);
    }
    try {
      persist();
    } catch (err) {
      for (const [orderId, prev] of prior) {
        if (prev === undefined) externalOrders.delete(orderId);
        else externalOrders.set(orderId, prev);
      }
      throw err;
    }
    return recorded;
  };

  /**
   * Get all manual trades
   * @returns {ManualTrade[]}
   */
  const getAll = () => Array.from(trades.values()).sort((a, b) => b.createdAt - a.createdAt);

  /**
   * Get a manual trade by ID
   * @param {string} tradeId
   * @returns {ManualTrade|null}
   */
  const getById = (tradeId) => trades.get(tradeId) || null;

  /**
   * Trades whose body creation was interrupted before it committed (#1022).
   * @returns {ManualTrade[]}
   */
  const getPendingBodyIntents = () => getAll().filter(t => t.bodyIntent?.phase === INTENT_PHASE.PENDING);

  /**
   * Trades with a recovery buy whose submission outcome is unrecorded (#1058).
   * @returns {ManualTrade[]}
   */
  const getPendingRecoveryIntents = () => getAll().filter(t => t.recoveryIntent);

  /**
   * The sell-first trade a buy order recovers, or null (issue #3128). Matches
   * any recovery attempt, placed or linked, and a pending intent by its client
   * order id: the exchange can report the order before placement returns its
   * exchange id. Settlement of such a buy belongs to checkPendingBuy.
   * @param {string} orderId
   * @param {string|null} [clientOrderId]
   * @returns {ManualTrade|null}
   */
  const findRecoveryBuyOwner = (orderId, clientOrderId = null) => {
    for (const t of trades.values()) {
      if (t.tradeType !== 'sell_first') continue;
      if (orderId && tradeOwnsBuy(t, orderId)) return t;
      if (clientOrderId && t.recoveryIntent?.clientOrderId === clientOrderId) return t;
    }
    return null;
  };

  /**
   * Store-owned async serialization keyed by order. Every importer built over
   * this store shares the queue, so overlapping requests for one order run one
   * at a time (check -> placement -> association) while other orders proceed
   * independently. The lock is released in `finally` once `fn` settles; there
   * is deliberately no timeout, so it is never dropped while a submission is
   * still awaiting the exchange.
   * @template T
   * @param {string} key
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  const withOrderLock = (key, fn) => {
    const prev = orderLocks.get(key) || Promise.resolve();
    const run = prev.then(fn);
    const tail = run.then(() => {}, () => {});
    orderLocks.set(key, tail);
    tail.then(() => {
      if (orderLocks.get(key) === tail) orderLocks.delete(key);
    });
    return run;
  };

  /**
   * Serialize work for one sell (recovery-buy placement, issue #874).
   * @template T
   * @param {string} sellOrderId
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  const withSellLock = (sellOrderId, fn) => withOrderLock(`sell:${sellOrderId}`, fn);

  /**
   * Serialize body creation/recovery for one buy (issue #1022), so concurrent
   * imports and retries resume one stable operation instead of racing to
   * create two bodies.
   * @template T
   * @param {string} buyOrderId
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  const withBuyLock = (buyOrderId, fn) => withOrderLock(`buy:${buyOrderId}`, fn);

  /**
   * Run `fn` holding both orders' locks, skipping a missing one. Buy before
   * sell is the one order every path that needs both takes, so overlapping
   * operations cannot deadlock.
   * @template T
   * @param {string|null|undefined} buyOrderId
   * @param {string|null|undefined} sellKey
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  const withBuyThenSellLock = (buyOrderId, sellKey, fn) => {
    const underSellLock = () => (sellKey ? withSellLock(sellKey, fn) : fn());
    return buyOrderId ? withBuyLock(buyOrderId, underSellLock) : underSellLock();
  };

  return {
    load,
    persist,
    withSellLock,
    withBuyLock,
    withBuyThenSellLock,
    addManualSell,
    addManualBuy,
    addPairedTrade,
    findPairConflict,
    findBuyImportConflict,
    recordRecoveryIntent,
    releaseRecoveryIntent,
    recordRecoveryBuy,
    linkExistingBuy,
    settleRecoveryAttempt,
    completeTpTrade,
    recordCheck,
    markTpPlaced,
    recordBodyIntent,
    refreshBuyTotals,
    dismissFills,
    undismissFills,
    getDismissedOrderIds,
    removeTrade,
    isFillDismissed,
    isExternalOrder,
    getExternalOrders,
    recordExternalOrders,
    getAll,
    getPendingBodyIntents,
    getPendingRecoveryIntents,
    findRecoveryBuyOwner,
    getById,
  };
};

module.exports = { createManualTradeStore, STATUS, INTENT_PHASE, SIZE_EPSILON, getUncoveredSize, recoveryClientOrderId, tradeOwnsBuy };
