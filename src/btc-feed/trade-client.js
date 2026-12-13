// @ts-check
/**
 * Crypto.com public trade socket (`trade.<instrument>`). Market data only: no
 * keys, no user channel.
 *
 * Frame shape: the first frame after subscribe replays a snapshot of recent
 * trades, listed newest first. Its last row can be many seconds old, so callers
 * must not assume any order:
 *   {"result":{"channel":"trade","subscription":"trade.BTC_USD","data":[{"d":"id","t":ms,"p":"price","q":"qty","s":"BUY|SELL"}]}}
 */

const { createContextLogger } = require('../logger');
const { createCryptocomPublicSocket } = require('./cryptocom-public-ws');

/**
 * @param {{instrument?: string, onTrade: (t: {price: number, qty: number, side: 'buy'|'sell', timestamp: number, id: string}) => void, onHeartbeat?: () => void, onConnect?: () => void, onDisconnect?: () => void}} options
 */
const createTradeClient = ({ instrument = 'BTC_USD', onTrade, onHeartbeat, onConnect, onDisconnect }) => {
  const logger = createContextLogger({ exchange: 'cryptocom', instrument });
  return createCryptocomPublicSocket({
    channel: 'trade', label: 'Trade', subscribeTarget: `trade.${instrument}`, logger, onConnect, onDisconnect, onHeartbeat,
    onResult: (result) => {
      for (const item of result.data) {
        const price = parseFloat(item?.p);
        const qty = parseFloat(item?.q);
        const side = String(item?.s).toLowerCase();
        if (!(price > 0) || !(qty > 0) || !Number.isFinite(item.t) || (side !== 'buy' && side !== 'sell')) continue;
        onTrade({ price, qty, side, timestamp: item.t, id: String(item.d) });
      }
    },
  });
};

module.exports = { createTradeClient };
