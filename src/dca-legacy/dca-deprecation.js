// @ts-check
// Inventory only: no exchange reconciliation or state writes.
const { lstatSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { getConfiguredFunds, getGlobalConfig } = require('../config/config-utils');
const { DATA_DIR } = require('../config/paths');
const { resolveFundPath } = require('../config/fund-paths');
const { log: writeLog } = require('../logger');
const { fundLabel } = require('../shared-utils');
const { PLACEMENT_INTENTS_FILENAME, parsePlacementIntentsDocument } = require('../storage/placement-intent-document');
const { LEGACY_DCA_ORDER_STATUSES, countLegacyDcaRecords, hasLegacyDcaRecords, isDcaPlacementIntent } = require('../../shared/legacy-dca.mjs');

const FLAG_SET_WARNING = 'global.simpleDcaEnabled is set, but Simple DCA has been removed: nothing schedules, places or tracks Simple DCA orders. Open Simple DCA sells stay on the exchange until you cancel them or convert the fund. Use Convert DCA on each fund listed below, then set global.simpleDcaEnabled to false in config.json.';
/** @typedef {{exchange: string, pair: string}} Fund */
/** @typedef {{label: string, file?: string}} Source */

const orderStatuses = new Set(LEGACY_DCA_ORDER_STATUSES);

/** @param {string} exchange @param {string} pair */
const fundDirPath = (exchange, pair) => resolveFundPath(resolveFundPath(DATA_DIR, exchange), pair);

/** @param {string} exchange @param {string} pair */
const stateFilePath = (exchange, pair) => join(fundDirPath(exchange, pair), 'state.json');

/**
 * A fund's persisted placement intents, read without creating any directory
 * (placement-intent-storage resolves its path through a creating helper).
 * A missing or unreadable file yields no rows; the fund dashboard's
 * Unresolved Placements panel already reports an unreadable one.
 * @param {string} exchange
 * @param {string} pair
 * @returns {Array<any>}
 */
const readPlacementIntents = (exchange, pair) => {
  const file = join(fundDirPath(exchange, pair), PLACEMENT_INTENTS_FILENAME);
  try {
    return parsePlacementIntentsDocument(readFileSync(file, 'utf8'), file);
  } catch {
    return [];
  }
};

/**
 * Read one Simple DCA state file without changing it. A missing file is not an
 * error; anything that is not a regular file holding a known `orders` array is.
 * @param {string} [file]
 * @returns {{state: any} | {missing: true} | {unreadable: true}}
 */
const readDcaState = (file) => {
  if (!file) return { unreadable: true };
  try {
    if (!lstatSync(file).isFile()) return { unreadable: true };
    const state = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(state?.orders) || state.orders.some((/** @type {any} */ order) =>
      !order || typeof order !== 'object' || !orderStatuses.has(order.status))) {
      return { unreadable: true };
    }
    return { state };
  } catch (error) {
    return error?.code === 'ENOENT' ? { missing: true } : { unreadable: true };
  }
};

/** @typedef {{label: string, unreadable: true} | {label: string, unreadable?: false, legacyCount: number, sellCount: number, pendingBuy: number}} Result */

/** @param {Source[]} sources */
function inspectDcaState(sources) {
  return sources.flatMap(/** @returns {Result[]} */ ({ label, file }) => {
    const read = readDcaState(file);
    if ('unreadable' in read) return [{ label, unreadable: true }];
    if ('missing' in read) return [];
    const { orders, sells, pendingBuy } = countLegacyDcaRecords(read.state);
    return orders || sells || pendingBuy ? [{ label, legacyCount: orders, sellCount: sells, pendingBuy }] : [];
  });
}

/**
 * @typedef {{exchange: string, pair: string, label: string, unreadable: true}
 *   | {exchange: string, pair: string, label: string, orders: number, sells: number, pendingBuy: number, placements: number}} LegacyDcaEntry
 */

/**
 * One entry per configured fund, in config order, that still holds Simple DCA
 * records or placements with an unknown outcome, or whose state cannot be read.
 * Only reads: it never repairs, migrates or reconciles anything.
 * @param {{configuredFunds?: Fund[], stateFile?: typeof stateFilePath, describeIntents?: (exchange: string, pair: string) => Array<any>}} [options]
 * @returns {LegacyDcaEntry[]}
 */
const inventoryLegacyDca = ({
  configuredFunds = getConfiguredFunds(),
  stateFile = stateFilePath,
  describeIntents = readPlacementIntents,
} = {}) => configuredFunds.flatMap(/** @returns {LegacyDcaEntry[]} */ ({ exchange, pair }) => {
  const label = fundLabel(exchange, pair);
  let file;
  try {
    file = stateFile(exchange, pair);
  } catch {
    file = undefined;
  }
  const read = readDcaState(file);
  if ('unreadable' in read) return [{ exchange, pair, label, unreadable: /** @type {const} */ (true) }];
  const counts = 'state' in read ? countLegacyDcaRecords(read.state) : { orders: 0, sells: 0, pendingBuy: 0 };
  let placements = 0;
  try {
    placements = describeIntents(exchange, pair).filter(isDcaPlacementIntent).length;
  } catch {
    placements = 0;
  }
  const entry = { exchange, pair, label, ...counts, placements };
  return hasLegacyDcaRecords(entry) ? [entry] : [];
});

/** @param {Extract<LegacyDcaEntry, {orders: number}>} entry */
const recordsMessage = ({ label, orders, sells, pendingBuy, placements }) => {
  let message = `[${label}] Simple DCA records not yet converted: ${orders} order record(s), ${sells} locally tracked open sell(s), ${pendingBuy} buy(s) awaiting fill recovery, ${placements} Simple DCA placement(s) with an unknown outcome. Counts are not exchange-confirmed. Check this fund's open orders on the exchange, stop the fund and use Convert DCA on its dashboard.`;
  if (pendingBuy > 0) message += ' Convert DCA refuses while a buy awaits fill recovery; see "Simple DCA was removed" in the README.';
  if (placements > 0) message += ' After checking the exchange, resolve the Simple DCA placements under Unresolved Placements on the fund dashboard.';
  return message;
};

/**
 * Whether `global.simpleDcaEnabled` is still set. Only `true` counts; an absent
 * flag reads as false through the config defaults. The flag no longer does
 * anything and is never rewritten here.
 * @param {{simpleDcaEnabled?: unknown}} [globalConfig]
 * @returns {boolean}
 */
const isSimpleDcaFlagSet = (globalConfig = getGlobalConfig()) => globalConfig?.simpleDcaEnabled === true;

/** @param {{configuredFunds?: Fund[], enabled?: boolean, stateFile?: typeof stateFilePath, describeIntents?: (exchange: string, pair: string) => Array<any>, log?: typeof writeLog}} [options] */
const reportDcaDeprecation = ({
  configuredFunds = getConfiguredFunds(),
  enabled = isSimpleDcaFlagSet(),
  stateFile = stateFilePath,
  describeIntents = readPlacementIntents,
  log = writeLog,
} = {}) => {
  if (enabled === true) log('WARN', FLAG_SET_WARNING);
  for (const entry of inventoryLegacyDca({ configuredFunds, stateFile, describeIntents })) {
    log('WARN', 'orders' in entry
      ? recordsMessage(entry)
      : `[${entry.label}] Could not read this fund's Simple DCA state (state.json). Repair it or move it aside, then check the exchange for open Simple DCA orders.`);
  }
};

module.exports = { inspectDcaState, inventoryLegacyDca, isSimpleDcaFlagSet, reportDcaDeprecation, stateFilePath };
