// @ts-check
/**
 * Declarations of the global settings sections: each `{ defaults, schema }`.
 *
 * Pure ESM so the backend loads it with `require` (src/config-settings/*.js
 * hand each declaration to `createSection`, and settings-routes validates
 * every PUT against its schema) and the admin pages read their field bounds
 * from it instead of re-typing them.
 *
 * Schema rules use the `src/schema-validate.js` rule shape: `type`, `min`,
 * `max`, `integer`, `maxLength`, and `fields` for nested objects.
 */

import { notificationEventDefaults } from './notification-events.mjs'

/** Hour of the day on the server clock. */
const hour = { type: 'number', min: 0, max: 23, integer: true }

/** Telegram notification settings (`config.global.notifications`). */
export const notifications = (() => {
  const defaults = {
    enabled: false,
    telegram: { botToken: '', chatId: '' },
    // One boolean per switch in the shared event catalog.
    events: notificationEventDefaults(),
    rateLimitMs: 5000,
    dailySummaryHour: 20,
    quietHours: { enabled: false, start: 23, end: 7 },
  }
  const schema = {
    enabled: { type: 'boolean' },
    dailySummaryHour: hour,
    rateLimitMs: { type: 'number', min: 1000, max: 300000, integer: true },
    // Read-only GET metadata, accepted so clients can round-trip their
    // config; it has no default, so it is never read from storage.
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
      fields: Object.fromEntries(Object.keys(defaults.events).map((key) => [key, { type: 'boolean' }])),
    },
    quietHours: {
      type: 'object',
      fields: { enabled: { type: 'boolean' }, start: hour, end: hour },
    },
  }
  return { defaults, schema }
})()

/** Node clamps timer delays above its signed 32-bit limit to 1 ms. */
export const BACKUP_INTERVAL_BOUNDS = { min: 300000, max: 2147483647 }

/** Scheduled backup settings (`config.global.backup`). */
export const backup = {
  defaults: {
    enabled: true,
    intervalMs: 24 * 60 * 60 * 1000, // 24 hours
    maxBackups: 7,
    fundStateIntervalMs: 60 * 60 * 1000, // 1 hour; small state snapshots close the recovery gap
    fundStateMaxBackups: 24, // retain one day of hourly fund-state recovery points
    includePriceCache: false, // price caches are ~45MB per exchange, can be regenerated
  },
  schema: {
    enabled: { type: 'boolean' },
    intervalMs: { type: 'number', ...BACKUP_INTERVAL_BOUNDS },
    // A zero/negative retention count could prune every archive.
    maxBackups: { type: 'number', min: 1, max: 100, integer: true },
    fundStateIntervalMs: { type: 'number', ...BACKUP_INTERVAL_BOUNDS },
    fundStateMaxBackups: { type: 'number', min: 1, max: 168, integer: true },
    includePriceCache: { type: 'boolean' },
  },
}

/**
 * Bring a typed number inside a numeric rule's bounds (and to an integer when
 * the rule asks for one), for inputs that clamp as the operator types.
 * @param {{ min?: number, max?: number, integer?: boolean }} rule
 * @param {number} value
 * @returns {number}
 */
export const clampToRule = (rule, value) => {
  const whole = rule.integer ? Math.trunc(value) : value
  return Math.min(rule.max ?? Infinity, Math.max(rule.min ?? -Infinity, whole))
}
