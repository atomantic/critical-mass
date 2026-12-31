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
 * @returns {{severity?: string, severities?: string[], activeOnly?: boolean, dismissed?: boolean, q?: string, source?: string, category?: string}}
 */
const parseAlertFilter = (query = {}) => {
  /** @type {{severity?: string, severities?: string[], activeOnly?: boolean, dismissed?: boolean, q?: string, source?: string, category?: string}} */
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

  const q = firstQueryString(query?.q);
  if (q) filter.q = q;

  const source = firstQueryString(query?.source);
  if (source) filter.source = source;

  const category = firstQueryString(query?.category);
  if (category) filter.category = category;

  return filter;
};

// The dashboard supplies the exact cohort the operator confirmed. Validate
// it in the same synchronous route turn as the clear to avoid deleting a
// newly changed history under an older confirmation. Preserve legacy callers
// that explicitly clear everything without a confirmation body.
/** @param {import('./route-utils').MonitorRouteService} monitor @param {any} body */
const validateConfirmedClear = (monitor, body) => {
  if (body == null || (typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 0)) return null;
  const invalid = { status: 400, error: 'Invalid alert clear confirmation' };
  if (typeof body !== 'object' || Array.isArray(body)) return invalid;
  const { expectedTotal, expectedUndismissed, expectedRevision, expectedEpoch, expectedIds } = body;
  if (!Number.isSafeInteger(expectedTotal) || expectedTotal < 0
    || !Number.isSafeInteger(expectedUndismissed) || expectedUndismissed < 0 || expectedUndismissed > expectedTotal
    || (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0))
    || (expectedEpoch !== undefined && (typeof expectedEpoch !== 'string' || !expectedEpoch))
    || ((expectedRevision === undefined) !== (expectedEpoch === undefined))
    || (expectedIds !== undefined && (!Array.isArray(expectedIds) || expectedIds.length !== expectedTotal
      || expectedIds.some(id => typeof id !== 'string') || new Set(expectedIds).size !== expectedTotal))
    || (expectedRevision === undefined && expectedIds === undefined)) return invalid;
  const current = monitor.getStatus();
  const conflict = { status: 409, error: 'Alerts changed since confirmation. Cancel and review the current count before clearing them.' };
  if (current.totalAlerts !== expectedTotal || current.undismissedAlerts !== expectedUndismissed
    || (expectedRevision !== undefined && (current.alertRevision !== expectedRevision || current.alertEpoch !== expectedEpoch))) return conflict;
  if (expectedIds !== undefined) {
    const actual = monitor.getAlerts({});
    const ids = new Set(expectedIds);
    const actualIds = new Set(actual.map(alert => /** @type {{id?: unknown}} */ (alert).id));
    if (actual.length !== expectedTotal || actualIds.size !== expectedTotal
      || [...actualIds].some(id => !ids.has(id))) return conflict;
  }
  return null;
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
    validateClear: (body) => validateConfirmedClear(sentinelService, body),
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
