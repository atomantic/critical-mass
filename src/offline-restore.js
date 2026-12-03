// @ts-check
/**
 * Offline restore for the native PM2 stack (issue #2408).
 *
 * The archive is applied exactly once while every writer is down, instead of
 * quiescing live processes over IPC:
 *
 *  1. Stage and validate the archive. A refusal stops nothing.
 *  2. Stop the gateway, then the engines, and confirm PM2 kept each one stopped.
 *  3. Reserve the data directory. Reservation fails while any process started
 *     by the stack is still registered, and every participating start refuses
 *     while it is held. Recheck PM2 under the reservation.
 *  4. Publish a durable recovery archive of the current data. Failure aborts.
 *  5. Apply through the existing rollback journal. The same transaction
 *     removes restored funds' running flags, so no restart resumes trading
 *     from restored state without the operator.
 *  6. Release, and restart the stack if it was running.
 *
 * Supported boundary: the native PM2 stack started by `npm start`, which
 * enables writer registration while the stack is stopped. Docker, `npm run
 * dev`, a second checkout, another supervisor and ad-hoc tools pointed at the
 * same data directory are outside it; Docker and dev keep the live restore in
 * the dashboard.
 *
 * A killed run either changed nothing or left its reservation in place, which
 * refuses every participating start, including the boot guard, until `recover`
 * settles the journal. The journal is only ever rolled back or cleaned up;
 * it never applies an archive.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  EVIDENCE_NAME,
  listWriterRegistrations,
  reserveForOfflineMaintenance,
  readOfflineReservation,
  releaseAbandonedReservation,
  clearStaleWriterRegistrations,
} = require('./data-writer-fence');

/**
 * @typedef {Object} Stack
 * @property {() => unknown} stopAll - Stop gateway then engines; throw unless PM2 confirms each stopped
 * @property {(names: string[]) => void} assertStopped - Throw unless PM2 reports these stopped
 * @property {() => boolean} anyRunning - Whether a gateway or engine is running
 * @property {string[]} names - Every stack process name
 */

/** @typedef {{ok: true, message: string, [key: string]: unknown} | {ok: false, code: string, error: string, [key: string]: unknown}} Outcome */

const RECOVER_HINT = (id) => `Run \`npm run restore:offline -- --recover ${id}\` once you have confirmed the earlier offline restore is no longer running.`;
const STALE_HINT = 'If those processes are no longer running (for example after a crash or forced kill), confirm nothing else uses this data directory and run `npm run restore:offline -- --clear-stale-writers`.';

/** @param {string} code @param {string} error @param {Object} [extra] @returns {Outcome} */
const refuse = (code, error, extra = {}) => ({ ok: false, code, error, ...extra });

/** @param {() => unknown} fn @returns {Error | null} */
const failure = (fn) => {
  try { fn(); return null; } catch (error) { return error; }
};

/**
 * Apply one backup archive with the native stack offline.
 * @param {Object} params
 * @param {string} params.filename - Archive in the backups directory
 * @param {Object} [params.options] - Restore acknowledgements, as the dashboard sends them
 * @param {string} params.dataDir
 * @param {Stack} params.stack
 * @param {Function} params.stageRestore
 * @param {Function} params.applyStaged
 * @param {() => Promise<{success: boolean, filename?: string, error?: string}>} params.createBackup
 * @param {() => Promise<unknown>} params.startStack
 * @param {boolean} [params.inContainer]
 * @param {{info: Function, warn: Function, error: Function}} params.logger
 * @returns {Promise<Outcome>}
 */
