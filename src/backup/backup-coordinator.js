// @ts-check
const { beginMaintenance, releaseWriteFence, endMaintenance } = require('./restore-maintenance');
const { IPC_CHANNELS } = require('../ipc/ipc-protocol');
const { ENGINE_MAINTENANCE_TTL_MS, DEFAULT_STOP_TIMEOUT_MS, DEFAULT_DRAIN_TIMEOUT_MS } = require('./restore-coordinator');
const { getConfiguredExchanges } = require('../config/config-utils');
const { drainPendingWrites } = require('../storage/pending-writes');
const { JOURNAL_WRITE_LABEL } = require('../updown/scorecard');
const { createGatewayWriters } = require('../gateway/gateway-features');
const { createContextLogger } = require('../logger');

/**
 * Hold the given exchange engines in a backup pause around `run`, then resume
 * them. Fails closed: `run` is skipped unless every engine confirms. The caller
 * must hold the maintenance lock. Resume/release failures never replace the
 * outcome of `run`; they are appended to `warnings`.
 *
 * @template T
 * @param {Object} params
 * @param {string[]} params.exchanges
 * @param {Object} params.exchangeIPCMap
 * @param {string} params.reason
 * @param {number} [params.timeoutMs]
 * @param {string[]} params.warnings
 * @param {() => Promise<T>} params.run
 * @returns {Promise<T>}
 */
const withExchangesPausedForBackup = async ({
  exchanges, exchangeIPCMap, reason, timeoutMs = DEFAULT_STOP_TIMEOUT_MS, warnings, run,
}) => {
  /** @type {Set<string>} */
  const opened = new Set();
  /** @type {Set<string>} */
  const paused = new Set();
  const request = (exchange, channel, payload = {}) => {
    const ipc = exchangeIPCMap[exchange];
    if (!ipc || (ipc.isConnected && !ipc.isConnected())) return Promise.reject(new Error(`Engine ${exchange} is disconnected`));
    return Promise.resolve().then(() => ipc.request(channel, payload, exchange, timeoutMs));
  };
  try {
    let pauseFailed = false;
    const pauseResults = await Promise.allSettled(exchanges.map(async (exchange) => {
      try {
        // Include even timed-out opens/pauses in cleanup: the engine may still
        // execute a request after the caller lost its acknowledgement.
        opened.add(exchange);
        const ack = await request(exchange, IPC_CHANNELS.ENGINE_MAINTENANCE, { active: true, kind: 'backup', reason, ttlMs: ENGINE_MAINTENANCE_TTL_MS });
        if (ack?.success !== true || !ack.maintenance || ack.maintenance.reason !== reason || (ack.maintenance.kind !== undefined && ack.maintenance.kind !== 'backup')) throw new Error(`Engine ${exchange} did not confirm its maintenance window`);
        if (pauseFailed) return;
        paused.add(exchange);
        const quiet = await request(exchange, IPC_CHANNELS.ENGINE_BACKUP_PAUSE);
        if (quiet?.success !== true || quiet.quiesced !== true) throw new Error(`Engine ${exchange} did not confirm quiescence`);
      } catch (err) {
        pauseFailed = true;
        throw err;
      }
    }));
    const pauseFailure = pauseResults.find((entry) => entry.status === 'rejected');
    if (pauseFailure) throw pauseFailure.reason;
    return await run();
  } finally {
    const exchangeWarnings = await Promise.all([...opened].map(async (exchange) => {
      /** @type {string[]} */
      const localWarnings = [];
      if (paused.has(exchange)) {
        const ack = await request(exchange, IPC_CHANNELS.ENGINE_BACKUP_RESUME).catch((err) => ({ success: false, error: err.message }));
        if (ack?.success !== true) localWarnings.push(`Engine ${exchange} failed to resume after backup`);
      }
      await request(exchange, IPC_CHANNELS.ENGINE_MAINTENANCE, { active: false }).catch((err) => localWarnings.push(`Engine ${exchange} maintenance release failed: ${err.message}`));
      return localWarnings;
    }));
    for (const localWarnings of exchangeWarnings) warnings.push(...localWarnings);
  }
};

