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
const { isActiveSentinelAlert } = require('../../shared/sentinel-alert-window.mjs');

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
      logger.warn(`⚠️ Sentinel config rejected: unusable feed ${feed.name}: ${problem}`, {
        action: 'update-config',
        feed: feed.name,
        error: problem,
      });
      return { error: `Feed URL "${feed.url}" is not allowed: ${problem}` };
    }
  }

  return { value };
};

const VALID_ALERT_SEVERITIES = new Set(['critical', 'warning', 'info']);

/**
 * Extract a single string value from an Express query parameter without throwing on objects/arrays.
 * @param {unknown} value
 * @returns {string}
 */
const firstQueryString = (value) => {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0].trim();
  return '';
};

/**
 * Parse optional Sentinel alert query filters while ignoring malformed inputs cleanly.
 * @param {import('express').Request['query']} [query]
 * @returns {{severity?: string, severities?: string[], activeOnly?: boolean, dismissed?: boolean}}
 */
const parseAlertFilter = (query = {}) => {
  /** @type {{severity?: string, severities?: string[], activeOnly?: boolean, dismissed?: boolean}} */
  const filter = {};
  if (typeof query?.severity === 'string' && query.severity) {
    filter.severity = query.severity;
  }

  if (query?.severities !== undefined) {
    const rawValues = Array.isArray(query.severities) ? query.severities : [query.severities];
    const parsed = [...new Set(
      rawValues
        .filter((entry) => typeof entry === 'string')
        .flatMap((entry) => entry.split(','))
        .map((entry) => entry.trim().toLowerCase())
        .filter((entry) => VALID_ALERT_SEVERITIES.has(entry)),
    )];
    if (parsed.length > 0) filter.severities = parsed;
  }

  const activeOnly = firstQueryString(query?.activeOnly).toLowerCase();
  if (activeOnly === 'true') filter.activeOnly = true;

  const dismissed = firstQueryString(query?.dismissed).toLowerCase();
  if (dismissed === 'false') filter.dismissed = false;
  else if (dismissed === 'true') filter.dismissed = true;

  return filter;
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
    getAlertFilter: parseAlertFilter,
    dismissScopes: {
      'active-banner': () => {
        const now = Date.now();
        return (alert) => isActiveSentinelAlert(alert, now)
          && (alert.severity === 'critical' || alert.severity === 'warning');
      },
    },
    // Feed acquisition can fail even when the force-poll request completes.
    getPollResponse: (status) => ({ acquisition: status.feedState, ...status }),
    disabledPollError: 'Sentinel is disabled',
    stateSaveError: 'Config saved and Sentinel restarted, but its alert state could not be written',
  });
};
