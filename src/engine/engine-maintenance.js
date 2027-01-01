// @ts-check
/**
 * Engine-side Maintenance Window
 *
 * The gateway's maintenance lock only guards the gateway's own `/api` boundary.
 * An engine process is a separate writer with its own IPC surface, so during a
 * backup restore it can still be told to start a fund, rebuild a ladder or
 * import a trade — each of which writes the very files being replaced.
 *
 * The gateway opens a window here (over the built-in `engine:maintenance` IPC
 * channel) once it has taken the maintenance lock, and closes it when the
 * restore finishes. Backup and restore windows also block reads while writers
 * are paused. A request without a backup kind opens a restore window, the
 * strictest one.
 *
 * The window ALWAYS expires on its own. A gateway that crashes mid-restore must
 * not leave an engine permanently unable to trade, and an in-memory flag cannot
 * be cleaned up by anyone else. The durable restore journal independently
 * blocks mutations until recovery, even after this window expires.
 */

const { DATA_DIR } = require('../config/paths');
const { IPC_CHANNELS } = require('../ipc/ipc-protocol');
const { hasRestoreForExchange } = require('../backup/restore-apply');

const DEFAULT_MAINTENANCE_TTL_MS = 15 * 60_000;
const MAX_MAINTENANCE_TTL_MS = 60 * 60_000;

/**
 * Read-only and shutdown channels that stay reachable while a restore journal
 * waits for recovery, plus the window control channels. The open maintenance
 * windows gate channels on their own allowlists in `refuseDuringMaintenance`.
 *
 * This is an allowlist on purpose. A denylist silently admits every channel
 * added later, and the failure mode of getting it wrong here is a lost recovery
 * rather than a temporarily unavailable dashboard panel.
 * @type {Set<string>}
 */
const MAINTENANCE_SAFE_CHANNELS = new Set([
  IPC_CHANNELS.ENGINE_MAINTENANCE,
  IPC_CHANNELS.ENGINE_BACKUP_PAUSE,
  IPC_CHANNELS.ENGINE_BACKUP_RESUME,
  IPC_CHANNELS.REGIME_STOP,
  IPC_CHANNELS.REGIME_STOP_ALL,
  IPC_CHANNELS.REGIME_HEALTH,
  IPC_CHANNELS.REGIME_STATUS,
  IPC_CHANNELS.REGIME_START_STATUS,
  IPC_CHANNELS.REGIME_BODY_BUYS,
  IPC_CHANNELS.REGIME_CHART_DATA,
  IPC_CHANNELS.REGIME_FILLS,
  IPC_CHANNELS.REGIME_FILLS_CYCLES,
  IPC_CHANNELS.REGIME_UNACCOUNTED_FILLS,
  IPC_CHANNELS.REGIME_UNACCOUNTED_FILLS_STATUS,
  IPC_CHANNELS.REGIME_MANUAL_TRADES,
  IPC_CHANNELS.REGIME_PREVIEW_LADDER,
  IPC_CHANNELS.REGIME_SPLIT_BODY_PREVIEW,
]);

/** @typedef {'backup' | 'restore'} MaintenanceKind */

/** @typedef {{kind: MaintenanceKind, reason: string, startedAt: number, expiresAt: number}} MaintenanceWindow */

/** @type {MaintenanceWindow | null} */
let window_ = null;
// Monotonic fence even when two windows open in the same millisecond.
let generation = 0;
// A confirmed backup pause survives the IPC window TTL: stopped producers
// cannot safely accept new mutations until resume finishes or the process restarts.
let backupPaused = false;
// Unlike the gateway window, an accepted stop-all cannot be reopened by a
// timed-out gateway until its own drain finishes.
let restoreQuiescing = false;

/**
 * @returns {MaintenanceWindow | null} The active window, or null
 */
const getEngineMaintenance = () => {
  if (window_ && Date.now() >= window_.expiresAt) window_ = null;
  return window_ ? { ...window_ } : null;
};

/**
 * Open or close the maintenance window.
 *
 * @param {{active?: boolean, kind?: string, reason?: string, ttlMs?: number}} [payload] - Control payload from the gateway
 * @returns {{success: true, maintenance: MaintenanceWindow | null}} Acknowledgement
 */
