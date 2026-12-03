// @ts-check
// Startup-only inventory; never reconciles with an exchange or changes fund state.
const { readFileSync } = require('node:fs');
const { getConfiguredFunds, getGlobalConfig } = require('./config-utils');
const { getStateFile } = require('./fund-state-storage');
const { log: writeLog } = require('./logger');
const { fundLabel } = require('./shared-utils');

const FOLLOW_UP = 'Verify open orders in the exchange and review Convert DCA before upgrading past the deprecation release.';

/** Report persisted DCA activity even if the scheduler is disabled. */
const reportDcaDeprecation = ({
  configuredFunds = getConfiguredFunds(),
  enabled = getGlobalConfig().simpleDcaEnabled,
  stateFile = getStateFile,
  log = writeLog,
} = {}) => {
  if (enabled) {
    log('WARN', 'Simple DCA is deprecated for one release. The scheduler, Backtest, Optimizer and legacy CLI still work. ' + FOLLOW_UP);
  }
  for (const { exchange, pair } of configuredFunds) {
    const label = fundLabel(exchange, pair);
    try {
      const state = JSON.parse(readFileSync(stateFile(exchange, pair), 'utf8'));
      if (!Array.isArray(state?.orders) || state.orders.some((/** @type {unknown} */ order) => !order || typeof order !== 'object')) {
        throw new Error('Invalid DCA orders');
      }
      const legacy = state.orders.filter((/** @type {import('./types').TrackedOrder} */ order) =>
        !order.consolidatedInto && ['pending', 'awaiting_sell', 'sell_failed', 'filled'].includes(order.status));
      const sells = new Set(legacy
        .filter((/** @type {import('./types').TrackedOrder} */ order) => order.status === 'pending' && order.orderId)
        .map((/** @type {import('./types').TrackedOrder} */ order) => order.orderId));
      if (state.fibActiveSellOrderId) sells.add(state.fibActiveSellOrderId);
      const pendingBuy = state.pendingDcaBuy?.orderId ? 1 : 0;
      if (legacy.length || sells.size || pendingBuy) {
        log('WARN', `[${label}] Simple DCA is deprecated: ${legacy.length} unconverted order record(s), ${sells.size} locally tracked open sell(s), ${pendingBuy} buy(s) awaiting recovery. Counts are not exchange-confirmed. ${FOLLOW_UP}`);
      }
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      log('WARN', `[${label}] Could not inventory the local Simple DCA state. Check it and the exchange before upgrading past the deprecation release.`);
    }
  }
};

module.exports = { reportDcaDeprecation };
