// @ts-check
/**
 * Sentinel Dashboard API Routes
 *
 * REST endpoints for the News Sentinel market event monitor.
 */

const { createContextLogger } = require('../logger');
const { validateEndpointUrl } = require('../url-validator');
const { registerMonitorRoutes } = require('./route-utils');
const { validateConfigUpdate, SENTINEL_CONFIG_SCHEMA, validateSentinelConfigUpdate } = require('../config-validator');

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

// Allowlist of top-level keys accepted by updateSentinelConfig.
// Sub-objects (aiClassification, keywords, feeds) are whitelisted as a unit
// and value-checked below by validateSentinelConfigUpdate (issue #687).
const SENTINEL_CONFIG_ALLOWED_KEYS = new Set([
  'enabled',
  'pollIntervalMs',
  'maxAlerts',
  'aiClassification',
  'feeds',
  'keywords',
]);

const validateConfig = async (body, logger) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Request body must be a JSON object' };
  }

  // Strip any keys not in the allowlist (mass-assignment defence).
  const sanitized = {};
  for (const key of Object.keys(body)) {
    if (SENTINEL_CONFIG_ALLOWED_KEYS.has(key)) {
      sanitized[key] = body[key];
    }
  }

  if (Object.keys(sanitized).length === 0) {
    return { error: `No recognised config keys. Allowed: ${[...SENTINEL_CONFIG_ALLOWED_KEYS].join(', ')}` };
  }

  // Value-validate every key before anything is persisted or looked up
  // (issue #687): flat fields (enabled/pollIntervalMs/maxAlerts) via the
  // shared schema, nested/array fields (aiClassification/feeds/keywords)
  // via the dedicated sub-validator. This runs before the SSRF loop below
  // so a non-array `feeds` is rejected outright instead of silently
  // skipping that check.
  const { errors: flatErrors } = validateConfigUpdate(SENTINEL_CONFIG_SCHEMA, sanitized);
  const { errors: nestedErrors } = validateSentinelConfigUpdate(sanitized);
  const validationErrors = [...flatErrors, ...nestedErrors];
  if (validationErrors.length > 0) {
    return { errors: validationErrors };
  }

  // SSRF guard (issue #215-A): validate every feed URL at config-write time,
  // not just before each poll fetch, so an unsafe URL never even lands in
  // config.json. The poller (feed-poller.js) re-validates before each fetch
  // too, since config can also be edited by hand outside this endpoint.
  if (Array.isArray(sanitized.feeds)) {
    for (const feed of sanitized.feeds) {
      if (!feed || typeof feed.url !== 'string') {
        return { error: 'Each feed requires a url string' };
      }
      const validation = await validateEndpointUrl(feed.url);
      if (!validation.valid) {
        logger.warn(`⚠️ Sentinel config rejected: unsafe feed url "${feed.url}": ${validation.error}`, {
          action: 'update-config',
          url: feed.url,
          error: validation.error,
        });
        return { error: `Feed URL "${feed.url}" is not allowed: ${validation.error}` };
      }
    }
  }

  return { value: sanitized };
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
