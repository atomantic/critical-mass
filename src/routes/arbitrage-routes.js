// @ts-check
/**
 * Cross-pair Arbitrage Monitor API routes.
 *
 * Read-only market monitoring: these endpoints report and configure alerts.
 * None of them can place, cancel or size an order.
 */

const { registerMonitorRoutes } = require('./route-utils');
const { validateConfigUpdate } = require('../schema-validate');
const { ARBITRAGE_CONFIG_SCHEMA } = require('../config/settings/arbitrage');

/**
 * @param {import('./route-utils').MonitorRouteRegistrar} app
 * @param {{arbitrageService: ReturnType<typeof import('../arbitrage/arbitrage-service').createArbitrageService>, getArbitrageConfig: () => {enabled?: boolean}, updateArbitrageConfig: (value: object) => unknown}} deps
 */
module.exports = (app, { arbitrageService, getArbitrageConfig, updateArbitrageConfig }) => {
  registerMonitorRoutes(app, '/api/arbitrage', arbitrageService, {
    name: 'Arbitrage',
    getConfig: getArbitrageConfig,
    updateConfig: updateArbitrageConfig,
    validateConfig: (body) => {
      const { value, errors } = validateConfigUpdate(ARBITRAGE_CONFIG_SCHEMA, body, { unknown: 'error' });
      if (errors.length) return { errors };
      if (!Object.keys(value).length) return { error: 'No settings to update' };
      if (value.quoteCurrencies) value.quoteCurrencies = [...new Set(value.quoteCurrencies)];
      return { value };
    },
    getAlertFilter: ({ status, type }) => ({
      ...(status === 'open' || status === 'closed' ? { status } : {}),
      ...(type === 'opportunity' || type === 'dislocation' ? { type } : {}),
    }),
    disabledPollError: 'Arbitrage monitor is disabled',
    stateSaveError: 'Config saved and monitor restarted, but alert state could not be written',
  });

  app.get('/api/arbitrage/snapshot', (req, res) => {
    const limit = Number.parseInt(String(req.query.routes ?? ''), 10);
    res.json({ success: true, ...arbitrageService.getSnapshot({ routesPerVenue: Number.isInteger(limit) && limit > 0 && limit <= 200 ? limit : 10 }) });
  });
};
