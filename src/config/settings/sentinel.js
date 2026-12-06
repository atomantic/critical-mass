// @ts-check
/**
 * Sentinel settings (`config.global.sentinel`), declared once in
 * shared/settings-sections.mjs. Persistence stays in config-utils; injected
 * readers/writers avoid a runtime back-edge and keep every settings update on
 * the shared config write lock.
 */

const {
  sentinel,
  SENTINEL_POLL_INTERVAL_BOUNDS,
  SENTINEL_MAX_ALERTS_BOUNDS,
} = require('../../../shared/settings-sections.mjs');
const { createSection } = require('./section');

const SENTINEL_DEFAULTS = sentinel.defaults;
const SENTINEL_CONFIG_SCHEMA = sentinel.schema;

/**
 * Create the settings service using the facade-owned config operations.
 * @param {Parameters<typeof createSection>[1]} deps
 */
const createSentinelSettings = (deps) => {
  const { get, update, updateAsync } = createSection({ key: 'sentinel', ...sentinel }, deps);
  return { getSentinelConfig: get, updateSentinelConfig: update, updateSentinelConfigAsync: updateAsync };
};

module.exports = { createSentinelSettings, SENTINEL_DEFAULTS, SENTINEL_POLL_INTERVAL_BOUNDS, SENTINEL_MAX_ALERTS_BOUNDS, SENTINEL_CONFIG_SCHEMA };
