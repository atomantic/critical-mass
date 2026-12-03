// @ts-check
const { IPC_CHANNELS } = require('./ipc/ipc-protocol');
const { getBaseCurrency } = require('./config-utils');

/**
 * Whether an engine's price tick may enter a series that is BTC by definition
 * (the candle cache, which is seeded with BTC for every exchange, and the BTC
 * UpDown predictor). Both are keyed by exchange only, so a tick must come from
 * the exchange's default pair, and that pair must be BTC.
 *
 * @param {string} exchange
 * @param {string | null | undefined} pair - the tick's pair; older engines omit it
 * @param {(exchange: string) => string | null} getDefaultPair
 * @returns {boolean}
 */
const acceptsBtcTick = (exchange, pair, getDefaultPair) => {
  const defaultPair = getDefaultPair(exchange);
  if (pair && pair !== defaultPair) return false;
  return getBaseCurrency(defaultPair ?? pair) === 'BTC';
};

// Both consumers see the same accepted price and timestamp. A cache failure
// must still deliver the tick to the predictor before IPC reports the error.
const createBtcTickListener = ({ getDefaultPair, candleCache, onCoinbaseTick }) => (name, msg) => {
  if (msg.channel !== IPC_CHANNELS.REGIME_STATUS || !acceptsBtcTick(name, msg.payload?.pair, getDefaultPair)) return;
  const market = msg.payload?.status?.market || msg.payload?.market;
  const price = parseFloat(market?.lastPrice);
  if (!Number.isFinite(price) || price <= 0) return;
  const timestamp = Date.now();
  let cacheFailure;
  try { candleCache.processTick(name, price, timestamp, parseFloat(market.volume24h) || 0); }
  catch (err) { cacheFailure = err; }
  if (name === 'coinbase') {
    try { onCoinbaseTick(price, timestamp); }
    catch (err) { throw cacheFailure || err; }
  }
  if (cacheFailure) throw cacheFailure;
};

module.exports = { acceptsBtcTick, createBtcTickListener };
