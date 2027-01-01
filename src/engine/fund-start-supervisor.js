// @ts-check
const { refuseDuringMaintenance } = require('./engine-maintenance');
const {
  parseExpectedDryRun,
  invalidExpectedDryRunResponse,
  modeMismatchResponse,
} = require('./expected-dry-run');
const { ENGINE_DOWN_GRACE_MS } = require('../gateway/engine-down-alert');

// Fixed text: a start error can quote a local path (#3724), so none goes in an alert.
const START_ALERTS = {
  'fund-start-stalled': (pair) => `${pair} has not started ${Math.round(ENGINE_DOWN_GRACE_MS / 60_000)} min after its automatic start — the fund is not being managed. Check it in the dashboard`,
  'fund-start-blocked': (pair) => `${pair} automatic start is blocked — the fund is not being managed. Check it in the dashboard`,
  'fund-start-recovered': (pair) => `${pair} started — the fund is being managed again`,
};

/**
 * A stopped fund's status carries the start state, because a pushed stopped
 * status replaces the dashboard's whole snapshot. A running status never does.
 */
const withStartState = (status, startup) => (startup && status?.isRunning === false ? { ...status, startup } : status);

// Fail closed for unknown errors: only recognizable dependency outages retry.
const isTransientStartError = (error) => {
  const message = String(error?.message || error || '');
  if (/credential|unauthori[sz]ed|forbidden|api.?key|invalid|corrupt|permission|EACCES|ENOSPC/i.test(message)) return false;
  const status = Number(error?.status || error?.statusCode || message.match(/API (\d{3})\b/)?.[1]);
  if (status) return status === 408 || status === 429 || status >= 500 && status <= 599;
  return /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)$/.test(error?.code || error?.cause?.code || '')
    || /fetch failed|network error|socket hang up|timed?\s*out|rate.?limit|temporarily unavailable/i.test(message);
};

