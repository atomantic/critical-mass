// @ts-check
/**
 * Shared Crypto.com public market-data socket: one subscribe per channel,
 * heartbeat replies, and subscribe-error logging. Callers supply only the
 * channel name and the handler for that channel's result frames.
 */

const { createWebSocketLifecycle, tagFrameError } = require('../websocket-lifecycle');
const { safeJsonParse } = require('../shared-utils');

const CRYPTOCOM_WS_URL = 'wss://stream.crypto.com/exchange/v1/market';
const POST_CONNECT_DELAY = 1000; // the exchange rate-limits a subscribe sent on open

/**
 * @param {{
 *   channel: string,
 *   label: string,
 *   subscribeTarget: string,
 *   logger: any,
 *   onResult: (result: any) => void,
 *   onHeartbeat?: () => void,
 *   onConnect?: () => void,
 *   onDisconnect?: () => void,
 * }} options
 *   `channel` is the result channel name (e.g. 'index', 'trade'); `subscribeTarget`
 *   is the full channel string sent on subscribe (e.g. 'index.BTCUSD-INDEX').
 *   `label` is the human name used in logs and the lifecycle (e.g. 'Index').
 */
const createCryptocomPublicSocket = ({ channel, label, subscribeTarget, logger, onResult, onHeartbeat, onConnect, onDisconnect }) => {
  let requestId = 1;

  const subscribe = (/** @type {{send: (s: string) => void}} */ ws) => {
    ws.send(JSON.stringify({ id: requestId++, method: 'subscribe', params: { channels: [subscribeTarget] } }));
  };

  const handleMessage = (/** @type {any} */ data, /** @type {{send: (s: string) => void}} */ ws) => {
    const message = safeJsonParse(data);
    if (!message) return;
    if (message.method === 'public/heartbeat') {
      ws.send(JSON.stringify({ id: message.id, method: 'public/respond-heartbeat' }));
      onHeartbeat?.();
      return;
    }
    // A rejected subscribe leaves the socket useless but still heartbeating, so
    // throw: the lifecycle terminates it and reconnects with backoff that keeps growing.
    if (message.method === 'subscribe' && message.code !== undefined && message.code !== 0) {
      const errorMsg = message.message || `Subscription error code ${message.code}`;
      logger.error(`❌ [cryptocom] ${label} subscription error: ${errorMsg}`, { code: message.code });
      throw tagFrameError(new Error(errorMsg), 'subscription', true);
    }
    const result = message.result;
    if (result?.channel !== channel || !Array.isArray(result.data)) return;
    onResult(result);
  };

  return createWebSocketLifecycle({
    url: CRYPTOCOM_WS_URL, exchange: 'cryptocom', logger, config: { onConnect, onDisconnect }, subscribe, handleMessage,
    name: `Crypto.com ${label.toLowerCase()} WebSocket`, subscribeDelay: POST_CONNECT_DELAY,
  });
};

module.exports = { createCryptocomPublicSocket };
