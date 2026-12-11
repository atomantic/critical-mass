// @ts-check
/**
 * Sentinel Dashboard API Routes
 *
 * REST endpoints for the News Sentinel market event monitor.
 */

const { checkHttpUrl } = require('../bounded-fetch');
const { registerMonitorRoutes } = require('./route-utils');
const { validateConfigUpdate } = require('../schema-validate');
const { SENTINEL_CONFIG_SCHEMA } = require('../config/settings/sentinel');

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
 * @param {{sentinelService: import('./route-utils').MonitorRouteService, getSentinelConfig: () => ({enabled?: boolean} & Record<string, unknown>), updateSentinelConfig: (value: object) => unknown}} deps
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
};
