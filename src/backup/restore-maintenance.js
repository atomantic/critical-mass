// @ts-check
/**
 * Restore Maintenance Lock
 *
 * A backup restore overwrites the same files that the gateway's own writers
 * (UpDown, sentinel) and the operator API mutate. While a
 * restore is in flight the gateway must behave as a single writer: no other
 * mutation may land between "writers confirmed stopped" and "restored files
 * applied", or the restored snapshot is silently partially overwritten.
 *
 * The lock is process-local (the gateway is a single process) and deliberately
 * dumb: acquire, release, ask. Engine processes are quiesced separately over
 * IPC — see `src/backup/restore-coordinator.js`.
 */

/** @type {{reason: string, startedAt: number, guardWrites: boolean} | null} */
let activeLock = null;

/**
 * Paths (relative to the `/api` mount) that are allowed through the guard
 * because their POST handlers acquire the lock. Those handlers report a
 * structured 409 when another maintenance operation is already in progress.
 * Matched case-insensitively with an optional trailing slash, as Express does.
 * Keep in step with the drain-tracking exemption in `gateway-app.js`.
 */
const LOCK_OWNER_POST_PATHS = [
  /^\/backups\/?$/i,
  /^\/backups\/fund-state\/?$/i,
  /^\/backups\/[^/]+\/restore\/?$/i,
  /^\/backups\/fund-state\/[^/]+\/[^/]+\/[^/]+\/restore\/?$/i,
];

const BACKUP_DELETE_PATH = /^\/backups\/[^/]+\/?$/i;

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Acquire the exclusive maintenance lock.
 * @param {string} reason - Short description of the operation holding the lock
 * @returns {{acquired: boolean, heldBy?: string, sinceMs?: number}} Acquisition result
 */
const beginMaintenance = (reason) => {
  if (activeLock) {
    return { acquired: false, heldBy: activeLock.reason, sinceMs: Date.now() - activeLock.startedAt };
  }
  activeLock = { reason, startedAt: Date.now(), guardWrites: true };
  return { acquired: true };
};

/**
 * Release the HTTP write fence while keeping the exclusive maintenance lock
 * held. Used once a backup finishes snapshotting live files and resumes
 * engines/writers, so operator actions (e.g. emergency stop or cancel-ladder)
 * are not blocked during archive validation and retention pruning while
 * concurrent backups, restores, and backup deletions stay serialized.
 * @returns {void}
 */
const releaseWriteFence = () => {
  if (activeLock) activeLock.guardWrites = false;
};

/**
 * Release the exclusive maintenance lock. Safe to call when not held.
 * @returns {void}
 */
const endMaintenance = () => {
  activeLock = null;
};

/**
 * @returns {boolean} True while a maintenance operation holds the lock
 */
const isMaintenanceActive = () => activeLock !== null;

/**
 * Express middleware (mount on `/api`) that rejects mutating requests while a
 * maintenance operation holds the lock. Reads stay available so the dashboard
 * can still render. Lock-owning POST requests reach their handlers to report
 * contention with a structured 409.
 *
 * @param {Pick<import('express').Request, 'method'|'path'>} req
 * @param {{status: (code: number) => {json: (body: unknown) => unknown}}} res
 * @param {() => void} next
 * @returns {void}
 */
const maintenanceGuard = (req, res, next) => {
  if (!activeLock) return next();
  if (!MUTATING_METHODS.has(req.method)) return next();
  if (req.method === 'POST' && LOCK_OWNER_POST_PATHS.some((pattern) => pattern.test(req.path || ''))) return next();
  if (!activeLock.guardWrites && !(req.method === 'DELETE' && BACKUP_DELETE_PATH.test(req.path || ''))) return next();
  res.status(503).json({
    success: false,
    code: 'maintenance-in-progress',
    error: `Gateway is in maintenance (${activeLock.reason}); mutating requests are blocked until it completes`,
    heldBy: activeLock.reason,
    sinceMs: Date.now() - activeLock.startedAt,
  });
};

module.exports = {
  beginMaintenance,
  releaseWriteFence,
  endMaintenance,
  isMaintenanceActive,
  maintenanceGuard,
};
