// @ts-check
/**
 * Coinbase Advanced Trade v3 public 1m BTC-USD candles. Shared URL so the
 * UpDown service and the research scripts stay on one endpoint. Parsing and
 * error policy stay with each caller, since they differ on purpose.
 */

const COINBASE_ADVANCED_BTC_1M_URL = 'https://api.coinbase.com/api/v3/brokerage/market/products/BTC-USD/candles';

/**
 * @param {number} startSec unix seconds, inclusive
 * @param {number} endSec unix seconds, sent as Coinbase's `end` parameter unchanged
 * @param {number} limit at most 300 candles per request
 * @returns {string}
 */
const coinbaseAdvancedCandlesUrl = (startSec, endSec, limit) =>
  `${COINBASE_ADVANCED_BTC_1M_URL}?granularity=ONE_MINUTE&start=${startSec}&end=${endSec}&limit=${limit}`;

module.exports = { COINBASE_ADVANCED_BTC_1M_URL, coinbaseAdvancedCandlesUrl };