const setEngineMaintenance = (payload = {}) => {
  if (payload?.active !== true) {
    window_ = null;
    return { success: true, maintenance: null };
  }
  generation++;
  const requested = Number(payload.ttlMs);
  const ttlMs = Number.isFinite(requested) && requested > 0
    ? Math.min(requested, MAX_MAINTENANCE_TTL_MS)
    : DEFAULT_MAINTENANCE_TTL_MS;
  const startedAt = Date.now();
  const reason = typeof payload.reason === 'string' && payload.reason ? payload.reason : 'gateway maintenance';
  window_ = {
    // Only an explicit backup window is looser; anything else gets the strict restore window.
    kind: payload.kind === 'backup' ? 'backup' : 'restore',
    reason,
    startedAt,
    expiresAt: startedAt + ttlMs,
  };
  return { success: true, maintenance: { ...window_ } };
};

/**
 * Decide whether a request may run right now.
 *
 * @param {string} channel - IPC request channel
 * @param {string} [requestExchange] - Exchange addressed by this request
 * @returns {{success: false, code: string, statusCode: number, error: string, heldBy: string, expiresAt: number} | null} Refusal, or null to allow
 */
const refuseDuringMaintenance = (channel, requestExchange) => {
  if (restoreQuiescing && !/** @type {string[]} */ ([IPC_CHANNELS.ENGINE_MAINTENANCE, IPC_CHANNELS.REGIME_STOP_ALL]).includes(channel)) {
    return { success: false, code: 'maintenance-in-progress', statusCode: 503, error: 'Engine restore writers are still quiescing', heldBy: 'restore writer drain', expiresAt: 0 };
  }
  if (backupPaused && !/** @type {string[]} */ ([IPC_CHANNELS.ENGINE_MAINTENANCE, IPC_CHANNELS.ENGINE_BACKUP_PAUSE, IPC_CHANNELS.ENGINE_BACKUP_RESUME]).includes(channel)) {
    return { success: false, code: 'maintenance-in-progress', statusCode: 503, error: 'Engine backup writers are paused', heldBy: 'backup writer pause', expiresAt: 0 };
  }
  const backupWindow = getEngineMaintenance();
  if (backupWindow?.kind === 'restore' && !/** @type {string[]} */ ([IPC_CHANNELS.ENGINE_MAINTENANCE, IPC_CHANNELS.REGIME_STOP_ALL]).includes(channel)) {
    return { success: false, code: 'maintenance-in-progress', statusCode: 503, error: `Engine is paused for ${backupWindow.reason}`, heldBy: backupWindow.reason, expiresAt: backupWindow.expiresAt };
  }
  if (backupWindow?.kind === 'backup' && !/** @type {string[]} */ ([IPC_CHANNELS.ENGINE_MAINTENANCE, IPC_CHANNELS.ENGINE_BACKUP_PAUSE, IPC_CHANNELS.ENGINE_BACKUP_RESUME]).includes(channel)) {
    return { success: false, code: 'maintenance-in-progress', statusCode: 503, error: 'Engine is paused for a backup', heldBy: backupWindow.reason, expiresAt: backupWindow.expiresAt };
  }
  if (MAINTENANCE_SAFE_CHANNELS.has(channel)) return null;
  // The in-memory window expires; an unfinished restore must not. Only startup
  // recovery may consume/remove this journal before trading mutations resume.
  const engineExchange = process.env.EXCHANGE_NAME || 'coinbase';
  // A request addressed outside this process cannot use its scope exemption.
  const exchange = requestExchange && requestExchange !== engineExchange ? null : engineExchange;
  if (hasRestoreForExchange(DATA_DIR, exchange)) {
    return {
      success: false,
      code: 'restore-incomplete-recovery',
      statusCode: 503,
      error: 'Restore recovery is pending; restart after resolving the retained restore journal.',
      heldBy: 'restore recovery',
      expiresAt: 0,
    };
  }
  // Every open window is either 'backup' or 'restore', and both refuse every
  // non-listed channel above, so nothing else reaches this point.
  return null;
};

module.exports = {
  setEngineMaintenance,
  setEngineRestoreQuiescing: (active) => { restoreQuiescing = Boolean(active); },
  setEngineBackupPaused: (active) => { backupPaused = Boolean(active); },
  getEngineMaintenance,
  getEngineMaintenanceGeneration: () => generation,
  refuseDuringMaintenance,
  MAINTENANCE_SAFE_CHANNELS,
  DEFAULT_MAINTENANCE_TTL_MS,
  MAX_MAINTENANCE_TTL_MS,
};
