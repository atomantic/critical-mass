// @ts-check
/**
 * Crypto.com public index socket (`index.<instrument>`, about one value per
 * second). Market data only: no keys, no user channel.
 */

const { createContextLogger } = require('../logger');
const { createCryptocomPublicSocket } = require('./cryptocom-public-ws');

/**
 * @param {{instrument?: string, onValue: (v: {value: number, timestamp: number}) => void, onConnect?: () => void, onDisconnect?: () => void}} options
 */
const createIndexClient = ({ instrument = 'BTCUSD-INDEX', onValue, onConnect, onDisconnect }) => {
  const logger = createContextLogger({ exchange: 'cryptocom', instrument });
  return createCryptocomPublicSocket({
    channel: 'index', label: 'Index', subscribeTarget: `index.${instrument}`, logger, onConnect, onDisconnect,
    onResult: (result) => {
      for (const item of result.data) {
        const value = parseFloat(item?.v);
        if (Number.isFinite(value) && value > 0 && Number.isFinite(item.t)) onValue({ value, timestamp: item.t });
      }
    },
  });
};

module.exports = { createIndexClient };
