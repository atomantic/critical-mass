// @ts-check

const ORDER_STATUS = Object.freeze({
  OPEN: 'OPEN',
  PARTIALLY_FILLED: 'PARTIALLY_FILLED',
  FILLED: 'FILLED',
  CANCELLED: 'CANCELLED',
  EXPIRED: 'EXPIRED',
  FAILED: 'FAILED',
  REJECTED: 'REJECTED',
  UNKNOWN: 'UNKNOWN',
});

/** @typedef {typeof ORDER_STATUS[keyof typeof ORDER_STATUS]} ExchangeOrderStatus */
/** @typedef {{status?: string, completionPercentage?: number}} StatusEvidence */

/** @param {unknown} raw @returns {ExchangeOrderStatus} */
const normalizeOrderStatus = (raw) => {
  const status = typeof raw === 'string' ? raw.toUpperCase() : '';
  if (status === 'CANCELED') return ORDER_STATUS.CANCELLED;
  // Existing Coinbase orders may be pending admission on the book.
  if (status === 'PENDING') return ORDER_STATUS.OPEN;
  return Object.hasOwn(ORDER_STATUS, status) ? ORDER_STATUS[status] : ORDER_STATUS.UNKNOWN;
};

/** @param {StatusEvidence|null|undefined} order */
const isFilledStatus = (order) => {
  if (!order) return false;
  const status = normalizeOrderStatus(order.status);
  // Coinbase can report completion before its status changes (#155). Legacy
  // callers can supply just the percentage. Explicit unknown states stay pending.
  return status === ORDER_STATUS.FILLED || ((order.status == null || status !== ORDER_STATUS.UNKNOWN)
    && (order.completionPercentage ?? 0) >= 100);
};

/** The exchange can report a percentage before cumulative size is populated.
 * @param {(StatusEvidence & {filledSize?: number|string})|null|undefined} order */
const hasOrderExecution = (order) =>
  isFilledStatus(order) || (order?.completionPercentage ?? 0) > 0 || Number(order?.filledSize) > 0;

/** Cancellation describes the remainder. The executed quantity still needs booking.
 * @param {StatusEvidence|null|undefined} order */
const isCancelledStatus = (order) => {
  const status = normalizeOrderStatus(order?.status);
  return status === ORDER_STATUS.CANCELLED || status === ORDER_STATUS.EXPIRED
    || status === ORDER_STATUS.FAILED || status === ORDER_STATUS.REJECTED;
};

/** @param {StatusEvidence|null|undefined} order */
const isOpenStatus = (order) => {
  const status = normalizeOrderStatus(order?.status);
  return status === ORDER_STATUS.OPEN || status === ORDER_STATUS.PARTIALLY_FILLED;
};

/** @param {StatusEvidence|null|undefined} order */
const isTerminalStatus = (order) => isFilledStatus(order) || isCancelledStatus(order);

module.exports = { ORDER_STATUS, normalizeOrderStatus, isOpenStatus, isFilledStatus, isCancelledStatus, isTerminalStatus, hasOrderExecution };