/** One owner per fund across boot, manual requests, retry callbacks and stop. */
const createFundStartSupervisor = ({
  startAttempt, fundKey, resolvePair, regimeEngines, saveRegimeRunningFlag, logger,
  resolveMode = /** @type {((exchange: string, pair: string) => { actualDryRun: boolean, fundConfig?: Record<string, any> | null } | null) | null} */ (null),
  beforeStop = (/** @type {string} */ _fundKey) => {}, beforeCancelAll = () => {},
  alert = /** @type {(exchange: string, message: string, data: {action: string, pair: string}) => void} */ (() => {}),
  onStateChange = /** @type {(exchange: string, pair: string) => void} */ (() => {}),
  isPaused = () => refuseDuringMaintenance('regime:start'),
  setTimer = /** @type {(callback: () => void, delay: number) => NodeJS.Timeout} */ (setTimeout),
  clearTimer = clearTimeout,
}) => {
  const entries = new Map();
  const stopping = new Map();
  let shuttingDown = false;
  const checkExpectedMode = (payload, exchange, pair) => {
    const { value: expectedDryRun, error } = parseExpectedDryRun(payload?.expectedDryRun);
    if (error) {
      return {
        rejection: invalidExpectedDryRunResponse(exchange, pair, error),
        fundConfig: null,
      };
    }
    if (expectedDryRun !== null && resolveMode) {
      const modeSnapshot = resolveMode(exchange, pair);
      if (modeSnapshot && modeSnapshot.actualDryRun !== expectedDryRun) {
        return {
          rejection: modeMismatchResponse(exchange, pair, modeSnapshot.actualDryRun, expectedDryRun),
          fundConfig: null,
        };
      }
      return { rejection: null, fundConfig: modeSnapshot?.fundConfig ?? null };
    }
    return { rejection: null, fundConfig: null };
  };
  // Reporting must never break supervision.
  const report = (exchange, pair, run) => {
    try {
      run();
    } catch (err) {
      logger(exchange, pair).error(`Fund startup report failed: ${err.message}`, { error: err.message });
    }
  };
  const sendAlert = ({ exchange, pair }, action) => report(exchange, pair,
    () => alert(exchange, START_ALERTS[action](pair), { action, pair }));
  const changed = ({ exchange, pair }) => {
    if (!shuttingDown) report(exchange, pair, () => onStateChange(exchange, pair));
  };
  // An outage is an automatically started fund that is not up yet, from its
  // first attempt until it starts, blocks or is cancelled. It alerts at most
  // once: after the grace period, or earlier on a block. A block after the
  // grace alert sends nothing more, because that alert already says the fund is
  // unmanaged and asks the operator to look.
  const beginOutage = (fund) => {
    const outage = { alerted: false, timer: null };
    outage.timer = setTimer(() => {
      outage.timer = null;
      outage.alerted = true;
      sendAlert(fund, 'fund-start-stalled');
    }, ENGINE_DOWN_GRACE_MS);
    outage.timer?.unref?.();
    return outage;
  };
  const endOutage = (entry) => {
    if (entry.outage?.timer) clearTimer(entry.outage.timer);
    entry.outage = null;
  };
  const cancel = (entry) => {
    endOutage(entry);
    entry.desired = false;
    if (entry.timer) clearTimer(entry.timer);
    entry.timer = null;
    entry.state = 'stopped';
  };
  const attempt = (entry, payload, preloadedFundConfig = null) => {
    entry.state = 'starting';
    changed(entry);
    // The retry a manual Start replaced; it applies to that one attempt only.
    const replaced = entry.replacedRetry;
    entry.replacedRetry = null;
    entry.promise = Promise.resolve().then(async () => {
      if (!entry.desired || shuttingDown) return { success: false, error: 'Engine start cancelled' };
      const current = () => entry.desired && !shuttingDown;
      let result;
      try {
        result = await startAttempt(payload, entry.exchange, entry.pair, current, preloadedFundConfig);
      } catch (err) {
        logger(entry.exchange, entry.pair).error(`Fund startup blocked: ${err.message}`, { error: err.message });
        result = { success: false, error: 'Fund startup failed — see engine logs for details', needsOperator: true };
      }
      if (!current()) {
        if (result.needsOperator) { entry.state = 'blocked'; entry.error = result.error; }
        return result;
      }
      if (result.success) {
        entry.state = result.autoClosed ? 'stopped' : 'running';
        entry.desired = !result.autoClosed;
        entry.attempts = 0;
        if (entry.outage?.alerted) sendAlert(entry, 'fund-start-recovered');
        endOutage(entry);
      } else if (result.statusCode === 400 || result.statusCode === 409) {
        // A refused manual Start must not drop the retry it replaced.
        if (replaced) {
          entry.error = replaced.error;
          schedule(entry);
        } else {
          endOutage(entry);
          entry.desired = false;
          entry.state = 'stopped';
          entry.error = null;
        }
      } else {
        entry.error = result.error;
        if (entry.automatic && !result.needsOperator && (result.retryable || isTransientStartError(result.error))) schedule(entry);
        else {
          entry.state = 'blocked';
          // `alerted`: the attempt reported this block itself (unreadable saved state).
          if (entry.outage && !entry.outage.alerted && !result.alerted) sendAlert(entry, 'fund-start-blocked');
          endOutage(entry);
        }
      }
      changed(entry);
      return result;
    }).finally(() => { entry.promise = null; });
    return entry.promise;
  };
  const schedule = (entry) => {
    const delay = Math.min(5_000 * 2 ** Math.min(entry.attempts++, 6), 300_000);
    entry.state = 'retrying';
    entry.nextRetryAt = Date.now() + delay;
    entry.timer = setTimer(() => {
      entry.timer = null;
      if (!entry.desired || shuttingDown) return;
      // Backup/restore maintenance must remain a writer-quiescence boundary.
      if (isPaused()) { schedule(entry); changed(entry); return; }
      void attempt(entry, {});
    }, delay);
    entry.timer?.unref?.();
  };
  // `internal` admits the backup-resume restart while the backup gate is still
  // closed; any retry it schedules still waits for the gate (timer above).
  const begin = async (payload, exchange, pair, automatic, internal = false) => {
    pair = resolvePair(exchange, pair);
    const { rejection, fundConfig } = checkExpectedMode(payload, exchange, pair);
    if (rejection) return rejection;
    const key = fundKey(exchange, pair);
    if (shuttingDown || stopping.has(key) || automatic && !internal && isPaused()) return Promise.resolve({ success: false, error: 'Engine lifecycle is stopping or paused' });
    const previous = entries.get(key);
    if (previous?.promise || regimeEngines.has(key)) return Promise.resolve({ success: false, error: 'Regime engine already running for this fund' });
    // A Start that replaces a pending automatic retry continues that outage: it
    // keeps retrying, and its alert state and grace period carry over.
    const retrying = previous?.state === 'retrying' ? previous : null;
    const carried = retrying?.outage ?? null;
    if (retrying) retrying.outage = null;
    if (previous) cancel(previous);
    const entry = {
      exchange, pair, automatic: automatic || !!retrying, desired: true, attempts: 0, state: 'starting',
      promise: null, timer: null, error: null, nextRetryAt: null, outage: carried,
      replacedRetry: automatic ? null : retrying,
    };
    if (entry.automatic && !entry.outage) entry.outage = beginOutage(entry);
    entries.set(key, entry);
    return attempt(entry, payload, fundConfig);
  };
  const wrapStop = (stopFund) => async (payload, exchange, pair) => {
    pair = resolvePair(exchange, pair);
    const { rejection } = checkExpectedMode(payload, exchange, pair);
    if (rejection) return rejection;
    const key = fundKey(exchange, pair);
    if (stopping.has(key)) return stopping.get(key);
    // Cancel retained backup recovery synchronously, then join it before handover.
    const backupRecovery = beforeStop(key);
    const entry = entries.get(key);
    const previousState = entry?.state;
    const pending = entry?.promise;
    const wasPending = !!(pending || entry?.timer || entry?.state === 'blocked');
    if (entry) cancel(entry);
    // Clear pending auto-resume intent even when there is no running object.
    if (wasPending) saveRegimeRunningFlag(exchange, pair, false);
    const stopped = Promise.all([pending, backupRecovery]).then(() => {
      if (wasPending && !regimeEngines.has(key)) return { success: true, exchange, pair, stopped: true };
      return stopFund(payload, exchange, pair);
    }).then(result => {
      // Only a stop that left an engine registered is a real failure. With no
      // engine, the fund was already stopped and cancel() left it 'stopped'.
      if (entry && !result.success && regimeEngines.has(key)) {
        entry.state = previousState === 'running' ? 'running' : 'blocked';
        entry.error = result.error;
      }
      if (entry && wasPending) changed(entry);
      return result;
    }).finally(() => stopping.delete(key));
    stopping.set(key, stopped);
    return stopped;
  };
  const cancelAll = async ({ shutdown = false, clearDesired = false } = {}) => {
    if (shutdown) shuttingDown = true;
    const pending = [beforeCancelAll()];
    for (const entry of entries.values()) {
      const wasRunning = entry.state === 'running';
      cancel(entry);
      if (wasRunning) entry.state = 'running';
      // Running engines keep their flag until stop-all confirms teardown.
      if (clearDesired && !wasRunning) saveRegimeRunningFlag(entry.exchange, entry.pair, false);
      if (entry.promise) pending.push(entry.promise);
    }
    await Promise.allSettled(pending);
  };
  const getStatus = (exchange, pair) => {
    const entry = entries.get(fundKey(exchange, pair));
    if (!entry) return null;
    const state = entry.state === 'running' && !regimeEngines.has(fundKey(exchange, pair)) ? 'stopped' : entry.state;
    return { state, error: entry.state === 'blocked' || entry.state === 'retrying' ? entry.error : null,
      nextRetryAt: entry.state === 'retrying' ? entry.nextRetryAt : null };
  };
  // An attempt still in flight may yet build an engine or hand the fund back
  // to the standalone service, even after a stop cancelled it (state reads
  // 'stopped' then). A DCA import must not overlap either (issue #2100).
  const isStarting = (exchange, pair) => Boolean(entries.get(fundKey(exchange, pair))?.promise);
  /** Wait for in-flight attempts (boot/retry) so a backup captures settled ownership. */
  const settle = () => Promise.allSettled([...entries.values()].map((entry) => entry.promise).filter(Boolean));
  // A stop keeps its engine registered until the standalone service has
  // started, so ledger writers must not treat that engine as the owner (#3057).
  const isStopping = (exchange, pair) => stopping.has(fundKey(exchange, pair));
  return { startFund: (payload, exchange, pair) => begin(payload, exchange, pair, false),
    autoResumeFund: (exchange, pair) => begin({}, exchange, pair, true),
    // Backup resume restores funds that were running before the pause, so they
    // keep automatic desired-running supervision (transient failures retry).
    resumeAfterBackup: (exchange, pair) => begin({}, exchange, pair, true, true),
    wrapStop, cancelAll, getStatus, isStarting, isStopping, settle };
};
module.exports = { createFundStartSupervisor, isTransientStartError, withStartState };