const runOfflineRestore = async ({ filename, options = {}, dataDir, stack, stageRestore, applyStaged, createBackup, startStack, inContainer = false, logger }) => {
  if (inContainer) {
    return refuse('unsupported-deployment', 'Offline restore supports the native PM2 stack only. In Docker, restore from the dashboard.');
  }
  const reserved = readOfflineReservation(dataDir);
  if (reserved) {
    return refuse('reservation-present', `The data directory is still reserved by an earlier offline restore (${reserved.id ?? 'unreadable owner'}). No files were changed. ${RECOVER_HINT(reserved.id ?? '<reservation-id>')}`);
  }
  if (!fs.existsSync(path.join(dataDir, EVIDENCE_NAME))) {
    return refuse('writer-registration-disabled', 'Writer registration is not enabled for this data directory, so a running writer could go unseen. Run `npm start` once (it restarts the stack and enables registration), then retry. No files were changed.');
  }

  const staged = await stageRestore(filename, { ...options, stopRestoredFunds: true, logger });
  if (staged.ok === false) return refuse(staged.code ?? 'restore-precheck-failed', staged.error);
  const { handle } = staged;
  let handedOff = false;
  let release = null;
  try {
    const wasRunning = stack.anyRunning();
    logger.info(`ℹ️ 💾 Offline restore of ${filename}: archive validated; stopping the gateway, then the engines`);
    const stopFailure = failure(() => stack.stopAll());
    if (stopFailure) {
      return refuse('stop-unconfirmed', `${stopFailure.message} No files were changed. Check \`pm2 status\` before restarting with \`npm start\`.`);
    }

    try {
      release = reserveForOfflineMaintenance(dataDir, { purpose: `restore ${filename}` });
    } catch (error) {
      const writers = listWriterRegistrations(dataDir);
      return refuse('writers-registered', `${error.message} No files were changed.${writers.length ? ` Still registered: ${writers.join(', ')}. ${STALE_HINT}` : ''}`, { writers });
    }
    // A writer started between the stop and the reservation is visible here
    // (registered) or to PM2 (relaunched).
    const relaunched = failure(() => stack.assertStopped(stack.names));
    if (relaunched) return refuse('stop-unconfirmed', `${relaunched.message} No files were changed.`);

    /** @type {{success: boolean, filename?: string, error?: string}} */
    const recovery = await createBackup().catch((error) => ({ success: false, error: error.message }));
    const recoveryPoint = recovery?.success === true ? recovery.filename : undefined;
    if (typeof recoveryPoint !== 'string') {
      return refuse('recovery-archive-failed', `Could not save a recovery archive of the current data (${recovery?.error ?? 'no archive was created'}). No files were changed; restart with \`npm start\`.`);
    }
    logger.info(`ℹ️ 💾 Recovery archive saved: ${recoveryPoint}`);

    handedOff = true;
    const applied = applyStaged(handle);
    if (!applied.success) {
      if (applied.rolledBack === false) {
        // Keep the reservation: nothing may start on a mixed generation.
        const id = release.id;
        release = null;
        return refuse(applied.code ?? 'restore-incomplete-recovery', `${applied.error} The data directory stays reserved. ${RECOVER_HINT(id)}`, { reservation: id });
      }
      return refuse(applied.code ?? 'restore-failed', `${applied.error} The current data is unchanged; restart with \`npm start\`.`);
    }

    release();
    release = null;
    const funds = handle.live.restoredFunds.map(({ exchange, pair }) => `${exchange}/${pair}`);
    if (wasRunning) await startStack();
    return {
      ok: true,
      filesRestored: applied.filesRestored,
      recoveryPoint,
      restoredFunds: funds,
      message: [
        `Restored ${applied.filesRestored} ${applied.filesRestored === 1 ? 'file' : 'files'} from ${filename}.`,
        `The data it replaced is saved as ${recoveryPoint}.`,
        funds.length ? `Restored funds stay stopped until you start them from the dashboard: ${funds.join(', ')}.` : null,
        wasRunning ? 'The stack was restarted.' : 'Start the stack with `npm start`.',
      ].filter(Boolean).join(' '),
    };
  } finally {
    if (!handedOff) handle.discard();
    if (release) release();
  }
};

/**
 * Settle a restore whose process died while it held the reservation. The id
 * must name that reservation; the journal is rolled back (or its committed
 * cleanup finished) before any writer may start again.
 * @param {Object} params
 * @param {string} params.dataDir
 * @param {string} params.reservationId
 * @param {Stack} params.stack
 * @param {(params: {dataDir: string, logger: Object}) => {blocked: boolean, pending: boolean, error?: string}} params.recoverIncompleteRestore
 * @param {{info: Function, warn: Function, error: Function}} params.logger
 * @returns {Outcome}
 */
const recoverOfflineRestore = ({ dataDir, reservationId, stack, recoverIncompleteRestore, logger }) => {
  const reserved = readOfflineReservation(dataDir);
  if (!reserved) return refuse('no-reservation', 'The data directory is not reserved; there is nothing to recover.');
  if (!reservationId || reserved.id !== reservationId) {
    return refuse('reservation-mismatch', `The data directory is reserved by ${reserved.id ?? 'an unreadable owner'}, not ${reservationId || '(none given)'}. Nothing was changed.`);
  }
  const running = failure(() => stack.assertStopped(stack.names));
  if (running) return refuse('stop-unconfirmed', `${running.message} Stop the stack with \`npm run pm2:stop\` first.`);
  const writers = listWriterRegistrations(dataDir);
  if (writers.length) return refuse('writers-registered', `Data writer registrations remain: ${writers.join(', ')}. ${STALE_HINT}`, { writers });

  const result = recoverIncompleteRestore({ dataDir, logger });
  if (result.blocked) {
    return refuse('restore-recovery-blocked', `The interrupted restore could not be settled: ${result.error}. The data directory stays reserved.`);
  }
  releaseAbandonedReservation(dataDir, reservationId);
  return { ok: true, message: `${result.pending ? 'The interrupted restore was settled from its journal. ' : ''}The reservation was released. Start the stack with \`npm start\`.` };
};

/**
 * Remove registrations left by processes that died without exiting cleanly.
 * Only PM2's confirmation that the stack is stopped and this explicit command
 * authorize it; a PID or a marker's age never does.
 * @param {{dataDir: string, stack: Stack}} params
 * @returns {Outcome}
 */
const clearStaleWriters = ({ dataDir, stack }) => {
  const running = failure(() => stack.assertStopped(stack.names));
  if (running) return refuse('stop-unconfirmed', `${running.message} Stop the stack with \`npm run pm2:stop\` first.`);
  const writers = listWriterRegistrations(dataDir);
  clearStaleWriterRegistrations(dataDir, writers);
  return { ok: true, cleared: writers, message: writers.length ? `Cleared ${writers.length} stale registration(s): ${writers.join(', ')}.` : 'No writer registrations were present.' };
};

module.exports = { runOfflineRestore, recoverOfflineRestore, clearStaleWriters };
