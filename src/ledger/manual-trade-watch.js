// @ts-check
/**
 * Unattended settlement of a running fund's pending manual trades (issue #3090).
 *
 * The engine calls the returned function after each reconcile tick. It runs the
 * importer's `checkPendingBuy` (the Check Status action) for every pending
 * recovery buy and managed take-profit, so a buy that filled overnight is
 * booked and announced without an operator click. The importer's per-order
 * locks make this safe beside a concurrent Check Status.
 */

const { STATUS } = require('./manual-trade-store');

const CHECK_INTERVAL_MS = 60_000;

/**
 * @param {Object} deps
 * @param {() => {getAll: () => Array<{id: string, status: string}>}} deps.getStore
 * @param {() => {checkPendingBuy: (payload: {tradeId: string}) => Promise<unknown>}} deps.getImporter
 * @param {{warn: (message: string, data?: Object) => void}} deps.logger
 * @param {() => number} [deps.now]
 * @returns {(isRunning?: () => boolean) => Promise<void>} isRunning stops the pass when the fund stops
 */
const createPendingManualTradeSettler = ({ getStore, getImporter, logger, now = Date.now }) => {
  /** @type {Map<string, number>} tradeId -> when it was last checked */
  const checkedAt = new Map();
  let running = false;

  const checkDue = async (isRunning) => {
    const due = getStore().getAll().filter((trade) => (trade.status === STATUS.BUY_PENDING || trade.status === STATUS.TP_PENDING)
      && now() - (checkedAt.get(trade.id) ?? -Infinity) >= CHECK_INTERVAL_MS);
    for (const { id } of due) {
      if (!isRunning()) return;
      checkedAt.set(id, now());
      try {
        await getImporter().checkPendingBuy({ tradeId: id });
      } catch (err) {
        logger.warn(`⚠️ Manual trade ${id} check failed (will retry): ${err.message}`, { tradeId: id, error: err.message });
      }
    }
  };

  // A pass slowed by the exchange outlasts the reconcile interval; the next
  // tick skips it rather than queueing a second lookup of the same order.
  return async (isRunning = () => true) => {
    if (running) return;
    running = true;
    try {
      await checkDue(isRunning);
    } finally {
      running = false;
    }
  };
};

module.exports = { createPendingManualTradeSettler };
