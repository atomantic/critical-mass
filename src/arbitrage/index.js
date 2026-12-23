// @ts-check

const { createArbitrageService } = require('./arbitrage-service');
const { getArbitrageConfig, updateArbitrageConfigAsync } = require('../config/config-utils');
const { monitorLifecycle } = require('../gateway/monitor-feature');
const registerRoutes = require('../routes/arbitrage-routes');

/** @returns {import('../gateway/gateway-features').GatewayFeature} */
const createFeature = ({ io, readJSON, writeJSON, asyncJsonWriter, DATA_DIR }) => {
  const service = createArbitrageService(io, { readJSON, writeJSON, asyncJsonWriter, DATA_DIR, getArbitrageConfig });
  return {
    name: 'arbitrage',
    room: 'arbitrage',
    routes: (app) => registerRoutes(app, { arbitrageService: service, getArbitrageConfig, updateArbitrageConfig: updateArbitrageConfigAsync }),
    ...monitorLifecycle('Arbitrage', service),
    health: () => null,
  };
};

module.exports = { createFeature };
