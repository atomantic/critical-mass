// @ts-check
/**
 * Shared config-save boundary for PUT /api/:exchange/config. The route keeps
 * its schema and response envelope; this module owns product identity,
 * regime validation, disk writes and the IPC apply.
 */
const {
  getRegimeConfig, getFundConfig, updateFundConfigAsync, checkFundProduct, getAggressivenessPresets,
} = require('../config/config-utils');
const { IPC_CHANNELS } = require('../ipc/ipc-protocol');
const { validateAndSanitizeRegimeConfig } = require('../config/config-validator');
const { detectPresetLevel, presetValueMatches } = require('../../shared/regime-fields.mjs');
const { shouldAutoResumeRegime } = require('../shared-utils');
const { PRESET_KEYS, MERGE_PROXIMITY_BOUNDS } = require('../config/regime-preset-contract');

// These fields belong to the fund block, but are also part of the engine view.
const FUND_LEVEL_FIELDS = ['dryRun', 'productId'];

const DRY_RUN_WHILE_RUNNING_ERROR = 'Stop the fund before changing Dry Run. The mode is chosen when the engine starts.';

const AUTO_FOLLOW_NEEDS_LEVEL_ERROR = 'Apply an aggressiveness level before turning on Auto-follow.';

/** A fund value, reading an absent optional Merge Proximity Scale as its runtime default. */
const presetValueOf = (config, key) => config[key] ?? (key === 'mergeProximityScale' ? MERGE_PROXIMITY_BOUNDS.default : undefined);

/** Whether a save moves the level label or any preset value off the fund's current config. */
const changesAggressiveness = (current, save) => {
  if (Object.hasOwn(save, 'aggressiveness') && save.aggressiveness !== current.aggressiveness) return true;
  return PRESET_KEYS.some((key) => {
    if (!Object.hasOwn(save, key)) return false;
    const before = presetValueOf(current, key);
    return typeof before !== 'number' || typeof save[key] !== 'number' || !presetValueMatches(key, save[key], before);
  });
};

/**
 * Auto-follow rules for a regime save. Enabling needs the fund's VALUES to sit
 * on a level (the stored label can be wrong), and records that level. A manual
 * level or preset change turns a following fund off. An explicit save value for
 * auto-follow is never overridden. Returns an error list, or adds to `regimeUpdates`.
 */
const applyAutoFollowRules = (exchange, pair, regimeUpdates) => {
  const current = getRegimeConfig(exchange, pair);
  if (regimeUpdates.aggressivenessAutoFollow === true) {
    const merged = { ...current, ...regimeUpdates };
    const values = { ...merged, ...Object.fromEntries(PRESET_KEYS.map(key => [key, presetValueOf(merged, key)])) };
    const level = detectPresetLevel(values, getAggressivenessPresets());
    if (!level) return [AUTO_FOLLOW_NEEDS_LEVEL_ERROR];
    if (level !== merged.aggressiveness) regimeUpdates.aggressiveness = level;
  } else if (!Object.hasOwn(regimeUpdates, 'aggressivenessAutoFollow')
    && current.aggressivenessAutoFollow === true && changesAggressiveness(current, regimeUpdates)) {
    regimeUpdates.aggressivenessAutoFollow = false;
  }
  return [];
};

const buildClientConfig = (exchange, pair) => {
  const config = { ...getRegimeConfig(exchange, pair) };
  const fundConfig = getFundConfig(exchange, pair);
  for (const field of FUND_LEVEL_FIELDS) config[field] = fundConfig[field];
  return config;
};

/**
 * `updates` are the fund-level fields of a body that has already passed the
 * exchange schema; `rawRegime` is its nested `regime` block, if any. A Dry Run
 * change on a fund flagged as running is refused first (409): the engine picks
 * its paper or live executor when it starts, so the mode can only change while
 * the fund is stopped. Product identity is checked next, before the regime
 * values, so a rejected save writes nothing.
 */
const prepareConfigUpdate = ({
  exchange, pair, updates, rawRegime,
  onDroppedKeys = (/** @type {string[]} */ _keys) => {},
  onProductRejected = (/** @type {{productId: unknown, errors: string[]}} */ _rejection) => {},
}) => {
  const fundUpdates = { ...updates };
  if (Object.hasOwn(fundUpdates, 'dryRun')
    && (fundUpdates.dryRun === true) !== (getFundConfig(exchange, pair).dryRun === true)
    && shouldAutoResumeRegime(exchange, pair)) {
    return { valid: false, status: 409, error: DRY_RUN_WHILE_RUNNING_ERROR, errors: [] };
  }
  if (Object.hasOwn(fundUpdates, 'productId')) {
    const errors = checkFundProduct(exchange, pair, fundUpdates.productId);
    if (errors.length) {
      onProductRejected({ productId: fundUpdates.productId, errors });
      return { valid: false, errors };
    }
  }

  let regimeUpdates = {};
  if (rawRegime !== undefined) {
    const result = validateAndSanitizeRegimeConfig(rawRegime, getRegimeConfig(exchange, pair));
    if (result.valid === false) return { valid: false, errors: result.errors };
    regimeUpdates = result.value;
    if (result.droppedKeys.length) onDroppedKeys(result.droppedKeys);
    const errors = applyAutoFollowRules(exchange, pair, regimeUpdates);
    if (errors.length) return { valid: false, errors };
  }

  const engineUpdates = { ...regimeUpdates };
  for (const field of FUND_LEVEL_FIELDS) {
    if (field in fundUpdates) engineUpdates[field] = fundUpdates[field];
  }
  return { valid: true, errors: [], fundUpdates, regimeUpdates, engineUpdates };
};

/**
 * Merge into the stored blocks: a save carries only the fields the operator
 * changed, so engine-owned regime values it omits (e.g. maxUsdcDeployed
 * credited by a take-profit after the form loaded, optimizer outputs,
 * correction metadata) are never reverted to a stale draft (#1395).
 * No engine request is sent when nothing engine-visible changed.
 * Disk errors propagate; only an IPC failure is persisted-but-not-applied.
 */
const persistConfigUpdate = async (exchange, pair, prepared, ipc) => {
  const { fundUpdates, regimeUpdates, engineUpdates } = prepared;
  const updates = { ...fundUpdates };
  if (Object.keys(regimeUpdates).length) updates.regime = regimeUpdates;
  if (Object.keys(updates).length) await updateFundConfigAsync(exchange, pair, updates);
  if (Object.keys(engineUpdates).length) {
    try {
      const result = await ipc.request(IPC_CHANNELS.REGIME_UPDATE_CONFIG, engineUpdates, exchange, pair);
      if (result?.success === false) throw new Error(result.error || result.message || 'Engine rejected config update');
      if (result?.applied === false) throw new Error(result.error || result.message || 'Engine did not apply config update');
    } catch (err) {
      return { persisted: true, applied: false, error: err.message };
    }
  }
  return { persisted: true, applied: true };
};

module.exports = { prepareConfigUpdate, persistConfigUpdate, buildClientConfig };
