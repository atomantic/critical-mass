// @ts-check
/**
 * Backup settings (`config.global.backup`), declared once in
 * shared/settings-sections.mjs. Persistence stays in config-utils; injected
 * readers/writers avoid a runtime back-edge and keep every settings update on
 * the shared config write lock.
 */

const { backup, BACKUP_INTERVAL_BOUNDS } = require('../../../shared/settings-sections.mjs');
const { createSection } = require('./section');

const BACKUP_DEFAULTS = backup.defaults;
const BACKUP_CONFIG_SCHEMA = backup.schema;

/**
 * Create the settings service using the facade-owned config operations.
 * @param {Parameters<typeof createSection>[1]} deps
 */
const createBackupSettings = (deps) => {
  const { get, update, updateAsync } = createSection({ key: 'backup', ...backup }, deps);
  return { getBackupConfig: get, updateBackupConfig: update, updateBackupConfigAsync: updateAsync };
};

module.exports = { createBackupSettings, BACKUP_DEFAULTS, BACKUP_INTERVAL_BOUNDS, BACKUP_CONFIG_SCHEMA };