/**
 * Manual and scheduled backups share the restore lock and fail closed.
 *
 * Engine pauses, stopped-fund market-data WebSockets, and gateway writers are
 * held strictly around `create` (the snapshot phase that reads live files).
 * When an optional `finalize` callback is supplied (manifest append, deep
 * archive validation, publication, retention pruning), live engines and
 * gateway writers are released BEFORE `finalize` runs while the outer
 * maintenance lock stays held so concurrent backups/restores cannot overlap.
 */
const performBackup = async ({
  kind, create, finalize, exchangeIPCMap = {}, configuredExchanges = [], gatewayWriters = [],
  drainPendingWrites, logger, timeoutMs = DEFAULT_STOP_TIMEOUT_MS, drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
}) => {
  const reason = `backup ${kind}`;
  const lock = beginMaintenance(reason);
  if (!lock.acquired) return { success: false, code: 'maintenance-in-progress', error: `Another maintenance operation is in progress (${lock.heldBy})` };
  const writers = [];
  /** @type {string[]} */
  const warnings = [];
  let result;
  let copying = false;
  const drainGatewayWrites = async () => {
    const drain = await drainPendingWrites(drainTimeoutMs);
    if (!drain?.drained) throw new Error('Gateway writers did not confirm quiescence');
  };
  try {
    try {
      // Finish admitted lifecycle changes (including UpDown's stop and restart)
      // before any writer samples its running state for pause and resume.
      if (gatewayWriters.length) await drainGatewayWrites();
      result = await withExchangesPausedForBackup({
        exchanges: configuredExchanges, exchangeIPCMap, reason, timeoutMs, warnings,
        run: async () => {
          for (const writer of gatewayWriters) {
            writers.push(writer);
            await writer.stop();
          }
          // Include any final writes started while pausing the producers.
          await drainGatewayWrites();
          copying = true;
          return create();
        },
      });
      if (result?.success !== true) result = { success: false, code: result?.code || 'backup-failed', error: result?.error || 'Backup returned no success acknowledgement' };
    } catch (err) {
      result = { success: false, code: copying ? 'backup-failed' : 'writers-not-quiesced', error: err.message };
      logger.error(`Backup ${kind} failed: ${err.message}`, { action: 'create-backup', kind });
    } finally {
      for (const writer of writers.reverse()) {
        await Promise.resolve().then(() => writer.resume()).catch((err) => warnings.push(`${writer.name} failed to resume: ${err.message}`));
      }
    }
    if (result?.success === true && typeof finalize === 'function') {
      releaseWriteFence();
      try {
        result = await finalize(result);
        if (result?.success !== true) result = { success: false, code: result?.code || 'backup-failed', error: result?.error || 'Backup finalization returned no success acknowledgement' };
      } catch (err) {
        result = { success: false, code: 'backup-failed', error: err.message };
        logger.error(`Backup ${kind} finalization failed: ${err.message}`, { action: 'create-backup', kind });
      }
    }
  } finally {
    endMaintenance();
  }
  if (warnings.length) {
    logger.error(`Backup ${kind} writer resume warnings`, { warnings });
    result.warnings = warnings;
  }
  return result;
};

// The manual and scheduled paths use the same maintenance gate. A fund-state
// snapshot only copies per-fund files, so it need not await a gateway scorecard
// journal append that can wait minutes on a replay lock.
const createGatewayBackupRunner = ({
  exchangeIPCMap, featureWriters, configuredExchanges = getConfiguredExchanges,
  drainWrites = drainPendingWrites, logger = createContextLogger({ module: 'backup-coordinator' }),
}) => (kind, create, { stopGatewayWriters = true, finalize = undefined, exchanges = undefined } = {}) => performBackup({
  kind, create, finalize, exchangeIPCMap,
  configuredExchanges: (exchanges ?? configuredExchanges()).filter((name) => exchangeIPCMap[name]),
  drainPendingWrites: stopGatewayWriters ? drainWrites
    : (timeoutMs) => drainWrites(timeoutMs, (entry) => entry.label !== JOURNAL_WRITE_LABEL),
  gatewayWriters: stopGatewayWriters ? createGatewayWriters(featureWriters(), { reloadOnResume: false }) : [],
  logger,
});

module.exports = { performBackup, createGatewayBackupRunner, withExchangesPausedForBackup };
