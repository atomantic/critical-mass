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
 * Switches that used to default on (one message per order) and now default off
 * for new configurations only.
 */
const FORMERLY_ON_EVENTS = ['entry_placed', 'ladder_placed'];

/**
 * Create the settings service using the facade-owned config operations.
 *
 * A saved notifications section without one of FORMERLY_ON_EVENTS predates the
 * change, so it reads as on. The first save of a new configuration stores them
 * explicitly, which keeps it off.
 * @param {Parameters<typeof createSection>[1]} deps
 */
const createNotificationSettings = (deps) => {
  const section = createSection({ key: 'notifications', ...notifications }, deps);
  const savedSection = () => deps.loadConfig().global?.notifications;

  const getNotificationConfig = () => {
    const config = section.get();
    const saved = savedSection();
    if (saved) {
      for (const key of FORMERLY_ON_EVENTS) {
        if (saved.events?.[key] === undefined) config.events[key] = true;
      }
    }
    return config;
  };

  /** @param {Record<string, any>} updates */
  const updateNotificationConfigAsync = (updates) => {
    if (savedSection()) return section.updateAsync(updates);
    const events = Object.fromEntries(FORMERLY_ON_EVENTS.map((key) => [key, NOTIFICATION_DEFAULTS.events[key]]));
    return section.updateAsync({ ...updates, events: { ...events, ...updates.events } });
  };

  return { getNotificationConfig, updateNotificationConfigAsync };
};

module.exports = { createNotificationSettings, NOTIFICATION_DEFAULTS, NOTIFICATION_CONFIG_SCHEMA };
