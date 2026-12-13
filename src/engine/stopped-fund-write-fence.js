// @ts-check
/**
 * Stopped-fund write fence
 *
 * A stopped fund's market-data service keeps its own in-memory fill ledger and
 * rewrites the whole file on its next fill. Any other writer of that fund's
 * files (DCA import, manual-trade import, Recalculate apply) must first fence
 * and join that consumer, then hand the fund to a fresh one that loads what was
 * written (issues #2100, #3057). One instance per engine process.
 */

const { hasPendingDcaImport } = require('../dca-legacy/dca-conversion-transaction');
const { trackPendingWrite } = require('../storage/pending-writes');

/** Longest a write waits for the fenced consumer to finish accepted work. */
const FENCE_TIMEOUT_MS = 30_000;
/**
 * Manual import and Recalculate carry no gateway deadline, so their drain stays
 * inside the shortest gateway IPC timeout (10s): none starts after the operator
 * has already been told it failed.
 */
const WRITE_DRAIN_BUDGET_MS = 8_000;

/**
 * @typedef {Object} StoppedFundWriteFenceDeps
 * @property {Map<string, Object>} regimeEngines - Active regime engines keyed by fundKey
 * @property {(exchange: string, pair: string) => string} fundKey
 * @property {(exchange: string, pair: string) => string} fundLabel
 * @property {(exchange: string, pair: string) => {warn: Function, error: Function}} logger
 * @property {(exchange: string, pair: string, timeoutMs: number) => Promise<{drained: boolean, settled?: Promise<unknown>}>} fenceMarketDataService -
 *   `settled` resolves once a consumer that missed the timeout has finished
 * @property {(exchange: string, pair: string) => Promise<{success: boolean, error?: string}>} startMarketDataService
 * @property {(exchange: string, pair: string) => void} invalidateStandaloneLedger
 * @property {(exchange: string, pair: string) => boolean} isStartInFlight
 * @property {(exchange: string, pair: string) => boolean} isStopInFlight
 * @property {Set<string>} convertingFunds - Funds a DCA import has claimed
 * @property {(exchange: string, pair: string) => boolean} [isDcaImportPending]
 */

