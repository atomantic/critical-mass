// @ts-check
/**
 * Backup settings.
 * Persistence stays in config-utils; injected readers/writers avoid a runtime
 * back-edge and keep every settings update on the shared config write lock.
 */

// Node clamps delays above its signed 32-bit limit to 1 ms.
const BACKUP_INTERVAL_BOUNDS = { min: 300000, max: 2147483647 };

const BACKUP_DEFAULTS = {
  enabled: true,
  intervalMs: 24 * 60 * 60 * 1000, // 24 hours
  maxBackups: 7,
  fundStateIntervalMs: 60 * 60 * 1000, // 1 hour; small state snapshots close the recovery gap
  fundStateMaxBackups: 24, // retain one day of hourly fund-state recovery points
  includePriceCache: false, // price caches are ~45MB per exchange, can be regenerated
};
const BACKUP_CONFIG_SCHEMA = {
  enabled: { type: 'boolean' },
  intervalMs: { type: 'number', ...BACKUP_INTERVAL_BOUNDS },
  // A zero/negative retention count could prune every archive.
  maxBackups: { type: 'number', min: 1, max: 100, integer: true },
  fundStateIntervalMs: { type: 'number', ...BACKUP_INTERVAL_BOUNDS },
  fundStateMaxBackups: { type: 'number', min: 1, max: 168, integer: true },
  includePriceCache: { type: 'boolean' },
};

/** Create the settings service using the facade-owned config operations. */
const createBackupSettings = ({ loadConfig, mutateConfig }) => {
  /**
   * Get backup configuration with defaults
   * @returns {Object} Backup config
   */
  const getBackupConfig = () => {
    const config = loadConfig();
    const backup = config.global?.backup || {};
    const result = {
      ...BACKUP_DEFAULTS,
      ...backup,
    };
    // Files edited by hand bypass the API schema. Never hand an unsafe delay
    // to either backup timer, which could churn through the retained history.
    for (const key of ['intervalMs', 'fundStateIntervalMs']) {
      const value = result[key];
      if (!Number.isFinite(value) || value < BACKUP_INTERVAL_BOUNDS.min || value > BACKUP_INTERVAL_BOUNDS.max) {
        result[key] = BACKUP_DEFAULTS[key];
      }
    }
    return result;
  };

  /**
   * Update backup configuration
   * @param {Object} updates - Backup config updates
   * @returns {Object} Updated full configuration
   */
  const updateBackupConfig = (updates) => mutateConfig((config) => {
    const current = config.global?.backup || {};

    config.global = config.global || {};
    config.global.backup = {
      ...BACKUP_DEFAULTS,
      ...current,
      ...updates,
    };
  });

  return { getBackupConfig, updateBackupConfig };
};

module.exports = { createBackupSettings, BACKUP_DEFAULTS, BACKUP_INTERVAL_BOUNDS, BACKUP_CONFIG_SCHEMA };
