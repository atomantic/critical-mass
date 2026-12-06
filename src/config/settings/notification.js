// @ts-check
/**
 * Notification settings (`config.global.notifications`), declared once in
 * shared/settings-sections.mjs. Persistence stays in config-utils; injected
 * readers/writers avoid a runtime back-edge and keep every settings update on
 * the shared config write lock.
 */

const { notifications } = require('../../../shared/settings-sections.mjs');
const { createSection } = require('./section');

/** Default notification configuration; the event switches come from the shared event catalog. */
const NOTIFICATION_DEFAULTS = notifications.defaults;
const NOTIFICATION_CONFIG_SCHEMA = notifications.schema;

/**
 * Create the settings service using the facade-owned config operations.
 * @param {Parameters<typeof createSection>[1]} deps
 */
const createNotificationSettings = (deps) => {
  const { get, update, updateAsync } = createSection({ key: 'notifications', ...notifications }, deps);
  return { getNotificationConfig: get, updateNotificationConfig: update, updateNotificationConfigAsync: updateAsync };
};

module.exports = { createNotificationSettings, NOTIFICATION_DEFAULTS, NOTIFICATION_CONFIG_SCHEMA };
