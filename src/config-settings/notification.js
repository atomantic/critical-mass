// @ts-check
/**
 * Notification settings.
 * Persistence stays in config-utils; injected readers/writers avoid a runtime
 * back-edge and keep every settings update on the shared config write lock.
 */

const { notificationEventDefaults } = require('../../shared/notification-events.mjs');

/**
 * Default notification configuration. The event switches (and the schema
 * keys derived from them below) come from the shared event catalog.
 */
const NOTIFICATION_DEFAULTS = {
  enabled: false,
  telegram: { botToken: '', chatId: '' },
  events: notificationEventDefaults(),
  rateLimitMs: 5000,
  dailySummaryHour: 20,
  quietHours: { enabled: false, start: 23, end: 7 },
};

const hour = { type: 'number', min: 0, max: 23, integer: true };
const NOTIFICATION_CONFIG_SCHEMA = {
  enabled: { type: 'boolean' },
  dailySummaryHour: hour,
  rateLimitMs: { type: 'number', min: 1000, max: 300000, integer: true },
  // Recognize read-only GET metadata for clients that round-trip their config.
  timezone: {},
  telegram: {
    type: 'object',
    fields: {
      botToken: { type: 'string', maxLength: 200 },
      chatId: { type: 'string', maxLength: 200 },
    },
  },
  events: {
    type: 'object',
    fields: Object.fromEntries(Object.keys(NOTIFICATION_DEFAULTS.events).map(key => [key, { type: 'boolean' }])),
  },
  quietHours: {
    type: 'object',
    fields: { enabled: { type: 'boolean' }, start: hour, end: hour },
  },
};

/** Create the settings service using the facade-owned config operations. */
const createNotificationSettings = ({ loadConfig, mutateConfig }) => {
  /**
   * Get notification configuration with defaults
   * @returns {Object} Notification config
   */
  const getNotificationConfig = () => {
    const config = loadConfig();
    const notif = config.global?.notifications || {};
    return {
      ...NOTIFICATION_DEFAULTS,
      ...notif,
      telegram: { ...NOTIFICATION_DEFAULTS.telegram, ...notif.telegram },
      events: { ...NOTIFICATION_DEFAULTS.events, ...notif.events },
      quietHours: { ...NOTIFICATION_DEFAULTS.quietHours, ...notif.quietHours },
    };
  };

  /**
   * Update notification configuration
   * @param {Object} updates - Notification config updates
   * @returns {Object} Updated full configuration
   */
  const updateNotificationConfig = (updates) => mutateConfig((config) => {
    const current = config.global?.notifications || {};

    config.global = config.global || {};
    config.global.notifications = {
      ...current,
      ...updates,
      telegram: updates.telegram
        ? { ...current.telegram, ...updates.telegram }
        : current.telegram,
      events: updates.events
        ? { ...current.events, ...updates.events }
        : current.events,
      quietHours: updates.quietHours
        ? { ...current.quietHours, ...updates.quietHours }
        : current.quietHours,
    };
  });

  return { getNotificationConfig, updateNotificationConfig };
};

module.exports = { createNotificationSettings, NOTIFICATION_DEFAULTS, NOTIFICATION_CONFIG_SCHEMA };
