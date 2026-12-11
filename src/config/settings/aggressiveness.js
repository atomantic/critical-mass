// @ts-check
/**
 * Aggressiveness preset settings.
 * Persistence stays in config-utils; injected readers/writers avoid a runtime
 * back-edge and keep every settings update on the shared config write lock.
 */

const {
  DEFAULT_AGGRESSIVENESS_PRESETS, PRESET_FIELD_RULES, LEGACY_PRESET_FIELD_RULES, RETIRED_PRESET_FIELD_RULES,
} = require('../regime-preset-contract');

const AGGRESSIVENESS_SCHEMA = { ...PRESET_FIELD_RULES, ...LEGACY_PRESET_FIELD_RULES, ...RETIRED_PRESET_FIELD_RULES };

const PRESETS_CONFIG_SCHEMA = Object.fromEntries(
  Object.keys(DEFAULT_AGGRESSIVENESS_PRESETS).map(level => [level, { type: 'object', fields: AGGRESSIVENESS_SCHEMA }])
);

/** @param {Record<string, unknown>} [values] */
const withoutRetired = (values = {}) => Object.fromEntries(
  Object.entries(values).filter(([key]) => !Object.hasOwn(RETIRED_PRESET_FIELD_RULES, key)),
);

/**
 * A preset level's stored overrides: keys that differ from the shipped
 * defaults, plus keys already stored (an explicit choice survives a later
 * default that happens to equal it). Preset values are flat scalars.
 * @param {Object} defaults
 * @param {Object} requested
 * @param {Object} stored
 * @returns {Object}
 */
const presetOverrides = (defaults, requested, stored) => Object.fromEntries(
  Object.entries(requested).filter(([key, value]) => Object.hasOwn(stored, key) || JSON.stringify(defaults[key]) !== JSON.stringify(value)),
);

class PresetValidationError extends Error {
  /** @param {string[]} errors */
  constructor(errors) {
    super(errors.join('; '));
    this.errors = errors;
  }
}

/** Create the settings service using the facade-owned config operations. */
const createAggressivenessSettings = ({ loadConfig, mutateConfig, mutateConfigAsync, configLogger, validateRegimeConfig }) => {
  /**
   * Whether a stored preset value satisfies the shared preset bounds. Keys with
   * no rule (e.g. historical schema-only fields) are passed through untouched.
   * @param {string} key
   * @param {unknown} value
   * @returns {boolean}
   */
  const isPresetValueInBounds = (key, value) => {
    const rule = PRESET_FIELD_RULES[key];
    if (!rule) return true;
    return typeof value === 'number' && Number.isFinite(value) && value >= rule.min && value <= rule.max;
  };

  /**
   * Get aggressiveness presets (user-customized merged with defaults).
   * Stored values outside the current preset bounds (e.g. saved under the looser
   * pre-#323 limits) are reported and skipped in favor of the shipped default,
   * so the editor never offers a value the fund-config save would reject.
   * @returns {Object} Presets keyed by level id
   */
  const getAggressivenessPresets = () => {
    const config = loadConfig();
    const saved = config.global?.aggressivenessPresets || {};
    const merged = {};
    for (const level of Object.keys(DEFAULT_AGGRESSIVENESS_PRESETS)) {
      const valid = {};
      for (const [key, value] of Object.entries(withoutRetired(saved[level]))) {
        if (isPresetValueInBounds(key, value)) {
          valid[key] = value;
        } else {
          configLogger.warn('⚠️ [config] Ignoring out-of-range stored aggressiveness preset value; using default', { level, key, value });
        }
      }
      merged[level] = { ...DEFAULT_AGGRESSIVENESS_PRESETS[level], ...valid };
    }
    return merged;
  };

  const applyPresetUpdates = (updates, effective) => (draft) => {
    const current = draft.global?.aggressivenessPresets || {};
    const errors = [];

    const overrides = {};
    for (const level of Object.keys(DEFAULT_AGGRESSIVENESS_PRESETS)) {
      const defaults = DEFAULT_AGGRESSIVENESS_PRESETS[level];
      const stored = withoutRetired(current[level]);
      const requested = { ...stored, ...withoutRetired(updates[level]) };
      effective[level] = { ...defaults, ...requested };
      if (Object.hasOwn(updates, level)) {
        // Use the same bounds fallback as GET, against the fresh data read
        // under the write lock. Separate partial saves must compose safely.
        const { minIntervalMs, maxIntervalMs } = effective[level];
        const result = validateRegimeConfig({
          minIntervalMs: isPresetValueInBounds('minIntervalMs', minIntervalMs) ? minIntervalMs : defaults.minIntervalMs,
          maxIntervalMs: isPresetValueInBounds('maxIntervalMs', maxIntervalMs) ? maxIntervalMs : defaults.maxIntervalMs,
        });
        for (const error of result.errors) errors.push(`${level}.${error}`);
      }
      // Keys merely echoed back by the editor at their default value are not pinned.
      const diff = presetOverrides(defaults, requested, stored);
      if (Object.keys(diff).length) overrides[level] = diff;
    }

    if (errors.length > 0) throw new PresetValidationError(errors);
    draft.global = draft.global || {};
    draft.global.aggressivenessPresets = overrides;
  };

  /**
   * Update aggressiveness presets. Only keys that differ from the shipped
   * defaults (or were already explicitly stored) are persisted, so later changes
   * to default preset values still reach installs that edited one level.
   * @param {Object} updates - Presets keyed by level id with partial param overrides
   * @returns {Object} Updated full configuration (global.aggressivenessPresets holds the effective values)
   */
  const updateAggressivenessPresets = (updates) => {
    const effective = {};
    const config = mutateConfig(applyPresetUpdates(updates, effective));
    // Return effective values for callers; the file holds only the overrides.
    config.global.aggressivenessPresets = effective;
    return config;
  };

  /**
   * Async counterpart of `updateAggressivenessPresets` that acquires the config
   * write lock without blocking the event loop.
   * @param {Object} updates
   * @returns {Promise<Object>}
   */
  const updateAggressivenessPresetsAsync = async (updates) => {
    const effective = {};
    const config = mutateConfigAsync
      ? await mutateConfigAsync(applyPresetUpdates(updates, effective))
      : mutateConfig(applyPresetUpdates(updates, effective));
    config.global.aggressivenessPresets = effective;
    return config;
  };

  return { getAggressivenessPresets, updateAggressivenessPresets, updateAggressivenessPresetsAsync };
};

module.exports = { createAggressivenessSettings, PresetValidationError, PRESETS_CONFIG_SCHEMA };
