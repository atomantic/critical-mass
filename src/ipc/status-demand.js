// @ts-check
/**
 * How much of a fund's `regime:status` the gateway needs right now.
 *
 * The gateway tells each engine which status rooms its browsers are in
 * (`MSG_TYPE.STATUS_DEMAND`), so an engine builds the full status every second
 * only for a fund somebody is watching.
 */

/**
 * @typedef {Object} StatusDemand
 * @property {boolean} clients - Whether any browser is connected
 * @property {boolean} all - Whether one is in `regime:status:all`
 * @property {string[]} pairs - This exchange's watched pairs, URI-encoded as in the room names
 *
 * @typedef {'stream'|'changes'|'none'} StatusDemandLevel
 * - `stream`: every 1 Hz tick
 * - `changes`: only when the lifecycle, orders or position change, for `regime:state` and `regime:changed`
 * - `none`: nothing
 */

/**
 * @param {StatusDemand|null} demand - null until a gateway has said; then everything is streamed
 * @param {string} pair
 * @returns {StatusDemandLevel}
 */
const statusDemandFor = (demand, pair) => {
  if (!demand || demand.all || demand.pairs.includes(encodeURIComponent(pair))) return 'stream';
  return demand.clients ? 'changes' : 'none';
};

/**
 * Signature of a fund's stored data (an order placed, filled or cancelled, a
 * cycle closed). Price ticks do not change it. The gateway compares it to
 * announce `regime:changed`; an engine compares it to decide when an unwatched
 * fund needs a push, so both must read the same fields.
 * @param {{orders?: any, pendingOrders?: any, position?: any}} status - `regime:status` fields
 * @returns {string}
 */
const fundDataSignature = (status) => {
  const position = status.position || {};
  const orderIds = Array.isArray(status.pendingOrders)
    ? status.pendingOrders.map((order) => order?.orderId ?? order?.id ?? '').join(',')
    : '';
  return [
    status.orders?.total, status.orders?.entries, status.orders?.bodies, orderIds,
    position.cyclesCompleted, position.cycleBuys, position.realizedPnL, position.realizedAssetPnL,
    // Held quantity and cost move on every fill, including a partial one that keeps its order id.
    position.totalAsset, position.totalCostBasis, position.assetOnOrder,
  ].join('|');
};

module.exports = { statusDemandFor, fundDataSignature };
