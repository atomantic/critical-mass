// @ts-check
/**
 * Gemini Exchange WebSocket Feed
 *
 * Public market data on Gemini's current WebSocket (wss://ws.gemini.com):
 * `{symbol}@bookTicker` for the best bid/ask and `{symbol}@trade` for prints.
 * The legacy v2 full-book feed (wss://api.gemini.com/v2/marketdata, `l2`)
 * pushed hundreds of level updates a second. Gemini closes a client that
 * falls behind that firehose, which was flapping this socket and the fund's
 * safe mode. Pricing only needs the top of book, which bookTicker sends whole
 * on every message, so a removed level cannot stick the way the old local
 * book did (issue #144).
 *
 * API docs: https://developer.gemini.com/websocket/streams
 * - Subscribe: { id, method: "subscribe", params: ["ethusd@bookTicker", "ethusd@trade"] }
 * - bookTicker: { s, b, B, a, A, c?, C? } — no `e` field
 * - trade: { s, t, p, q, m } — `m` true means the buyer is the maker
 */

const { createWebSocketLifecycle, tagFrameError } = require('../../websocket-lifecycle');
const { safeJsonParse } = require('../../shared-utils');
const { createContextLogger } = require('../../logger');
const { toGeminiSymbol } = require('./symbol');

const GEMINI_WS_URL = 'wss://ws.gemini.com';

/**
 * A finite price, or 0 when the field is missing or not a price.
 * @param {unknown} value
 * @returns {number}
 */
const priceOf = (value) => {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/**
 * Create Gemini WebSocket feed
 * @param {string} exchange - Exchange name
 * @param {import('../../websocket-feed').WebSocketConfig} config
 * @returns {{ connect: Function, disconnect: Function, isActive: Function, getStatus: Function }}
 */
const createGeminiWebSocketFeed = (exchange, config) => {
  const logger = createContextLogger({ exchange, pair: config.productId });
  const symbol = toGeminiSymbol(config.productId).toLowerCase();

  let bestBid = 0;
  let bestAsk = 0;
  let lastPrice = 0;

  const subscribe = (ws) => {
    ws.send(JSON.stringify({
      id: 'market',
      method: 'subscribe',
      params: [`${symbol}@bookTicker`, `${symbol}@trade`],
    }));
    logger.info(`📡 [${exchange}] Subscribed to bookTicker and trade for ${symbol}`, {
      channel: 'bookTicker',
      symbol,
    });
  };

  const resetBook = () => {
    bestBid = 0;
    bestAsk = 0;
    lastPrice = 0;
  };

  /**
   * Emit each valid, uncrossed quote, including size-only updates. The engine
   * uses tickers to track market-data freshness even when prices stay flat.
   * A missing side or a crossed book would feed bad prices into order sizing.
   */
  const emitTicker = () => {
    if (!config.onTicker) return;
    if (!(bestBid > 0) || !(bestAsk > 0) || bestBid > bestAsk) return;
    config.onTicker({
      price: lastPrice || bestBid,
      bid: bestBid,
      ask: bestAsk,
      volume24h: 0, // bookTicker has no 24h volume
      timestamp: Date.now(),
    });
  };

  /**
   * @param {Record<string, any>} message
   */
  const forThisSymbol = (message) => {
    if (typeof message.s !== 'string' || !message.s) return true;
    return message.s.toLowerCase() === symbol;
  };

  const sendPing = (ws) => {
    ws.send(JSON.stringify({ id: 'ping', method: 'ping', params: {} }));
  };

  /**
   * bookTicker carries the current best bid and ask on every message.
   * Replace both sides unconditionally so a missing/zero side clears the
   * prior price instead of emitting a stale quote with the opposite side.
   * @param {Record<string, any>} message
   */
  const handleBookTicker = (message) => {
    bestBid = priceOf(message.b);
    bestAsk = priceOf(message.a);
    const last = priceOf(message.c);
    if (last > 0) lastPrice = last;
    emitTicker();
  };

  /**
   * Trade prints. `m` is the buyer-is-maker flag, so the taker side is the
   * opposite. The legacy v2 frame sent the taker side in `side` directly.
   * @param {Record<string, any>} message
   */
  const handleTrade = (message) => {
    const tradePrice = priceOf(message.p ?? message.price);
    if (tradePrice > 0) lastPrice = tradePrice;

    if (config.onTrade && tradePrice > 0) {
      const takerSide = typeof message.m === 'boolean'
        ? (message.m ? 'sell' : 'buy')
        : (typeof message.side === 'string' ? message.side.toLowerCase() : '');
      const tradeSize = priceOf(message.q ?? message.quantity);
      if (tradeSize > 0 && (takerSide === 'buy' || takerSide === 'sell')) {
        const tradeId = message.t ?? message.tid;
        config.onTrade({
          tradeId: tradeId == null ? '' : String(tradeId),
          price: tradePrice,
          size: tradeSize,
          side: takerSide,
          timestamp: Date.now(),
        });
      }
    }

    emitTicker();
  };

  /**
   * @param {string} data
   */
  const handleMessage = (data) => {
    const message = safeJsonParse(data);
    if (!message || typeof message !== 'object') return;
    const frame = /** @type {Record<string, any>} */ (message);

    // Subscribe/ping acks and request errors are not market data.
    if (frame.id != null && (frame.status != null || frame.error)) {
      if (frame.error || frame.status !== 200) {
        const reason = frame.error?.msg || frame.error?.message || `status ${frame.status}`;
        logger.warn(`⚠️ [${exchange}] Gemini WebSocket request rejected: ${reason}`, {
          id: frame.id,
          status: frame.status,
          error: reason,
        });
        // A rejected market subscription leaves no feed; reconnect instead of
        // idling on pings that keep the silent-socket watchdog quiet.
        if (frame.id === 'market') {
          const error = new Error(reason);
          config.onError?.(error);
          throw tagFrameError(error, 'subscription', true);
        }
      }
      return;
    }
    if (!forThisSymbol(frame)) return;

    const isBookTicker = frame.b != null || frame.a != null;
    try {
      // bookTicker carries bid/ask and no event name. A trade carries a price
      // and either the maker flag or the legacy taker side.
      if (isBookTicker) handleBookTicker(frame);
      else if (frame.p != null || frame.price != null) handleTrade(frame);
    } catch (error) {
      throw tagFrameError(error, isBookTicker ? 'bookTicker' : 'trade');
    }
  };

  return createWebSocketLifecycle({
    url: GEMINI_WS_URL, exchange, logger, config, subscribe, handleMessage,
    name: 'Gemini WebSocket',
    onOpen: resetBook,
    onHeartbeat: sendPing,
  });
};

module.exports = {
  createGeminiWebSocketFeed,
};
