// @ts-check
/**
 * Cross-pair arbitrage monitor settings (config.global.arbitrage).
 * Persistence stays in config-utils; injected readers/writers avoid a runtime
 * back-edge and keep every settings update on the shared config write lock.
 *
 * The monitor only reads public order books and raises alerts. It never
 * places orders.
 */

const ARBITRAGE_VENUE_IDS = ['coinbase', 'gemini', 'cryptocom', 'kraken'];

/**
 * Default taker fees are conservative entry-tier estimates per leg; operators
 * should set their own tier so "net" edges match what they would actually pay.
 */
const ARBITRAGE_DEFAULTS = {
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
};

const ARBITRAGE_POLL_INTERVAL_BOUNDS = { min: 15_000, max: 3_600_000 };
const ARBITRAGE_MAX_ALERTS_BOUNDS = { min: 1, max: 5000 };

/**
 * Numeric fields: [min, max, integer]. Shared with the route validator.
 * @type {Record<string, [number, number, boolean]>}
 */
const ARBITRAGE_NUMERIC_BOUNDS = {
  pollIntervalMs: [ARBITRAGE_POLL_INTERVAL_BOUNDS.min, ARBITRAGE_POLL_INTERVAL_BOUNDS.max, true],
  maxAlerts: [ARBITRAGE_MAX_ALERTS_BOUNDS.min, ARBITRAGE_MAX_ALERTS_BOUNDS.max, true],
  notionalUsd: [10, 10_000_000, false],
  alertMinNetBps: [0, 10_000, false],
  minAlertNotionalUsd: [0, 10_000_000, false],
  dislocationAlertBps: [10, 10_000, false],
  dislocationMaxSpreadBps: [0, 10_000, false],
  confirmPolls: [1, 20, true],
  closeAfterPolls: [1, 100, true],
  bookDepth: [5, 200, true],
};

const currencyCode = /^[A-Z]{2,6}$/;
const takerFeeBounds = { min: 0, max: 1000 };
const venueRule = {
  type: 'object',
  fields: {
    enabled: { type: 'boolean' },
    takerFeeBps: { type: 'number', ...takerFeeBounds },
  },
};
const ARBITRAGE_CONFIG_SCHEMA = {
  enabled: { type: 'boolean' },
  ...Object.fromEntries(Object.entries(ARBITRAGE_NUMERIC_BOUNDS).map(([key, [min, max, integer]]) => [
    key, { type: 'number', min, max, integer },
  ])),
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
    fields: Object.fromEntries(ARBITRAGE_VENUE_IDS.map(id => [id, venueRule])),
  },
};

const inBounds = (value, [min, max, integer]) => Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value));

/** Create the settings service using the facade-owned config operations. */
const createArbitrageSettings = ({ loadConfig, mutateConfig }) => {
  /**
   * Arbitrage config merged over defaults, with hand-edited out-of-range
   * values clamped back to the default.
   * @returns {typeof ARBITRAGE_DEFAULTS}
   */
  const getArbitrageConfig = () => {
    const config = loadConfig();
    const saved = config.global?.arbitrage || {};
    const venues = {};
    for (const id of ARBITRAGE_VENUE_IDS) {
      const merged = { ...ARBITRAGE_DEFAULTS.venues[id], ...(saved.venues?.[id] || {}) };
      if (typeof merged.enabled !== 'boolean') merged.enabled = ARBITRAGE_DEFAULTS.venues[id].enabled;
      if (!inBounds(merged.takerFeeBps, [takerFeeBounds.min, takerFeeBounds.max, false])) merged.takerFeeBps = ARBITRAGE_DEFAULTS.venues[id].takerFeeBps;
      venues[id] = merged;
    }
    const result = {
      ...ARBITRAGE_DEFAULTS,
      ...saved,
      referenceFx: { ...ARBITRAGE_DEFAULTS.referenceFx, ...(saved.referenceFx || {}) },
      venues,
    };
    for (const [key, bounds] of Object.entries(ARBITRAGE_NUMERIC_BOUNDS)) {
      if (!inBounds(result[key], bounds)) result[key] = ARBITRAGE_DEFAULTS[key];
    }
    if (typeof result.enabled !== 'boolean') result.enabled = ARBITRAGE_DEFAULTS.enabled;
    if (typeof result.homeCurrency !== 'string' || !currencyCode.test(result.homeCurrency)) result.homeCurrency = ARBITRAGE_DEFAULTS.homeCurrency;
    if (!Array.isArray(result.quoteCurrencies) || !result.quoteCurrencies.every((c) => typeof c === 'string' && currencyCode.test(c))) {
      result.quoteCurrencies = ARBITRAGE_DEFAULTS.quoteCurrencies;
    }
    return result;
  };

  /**
   * Update arbitrage configuration (venues merge per venue).
   * @param {Object} updates - validated updates
   * @returns {Object} Updated full configuration
   */
  const updateArbitrageConfig = (updates) => mutateConfig((config) => {
    const current = config.global?.arbitrage || {};
    const venues = { ...(current.venues || {}) };
    for (const [id, patch] of Object.entries(updates.venues || {})) {
      venues[id] = { ...(venues[id] || {}), ...patch };
    }
    config.global = config.global || {};
    config.global.arbitrage = {
      ...current,
      ...updates,
      referenceFx: updates.referenceFx ? { ...current.referenceFx, ...updates.referenceFx } : current.referenceFx,
      venues,
    };
  });

  return { getArbitrageConfig, updateArbitrageConfig };
};

module.exports = {
  createArbitrageSettings,
  ARBITRAGE_CONFIG_SCHEMA,
  ARBITRAGE_DEFAULTS,
  ARBITRAGE_VENUE_IDS,
  ARBITRAGE_NUMERIC_BOUNDS,
  ARBITRAGE_POLL_INTERVAL_BOUNDS,
};
