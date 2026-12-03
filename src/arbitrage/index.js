// @ts-check

const { createArbitrageService } = require('./arbitrage-service');
const { getArbitrageConfig, updateArbitrageConfig } = require('../config-utils');
const { monitorLifecycle } = require('../monitor-feature');
const registerRoutes = require('../routes/arbitrage-routes');

/** @returns {import('../gateway-features').GatewayFeature} */
const createFeature = ({ io, readJSON, writeJSON, DATA_DIR }) => {
  const service = createArbitrageService(io, { readJSON, writeJSON, DATA_DIR, getArbitrageConfig });
  return {
    name: 'arbitrage',
    room: 'arbitrage',
    routes: (app) => registerRoutes(app, { arbitrageService: service, getArbitrageConfig, updateArbitrageConfig }),
    ...monitorLifecycle('Arbitrage', service),
    health: () => null,
  };
};

module.exports = { createFeature };
