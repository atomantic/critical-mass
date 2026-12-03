// @ts-check
const configUtils = require('./config-utils');
const { runIntervalCycle } = require('./dca-engine');
const { log: writeLog } = require('./logger');
const { tradeEvents } = require('./trade-events');
const { isMaintenanceActive } = require('./restore-maintenance');
const { normalizeConfig, getNextExecutionTime, getRunIdentifier, hasRunThisInterval, formatInterval, planScheduledRetry } = require('./interval-utils');
const { fundKey, fundLabel } = require('./shared-utils');

const createDcaScheduler = ({
  isStopping, track, config = configUtils, runCycle = runIntervalCycle,
  maintenanceActive = isMaintenanceActive, log = writeLog, events = tradeEvents,
  setTimer = setInterval, clearTimer = clearInterval,
}) => {
  let timer = null;
  const schedulerState = {};

  const checkAndRunIntervalTrade = () => {
    if (isStopping()) return;
    if (!config.getGlobalConfig().simpleDcaEnabled) return;
    // A scheduled DCA buy writes the same files a restore is replacing.
    if (maintenanceActive()) {
      log('INFO', '⏸️  Scheduled trade check skipped: gateway is in restore maintenance');
      return;
    }

    // Scheduled per FUND, not per exchange: each enabled fund has its own
    // interval config, its own state file and its own budget, so a second fund
    // on an exchange must get its own cycle instead of the default fund being
    // charged for it (#546).
    for (const { exchange, pair } of config.getEnabledFunds()) {
      const { intervalType } = normalizeConfig(config.getFundConfig(exchange, pair));
      const key = fundKey(exchange, pair);
      const label = fundLabel(exchange, pair);

      if (!schedulerState[key]) {
        schedulerState[key] = { lastRunId: null, nextExecutionTime: 0 };
      }

      if (hasRunThisInterval(schedulerState[key].lastRunId, intervalType)) {
        continue;
      }

      const now = Date.now();
      const nextExec = schedulerState[key].nextExecutionTime;

      if (now >= nextExec) {
        const intervalLabel = formatInterval(intervalType);
        log('INFO', `[${label}] Scheduled ${intervalLabel} trade starting at ${new Date().toISOString()}`);
        const runId = getRunIdentifier(intervalType);
        const intervalEnd = getNextExecutionTime(intervalType);
        schedulerState[key].lastRunId = runId;
        schedulerState[key].nextExecutionTime = intervalEnd;

        track(runCycle(exchange, pair))
          .then(result => {
            schedulerState[key].lastAlertAt = null;
            log('INFO', `[${label}] Scheduled trade complete: ${result.status}`);
          })
          .catch(err => {
            // A transient exchange error (price, balance or order-status read)
            // would otherwise skip this fund's buy for the whole interval with
            // nothing but a console line. Re-running is safe: runIntervalCycle
            // re-checks the persisted interval, pending buy and placement
            // intents — the manual trade route relies on the same guarantee.
            const entry = schedulerState[key];
            const now = Date.now();
            const { failures, retryAt, alert } = planScheduledRetry(entry, { runId, now, intervalEnd });
            entry.retryRunId = runId;
            entry.retryCount = failures;
            let next = `no further automatic retry this ${intervalLabel} interval — trigger the trade manually once the cause is fixed`;
            if (retryAt !== null && entry.lastRunId === runId) {
              entry.lastRunId = null;
              entry.nextExecutionTime = retryAt;
              next = `retrying at ${new Date(retryAt).toISOString()}`;
            }
            log('ERROR', `[${label}] Scheduled trade failed: ${err.message}; ${next}`);
            if (alert) {
              entry.lastAlertAt = now;
              events.error(exchange, `[${label}] Scheduled ${intervalLabel} trade failed: ${err.message}; ${next}`, { pair, failures });
            }
          });
      }
    }
  };

  const start = () => {
    if (timer !== null || isStopping()) return;
    timer = setTimer(checkAndRunIntervalTrade, config.getGlobalConfig().schedulerInterval || 30_000);
    checkAndRunIntervalTrade();
  };

  const stop = () => {
    clearTimer(timer);
    timer = null;
  };

  return { start, stop };
};

module.exports = { createDcaScheduler };
