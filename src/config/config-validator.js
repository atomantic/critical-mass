// @ts-check
/**
 * Configuration update validation with schema-based whitelisting.
 * Prevents arbitrary field injection from `{ ...config, ...req.body }`.
 */

const { validateConfigUpdate } = require('../schema-validate');
const { REGIME_DEFAULTS, REGIME_FIELD_RULES } = require('../../shared/regime-fields.mjs');
const { isPlainObject } = require('../value-guards');

/** @typedef {import('../types').RegimeStrategyConfig} RegimeStrategyConfig */

const REGIME_ALLOWED_KEYS = new Set(Object.keys(REGIME_DEFAULTS));

// Each pair defines both its ordering constraint and which current value
// must accompany a one-sided update.
const REGIME_CROSS_FIELD_PARTNERS = /** @type {const} */ ([
  ['tpMinPercent', '<', 'tpMaxPercent'],
  ['minIntervalMs', '<=', 'maxIntervalMs'],
  ['tpAbsoluteMin', '<', 'tpAbsoluteMax'],
  ['sizeAbsoluteMinBase', '<=', 'sizeAbsoluteMaxBase'],
  ['sizeMinCycleBuys', '<=', 'sizeMaxCycleBuys'],
  ['macroDeclineThreshold', '<', 'macroAccumulationThreshold'],
  ['macroAccumulationThreshold', '<', 'macroMarkupThreshold'],
]);

// [feature, prerequisite, message]: the feature may only be true while the
// prerequisite is true. The message reaches the operator as is, so it names
// the settings by their labels and fits either save that breaks the rule:
// turning the feature on, or turning the prerequisite off.
const REGIME_REQUIRED_PARTNERS = /** @type {const} */ ([
  ['recoveryTargetsEnabled', 'macroEnabled', 'Recovery Targets needs Macro Regime: turn on Macro Regime, or turn off Recovery Targets first.'],
]);

// While Minimum Buy is on, its amount must be an order the fund may place. A
// save that changes any of these is checked against the stored values of the rest.
const MIN_BUY_AMOUNT_KEYS = /** @type {const} */ (['minBuyEnabled', 'minBuyUsdc', 'minOrderSizeUsdc']);

/**
 * Validate regime strategy configuration.
 * @param {unknown} config - Untrusted regime config to validate
 * @returns {import('../types').RegimeValidationResult}
 */
const validateRegimeConfig = (config) => {
  const { errors, value } = validateConfigUpdate(REGIME_FIELD_RULES, config);
  if (errors.length > 0) return { valid: false, errors };

  for (const [lowerKey, operator, upperKey] of REGIME_CROSS_FIELD_PARTNERS) {
    const lower = value[lowerKey];
    const upper = value[upperKey];
    if (lower === undefined || upper === undefined) continue;
    if (operator === '<' && lower >= upper) {
      errors.push(`${lowerKey} must be less than ${upperKey}`);
    } else if (operator === '<=' && lower > upper) {
      errors.push(`${lowerKey} must not exceed ${upperKey}`);
    }
  }

  for (const [featureKey, requiredKey, message] of REGIME_REQUIRED_PARTNERS) {
    const required = value[requiredKey];
    if (value[featureKey] === true && required !== undefined && required !== true) {
      errors.push(message);
    }
  }

  const { minBuyEnabled, minBuyUsdc, minOrderSizeUsdc } = value;
  if (minBuyEnabled === true && minBuyUsdc !== undefined && minOrderSizeUsdc !== undefined && minBuyUsdc < minOrderSizeUsdc) {
    errors.push('Minimum Buy Amount must be at least the Min Order Size.');
  }

  return errors.length > 0
    ? { valid: false, errors }
    : { valid: true, errors: [], value: /** @type {Partial<RegimeStrategyConfig>} */ (config) };
};

/**
 * Drop stale or unknown regime fields while preserving the known subset.
 * Config editors round-trip stored objects, so unknown keys are ignored rather
 * than making an otherwise valid fund permanently unsaveable.
 * @param {unknown} update
 * @returns {{ value: Record<string, unknown>, droppedKeys: string[] }}
 */
