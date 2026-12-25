// @ts-check
// An exchange held in memory: its order book is a plain array the test reads,
// fills and copies, so a real engine and executor can trade against it.
const { createEngineClientOrderId } = require('../../src/engine/engine-client-order-id');

/** @typedef {{orderId: string, side: string, status: string, size: number, price: number, filledSize: number, fills: any[], clientOrderId?: string}} BookOrder */

const near = (a, b) => Math.abs(a - b) < 1e-7;

/** @param {BookOrder} o */
const statusOf = (o) => ({
  orderId: o.orderId, clientOrderId: o.clientOrderId, side: o.side, status: o.status, price: o.price,
  originalSize: o.size, size: o.size - o.filledSize, filledSize: o.filledSize, filledValue: o.filledSize * o.price,
  averageFilledPrice: o.price, totalFees: 0, completionPercentage: (o.filledSize / o.size) * 100,
});

/** @param {BookOrder} order @param {number} size */
const fillOrder = (order, size) => {
  order.filledSize += size;
  order.fills.push({
    tradeId: `${order.orderId}-t${order.fills.length + 1}`, orderId: order.orderId, side: order.side.toLowerCase(),
    price: String(order.price), size: String(size), totalCommission: '0', rebate: '0',
    liquidityIndicator: 'MAKER', tradeTime: new Date().toISOString(),
  });
  if (near(order.filledSize, order.size)) order.status = 'FILLED';
};

/** @returns {BookOrder} */
const buyOrder = (pair, orderId, size, price) => ({
  orderId, side: 'BUY', status: 'OPEN', size, price, filledSize: 0, fills: [],
  clientOrderId: createEngineClientOrderId('coinbase', pair),
});

/**
 * The adapter of an account trading against `book`.
 * @param {BookOrder[]} book
 * @param {{onAccepted?: (order: BookOrder, options: any) => void|Promise<void>}} [hooks]
 *   Runs once an order is in the book, before its placement call returns
 */
const createBookAdapter = (book, { onAccepted = () => {} } = {}) => {
  const find = (id) => /** @type {BookOrder} */ (book.find((o) => o.orderId === id));
  const accept = async (orderId, side, size, price, options) => {
    const order = { orderId, side, status: 'OPEN', size, price, filledSize: 0, fills: [], clientOrderId: options.clientOrderId };
    book.push(order);
    await onAccepted(order, options);
    return { success: true, orderId, baseSize: size, limitPrice: price };
  };
  return /** @type {any} */ ({
    name: 'coinbase',
    getOrder: async (id) => { const o = find(id); return o ? statusOf(o) : null; },
    getOpenOrders: async () => book.filter((o) => o.status === 'OPEN').map(statusOf),
    findOrderByClientOrderId: async (id) => { const o = book.find((x) => x.clientOrderId === id); return o ? statusOf(o) : null; },
    cancelOrder: async (id) => { find(id).status = 'CANCELLED'; return { success: true }; },
    placeLimitBuy: (_pair, size, price, options) => accept(`buy-${book.length + 1}`, 'BUY', size, price, options),
    placeLimitSell: (_pair, size, price, options) => accept(`tp-${book.length}`, 'SELL', size, price, options),
    getOrderFills: async (id) => find(id).fills,
    getFills: async () => [],
    getReconciliationFills: async () => [],
    getAllFills: async () => [],
    getCurrentPrice: async () => 50000,
    getCandles: async () => { throw new Error('offline'); },
    getAccountBalance: async () => ({ available: 100000, hold: 0, total: 100000 }),
    getProductIncrements: async () => ({ baseMinSize: '0.0001', baseIncrement: '0.00000001', quoteIncrement: '0.01' }),
    loadCredentials: () => ({}),
  });
};

module.exports = { near, statusOf, fillOrder, buyOrder, createBookAdapter };
