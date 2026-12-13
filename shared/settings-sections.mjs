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
    dailySummaryEnabled: true,
    dailySummaryHour: 20,
    quietHours: { enabled: false, start: 23, end: 7 },
  }
  const schema = {
    enabled: { type: 'boolean' },
    dailySummaryEnabled: { type: 'boolean' },
    dailySummaryHour: hour,
    // Telegram allows about one message a second per chat; the ceiling is the timer limit.
    rateLimitMs: { type: 'number', min: 1000, max: 2147483647, integer: true },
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
    maxBackups: { type: 'number', min: 1, integer: true },
    fundStateIntervalMs: { type: 'number', ...BACKUP_INTERVAL_BOUNDS },
    // Same floor as maxBackups.
    fundStateMaxBackups: { type: 'number', min: 1, integer: true },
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

// Same "~1ms setInterval" clamp risk as BACKUP_INTERVAL_BOUNDS (#547): a
// 60s floor keeps a bad pollIntervalMs from hammering every configured RSS
// feed back-to-back, a 24h ceiling keeps it from effectively never running.
export const SENTINEL_POLL_INTERVAL_BOUNDS = { min: 60000, max: 86400000 }
// alerts.slice(-maxAlerts) (sentinel-service.js) needs a positive
// integer: 0/negative/non-finite would keep the wrong tail (or none).
export const SENTINEL_MAX_ALERTS_BOUNDS = { min: 1 }

/** Sentinel RSS alert settings (`config.global.sentinel`). */
export const sentinel = (() => {
  const defaults = {
    enabled: false,
    pollIntervalMs: 300000,
    maxAlerts: 200,
    aiClassification: { enabled: true, maxPerHour: 10 },
    feeds: [
      { name: 'Federal Reserve', url: 'https://www.federalreserve.gov/feeds/press_all.xml', enabled: true },
      { name: 'CNBC Economy', url: 'https://www.cnbc.com/id/20910258/device/rss/rss.html', enabled: true },
    ],
    keywords: {
      critical: ['FOMC statement', 'emergency', 'FOMC decision', 'quantitative easing', 'quantitative tightening', 'war declared', 'nuclear'],
      warning: ['rate cut', 'rate hike', 'FOMC', 'inflation', 'CPI', 'unemployment', 'tariff', 'sanctions', 'Iran', 'geopolitical', 'fed funds'],
      info: ['fed speech', 'treasury', 'GDP', 'economic data'],
    },
  }
  const schema = {
    enabled: { type: 'boolean' },
    pollIntervalMs: { type: 'number', ...SENTINEL_POLL_INTERVAL_BOUNDS, integer: true },
    maxAlerts: { type: 'number', ...SENTINEL_MAX_ALERTS_BOUNDS, integer: true },
    aiClassification: {
      type: 'object',
      fields: {
        enabled: { type: 'boolean' },
        maxPerHour: { type: 'number', min: 0, max: 1000, integer: true },
      },
    },
    feeds: {
      type: 'array',
      of: {
        type: 'object',
        fields: {
          name: { type: 'string', required: true },
          url: { type: 'string', required: true },
          // Legacy opt-in from when private feed addresses were blocked; ignored, kept so older saved feeds still validate.
          allowPrivate: { type: 'boolean' },
          enabled: { type: 'boolean' },
        },
      },
    },
    keywords: {
      type: 'object',
      fields: Object.fromEntries(Object.keys(defaults.keywords).map((key) => [
        key, { type: 'array', of: { type: 'string' } },
      ])),
    },
  }
  return { defaults, schema }
})()

export const ARBITRAGE_VENUE_IDS = ['coinbase', 'gemini', 'cryptocom', 'kraken']
export const ARBITRAGE_POLL_INTERVAL_BOUNDS = { min: 15_000, max: 3_600_000 }
const ARBITRAGE_MAX_ALERTS_BOUNDS = { min: 1, max: 5000 }
const currencyCode = /^[A-Z]{2,6}$/

/**
 * Cross-pair arbitrage monitor settings (`config.global.arbitrage`). The
 * monitor only reads public order books and raises alerts; it never places
 * orders. `homeCurrency` has a default but no schema rule: it is hand-edit
 * only, so the PUT rejects it and the reader validates it itself.
 *
 * Default taker fees are conservative entry-tier estimates per leg; operators
 * should set their own tier so "net" edges match what they would actually pay.
 */
export const arbitrage = (() => {
  const venueRule = {
    type: 'object',
    fields: {
      enabled: { type: 'boolean' },
      takerFeeBps: { type: 'number', min: 0, max: 1000 },
    },
  }
  const defaults = {
    enabled: false,
    pollIntervalMs: 60_000,
    maxAlerts: 500,
    homeCurrency: 'USD',
    quoteCurrencies: ['USD', 'USDC', 'USDT', 'GUSD', 'PYUSD', 'RLUSD', 'USDG', 'DAI', 'EUR', 'EURC', 'GBP', 'CAD', 'AUD', 'SGD', 'JPY', 'CHF'],
    // Size every route is quoted at, in home currency.
    notionalUsd: 1000,
    // An executable opportunity: net edge (after taker fees on every leg) at
    // least this many bps, at a size of at least minAlertNotionalUsd.
    alertMinNetBps: 50,
    minAlertNotionalUsd: 500,
    // An indicative dislocation: a pair's implied price this far from the venue
    // median, whether or not the loop is executable (e.g. no on-venue FX leg).
    dislocationAlertBps: 300,
    // ...and only when that pair's own book is at most this wide. A 27% spread
    // (Gemini BTC/EUR) says the book is empty, not that BTC is mispriced.
    dislocationMaxSpreadBps: 200,
    // Polls in a row a condition must hold before an alert opens / fails before it closes.
    confirmPolls: 2,
    closeAfterPolls: 3,
    bookDepth: 50,
    referenceFx: { enabled: true, refreshMs: 3_600_000 },
    venues: {
      coinbase: { enabled: true, takerFeeBps: 60 },
      gemini: { enabled: true, takerFeeBps: 40 },
      cryptocom: { enabled: true, takerFeeBps: 50 },
      kraken: { enabled: true, takerFeeBps: 40 },
    },
  }
  const schema = {
    enabled: { type: 'boolean' },
    pollIntervalMs: { type: 'number', ...ARBITRAGE_POLL_INTERVAL_BOUNDS, integer: true },
    maxAlerts: { type: 'number', ...ARBITRAGE_MAX_ALERTS_BOUNDS, integer: true },
    notionalUsd: { type: 'number', min: 10, max: 10_000_000 },
    alertMinNetBps: { type: 'number', min: 0, max: 10_000 },
    minAlertNotionalUsd: { type: 'number', min: 0, max: 10_000_000 },
    dislocationAlertBps: { type: 'number', min: 10, max: 10_000 },
    dislocationMaxSpreadBps: { type: 'number', min: 0, max: 10_000 },
    confirmPolls: { type: 'number', min: 1, max: 20, integer: true },
    closeAfterPolls: { type: 'number', min: 1, max: 100, integer: true },
    bookDepth: { type: 'number', min: 5, max: 200, integer: true },
    quoteCurrencies: {
      type: 'array', minLength: 1, maxLength: 40,
      of: { type: 'string', pattern: currencyCode },
    },
    referenceFx: {
      type: 'object',
      fields: {
        enabled: { type: 'boolean' },
        refreshMs: { type: 'number', min: 60_000, max: 86_400_000, integer: true },
      },
    },
    venues: {
      type: 'object',
      fields: Object.fromEntries(ARBITRAGE_VENUE_IDS.map((id) => [id, venueRule])),
    },
  }
  return { defaults, schema }
})()

/** Whether a stored `homeCurrency` is a usable currency code. */
export const isCurrencyCode = (value) => typeof value === 'string' && currencyCode.test(value)
