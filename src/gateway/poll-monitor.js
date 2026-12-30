// @ts-check

const { createContextLogger } = require('../logger');
const { quarantineIfUnreadable } = require('../storage/state-file-quarantine');

const INITIAL_POLL_DELAY_MS = 5000;

/** @typedef {{enabled: boolean, pollIntervalMs?: number, maxAlerts?: number, [key: string]: any}} MonitorConfig */
/** @typedef {{id: string, dismissed: boolean, [key: string]: any}} Alert */
/** @typedef {(alert: Alert) => void} EmitAlert */
/** @typedef {{config: MonitorConfig, alerts: Alert[], emitAlert: EmitAlert, markAlertsChanged?: () => void}} AlertContext */
/**
 * @typedef {object} PollContext
 * @property {MonitorConfig} config
 * @property {() => boolean} isCurrent
 * @property {() => Alert[]} getAlertList - Read the current list after asynchronous acquisition.
 * @property {EmitAlert} emitAlert
 * @property {() => void} markAlertsChanged - Mark that `alerts` was mutated before side effects that may throw.
 * @property {number} pollCount
 * @property {(at: string, save: boolean, alertsChanged?: boolean) => void} finishPoll
 */
/**
 * @template {object} [StatusDetails=object]
 * @typedef {object} MonitorOptions
 * @property {string} name
 * @property {string} room
 * @property {{to: (room: string) => {emit: (event: string, payload: unknown) => unknown}}} io
 * @property {() => MonitorConfig} getConfig
 * @property {(context: PollContext) => Promise<void>} runPoll
 * @property {string} stateFile
 * @property {(file: string, fallback: null) => any} readJSON
 * @property {(file: string, data: object) => void} writeJSON
 * @property {ReturnType<typeof import('../storage/async-json-writer').createAsyncJsonWriter>} [asyncJsonWriter]
 * @property {boolean} [queueWhileActive] - Queue overlap within the same lifecycle.
 * @property {(config: MonitorConfig, alerts: Alert[]) => StatusDetails} getStatusDetails
 * @property {(alerts: Alert[], filter: Record<string, unknown>, alertRevision?: number) => Alert[]} selectAlerts
 * @property {(alert: Alert) => boolean} [retainOnClear]
 * @property {(alerts: Alert[], config: MonitorConfig) => Alert[]} trimAlerts
 * @property {(saved: any) => void} [loadExtraState]
 * @property {() => object} [saveExtraState]
 * @property {(alert: Alert) => Alert} [migrateAlert]
 * @property {(context: AlertContext) => boolean} [onStart]
 * @property {(context: AlertContext) => boolean} [onStop]
 * @property {(context: AlertContext) => boolean | void} [onConfigChange]
 */

/**
 * @template {object} StatusDetails
 * @param {MonitorOptions<StatusDetails>} options
 */
