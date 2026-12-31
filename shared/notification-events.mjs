// @ts-check
/**
 * Single catalog of every notification event type the app can emit.
 *
 * Pure ESM so the backend (src/gateway/notifier.js, src/config/settings/notification.js)
 * loads it with `require` and the admin UI (NotificationsConfig.jsx) imports it.
 * The emoji, the critical (quiet-hours bypass) set, the settings defaults and
 * schema keys, the alias map, the opt-in rule and the UI groups and labels are
 * all derived from this list, so adding an event type is one entry here plus
 * an `emitTradeEvent('<type>', ...)` call that
 * tests/notification-events-catalog.test.js checks against it.
 *
 * Entry fields:
 * - key: emitted `event.type`; for a switch, also the `config.events` key.
 * - label / group: how the admin renders the switch.
 * - emoji: the Telegram message prefix.
 * - critical: bypasses quiet hours.
 * - defaultEnabled: the switch's value when a saved config has no entry.
 * - requiresOptIn: delivered only when its switch is explicitly `true`.
 * - aliasOf: has no switch of its own; governed by another event's switch.
 * - legacy: key still accepted in saved configs but never rendered, and stripped on save.
 */

/**
 * @typedef {Object} NotificationEvent
 * @property {string} key
 * @property {string} [label]
 * @property {string} [group]
 * @property {string} [emoji]
 * @property {boolean} [critical]
 * @property {boolean} [defaultEnabled]
 * @property {boolean} [requiresOptIn]
 * @property {string} [aliasOf]
 * @property {boolean} [legacy]
 */

/** UI group headings, in display order. */
export const NOTIFICATION_EVENT_GROUPS = Object.freeze([
  'Critical',
  'Trading',
  'Informational',
  'Arbitrage monitor',
  'News Sentinel',
])

/** @type {readonly NotificationEvent[]} */
export const NOTIFICATION_EVENTS = Object.freeze([
  // Critical
  { key: 'safe_mode', label: 'SAFE Mode Activated', group: 'Critical', emoji: '🛑', critical: true, defaultEnabled: true },
  { key: 'error', label: 'Errors', group: 'Critical', emoji: '❌', critical: true, defaultEnabled: true },
  { key: 'flash_move', label: 'Flash Moves', group: 'Critical', emoji: '⚡', critical: true, defaultEnabled: true },
  { key: 'cap_reached', label: 'Cap Reached', group: 'Critical', emoji: '🚫', critical: true, defaultEnabled: true },
  { key: 'fatal_error', label: 'Fatal Errors', group: 'Critical', emoji: '💥', critical: true, defaultEnabled: true },
  { key: 'api_key_denied', label: 'API Key Denied', group: 'Critical', emoji: '🔑', critical: true, defaultEnabled: true },
  { key: 'ledger_drift', label: 'Ledger Drift', group: 'Critical', emoji: '🩸', critical: true, defaultEnabled: true },
  { key: 'drawdown_pause', label: 'Drawdown Pause', group: 'Critical', emoji: '📉', critical: true, defaultEnabled: true },

  // Trading
  { key: 'buy_filled', label: 'Buy Filled', group: 'Trading', emoji: '🛒', defaultEnabled: true },
  { key: 'tp_filled', label: 'TP Filled', group: 'Trading', emoji: '💰', defaultEnabled: true },
  { key: 'tp_placed', label: 'TP Placed', group: 'Trading', emoji: '📤', defaultEnabled: false },
  { key: 'cycle_reset', label: 'Cycle Reset', group: 'Trading', emoji: '♻️', defaultEnabled: true },
  // One message per order: off for new configurations (src/config/settings/notification.js).
  { key: 'entry_placed', label: 'Entry Placed', group: 'Trading', emoji: '📥', defaultEnabled: false },
  { key: 'ladder_placed', label: 'Ladder Placed', group: 'Trading', emoji: '🪜', defaultEnabled: false },
  { key: 'body_rollup', label: 'Body Roll-up', group: 'Trading', emoji: '🧩', defaultEnabled: true },
  { key: 'body_split', label: 'Body Split', group: 'Trading', emoji: '✂️', defaultEnabled: true },
  { key: 'body_recovery_target', label: 'Recovery Target', group: 'Trading', emoji: '🧭', defaultEnabled: false },
  { key: 'body_auto_collapse', label: 'Auto-collapse', group: 'Trading', emoji: '🧲', defaultEnabled: true },
  { key: 'manual_recovery_filled', label: 'Recovery Buy Filled', group: 'Trading', emoji: '🔁', defaultEnabled: true },
  { key: 'manual_recovery_cancelled', label: 'Recovery Buy Cancelled', group: 'Trading', emoji: '↩️', defaultEnabled: true },

  // Informational
  { key: 'regime_change', label: 'Regime Change', group: 'Informational', emoji: '🔄', defaultEnabled: true },
  { key: 'active_mode', label: 'Active Mode Restored', group: 'Informational', emoji: '✅', defaultEnabled: true },
  { key: 'drawdown_resumed', label: 'Drawdown Pause Ended', group: 'Informational', emoji: '▶️', defaultEnabled: true },
  { key: 'spread_pause', label: 'Spread Pause', group: 'Informational', emoji: '⏸️', defaultEnabled: false },
  { key: 'regime_hourly', label: 'Hourly Summary', group: 'Informational', emoji: '📊', defaultEnabled: false },
  { key: 'aggressiveness_changed', label: 'Aggressiveness Changed Automatically', group: 'Informational', emoji: '🎚️', defaultEnabled: true },
  {
    key: 'aggressiveness_suggestion', label: 'Aggressiveness Suggestions (advisory)', group: 'Informational',
    emoji: '💡', defaultEnabled: false, requiresOptIn: true,
  },
  { key: 'tp_adjusted', label: 'TP Range Adjusted', group: 'Informational', emoji: '🎯', defaultEnabled: true },
  { key: 'size_adjusted', label: 'Size Adjusted', group: 'Informational', emoji: '📏', defaultEnabled: true },
  { key: 'fund_draining', label: 'Fund Draining', group: 'Informational', emoji: '🚦', defaultEnabled: true },
  { key: 'fund_reactivated', label: 'Fund Reactivated', group: 'Informational', emoji: '🔓', defaultEnabled: true },
  { key: 'fund_closed', label: 'Fund Closed', group: 'Informational', emoji: '🔒', defaultEnabled: true },

  // Arbitrage monitor
  { key: 'arbitrage_opportunity', label: 'Executable Opportunity Opened', group: 'Arbitrage monitor', emoji: '💱', defaultEnabled: true },
  { key: 'arbitrage_dislocation', label: 'Non-executable Price Dislocation', group: 'Arbitrage monitor', emoji: '📉', defaultEnabled: true },
  { key: 'arbitrage_closed', label: 'Opportunity Closed', group: 'Arbitrage monitor', emoji: '✅', defaultEnabled: false },

  // News Sentinel
  { key: 'sentinel_critical', label: 'Critical News Alerts', group: 'News Sentinel', emoji: '🚨', critical: true, defaultEnabled: true },
  { key: 'sentinel_warning', label: 'News Warnings', group: 'News Sentinel', emoji: '⚠️', defaultEnabled: true },

  // Celestial-body TP events notify under the core TP switches.
  { key: 'body_tp_filled', aliasOf: 'tp_filled' },
  { key: 'body_tp_placed', aliasOf: 'tp_placed' },

  // Keys older saved configs may still hold: accepted, never rendered, stripped on save.
  { key: 'entry_filled', label: 'Entry Filled', legacy: true, defaultEnabled: true },
  { key: 'depth_pause', label: 'Depth Pause', legacy: true, defaultEnabled: false },
  // The removed Simple DCA engine's switches.
  { key: 'sell_placed', label: 'Sell Placed', legacy: true, defaultEnabled: false },
  { key: 'orders_consolidated', label: 'Orders Consolidated', legacy: true, defaultEnabled: false },
])

