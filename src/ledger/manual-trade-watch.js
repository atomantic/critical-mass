// @ts-check
/**
 * Unattended settlement of a running fund's pending manual trades (issue #3090).
 *
 * The engine calls the returned function after each reconcile tick. It runs the
 * importer's `checkPendingBuy` (the Check Status action) for every pending
 * recovery buy, unconfirmed recovery placement and managed take-profit. A buy
 * that filled overnight is booked and announced without an operator click.
 * The importer's per-order locks make this safe beside a concurrent Check Status.
 */

const { STATUS } = require('./manual-trade-store');

const CHECK_INTERVAL_MS = 60_000;
const DEFAULT_CONCURRENCY = 4;

/**
 * @param {Object} deps
 * @param {() => {getAll: () => Array<{id: string, status: string, recoveryIntent?: unknown}>}} deps.getStore
 * @param {() => {checkPendingBuy: (payload: {tradeId: string}) => Promise<unknown>}} deps.getImporter
 * @param {{warn: (message: string, data?: Object) => void}} deps.logger
 * @param {() => number} [deps.now]
 * @param {number} [deps.concurrency]
 * @returns {(isRunning?: () => boolean) => Promise<void>} isRunning stops the pass when the fund stops
 */
const createPendingManualTradeSettler = ({ getStore, getImporter, logger, now = Date.now, concurrency = DEFAULT_CONCURRENCY }) => {
  /** @type {Map<string, number>} tradeId -> when it was last checked */
  const checkedAt = new Map();
  let running = false;
  const maxConcurrency = Number.isFinite(concurrency) && concurrency >= 1
    ? Math.floor(concurrency)
    : DEFAULT_CONCURRENCY;

  const checkDue = async (isRunning) => {
    if (!isRunning()) return;
    const due = getStore().getAll().filter((trade) => (trade.status === STATUS.BUY_PENDING
      || trade.status === STATUS.TP_PENDING
      || (trade.status !== STATUS.DISMISSED && Boolean(trade.recoveryIntent)))
      && now() - (checkedAt.get(trade.id) ?? -Infinity) >= CHECK_INTERVAL_MS);
    if (!due.length) return;

    /** @type {{checkPendingBuy: (payload: {tradeId: string}) => Promise<unknown>} | null} */
    let importer = null;
    let nextIndex = 0;
    const workerCount = Math.min(maxConcurrency, due.length);

    await Promise.all(Array.from({ length: workerCount }, async (_, workerIdx) => {
      // Yield a microtask for secondary workers so a synchronous stop inside the
      // first lookup prevents additional lookups from starting.
      if (workerIdx > 0) await Promise.resolve();
      while (nextIndex < due.length && isRunning()) {
        const { id } = due[nextIndex++];
        checkedAt.set(id, now());
        try {
          if (!importer) importer = getImporter();
          await importer.checkPendingBuy({ tradeId: id });
        } catch (err) {
          logger.warn(`⚠️ Manual trade ${id} check failed (will retry): ${err.message}`, { tradeId: id, error: err.message });
        }
      }
    }));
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