const createPollMonitor = ({
  name, room, io, getConfig, runPoll, stateFile, readJSON, writeJSON, asyncJsonWriter,
  queueWhileActive = false, getStatusDetails, selectAlerts, trimAlerts,
  retainOnClear = () => false, loadExtraState, saveExtraState, migrateAlert,
  onStart, onStop, onConfigChange,
}) => {
  const logger = createContextLogger({ module: `${room}-service` });
  /** @type {Alert[]} */
  let alerts = [];
  // Monotonic token incremented on every alert state mutation (starts at 1 via initial reloadState).
  let alertRevision = 0;
  let pollCount = 0;
  let errorCount = 0;
  /** @type {string|null} */
  let lastPollAt = null;

  /** @type {NodeJS.Timeout|null} */
  let pollTimer = null;
  /** @type {NodeJS.Timeout|null} */
  let initialPollTimeout = null;
  let running = false;
  // `enabled` as of the last start/applyConfig. The route saves the new config
  // before applyConfig runs, so the previous value has to be remembered here.
  let configEnabled = Boolean(getConfig().enabled);
  let lifecycleGeneration = 0;
  /** @type {{generation: number, promise: Promise<void>}|null} */
  let activePoll = null;
  /** @type {{allowStopped: boolean, promise: Promise<void>, resolve: (value?: void | PromiseLike<void>) => void}|null} */
  let queuedPoll = null;

  const bumpAlertRevision = () => { alertRevision += 1; };
  const getAlertRevision = () => alertRevision;
  const getStatus = () => ({
    running, lastPollAt, pollCount, errorCount, totalAlerts: alerts.length, alertRevision,
    ...getStatusDetails(getConfig(), alerts),
  });
  /** @type {EmitAlert} */
  const emitAlert = (alert) => { io.to(room).emit(`${room}:alert`, alert); };
  const emitStatus = () => { io.to(room).emit(`${room}:status`, getStatus()); };
  const createAlertContext = () => {
    let mutated = false;
    const markAlertsChanged = () => {
      if (!mutated) {
        mutated = true;
        bumpAlertRevision();
      }
    };
    return {
      context: { config: getConfig(), alerts, emitAlert, markAlertsChanged },
      didMutate: () => mutated,
    };
  };

  const persistState = () => {
    const before = alerts;
    const beforeLength = alerts.length;
    const trimmed = trimAlerts(alerts, getConfig());
    alerts = trimmed;
    if (trimmed.length !== beforeLength || (trimmed !== before && trimmed.some((entry, index) => entry !== before[index]))) {
      bumpAlertRevision();
    }
    const payload = { alerts, pollCount, lastPollAt, ...saveExtraState?.() };
    if (asyncJsonWriter) {
      asyncJsonWriter.enqueue(stateFile, payload);
    } else {
      writeJSON(stateFile, payload);
    }
  };

  const invalidatePendingPolls = () => {
    lifecycleGeneration++;
    queuedPoll?.resolve();
    queuedPoll = null;
  };

  const reloadState = () => {
    // Restore replaces the state on disk. A stale poll must not replace it again.
    invalidatePendingPolls();
    quarantineIfUnreadable(stateFile, logger);
    const saved = readJSON(stateFile, null);
    alerts = Array.isArray(saved?.alerts) ? saved.alerts : [];
    pollCount = Number(saved?.pollCount) || 0;
    lastPollAt = saved?.lastPollAt || null;
    loadExtraState?.(saved);
    bumpAlertRevision();

    if (migrateAlert) {
      let migrated = false;
      alerts = alerts.map((alert) => {
        const updated = migrateAlert(alert);
        if (updated !== alert) migrated = true;
        return updated;
      });
      if (migrated) {
        try {
          persistState();
        } catch (err) {
          logger.warn(`⚠️ Could not rewrite migrated ${name} alerts`, { action: 'load-state', error: err.message });
        }
      }
    }
  };

  /** @returns {Promise<void>} */
  const poll = (allowStopped = false) => {
    if (!running && !allowStopped) return Promise.resolve();
    const generation = lifecycleGeneration;
    if (activePoll) {
      if (activePoll.generation === generation && !queueWhileActive) return activePoll.promise;
      if (queuedPoll) {
        queuedPoll.allowStopped ||= allowStopped;
        return queuedPoll.promise;
      }
      const next = Promise.withResolvers();
      queuedPoll = { allowStopped, promise: next.promise, resolve: next.resolve };
      return queuedPoll.promise;
    }

    const flight = Promise.withResolvers();
    activePoll = { generation, promise: flight.promise };
    const isCurrent = () => generation === lifecycleGeneration && (running || allowStopped);
    const run = async () => {
      let alertsMutated = false;
      let revisionBumped = false;
      let statusEmitted = false;
      const markAlertsChanged = () => {
        if (!isCurrent()) return;
        alertsMutated = true;
        if (!revisionBumped) {
          revisionBumped = true;
          bumpAlertRevision();
        }
      };
      try {
        const config = getConfig();
        if (!config.enabled || !isCurrent()) return;
        await runPoll({
          config, isCurrent, getAlertList: () => alerts, emitAlert, markAlertsChanged, pollCount,
          finishPoll: (at, save, alertsChanged = save) => {
            if (!isCurrent()) return;
            lastPollAt = at;
            pollCount++;
            if (alertsChanged) markAlertsChanged();
            if (save) persistState();
            statusEmitted = true;
            emitStatus();
          },
        });
      } catch (err) {
        if (!isCurrent()) return;
        errorCount++;
        const error = err?.message ?? String(err);
        logger.error(`❌ ${name} poll error: ${error}`, { action: 'poll', errorCount, error });
      } finally {
        if (alertsMutated && !statusEmitted && isCurrent()) {
          try {
            emitStatus();
          } catch (emitErr) {
            const error = emitErr?.message ?? String(emitErr);
            logger.warn(`⚠️ Could not publish ${name} status after poll error: ${error}`, { action: 'poll', error });
          }
        }
      }
    };

    // Keep even an invalidated poll in flight until its I/O settles. Lifecycle
    // changes drop queued requests for the previous configuration.
    flight.resolve(run().finally(() => {
      const next = queuedPoll;
      activePoll = null;
      queuedPoll = null;
      if (next) next.resolve(poll(next.allowStopped));
    }));
    return flight.promise;
  };

  const start = () => {
    if (running) return;
    const { context, didMutate } = createAlertContext();
    if (onStart?.(context) || didMutate()) {
      if (!didMutate()) bumpAlertRevision();
      try {
        persistState();
      } catch (err) {
        logger.error(`❌ Could not save inactive ${name} alerts: ${err.message}`, { action: 'start' });
      }
    }
    if (!context.config.enabled) {
      logger.info(`ℹ️ ${name} disabled`, { action: 'start', enabled: false });
      return;
    }
    running = true;
    invalidatePendingPolls();
    const pollIntervalMs = context.config.pollIntervalMs || 300_000;
    pollTimer = setInterval(() => { poll(); }, pollIntervalMs);
    initialPollTimeout = setTimeout(() => {
      initialPollTimeout = null;
      poll();
    }, INITIAL_POLL_DELAY_MS);
    logger.info(`ℹ️ ${name} started, polling every ${pollIntervalMs / 1000}s`, { action: 'start', pollIntervalMs });
  };

  const pausePolling = () => {
    running = false;
    invalidatePendingPolls();
    if (pollTimer) clearInterval(pollTimer);
    if (initialPollTimeout) clearTimeout(initialPollTimeout);
    pollTimer = null;
    initialPollTimeout = null;
  };

  const stop = ({ preserveAlerts = false } = {}) => {
    const wasRunning = running;
    pausePolling();
    const { context, didMutate } = createAlertContext();
    const changed = !preserveAlerts && Boolean(onStop?.(context));
    if (changed && !didMutate()) bumpAlertRevision();
    const revisionBeforePersist = alertRevision;
    persistState();
    if (changed || didMutate() || alertRevision !== revisionBeforePersist) emitStatus();
    if (wasRunning) logger.info(`ℹ️ ${name} stopped`, { action: 'stop' });
    if (asyncJsonWriter) return asyncJsonWriter.flush(stateFile);
  };

  const applyConfig = () => {
    // A settings save must not resume a monitor the operator stopped. Restart
    // only if it was running, or if this save turned the service on.
    const wasRunning = running;
    const wasEnabled = configEnabled;
    pausePolling();
    try {
      const { context, didMutate } = createAlertContext();
      if (onConfigChange?.(context) && !didMutate()) bumpAlertRevision();
      persistState();
    } finally {
      const enabled = Boolean(getConfig().enabled);
      configEnabled = enabled;
      if (wasRunning || (!wasEnabled && enabled)) start();
      emitStatus();
    }
  };

  const dismissAlert = (alertId) => {
    const alert = alerts.find((entry) => entry.id === alertId);
    if (!alert) return false;
    if (!alert.dismissed) {
      alert.dismissed = true;
      bumpAlertRevision();
    }
    persistState();
    emitStatus();
    return true;
  };

  // One state write and one broadcast for the whole batch. With `ids`, only those alerts
  // are dismissed, so the caller dismisses exactly the set it displayed. With a predicate,
  // only matching undismissed alerts are dismissed.
  /** @param {string[] | ((alert: Alert) => boolean)} [selector] */
  const dismissAllAlerts = (selector) => {
    const wanted = Array.isArray(selector) ? new Set(selector) : null;
    const predicate = typeof selector === 'function' ? selector : null;
    const pending = alerts.filter((entry) => !entry.dismissed
      && (!wanted || wanted.has(entry.id))
      && (!predicate || predicate(entry)));
    if (!pending.length) return 0;
    for (const entry of pending) entry.dismissed = true;
    bumpAlertRevision();
    persistState();
    emitStatus();
    return pending.length;
  };

  const clearAlerts = () => {
    const next = alerts.filter(retainOnClear);
    if (next.length !== alerts.length) bumpAlertRevision();
    alerts = next;
    persistState();
    emitStatus();
  };

  reloadState();

  return {
    start, stop, applyConfig, reloadState, getStatus, getAlertRevision, dismissAlert, dismissAllAlerts, clearAlerts,
    getAlerts: (filter = {}) => selectAlerts(alerts, filter, alertRevision),
    forcePoll: () => poll(true),
  };
};

module.exports = { createPollMonitor };
