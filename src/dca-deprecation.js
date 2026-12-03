// @ts-check
// Inventory only: no exchange reconciliation or state writes.
const { lstatSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { getConfiguredFunds, getGlobalConfig } = require('./config-utils');
const { DATA_DIR } = require('./paths');
const { resolveFundPath } = require('./fund-paths');
const { log: writeLog } = require('./logger');
const { fundLabel } = require('./shared-utils');

const FOLLOW_UP = 'Verify open orders in the exchange and review Convert DCA before upgrading past the deprecation release.';
/** @typedef {{exchange: string, pair: string}} Fund */
/** @typedef {{label: string, file?: string}} Source */

const orderStatuses = new Set(['pending', 'awaiting_sell', 'sell_failed', 'filled', 'consolidated', 'migrated_to_regime']);

/** @param {string} exchange @param {string} pair */
const stateFilePath = (exchange, pair) => join(resolveFundPath(resolveFundPath(DATA_DIR, exchange), pair), 'state.json');

/** @typedef {{label: string, unreadable: true} | {label: string, unreadable?: false, legacyCount: number, sellCount: number, pendingBuy: number}} Result */

/** @param {Source[]} sources */
function inspectDcaState(sources) {
  return sources.flatMap(/** @returns {Result[]} */ ({ label, file }) => {
    if (!file) return [{ label, unreadable: true }];
    try {
      if (!lstatSync(file).isFile()) return [{ label, unreadable: true }];
      const state = JSON.parse(readFileSync(file, 'utf8'));
      if (!Array.isArray(state?.orders) || state.orders.some((/** @type {any} */ order) =>
        !order || typeof order !== 'object' || !orderStatuses.has(order.status))) {
        throw new Error('Invalid DCA orders');
      }
      const legacy = state.orders.filter((/** @type {import('./types').TrackedOrder} */ order) =>
        !order.consolidatedInto && ['pending', 'awaiting_sell', 'sell_failed', 'filled'].includes(order.status));
      const sells = new Set(state.orders
        .filter((/** @type {import('./types').TrackedOrder} */ order) => order.status === 'pending' && order.orderId && !order.consolidatedInto)
        .map((/** @type {import('./types').TrackedOrder} */ order) => order.orderId));
      if (state.fibActiveSellOrderId) sells.add(state.fibActiveSellOrderId);
      const pendingBuy = state.pendingDcaBuy == null ? 0 : 1;
      if (legacy.length || sells.size || pendingBuy) {
        return [{ label, legacyCount: legacy.length, sellCount: sells.size, pendingBuy }];
      }
      return [];
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      return [{ label, unreadable: true }];
    }
  });
}

/** @param {{configuredFunds?: Fund[], enabled?: boolean, stateFile?: typeof stateFilePath, log?: typeof writeLog}} [options] */
const reportDcaDeprecation = ({
  configuredFunds = getConfiguredFunds(),
  enabled = getGlobalConfig().simpleDcaEnabled,
  stateFile = stateFilePath,
  log = writeLog,
} = {}) => {
  if (enabled) {
    log('WARN', 'Simple DCA is deprecated for one release. The scheduler, Backtest, Optimizer and legacy CLI still work. ' + FOLLOW_UP);
  }
  const sources = configuredFunds.map(({ exchange, pair }) => {
    const label = fundLabel(exchange, pair);
    try {
      return { label, file: stateFile(exchange, pair) };
    } catch {
      return { label };
    }
  });
  for (const item of inspectDcaState(sources)) {
    if (!('legacyCount' in item)) {
      log('WARN', `[${item.label}] Could not inventory the local Simple DCA state. Check it and the exchange before upgrading past the deprecation release.`);
    } else {
      log('WARN', `[${item.label}] Simple DCA is deprecated: ${item.legacyCount} unconverted order record(s), ${item.sellCount} locally tracked open sell(s), ${item.pendingBuy} buy(s) awaiting recovery. Counts are not exchange-confirmed. ${FOLLOW_UP}`);
    }
  }
};

module.exports = { inspectDcaState, reportDcaDeprecation, stateFilePath };
