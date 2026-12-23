// @ts-check

const { createSentinelService } = require('./sentinel-service');
const { getSentinelConfig, updateSentinelConfigAsync } = require('../config/config-utils');
const { monitorLifecycle } = require('../gateway/monitor-feature');
const registerRoutes = require('../routes/sentinel-routes');

const summarizeSentinel = (s) => ({
  status: !s.running ? 'stopped'
    : (s.feedState === 'unavailable' || s.feedState === 'degraded') ? 'degraded' : 'ok',
  running: s.running,
  activeAlerts: s.activeAlerts || 0,
  lastPollAt: s.lastPollAt || null,
  feedState: s.feedState,
  enabledFeeds: s.enabledFeeds,
  failedFeeds: s.failedFeeds,
  lastSuccessfulFetchAt: s.lastSuccessfulFetchAt,
});

/** @returns {import('../gateway/gateway-features').GatewayFeature} */
const createFeature = ({ io, readJSON, writeJSON, asyncJsonWriter, DATA_DIR, providers }) => {
  const service = createSentinelService(io, { readJSON, writeJSON, asyncJsonWriter, DATA_DIR, providers, getSentinelConfig });
  return {
    name: 'sentinel',
    room: 'sentinel',
    routes: (app) => registerRoutes(app, { sentinelService: service, getSentinelConfig, updateSentinelConfig: updateSentinelConfigAsync }),
    ...monitorLifecycle('Sentinel', service),
    health: () => summarizeSentinel(service.getStatus()),
  };
};

module.exports = { createFeature, summarizeSentinel };
