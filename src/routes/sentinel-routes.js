// @ts-check
/**
 * Sentinel Dashboard API Routes
 *
 * REST endpoints for the News Sentinel market event monitor.
 */

const { createContextLogger } = require('../logger');
const { validateEndpointUrl } = require('../url-validator');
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

const validateConfig = async (body, logger) => {
  const { value, errors } = validateConfigUpdate(SENTINEL_CONFIG_SCHEMA, body, { unknown: 'error' });
  if (errors.length > 0) return { errors };
  if (Object.keys(value).length === 0) return { error: 'No settings to update' };

  // SSRF guard (issue #215-A): validate every feed URL at config-write time,
  // not just before each poll fetch, so an unsafe URL never even lands in
  // config.json. The poller (feed-poller.js) re-validates before each fetch
  // too, since config can also be edited by hand outside this endpoint.
  for (const feed of value.feeds ?? []) {
    const validation = await validateEndpointUrl(feed.url, { allowPrivate: feed.allowPrivate === true });
    if (!validation.valid) {
      logger.warn(`⚠️ Sentinel config rejected: unsafe feed url "${feed.url}": ${validation.error}`, {
        action: 'update-config',
        url: feed.url,
        error: validation.error,
      });
      return { error: `Feed URL "${feed.url}" is not allowed: ${validation.error}` };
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
