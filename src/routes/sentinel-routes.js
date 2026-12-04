// @ts-check
/**
 * Sentinel Dashboard API Routes
 *
 * REST endpoints for the News Sentinel market event monitor.
 */

const { createContextLogger } = require('../logger');
const { checkHttpUrl } = require('../bounded-fetch');
const { registerMonitorRoutes } = require('./route-utils');
const { validateConfigUpdate } = require('../schema-validate');
const { SENTINEL_CONFIG_SCHEMA } = require('../config-settings/sentinel');

/**
 * Context logger for the Sentinel routes. Sentinel watches news feeds rather
 * than a market, so no exchange/pair exists to attach — `route` identifies the
 * endpoint the operator hit.
 * @param {string} route - Express route pattern being served
 * @returns {{info: (message: string, data?: Object) => void, warn: (message: string, data?: Object) => void, error: (message: string, data?: Object) => void}} Context logger
 */
const sentinelRouteLogger = (route) => createContextLogger({
  module: 'sentinel-routes',
  route,
});

const validateConfig = (body, logger) => {
  const { value, errors } = validateConfigUpdate(SENTINEL_CONFIG_SCHEMA, body, { unknown: 'error' });
  if (errors.length > 0) return { errors };
  if (Object.keys(value).length === 0) return { error: 'No settings to update' };

  // Reject unusable feed URLs at write time. The poller bounds redirects,
  // size and time at fetch time; local and LAN feeds are allowed.
  for (const feed of value.feeds ?? []) {
    const parsed = URL.parse(feed.url);
    const problem = parsed ? checkHttpUrl(parsed) : 'must be a valid URL';
    if (problem) {
      logger.warn(`⚠️ Sentinel config rejected: unusable feed url "${feed.url}": ${problem}`, {
        action: 'update-config',
        url: feed.url,
        error: problem,
      });
      return { error: `Feed URL "${feed.url}" is not allowed: ${problem}` };
    }
  }

  return { value };
};

/**
 * @param {import('./route-utils').MonitorRouteRegistrar} app
 * @param {{sentinelService: ReturnType<typeof import('../sentinel/sentinel-service').createSentinelService>, getSentinelConfig: () => {enabled?: boolean}, updateSentinelConfig: (value: object) => void}} deps
 */
module.exports = (app, { sentinelService, getSentinelConfig, updateSentinelConfig }) => {
  registerMonitorRoutes(app, '/api/sentinel', sentinelService, {
    name: 'Sentinel',
    getConfig: getSentinelConfig,
    updateConfig: updateSentinelConfig,
    validateConfig,
    getAlertFilter: ({ severity }) => severity ? { severity } : {},
    // Feed acquisition can fail even when the force-poll request completes.
    getPollResponse: (status) => ({ acquisition: status.feedState, ...status }),
    disabledPollError: 'Sentinel is disabled',
    stateSaveError: 'Config saved and Sentinel restarted, but its alert state could not be written',
  });

  app.post('/api/sentinel/start', (req, res) => {
    sentinelService.start();
    sentinelRouteLogger('/api/sentinel/start').info('ℹ️ Sentinel started via API', { action: 'start' });
    res.json({ success: true });
  });

  app.post('/api/sentinel/stop', (req, res) => {
    sentinelService.stop();
    sentinelRouteLogger('/api/sentinel/stop').info('ℹ️ Sentinel stopped via API', { action: 'stop' });
    res.json({ success: true });
  });
};
