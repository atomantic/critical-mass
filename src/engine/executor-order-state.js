// @ts-check
/**
 * Per-executor order tracking, composed by live placement and dry-run simulation.
 * No exchange IO, timers, fill accounting or durable state belongs here.
 */
const { createOrderLookups } = require('./executor-contract');

const SETTLED_TTL_MS = 5 * 60 * 1000;

/**
 * Live views include every tracked order. Dry-run views include only open
 * orders (but total remains the map size), and external fill notifications do
 * nothing because simulation owns fills and analytics.
 * @param {{mode: 'live'|'dry-run', onUntrackedFill?: (orderId: string) => void}} options
 */
const createExecutorOrderState = ({ mode, onUntrackedFill = () => {} }) => {
  const live = mode === 'live';
  /** @type {Map<string, any>} */
  const pendingOrders = new Map();
  /** @type {Map<string, any>} */
  const bodyTpOrders = new Map();
  /** Live reverse index retains the existing O(1) lookup and cleanup semantics. */
  const tpOrderToKey = new Map();

  // Live polling/cancel paths settle before routing their fill to the engine.
  // Remember those ids so duplicate cleanup is not mistaken for an orphan.
  const recentlySettled = new Map();
  /** @param {string} orderId */
  const markSettled = (orderId) => {
    if (!live || !orderId) return;
    recentlySettled.set(orderId, Date.now());
    if (recentlySettled.size > 256) {
      const cutoff = Date.now() - SETTLED_TTL_MS;
      for (const [id, ts] of recentlySettled) if (ts < cutoff) recentlySettled.delete(id);
    }
  };

  const visible = (order) => live || order.status === 'open';
  const getPendingCounts = () => {
    let entries = 0;
    let ladderEntries = 0;
    let bodies = 0;
    for (const order of pendingOrders.values()) {
      if (!visible(order)) continue;
      if (order.type === 'entry') entries++;
      else if (order.type === 'ladder_entry') ladderEntries++;
      else if (order.type === 'body_tp') bodies++;
    }
    return { entries, ladderEntries, bodies, total: pendingOrders.size };
  };
  const getPendingEntries = () => {
    const entries = new Map();
    for (const [orderId, order] of pendingOrders) {
      if (order.type === 'entry' && visible(order)) entries.set(orderId, order);
    }
    return entries;
  };
  const getPendingLadderOrders = () => {
    const orders = [];
    for (const [orderId, order] of pendingOrders) {
      if (order.type === 'ladder_entry' && visible(order)) {
        orders.push({ orderId, price: order.price, size: order.size, sizeUsdc: order.sizeUsdc,
          ladderIndex: order.ladderIndex, placedAt: order.placedAt });
      }
    }
    return orders.sort((a, b) => b.price - a.price);
  };
  /**
   * Price of the fund's lowest resting sell, or null when none rests. Every
   * tracked order that is not a buy counts, like the `side` the live executor
   * reports. One without a readable price may be at any price, so it reads 0.
   */
  const getLowestBodyTpPrice = () => {
    /** @type {number|null} */
    let lowest = null;
    for (const order of pendingOrders.values()) {
      if (order.type === 'entry' || order.type === 'ladder_entry' || !visible(order)) continue;
      lowest = Math.min(lowest ?? Infinity, Number(order.price) || 0);
    }
    return lowest;
  };

  const trackBodyTp = (bodyId, body) => {
    bodyTpOrders.set(bodyId, body);
    if (live) tpOrderToKey.set(body.tpOrderId, bodyId);
  };
  // Does not remove pending tracking: a filled live cancellation retains it for polling.
  const deleteBodyTp = (bodyId, orderId) => {
    bodyTpOrders.delete(bodyId);
    if (live) tpOrderToKey.delete(orderId);
  };
  const bodyIdForOrder = (orderId) => {
    if (live) return tpOrderToKey.get(orderId);
    for (const [bodyId, body] of bodyTpOrders) {
      if (body.tpOrderId === orderId) return bodyId;
    }
    return undefined;
  };
  const isBodyTpOrder = (orderId) => {
    if (live) return tpOrderToKey.has(orderId);
    for (const body of bodyTpOrders.values()) {
      if (body.tpOrderId === orderId) return true;
    }
    return false;
  };
  const getBodyByTpOrderId = (orderId) => {
    const bodyId = bodyIdForOrder(orderId);
    if (live ? !bodyId : bodyId === undefined) return null;
    const body = bodyTpOrders.get(bodyId);
    return body ? { bodyId, ...body } : null;
  };
  const removeBodyTracking = (orderId) => {
    const bodyId = bodyIdForOrder(orderId);
    if (live ? !bodyId : bodyId === undefined) return;
    deleteBodyTp(bodyId, orderId);
    pendingOrders.delete(orderId);
  };

  const handleOrderFill = (orderId) => {
    if (!live) return;
    const order = pendingOrders.get(orderId);
    if (order) {
      pendingOrders.delete(orderId);
      markSettled(orderId);
      if (order.type === 'body_tp') removeBodyTracking(orderId);
    } else if (!recentlySettled.has(orderId)) {
      onUntrackedFill(orderId);
    }
  };
  const handleOrderCancel = (orderId) => {
    const order = pendingOrders.get(orderId);
    if (!order) return;
    if (!live) order.status = 'cancelled';
    pendingOrders.delete(orderId);
    if (order.type === 'body_tp') removeBodyTracking(orderId);
  };

  return {
    pendingOrders, bodyTpOrders, orderLookups: createOrderLookups(pendingOrders),
    getPendingCounts, getPendingEntries, getPendingLadderOrders, getLowestBodyTpPrice,
    isBodyTpOrder, getBodyByTpOrderId, removeBodyTracking,
    trackBodyTp, deleteBodyTp, markSettled, handleOrderFill, handleOrderCancel,
  };
};

module.exports = { createExecutorOrderState };
