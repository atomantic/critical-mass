// @ts-check
const { IPC_CHANNELS } = require('./ipc/ipc-protocol');
const { getBaseCurrency } = require('./config/config-utils');

/**
 * Whether an engine's price tick may enter a series that is BTC by definition
 * (the Coinbase candle cache and the BTC UpDown predictor). A tick must come from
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

/**
 * Whether a fund's price tick feeds the gateway's BTC candle cache: Coinbase's
 * default pair, while that is BTC. Its engine sends that tick even when nobody
 * watches the fund.
 * @param {string} exchange
 * @param {string | null | undefined} pair
 * @param {(exchange: string) => string | null} getDefaultPair
 */
const isBtcFeedTick = (exchange, pair, getDefaultPair) => exchange === 'coinbase' && acceptsBtcTick(exchange, pair, getDefaultPair);

// Both consumers see the same accepted price and timestamp. A cache failure
// must still deliver the tick to the predictor before IPC reports the error.
const createBtcTickListener = ({ getDefaultPair, candleCache, onCoinbaseTick = undefined }) => (name, msg) => {
  if (msg.channel !== IPC_CHANNELS.REGIME_STATUS || !isBtcFeedTick(name, msg.payload?.pair, getDefaultPair)) return;
  const market = msg.payload?.status?.market || msg.payload?.market;
  const price = parseFloat(market?.lastPrice);
  if (!Number.isFinite(price) || price <= 0) return;
  const timestamp = Date.now();
  let cacheFailure;
  try { candleCache.processTick(name, price, timestamp, parseFloat(market.volume24h) || 0); }
  catch (err) { cacheFailure = err; }
  try { onCoinbaseTick?.(price, timestamp); }
  catch (err) { throw cacheFailure || err; }
  if (cacheFailure) throw cacheFailure;
};

module.exports = { acceptsBtcTick, isBtcFeedTick, createBtcTickListener };
