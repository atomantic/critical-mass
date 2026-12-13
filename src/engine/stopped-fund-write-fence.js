// @ts-check
/**
 * Stopped-fund write fence
 *
 * Every operator write to a stopped fund's ledger and state (manual-trade
 * import and delete, Recalculate apply) reads the files, changes them and
 * writes them back whole, and may await the exchange in between. Two such
 * writes at once, or one racing an engine start that loads the files, would
 * lose one side's change. So one write runs per fund, and a write, a DCA import
 * and an engine start or stop refuse one another (issues #2100, #3057). One
 * instance per engine process.
 */

const { hasPendingDcaImport } = require('../dca-legacy/dca-conversion-transaction');
const { trackPendingWrite } = require('../storage/pending-writes');

/**
 * @typedef {Object} StoppedFundWriteFenceDeps
 * @property {Map<string, Object>} regimeEngines - Active regime engines keyed by fundKey
 * @property {(exchange: string, pair: string) => string} fundKey
 * @property {(exchange: string, pair: string) => string} fundLabel
 * @property {(exchange: string, pair: string) => void} invalidateStandaloneLedger
 * @property {(exchange: string, pair: string) => boolean} isStartInFlight
 * @property {(exchange: string, pair: string) => boolean} isStopInFlight
 * @property {(exchange: string, pair: string) => boolean} [isDcaImportPending]
 */

/** @param {StoppedFundWriteFenceDeps} deps */
const createStoppedFundWriteFence = (deps) => {
  const {
    regimeEngines, fundKey, fundLabel, invalidateStandaloneLedger,
    isStartInFlight, isStopInFlight,
    isDcaImportPending = hasPendingDcaImport,
  } = deps;

  /** @type {Set<string>} Funds with a write running */
  const writes = new Set();

  const refusal = (exchange, pair, error) => ({ success: false, exchange, pair, error, retryable: true });

  /**
   * Run a ledger write for a fund whose engine may or may not be running. A
   * running engine's ledger is the only copy, so the write runs directly on it;
   * otherwise one write runs per fund and others are refused rather than
   * queued, so none applies after the gateway has already reported a timeout.
   * @param {string} exchange
   * @param {string} pair
   * @param {string} action - Operator-facing name of the write
   * @param {() => any} write - Must load the ledger itself
   * @returns {Promise<any>}
   */
  const run = async (exchange, pair, action, write) => {
    const key = fundKey(exchange, pair);
    // A stopping engine stays registered while it flushes its final ledger,
    // so it is no longer the copy to write to.
    const stopping = isStopInFlight(exchange, pair);
    // Tracked under the fund so a Stop joins it before handing over the ledger.
    if (regimeEngines.has(key) && !stopping) {
      return trackPendingWrite(`engine-ledger-write:${fundLabel(exchange, pair)}`, async () => write());
    }
    if (stopping || isStartInFlight(exchange, pair)) {
      return refusal(exchange, pair, `Regime engine is starting or stopping — try the ${action} again once it finishes`);
    }
    if (writes.has(key)) {
      return refusal(exchange, pair, `Another write to this fund's files is running — try the ${action} again once it finishes`);
    }
    // Recovery compares the files against the journal's bytes: leave them be.
    if (isDcaImportPending(exchange, pair)) {
      return refusal(exchange, pair, `An interrupted DCA import must be recovered first (retry the DCA import) — ${action} not run`);
    }
    // Claimed synchronously, before the first await, so a start sees it.
    writes.add(key);
    try {
      invalidateStandaloneLedger(exchange, pair);
      return await write();
    } finally {
      invalidateStandaloneLedger(exchange, pair);
      writes.delete(key);
    }
  };

  /** @param {string} key - fundKey of the fund */
  const isWriting = (key) => writes.has(key);

  return { run, isWriting };
};

module.exports = { createStoppedFundWriteFence };
