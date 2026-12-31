// @ts-check
// Inventory only: no exchange reconciliation or state writes.
const { lstatSync, readFileSync, promises: fsPromises } = require('node:fs');
const { join } = require('node:path');
const { getConfiguredFunds, getGlobalConfig } = require('../config/config-utils');
const { resolveFundDataDir } = require('../config/fund-paths');
const { log: writeLog } = require('../logger');
const { fundLabel } = require('../shared-utils');
const { PLACEMENT_INTENTS_FILENAME, parsePlacementIntentsDocument } = require('../storage/placement-intent-document');
const { LEGACY_DCA_ORDER_STATUSES, countLegacyDcaRecords, hasLegacyDcaRecords, isDcaPlacementIntent } = require('../../shared/legacy-dca.mjs');

const FLAG_SET_WARNING = 'global.simpleDcaEnabled is set, but Simple DCA has been removed: nothing schedules, places or tracks Simple DCA orders. Open Simple DCA sells stay on the exchange until you cancel them; converting a fund does not cancel them. Use Convert DCA on each fund listed below. Once every fund is converted, stop the stack, then set global.simpleDcaEnabled to false in data/config.json.';
/** @typedef {{exchange: string, pair: string}} Fund */
/** @typedef {{label: string, file?: string}} Source */

const orderStatuses = new Set(LEGACY_DCA_ORDER_STATUSES);

const MAX_LEGACY_DCA_CACHE_ENTRIES = 256;
const DEFAULT_INVENTORY_CONCURRENCY = 6;

/** @type {Map<string, {signature: string, counts: {orders: number, sells: number, pendingBuy: number}}>} */
const stateCountsCache = new Map();
/** @type {Map<string, {signature: string, count: number}>} */
const placementCountsCache = new Map();

/**
 * Format a full bigint stat signature so atomic renames and same-size in-place
 * writes both invalidate cached parses.
 * @param {import('node:fs').BigIntStats} st
 * @returns {string}
 */
const formatStatSignature = (st) => `${st.mtimeNs}:${st.ctimeNs}:${st.size}:${st.ino}`;

/**
 * Bounded LRU-style Map insert to prevent unbounded growth if funds are removed.
 * @template K, V
 * @param {Map<K, V>} cache
 * @param {K} key
 * @param {V} value
 */
const setBoundedCache = (cache, key, value) => {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_LEGACY_DCA_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
};

/**
 * Touch a cache entry on hit so frequently polled funds stay warm.
 * @template K, V
 * @param {Map<K, V>} cache
 * @param {K} key
 * @param {V} value
 */
const touchCache = (cache, key, value) => {
  cache.delete(key);
  cache.set(key, value);
};

/** @param {string} exchange @param {string} pair */
const stateFilePath = (exchange, pair) => join(resolveFundDataDir(exchange, pair), 'state.json');

/**
 * A fund's persisted placement intents, read without side effects.
 * A missing or unreadable file yields no rows; the fund dashboard's
 * Unresolved Placements panel already reports an unreadable one.
 * @param {string} exchange
 * @param {string} pair
 * @returns {Array<any>}
 */
