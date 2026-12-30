// @ts-check
/**
 * Pure aggressiveness preset contract. No persistence, logging, or runtime imports.
 * config-utils re-exports the existing public constants for compatibility.
 */

const {
  AGGRESSIVENESS_LEVELS, MERGE_PROXIMITY_BOUNDS, PRESET_FIELDS, REGIME_FIELD_RULES, detectPresetLevel,
} = require('../../shared/regime-fields.mjs');

/**
 * Default aggressiveness preset definitions
 * These define the parameter values for each aggressiveness level.
 *
 * Momentum offsets follow the documented DEFAULTS ratio (up = 0.5x neutral,
 * down = 1.5x neutral) — before they were preset-scaled, every level inherited
 * the global 5/15 defaults, so a conservative fund with up-momentum bid
 * TIGHTER (5bps) than its own neutral offset (25bps), inverting the intent.
 *
 * orderStaleMs is the FLOOR for the ATR-adaptive per-order stale timeout
 * (see computeAdaptiveStaleMs) and scales with the offset: a 25bps bid needs
 * far longer for price to plausibly reach it than a 5bps bid (empirically
 * ~1% vs ~40% fill within 2min at median BTC vol).
 */
const DEFAULT_AGGRESSIVENESS_PRESETS = Object.fromEntries(AGGRESSIVENESS_LEVELS.map(level => [
  level, Object.fromEntries(PRESET_FIELDS.map(field => [field.key, field.preset[level]])),
]));
const PRESET_KEYS = PRESET_FIELDS.map(field => field.key);
const PRESET_FIELD_RULES = Object.fromEntries(PRESET_KEYS.map(key => [key, REGIME_FIELD_RULES[key]]));

// Historical schema-only fields remain accepted for stored override compatibility;
// they do not define canonical preset coverage or add new fund fields.
const LEGACY_PRESET_FIELD_RULES = {
  targetMarkup: { type: 'number', min: 0, max: 1 },
  minMarkup: { type: 'number', min: 0, max: 1 },
  maxMarkup: { type: 'number', min: 0, max: 1 },
  sizeMultiplier: { type: 'number', min: 0.1, max: 10 },
};

// Fields presets used to set and no longer do. A stored value is ignored on read,
// dropped on the next save, and still accepted from an editor that echoes it.
const RETIRED_PRESET_FIELD_RULES = {
  maxCycleBuys: REGIME_FIELD_RULES.maxCycleBuys,
  baseSizeUsdc: REGIME_FIELD_RULES.baseSizeUsdc,
};

/**
 * A fund's value for a preset key, reading an absent optional Merge Proximity
 * Scale as its runtime default.
 * @param {Record<string, any>} config
 * @param {string} key
 * @returns {any}
 */
const presetValueOf = (config, key) => config[key] ?? (key === 'mergeProximityScale' ? MERGE_PROXIMITY_BOUNDS.default : undefined);

/**
 * Whether `value` is a canonical aggressiveness preset level.
 * @param {unknown} value
 * @returns {value is typeof AGGRESSIVENESS_LEVELS[number]}
 */
const isAggressivenessLevel = (value) => typeof value === 'string'
  && AGGRESSIVENESS_LEVELS.includes(/** @type {any} */ (value));

/**
 * The level whose preset values the fund's VALUES match, or null for a
 * customized fund. The stored `aggressiveness` label can be wrong, so it is
 * only used when the config lacks a preset key altogether (see detectPresetLevel).
 * @param {Record<string, any>} config
 * @param {Record<string, Record<string, number>>} presets - keyed by level
 * @returns {typeof AGGRESSIVENESS_LEVELS[number] | null}
 */
const detectLevelByValues = (config, presets) => {
  const values = { ...config, ...Object.fromEntries(PRESET_KEYS.map(key => [key, presetValueOf(config, key)])) };
  return /** @type {typeof AGGRESSIVENESS_LEVELS[number] | null} */ (detectPresetLevel(values, presets));
};

/**
 * Resolve a fund's effective aggressiveness level using the same rule as
 * aggressiveness-controller's `levelOf`: a following fund's valid configured
 * `aggressiveness` label names its tier (even while its actual values lag an
 * edited preset before the controller reapplies it); otherwise detect by values.
 * @param {Record<string, any>} config
 * @param {Record<string, Record<string, number>>} presets - keyed by level
 * @returns {typeof AGGRESSIVENESS_LEVELS[number] | null}
 */
const resolveFundAggressivenessLevel = (config, presets) => (
  config?.aggressivenessAutoFollow === true && isAggressivenessLevel(config.aggressiveness)
    ? config.aggressiveness
    : detectLevelByValues(config, presets)
);

/**
 * Whether a fund's regime config enables the prerequisites for the
 * aggressiveness controller (Macro Regime and Long-Term Bias) alongside
 * Auto-follow. Matches the config checks in aggressiveness-controller's
 * `inactiveReason`: when false, `refreshOnce` returns early and Auto-follow
 * will not reapply presets even if the fund is running. Runtime activation
 * still depends on a live running engine and macro regime instance.
 * @param {Record<string, any> | null | undefined} config
 * @returns {boolean}
 */
const isAggressivenessAutoFollowConfigured = (config) => (
  config?.aggressivenessAutoFollow === true
  && Boolean(config?.macroEnabled)
  && config?.longTermBiasEnabled !== false
);

module.exports = {
  DEFAULT_AGGRESSIVENESS_PRESETS,
  presetValueOf,
  isAggressivenessLevel,
  detectLevelByValues,
  resolveFundAggressivenessLevel,
  isAggressivenessAutoFollowConfigured,
  RETIRED_PRESET_FIELD_RULES,
  MERGE_PROXIMITY_BOUNDS,
  PRESET_KEYS,
  PRESET_FIELD_RULES,
  LEGACY_PRESET_FIELD_RULES,
};