/** Emoji for an event type nobody catalogued. */
export const DEFAULT_NOTIFICATION_EMOJI = 'ℹ️'

/** @type {ReadonlyMap<string, NotificationEvent>} */
const BY_KEY = new Map(NOTIFICATION_EVENTS.map((event) => [event.key, event]))

/**
 * Entries with a `config.events` switch (aliases have none; legacy keys are
 * accepted but never rendered).
 */
export const NOTIFICATION_SWITCHES = Object.freeze(
  NOTIFICATION_EVENTS.filter((event) => !event.aliasOf),
)

/** Legacy keys: accepted on load, never rendered, stripped on save. */
export const LEGACY_NOTIFICATION_EVENT_KEYS = Object.freeze(
  NOTIFICATION_EVENTS.filter((event) => event.legacy).map((event) => event.key),
)

/** Event types that bypass quiet hours. */
export const CRITICAL_NOTIFICATION_EVENTS = Object.freeze(
  new Set(NOTIFICATION_EVENTS.filter((event) => event.critical).map((event) => event.key)),
)

/**
 * The `config.events` key that governs an emitted event type. Unknown types
 * resolve to themselves.
 * @param {string} eventType
 * @returns {string}
 */
export const resolveNotificationEventKey = (eventType) => BY_KEY.get(eventType)?.aliasOf ?? eventType

/**
 * Default `config.events`: one boolean per switch, legacy keys included so
 * they keep their historic defaults.
 * @returns {Record<string, boolean>}
 */
export const notificationEventDefaults = () => Object.fromEntries(
  NOTIFICATION_SWITCHES.map((event) => [event.key, event.defaultEnabled === true]),
)

/**
 * Switches the admin renders, grouped under their headings in display order.
 * @returns {Array<{ group: string, events: Array<{ key: string, label: string }> }>}
 */
export const notificationEventGroups = () => NOTIFICATION_EVENT_GROUPS.map((group) => ({
  group,
  events: NOTIFICATION_SWITCHES
    .filter((event) => event.group === group && !event.legacy)
    .map(({ key, label }) => ({ key, label: label ?? key })),
}))

/**
 * Whether an event type is delivered only when its switch is explicitly on.
 * @param {string} eventType
 * @returns {boolean}
 */
export const requiresNotificationOptIn = (eventType) => {
  const event = BY_KEY.get(resolveNotificationEventKey(eventType))
  return event?.requiresOptIn === true
}

/**
 * Telegram emoji for an emitted event type (an alias uses its target's).
 * @param {string} eventType
 * @returns {string}
 */
export const notificationEmoji = (eventType) =>
  BY_KEY.get(resolveNotificationEventKey(eventType))?.emoji ?? DEFAULT_NOTIFICATION_EMOJI
