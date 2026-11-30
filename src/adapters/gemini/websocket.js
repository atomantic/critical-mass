// @ts-check
/**
 * Gemini Exchange WebSocket Feed
 *
 * Connects to Gemini's v2 WebSocket for real-time market data.
 * Subscribes to L2 book updates (best bid/ask) and trades, then
 * normalises them into the standard ticker/trade interface used by
 * the rest of the codebase.
 *
 * API docs: https://docs.gemini.com/websocket/market-data/v2/about
 * - Endpoint: wss://api.gemini.com/v2/marketdata
 * - Subscribe via JSON: { type: "subscribe", subscriptions: [{ name: "l2", symbols: [...] }] }
 * - Messages: l2_updates (changes + trades), trade
 * - No auth needed for public market data
 */

const { createWebSocketLifecycle, tagFrameError } = require('../../websocket-lifecycle');
const { safeJsonParse } = require('../../shared-utils');
const { createContextLogger } = require('../../logger');

const GEMINI_WS_URL = 'wss://api.gemini.com/v2/marketdata';
// This subscription does not configure a server-side depth. Bound the effective
// local depth instead, and allow one snapshot frame to populate both sides up
// to that depth. A violation reconnects so the next session rebuilds from a
// fresh snapshot rather than continuing with an incomplete book.
const MAX_L2_LEVELS_PER_SIDE = 5000;
const MAX_L2_CHANGES_PER_FRAME = MAX_L2_LEVELS_PER_SIDE * 2;

class GeminiL2LimitError extends Error {}

/**
 * Determine the retained level count after a staged frame without mutating the
 * live book. Repeated updates to one price collapse to their final frame value.
 * @param {Map<number, number>} levels
 * @param {Map<number, number>} staged
 * @returns {number}
 */
const projectedLevelCount = (levels, staged) => {
  let count = levels.size;
  for (const [price, qty] of staged) {
    const exists = levels.has(price);
    if (qty > 0 && !exists) count++;
    else if (!(qty > 0) && exists) count--;
  }
  return count;
};

/**
 * Apply removals before additions so a same-frame replacement does not exceed
 * the validated retained-level budget even transiently.
 * @param {Map<number, number>} levels
 * @param {Map<number, number>} staged
 */
const applyLevelChanges = (levels, staged) => {
  for (const [price, qty] of staged) {
    if (!(qty > 0)) levels.delete(price);
  }
  for (const [price, qty] of staged) {
    if (qty > 0) levels.set(price, qty);
  }
};

/**
 * Safely parse JSON, returning null on failure
 * @param {string} data
 * @returns {Object|null}
 */

/**
 * Convert standard product ID (e.g. BTC-USD) to Gemini symbol (btcusd)
 * Mirrors toGeminiSymbol in api.js
 * @param {string} productId
 * @returns {string}
 */
const toGeminiSymbol = (productId) =>
  productId.toLowerCase().replace('-', '').replace('usdc', 'usd');

/**
 * Create Gemini WebSocket feed
 * @param {string} exchange - Exchange name
 * @param {import('../../websocket-feed').WebSocketConfig} config
 * @returns {{ connect: Function, disconnect: Function, isActive: Function, getStatus: Function }}
 */