/** @param {StoppedFundWriteFenceDeps} deps */
const createStoppedFundWriteFence = (deps) => {
  const {
    regimeEngines, fundKey, fundLabel, logger,
    fenceMarketDataService, startMarketDataService, invalidateStandaloneLedger,
    isStartInFlight, isStopInFlight, convertingFunds,
    isDcaImportPending = hasPendingDcaImport,
  } = deps;

  /** @type {Set<string>} Funds with a fenced write running */
  const writes = new Set();

  const refusal = (exchange, pair, error) => ({ success: false, exchange, pair, error, retryable: true });

  /**
   * Not awaited: the start registers synchronously (so any later start, stop
   * or write fences it), while its candle fetch and gap recovery can outlast
   * the gateway's IPC deadline and report a completed write as a failure.
   */
  const restartConsumer = (exchange, pair, action) => {
    const fundLogger = logger(exchange, pair);
    const label = fundLabel(exchange, pair);
    const warn = (error) => fundLogger.warn(`⚠️ [${label}] Standalone market-data-service not available after ${action} (${error || 'unknown'}) — fund has no WS service while stopped`, { error: error || 'unknown' });
    void startMarketDataService(exchange, pair).then((result) => {
      if (!result?.success) warn(result?.error);
    }).catch((err) => warn(err.message));
  };

  /**
   * A refused write must not leave the fund unmonitored: restart the consumer
   * once its old work ends, unless someone else owns the files by then.
   */
  const restoreWhenDrained = (exchange, pair, action, settled) => {
    const key = fundKey(exchange, pair);
    void settled?.then(() => {
      if (regimeEngines.has(key) || isStartInFlight(exchange, pair) || writes.has(key)
        || convertingFunds.has(key) || isDcaImportPending(exchange, pair)) return;
      restartConsumer(exchange, pair, action);
    });
  };

  /**
   * Run one write with the fund's standalone consumer fenced. The caller owns
   * the claim that keeps engine starts and other writers off the fund.
   * @param {string} exchange
   * @param {string} pair
   * @param {{action: string, deadlineAt?: number}} options
   * @param {() => any} write
   * @returns {Promise<any>} The write's result, or a retryable refusal
   */
  const fenced = async (exchange, pair, { action, deadlineAt }, write) => {
    const remaining = () => (deadlineAt === undefined ? Infinity : deadlineAt - Date.now());
    const expired = () => refusal(exchange, pair, `The ${action} could not start before the gateway deadline — nothing was changed; try again`);
    if (remaining() <= 0) return expired();
    const fence = await fenceMarketDataService(exchange, pair, Math.min(FENCE_TIMEOUT_MS, remaining()));
    if (!fence?.drained) {
      // Its old work may still persist: starting a second consumer now would
      // overlap the writers, exactly as an engine start refuses to.
      logger(exchange, pair).error(`❌ [${fundLabel(exchange, pair)}] Standalone fill consumer did not finish its in-flight work; ${action} not run`);
      restoreWhenDrained(exchange, pair, action, fence?.settled);
      return refusal(exchange, pair, `The passive fill monitor is still finishing in-flight work — try the ${action} again in a few seconds`);
    }
    try {
      // The gateway serializes its own DCA writers only until its request
      // deadline; past it, nothing may write from here.
      if (remaining() <= 0) return expired();
      invalidateStandaloneLedger(exchange, pair);
      return await write();
    } finally {
      // A retained import journal still owns these files. Don't let a fill
      // rewrite the ledger before recovery verifies the bytes.
      invalidateStandaloneLedger(exchange, pair);
      if (!isDcaImportPending(exchange, pair)) restartConsumer(exchange, pair, action);
    }
  };

  /**
   * Run a ledger write for a fund whose engine may or may not be running. A
   * running engine's ledger is the only copy, so the write runs directly on it;
   * otherwise one fenced write runs per fund and others are refused rather than
   * queued, so none applies after the gateway has already reported a timeout.
   * @param {string} exchange
   * @param {string} pair
   * @param {string} action - Operator-facing name of the write
   * @param {() => any} write - Must load the ledger itself, after the fence
   * @returns {Promise<any>}
   */
  const run = async (exchange, pair, action, write) => {
    const key = fundKey(exchange, pair);
    // A stopping engine stays registered while the standalone consumer loads
    // the ledger, so it no longer owns the file.
    const stopping = isStopInFlight(exchange, pair);
    // Tracked under the fund so a Stop joins it before handing over the ledger.
    if (regimeEngines.has(key) && !stopping) {
      return trackPendingWrite(`engine-ledger-write:${fundLabel(exchange, pair)}`, async () => write());
    }
    if (stopping || isStartInFlight(exchange, pair)) {
      return refusal(exchange, pair, `Regime engine is starting or stopping — try the ${action} again once it finishes`);
    }
    if (convertingFunds.has(key) || writes.has(key)) {
      return refusal(exchange, pair, `Another write to this fund's files is running — try the ${action} again once it finishes`);
    }
    // Recovery compares the files against the journal's bytes: leave them be.
    if (isDcaImportPending(exchange, pair)) {
      return refusal(exchange, pair, `An interrupted DCA import must be recovered first (retry the DCA import) — ${action} not run`);
    }
    // Claimed synchronously, before the first await, so a start sees it.
    writes.add(key);
    try {
      return await fenced(exchange, pair, { action, deadlineAt: Date.now() + WRITE_DRAIN_BUDGET_MS }, write);
    } finally {
      writes.delete(key);
    }
  };

  /** @param {string} key - fundKey of the fund */
  const isWriting = (key) => writes.has(key);

  return { run, fenced, isWriting };
};

module.exports = { createStoppedFundWriteFence };
