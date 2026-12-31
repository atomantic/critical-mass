// @ts-check
/**
 * Shared config-save boundary for PUT /api/:exchange/config. The route keeps
 * its schema and response envelope; this module owns product identity,
 * regime validation, disk writes and the IPC apply.
 */
const {
  getRegimeConfig, getFundConfig, updateFundConfigAsync, checkFundProduct, getAggressivenessPresets,
} = require('../config/config-utils');
const { IPC_CHANNELS, IPC_ERROR_CODE } = require('../ipc/ipc-protocol');
const { validateAndSanitizeRegimeConfig } = require('../config/config-validator');
const { presetValueMatches } = require('../../shared/regime-fields.mjs');
const { shouldAutoResumeRegime } = require('../shared-utils');
const { PRESET_KEYS, presetValueOf, detectLevelByValues } = require('../config/regime-preset-contract');

// These fields belong to the fund block, but are also part of the engine view.
const FUND_LEVEL_FIELDS = ['dryRun', 'productId'];

const DRY_RUN_WHILE_RUNNING_ERROR = 'Stop the fund before changing Dry Run. The mode is chosen when the engine starts.';

const AUTO_FOLLOW_NEEDS_LEVEL_ERROR = 'Apply an aggressiveness level before turning on Auto-follow.';

/** Whether a save moves the level label or any preset value off the fund's current config. */
const changesAggressiveness = (current, save) => {
  if (Object.hasOwn(save, 'aggressiveness') && save.aggressiveness !== current.aggressiveness) return true;
  return PRESET_KEYS.some((key) => {
    if (!Object.hasOwn(save, key)) return false;
    const before = presetValueOf(current, key);
    return typeof before !== 'number' || typeof save[key] !== 'number' || !presetValueMatches(key, save[key], before);
  });
};

/** Whether a save moves the fund between paper and live. */
const changesDryRun = (exchange, pair, save) => Object.hasOwn(save, 'dryRun')
  && (save.dryRun === true) !== (getFundConfig(exchange, pair).dryRun === true);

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
    const level = detectLevelByValues(merged, getAggressivenessPresets());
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
 * the fund is stopped. That flag is written only once a start has finished, so
 * `persistConfigUpdate` asks the engine about one still in flight. Product
 * identity is checked next, before the regime values, so a rejected save writes
 * nothing.
 */
const prepareConfigUpdate = ({
  exchange, pair, updates, rawRegime,
  onDroppedKeys = (/** @type {string[]} */ _keys) => {},
  onProductRejected = (/** @type {{productId: unknown, errors: string[]}} */ _rejection) => {},
}) => {
  const fundUpdates = { ...updates };
  if (changesDryRun(exchange, pair, fundUpdates)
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
 * Send a save's engine-visible values; resolves to null once applied. A failure
 * carries the engine's `refusal` reply, or the `code` of a rejected request.
 * @returns {Promise<null | {error: string, refusal?: {statusCode?: number}, code?: string}>}
 */
const applyToEngine = async (exchange, pair, engineUpdates, ipc) => {
  try {
    const result = await ipc.request(IPC_CHANNELS.REGIME_UPDATE_CONFIG, engineUpdates, exchange, pair);
    if (result?.success === false) return { error: result.error || result.message || 'Engine rejected config update', refusal: result };
    if (result?.applied === false) return { error: result.error || result.message || 'Engine did not apply config update', refusal: result };
    return null;
  } catch (err) {
    return { error: err.message, code: err.code };
  }
};

/**
 * Merge into the stored blocks: a save carries only the fields the operator
 * changed, so engine-owned regime values it omits (e.g. maxUsdcDeployed
 * credited by a take-profit after the form loaded, optimizer outputs,
 * correction metadata) are never reverted to a stale draft (#1395).
 * No engine request is sent when nothing engine-visible changed.
 *
 * A save with `depositedCapital` asks the engine first and writes only once it
 * accepts: the fund's saved state outranks the config value, and no start copies
 * the config into it, so a config-only write would never take effect (#3506).
 * A Dry Run change first sends `{ dryRun }` alone, which a stopped fund accepts
 * without side effects (#3675). Nothing is written if the engine refuses
 * (`status: 409` for a start or stop in flight or a running engine, 503 during a
 * boot, backup or restore), or if the request times out or fails in the handler,
 * because that engine is up and may be starting.
 * Only an unreachable engine, which has no start in flight, is saved past. The
 * save then keeps the config-first order, because the stopped-fund handler reads
 * the mode from disk. Disk errors propagate.
 */
const persistConfigUpdate = async (exchange, pair, prepared, ipc) => {
  const { fundUpdates, regimeUpdates, engineUpdates } = prepared;
  const updates = { ...fundUpdates };
  if (Object.keys(regimeUpdates).length) updates.regime = regimeUpdates;
  const persist = async () => {
    if (Object.keys(updates).length) await updateFundConfigAsync(exchange, pair, updates);
  };
  // Read before the write, which makes the saved mode match the request.
  const modeChange = changesDryRun(exchange, pair, fundUpdates);
  const engineFirst = Object.hasOwn(engineUpdates, 'depositedCapital') && !modeChange;

  if (modeChange) {
    const probe = await applyToEngine(exchange, pair, { dryRun: engineUpdates.dryRun }, ipc);
    if (probe && probe.code !== IPC_ERROR_CODE.TRANSPORT) {
      const unsaved = { persisted: false, applied: false, error: probe.error };
      if (!probe.refusal) return unsaved;
      // A refusal with its own status keeps its own reason: stopping (409), or
      // booting, shutting down, in a backup or a restore (503).
      const { statusCode } = probe.refusal;
      if (statusCode === undefined) return { ...unsaved, status: 409, error: DRY_RUN_WHILE_RUNNING_ERROR };
      return { ...unsaved, status: statusCode };
    }
  }

  if (!engineFirst) await persist();
  const failure = Object.keys(engineUpdates).length
    ? await applyToEngine(exchange, pair, engineUpdates, ipc)
    : null;
  if (failure) return { persisted: !engineFirst, applied: false, error: failure.error };
  if (engineFirst) await persist();
  return { persisted: true, applied: true };
};

module.exports = { prepareConfigUpdate, persistConfigUpdate, buildClientConfig };