const createGeminiWebSocketFeed = (exchange, config) => {
  const logger = createContextLogger({ exchange, pair: config.productId });
  const symbol = toGeminiSymbol(config.productId).toUpperCase();

  // Track best bid/ask from L2 updates.
  // The full book is maintained per side (price -> qty) from the `changes`
  // stream so that a qty=0 removal at the current best is applied as a
  // deletion and the best is recomputed from what remains (issue #144).
  // Without the book, bestBid/bestAsk only ever ratcheted one-directionally
  // (up for bid, down for ask) and produced a stale, crossed book.
  let bestBid = 0;
  let bestAsk = 0;
  let lastPrice = 0;
  const bidLevels = new Map(); // price -> qty
  const askLevels = new Map(); // price -> qty

  const subscribe = (ws) => {
    const sub = {
      type: 'subscribe',
      subscriptions: [
        { name: 'l2', symbols: [symbol] },
      ],
    };

    ws.send(JSON.stringify(sub));
    logger.info(`📡 [${exchange}] Subscribed to l2 for ${symbol}`, {
      channel: 'l2',
      symbol,
    });
  };

  /**
   * Handle incoming Gemini v2 WebSocket messages.
   *
   * Message types:
   * - l2_updates: { type, symbol, changes: [[side,price,qty],...], trades?: [...] }
   * - trade:      { type, symbol, price, quantity, side, tid, timestamp }
   */
  const handleMessage = (data) => {
    const message = safeJsonParse(data);
    if (!message || typeof message !== 'object') return;

    const { type } = message;

    try {
      if (type === 'l2_updates') {
        handleL2Updates(message);
      } else if (type === 'trade') {
        handleTradeMessage(message);
      }
    } catch (error) {
      // Resource-limit violations leave this session's book intentionally
      // unusable. Reconnect and rebuild; ordinary malformed/callback failures
      // retain the existing market-data behavior of dropping only the frame.
      throw tagFrameError(error, type, error instanceof GeminiL2LimitError);
    }
    // Subscription acks and other types are silently ignored
  };

  /**
   * Recompute best bid (highest bid price) and best ask (lowest ask price)
   * from the live book maps. Iterates rather than spreading into Math.max/min
   * to stay safe on deep books (argument-count limits). An empty side recomputes
   * to 0 — a truthful "no level here" — and `emitTicker` then withholds the
   * ticker until the side refills, so neither a stale held best nor a 0 reaches
   * downstream pricing.
   */
  const recomputeBest = () => {
    let hb = 0;
    for (const p of bidLevels.keys()) if (p > hb) hb = p;
    bestBid = hb;
    let la = 0;
    for (const p of askLevels.keys()) if (la === 0 || p < la) la = p;
    bestAsk = la;
  };

  /**
   * Emit a ticker only when the book has a valid, uncrossed top-of-book
   * (both sides present, bid <= ask). A missing side (best === 0) or a crossed
   * book would feed bad prices into order pricing — notably a 0 bid divides to
   * Infinity in entry sizing (assetQty = sizeUsdc / bid), and a crossed book is
   * exactly the corruption this fix removes — so withhold the update until the
   * book is whole again. For a liquid market that gap is momentary.
   */
  const emitTicker = () => {
    if (!config.onTicker) return;
    if (!(bestBid > 0) || !(bestAsk > 0) || bestBid > bestAsk) return;
    config.onTicker({
      price: lastPrice || bestBid,
      bid: bestBid,
      ask: bestAsk,
      volume24h: 0, // Not available from L2 stream
      timestamp: Date.now(),
    });
  };

  /**
   * Process L2 book updates and embedded trades.
   * Update best bid/ask from changes, then emit ticker.
   */
  const handleL2Updates = (message) => {
    const changes = Array.isArray(message.changes) ? message.changes : [];
    if (changes.length > MAX_L2_CHANGES_PER_FRAME) {
      throw new GeminiL2LimitError(
        `Gemini L2 frame has ${changes.length} changes; limit is ${MAX_L2_CHANGES_PER_FRAME}`
      );
    }

    /** @type {Map<number, number>} */
    const stagedBids = new Map();
    /** @type {Map<number, number>} */
    const stagedAsks = new Map();
    for (const change of changes) {
      if (!Array.isArray(change)) continue;
      const [side, price, qty] = change;
      const p = parseFloat(price);
      const q = parseFloat(qty);
      if (!(p > 0)) continue;
      const staged = side === 'buy' ? stagedBids : side === 'sell' ? stagedAsks : null;
      if (!staged) continue;
      // qty>0 sets/updates the level; qty=0 removes it (Gemini deletion).
      staged.set(p, q);
    }

    const projectedBids = projectedLevelCount(bidLevels, stagedBids);
    const projectedAsks = projectedLevelCount(askLevels, stagedAsks);
    if (projectedBids > MAX_L2_LEVELS_PER_SIDE || projectedAsks > MAX_L2_LEVELS_PER_SIDE) {
      throw new GeminiL2LimitError(
        `Gemini L2 book would retain ${projectedBids} bids and ${projectedAsks} asks; `
        + `limit is ${MAX_L2_LEVELS_PER_SIDE} per side`
      );
    }

    applyLevelChanges(bidLevels, stagedBids);
    applyLevelChanges(askLevels, stagedAsks);

    // Recompute the best from the live book: highest remaining bid, lowest
    // remaining ask. A removal at the prior best now drops the best to the
    // next level instead of leaving a stale, crossed value.
    recomputeBest();

    // Process embedded trades (present in snapshot and some updates)
    const trades = Array.isArray(message.trades) ? message.trades : [];
    for (const trade of trades) {
      if (!trade || typeof trade !== 'object') continue;
      const tradePrice = parseFloat(trade.price);
      if (tradePrice > 0) lastPrice = tradePrice;

      if (config.onTrade) {
        config.onTrade({
          tradeId: String(trade.tid),
          price: tradePrice,
          size: parseFloat(trade.quantity),
          side: (trade.side || '').toLowerCase(),
          timestamp: trade.timestamp || Date.now(),
        });
      }
    }

    emitTicker();
  };

  /**
   * Handle standalone trade messages (outside l2_updates)
   */
  const handleTradeMessage = (message) => {
    const tradePrice = parseFloat(message.price);
    if (tradePrice > 0) lastPrice = tradePrice;

    if (config.onTrade) {
      config.onTrade({
        tradeId: String(message.tid),
        price: tradePrice,
        size: parseFloat(message.quantity),
        side: (message.side || '').toLowerCase(),
        timestamp: message.timestamp || Date.now(),
      });
    }

    // Emit ticker update with latest trade price (gated on a valid book).
    emitTicker();
  };

  return createWebSocketLifecycle({
    url: GEMINI_WS_URL, exchange, logger, config, subscribe, handleMessage,
    name: 'Gemini WebSocket',
    onOpen: () => {
      // Reconnect starts a fresh full book snapshot and trade price.
      bidLevels.clear();
      askLevels.clear();
      bestBid = 0;
      bestAsk = 0;
      lastPrice = 0;
    },
  });
};

module.exports = {
  createGeminiWebSocketFeed,
};