const readPlacementIntents = (exchange, pair) => {
  const file = join(resolveFundDataDir(exchange, pair), PLACEMENT_INTENTS_FILENAME);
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

/**
 * Async, stat-cached counterpart of `readPlacementIntents` that returns only
 * the Simple DCA placement count. Missing or corrupt files are never cached.
 * @param {string} exchange
 * @param {string} pair
 * @returns {Promise<number>}
 */
const readPlacementIntentCountAsync = async (exchange, pair) => {
  let file;
  try {
    file = join(resolveFundDataDir(exchange, pair), PLACEMENT_INTENTS_FILENAME);
  } catch {
    return 0;
  }
  let st;
  try {
    st = await fsPromises.stat(file, { bigint: true });
  } catch {
    placementCountsCache.delete(file);
    return 0;
  }
  if (!st.isFile()) {
    placementCountsCache.delete(file);
    return 0;
  }
  const signature = formatStatSignature(st);
  const cached = placementCountsCache.get(file);
  if (cached && cached.signature === signature) {
    touchCache(placementCountsCache, file, cached);
    return cached.count;
  }
  placementCountsCache.delete(file);
  try {
    const raw = await fsPromises.readFile(file, 'utf8');
    const count = parsePlacementIntentsDocument(raw, file).filter(isDcaPlacementIntent).length;
    setBoundedCache(placementCountsCache, file, { signature, count });
    return count;
  } catch {
    placementCountsCache.delete(file);
    return 0;
  }
};

/**
 * Async, stat-cached reader for one Simple DCA `state.json`. Checks stat
 * metadata before reading content so concurrent writes never pin stale data
 * under a newer signature. Missing and corrupt files are never cached.
 * @param {string} [file]
 * @returns {Promise<{counts: {orders: number, sells: number, pendingBuy: number}} | {missing: true} | {unreadable: true}>}
 */
const readDcaStateCountsAsync = async (file) => {
  if (!file) return { unreadable: true };
  let st;
  try {
    st = await fsPromises.lstat(file, { bigint: true });
  } catch (error) {
    stateCountsCache.delete(file);
    return error?.code === 'ENOENT' ? { missing: true } : { unreadable: true };
  }
  if (!st.isFile()) {
    stateCountsCache.delete(file);
    return { unreadable: true };
  }
  const signature = formatStatSignature(st);
  const cached = stateCountsCache.get(file);
  if (cached && cached.signature === signature) {
    touchCache(stateCountsCache, file, cached);
    return { counts: cached.counts };
  }
  stateCountsCache.delete(file);
  try {
    const state = JSON.parse(await fsPromises.readFile(file, 'utf8'));
    if (!Array.isArray(state?.orders) || state.orders.some((/** @type {any} */ order) =>
      !order || typeof order !== 'object' || !orderStatuses.has(order.status))) {
      return { unreadable: true };
    }
    const counts = countLegacyDcaRecords(state);
    setBoundedCache(stateCountsCache, file, { signature, counts });
    return { counts };
  } catch (error) {
    stateCountsCache.delete(file);
    return error?.code === 'ENOENT' ? { missing: true } : { unreadable: true };
  }
};

/**
 * Async, stat-cached counterpart of `inventoryLegacyDca` for gateway GET routes.
 * Preserves config order, exact entry shape, and `unreadable: true` fault isolation.
 * @param {{
 *   configuredFunds?: Fund[],
 *   stateFile?: typeof stateFilePath,
 *   describeIntents?: (exchange: string, pair: string) => Array<any> | Promise<Array<any>>,
 *   concurrency?: number,
 * }} [options]
 * @returns {Promise<LegacyDcaEntry[]>}
 */
const inventoryLegacyDcaAsync = async ({
  configuredFunds = getConfiguredFunds(),
  stateFile = stateFilePath,
  describeIntents,
  concurrency = DEFAULT_INVENTORY_CONCURRENCY,
} = {}) => {
  if (configuredFunds.length === 0) return [];
  /** @type {(LegacyDcaEntry | null)[]} */
  const slots = new Array(configuredFunds.length).fill(null);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), configuredFunds.length);

  const inspectFund = async (/** @type {Fund} */ { exchange, pair }) => {
    const label = fundLabel(exchange, pair);
    let file;
    try {
      file = stateFile(exchange, pair);
    } catch {
      file = undefined;
    }
    if (!file) {
      return /** @type {LegacyDcaEntry} */ ({ exchange, pair, label, unreadable: /** @type {const} */ (true) });
    }
    const readPromise = readDcaStateCountsAsync(file);
    const placementsPromise = describeIntents ? null : readPlacementIntentCountAsync(exchange, pair);
    const read = await readPromise;
    if ('unreadable' in read) {
      if (placementsPromise) {
        try {
          await placementsPromise;
        } catch {
          // Ignore intent read failures when state.json is already unreadable.
        }
      }
      return /** @type {LegacyDcaEntry} */ ({ exchange, pair, label, unreadable: /** @type {const} */ (true) });
    }
    const counts = 'counts' in read ? read.counts : { orders: 0, sells: 0, pendingBuy: 0 };
    let placements = 0;
    try {
      placements = describeIntents
        ? (await describeIntents(exchange, pair)).filter(isDcaPlacementIntent).length
        : await /** @type {Promise<number>} */ (placementsPromise);
    } catch {
      placements = 0;
    }
    const entry = { exchange, pair, label, ...counts, placements };
    return hasLegacyDcaRecords(entry) ? entry : null;
  };

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < configuredFunds.length) {
      const idx = nextIndex++;
      slots[idx] = await inspectFund(configuredFunds[idx]);
    }
  }));

  /** @type {LegacyDcaEntry[]} */
  const entries = [];
  for (const entry of slots) {
    if (entry !== null) entries.push(entry);
  }
  return entries;
};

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

module.exports = { inspectDcaState, inventoryLegacyDca, inventoryLegacyDcaAsync, isSimpleDcaFlagSet, reportDcaDeprecation, stateFilePath };