const sanitizeRegimeConfig = (update) => {
  if (!isPlainObject(update)) {
    return { value: {}, droppedKeys: [] };
  }

  /** @type {Record<string, unknown>} */
  const value = {};
  const droppedKeys = [];
  for (const [key, fieldValue] of Object.entries(update)) {
    if (REGIME_ALLOWED_KEYS.has(key)) value[key] = fieldValue;
    else droppedKeys.push(key);
  }
  return { value, droppedKeys };
};

/**
 * Sanitize + value-validate a nested `regime` config update in one shared step.
 * Every entry point that can persist into `regime.*` — the fund config save
 * `PUT /api/:exchange/config` and fund creation's regime seed — must route
 * through this before persistence or IPC. Without it, a value rejected by one
 * save surface (e.g. `maxDrawdownPercent: 999`, outside the documented 0-100
 * range) could still be persisted and forwarded to the live engine through
 * another, defeating a safety limit it's supposed to enforce (issue #452).
 *
 * Unknown keys are DROPPED, not rejected — `sanitizeRegimeConfig`'s documented
 * round-trip contract, which keeps a fund whose stored regime block carries a
 * stale/removed key permanently saveable. Known values are then checked with
 * `validateRegimeConfig`, filling in `currentConfig`'s value for any
 * cross-field partner this update didn't touch, so partial updates are
 * validated against the fund's real current state.
 *
 * @param {unknown} rawUpdate - Untrusted nested regime object from a request body
 * @param {Object} [currentConfig] - The fund's current (defaults-merged) regime config, for cross-field checks
 * @returns {import('../types').RegimeValidationResult & {droppedKeys: string[]}}
 */
const validateAndSanitizeRegimeConfig = (rawUpdate, currentConfig = {}) => {
  if (!isPlainObject(rawUpdate)) {
    return { valid: false, errors: ['regime update must be an object'], droppedKeys: [] };
  }
  const { value, droppedKeys } = sanitizeRegimeConfig(rawUpdate);

  const validationSubset = { ...value };
  for (const [lowerKey, , upperKey] of REGIME_CROSS_FIELD_PARTNERS) {
    if (Object.hasOwn(value, lowerKey) && !Object.hasOwn(value, upperKey) && currentConfig?.[upperKey] !== undefined) {
      validationSubset[upperKey] = currentConfig[upperKey];
    }
    if (Object.hasOwn(value, upperKey) && !Object.hasOwn(value, lowerKey) && currentConfig?.[lowerKey] !== undefined) {
      validationSubset[lowerKey] = currentConfig[lowerKey];
    }
  }
  for (const [featureKey, requiredKey] of REGIME_REQUIRED_PARTNERS) {
    if (Object.hasOwn(value, featureKey) && !Object.hasOwn(value, requiredKey) && currentConfig?.[requiredKey] !== undefined) {
      validationSubset[requiredKey] = currentConfig[requiredKey];
    }
    if (Object.hasOwn(value, requiredKey) && !Object.hasOwn(value, featureKey) && currentConfig?.[featureKey] !== undefined) {
      validationSubset[featureKey] = currentConfig[featureKey];
    }
  }
  if (MIN_BUY_AMOUNT_KEYS.some(key => Object.hasOwn(value, key))) {
    for (const key of MIN_BUY_AMOUNT_KEYS) {
      if (!Object.hasOwn(value, key) && currentConfig?.[key] !== undefined) validationSubset[key] = currentConfig[key];
    }
  }
  const result = validateRegimeConfig(validationSubset);
  if (result.valid === false) return { ...result, droppedKeys };

  // Partners are validation context, not requested updates.
  for (const key of Object.keys(result.value)) {
    if (!Object.hasOwn(value, key)) delete result.value[key];
  }
  return { ...result, droppedKeys };
};

module.exports = {
  validateRegimeConfig,
  sanitizeRegimeConfig,
  validateAndSanitizeRegimeConfig,
};
