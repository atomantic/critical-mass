// @ts-check
/**
 * Shared Route Utilities
 *
 * Common helpers used across multiple route modules.
 */

const config = require('../config/config-utils');
const exchanges = require('../config/exchanges');
const { IPC_ERROR_CODE } = require('../ipc/ipc-protocol');
const { createContextLogger } = require('../logger');
const { scrubSecretText } = require('../gateway/ai-security');

const routeUtilsLogger = createContextLogger({ module: 'route-utils' });

/**
 * @param {number} status
 * @param {string} message
 * @param {Record<string, string>} [headers]
 */
const httpError = (status, message, headers) => Object.assign(new Error(message), { status }, headers && { headers });

/**
 * @param {import('express').Response} res
 * @param {string[]} errors
 */
const sendValidationErrors = (res, errors) =>
  res.status(400).json({ success: false, error: errors.join('; '), errors });

/**
 * Look up the IPC client for a given exchange. Throws if not found
 * (prevents silent fallback to the wrong exchange).
 * @param {Object} exchangeIPCMap
 * @param {string} exchange
 * @returns {Object}
 */
const getIPC = (exchangeIPCMap, exchange) => {
  const ipc = Object.hasOwn(exchangeIPCMap, exchange)
    ? exchangeIPCMap[exchange]
    : null;
  if (!ipc || typeof ipc.request !== 'function') {
    throw new Error(`No IPC client for exchange: ${exchange}`);
  }
  return ipc;
};

/**
 * Non-throwing variant of `getIPC` for call sites (route handlers) that need
 * a client-shaped fallback instead of a synchronous throw. The fallback
 * rejects on first use so the original "no IPC client" error still surfaces,
 * just deferred to the handler's async/await or `.catch`.
 * @param {Object} exchangeIPCMap
 * @param {string} exchange
 * @returns {{ request: (...args: unknown[]) => Promise<never> } | Object}
 */
const getSafeIPC = (exchangeIPCMap, exchange) => {
  try {
    return getIPC(exchangeIPCMap, exchange);
  } catch (err) {
    return { request: () => Promise.reject(err) };
  }
};

/**
 * Bind `getSafeIPC` to a route module's exchange->client map so handlers can
 * call `getIPC(exchange)` without re-declaring the closure.
 * @param {Object} exchangeIPCMap
 * @returns {(exchange: string) => Object}
 */
const createIPCResolver = (exchangeIPCMap) => (exchange) => getSafeIPC(exchangeIPCMap, exchange);

// ---------------------------------------------------------------------------
// Engine IPC failure contract
//
// A gateway->engine request can fail three ways, and each maps to one HTTP
// status (see IPC_ERROR_CODE in ipc-protocol.js):
//   - transport / timeout (or an untagged rejection, e.g. a missing client):
//       the engine is unreachable            -> 503 "Engine unavailable: ..."
//   - handler (the engine answered with an error reply; its handler threw):
//       the engine is healthy, the request blew up -> 500, scrubbed message
//       relayed to the authenticated operator (stack remains server-side)
//   - a resolved `{ success: false, ... }` domain reply:
//       the engine refused the request       -> its explicit `statusCode`, else 400
// The failure kind rides on `engineError`'s result under a non-enumerable
// symbol so it never reaches the JSON body or deepEqual comparisons.
// ---------------------------------------------------------------------------

const IPC_FAILURE_STATUS = Symbol('ipcFailureStatus');
const IPC_FAILURE_KIND = Symbol('ipcFailureKind');

/**
 * Turn a rejected IPC request into a `{ success: false, error }` result carrying
 * its HTTP status. Use as `ipc.request(...).catch(engineError)`.
 * @param {Error & {code?: string}} err
 * @returns {{success: false, error: string}}
 */
const engineError = (err) => {
  const handlerFailure = err?.code === IPC_ERROR_CODE.HANDLER;
  const safeMessage = scrubSecretText(err?.message).replace(/\r?\n\s*at\s[\s\S]*$/, '');
  if (handlerFailure) {
    routeUtilsLogger.error(`❌ Engine handler failed: ${err.message}`, { action: 'engine-handler-error', error: err.message });
  }
  /** @type {{success: false, error: string}} */
  const result = {
    success: false,
    error: handlerFailure
      ? `Engine error: ${safeMessage || 'Internal server error'}`
      : `Engine unavailable: ${err?.message}`,
  };
  Object.defineProperty(result, IPC_FAILURE_STATUS, { value: handlerFailure ? 500 : 503 });
  Object.defineProperty(result, IPC_FAILURE_KIND, {
    value: handlerFailure ? IPC_ERROR_CODE.HANDLER : (err?.code === IPC_ERROR_CODE.TIMEOUT ? IPC_ERROR_CODE.TIMEOUT : IPC_ERROR_CODE.TRANSPORT),
  });
  return result;
};

/**
 * Failure kind of a result produced by `engineError`, or null for an engine
 * domain reply.
 * @param {Object} result
 * @returns {string | null}
 */
const ipcFailureKind = (result) => result?.[IPC_FAILURE_KIND] ?? null;

/**
 * HTTP status and body for a failed engine result (see contract above).
 * @param {{success?: boolean, error?: string, statusCode?: unknown, message?: string}|null} result - `engineError` output or an engine `{success:false}` reply
 * @returns {{status: number, body: Object}}
 */
const ipcFailureResponse = (result) => {
  const tagged = result?.[IPC_FAILURE_STATUS];
  if (tagged) return { status: tagged, body: result };
  const explicit = result?.statusCode;
  return { status: typeof explicit === 'number' && Number.isInteger(explicit) && explicit >= 400 && explicit < 600 ? explicit : 400, body: result };
};

/**
 * Send the response for a failed engine result.
 * @template Reply
 * @param {{status: (code: number) => {json: (body: unknown) => Reply}}} res
 * @param {Parameters<typeof ipcFailureResponse>[0]} result
 */
const sendIpcFailure = (res, result) => {
  const { status, body } = ipcFailureResponse(result);
  if (body?.success === false && typeof body.error === 'string') return res.status(status).json(body);
  const error = typeof body?.error === 'string' ? body.error
    : typeof body?.message === 'string' ? body.message
      : 'Engine rejected the request';
  return res.status(status).json({ ...body, success: false, error });
};

/**
 * Wrap an async route handler so a thrown error or rejected promise is
 * forwarded to Express's error pipeline via `next(err)` — funneled into the
 * JSON error-handling middleware registered in src/gateway/gateway-app.js — instead of
 * becoming an unhandled rejection or falling through to Express's built-in
 * HTML error page (issue #530). Express 5 already forwards a rejected
 * handler promise to `next(err)` automatically, but wrapping keeps each
 * route's failure handling explicit at the call site rather than relying
 * solely on that framework behavior.
 * Returns the settled promise (always resolved, never rejected — a thrown
 * error is routed to `next` rather than propagated) so callers that await a
 * handler directly, such as route-level unit tests invoking it with a fake
 * `req`/`res`, still observe completion before making assertions.
 */
const asyncRoute = (handler) => (req, res, next) =>
  Promise.resolve()
    .then(() => handler(req, res, next))
    .catch(next);

/**
 * @typedef {import('express').Request & {fund: {exchange: string, pair: string}}} FundRequest
 */

/**
 * Require a configured fund before a handler can read state or dispatch work.
 * @param {(req: FundRequest, res: import('express').Response) => unknown} handler
 */
const fundRoute = (handler) => asyncRoute((req, res) => {
  const { exchange } = req.params;
  if (typeof exchange !== 'string' || !exchanges.some(({ name }) => exchange === name)) {
    return res.status(400).json({ success: false, error: `Unknown exchange: ${exchange}` });
  }

  const { pair, error } = config.resolveConfiguredPair(exchange, req.query?.pair);
  if (pair === null) return res.status(400).json({ success: false, error });

  return handler(Object.assign(req, { fund: { exchange, pair } }), res);
});

const MAX_PAGE_LIMIT = 500;

/**
 * Bounded paging for list endpoints. Always returns `{ limit, offset }`: a missing
 * or invalid `limit` falls back to `defaultLimit` (MAX_PAGE_LIMIT unless given) and
 * any limit is capped at MAX_PAGE_LIMIT, so an unpaged request is never unbounded.
 * @param {Object} query - Express req.query
 * @param {number} [defaultLimit] - limit used when the request sends none
 * @returns {{limit: number, offset: number}}
 */
const parsePaging = (query, defaultLimit = MAX_PAGE_LIMIT) => {
  const limit = parseInt(query?.limit, 10);
  const offset = parseInt(query?.offset, 10);
  return {
    limit: Number.isFinite(limit) && limit > 0 ? Math.min(limit, MAX_PAGE_LIMIT) : Math.min(defaultLimit, MAX_PAGE_LIMIT),
    offset: Number.isFinite(offset) && offset > 0 ? offset : 0,
  };
};

/**
 * The one paged-list envelope: `{ success, items, total, limit, offset }`.
 * @param {Array} all - the full list
 * @param {{limit: number, offset: number}} paging
 */
const pagedEnvelope = (all, paging) => {
  const items = all.slice(paging.offset, paging.offset + paging.limit);
  return { success: true, items, total: all.length, limit: paging.limit, offset: paging.offset };
};

/** @typedef {<Route extends string>(path: Route, ...handlers: import('express').RequestHandler<import('express-serve-static-core').RouteParameters<Route>>[]) => unknown} RegisterRoute */
/** @typedef {{get: RegisterRoute, put: RegisterRoute, post: RegisterRoute, delete: RegisterRoute, patch?: RegisterRoute}} RouteRegistrar */
/** @typedef {RouteRegistrar} MonitorRouteRegistrar */
/** @typedef {{value: object} | {errors: string[]} | {error: string}} MonitorConfigValidation */
/** @typedef {Pick<ReturnType<typeof import('../gateway/poll-monitor').createPollMonitor>, 'forcePoll'|'dismissAlert'|'dismissAllAlerts'|'clearAlerts'|'applyConfig'>
 *   & {getStatus: () => {alertRevision?: number, [key: string]: any}, getAlerts: (filter: Record<string, unknown>) => object[], getAlertRevision?: () => number, getAlertEpoch?: () => string}} MonitorRouteService */
/**
 * Register the alert, polling and configuration endpoints shared by the monitors.
 * @param {MonitorRouteRegistrar} app
 * @param {string} prefix
 * @param {MonitorRouteService} monitor
 * @param {object} options
 * @param {string} options.name
 * @param {() => ({enabled?: boolean} & Record<string, unknown>)} options.getConfig
 * @param {(value: object) => unknown} options.updateConfig
 * @param {(body: unknown, logger: ReturnType<typeof createContextLogger>) => MonitorConfigValidation | Promise<MonitorConfigValidation>} options.validateConfig
 * @param {(query: import('express').Request['query']) => Record<string, unknown>} options.getAlertFilter
 * @param {Record<string, () => (alert: import('../gateway/poll-monitor').Alert) => boolean>} [options.dismissScopes]
 * @param {(body: unknown) => {status: number, error: string}|null} [options.validateClear]
 * @param {(status: any) => object} [options.getPollResponse]
 * @param {string} [options.disabledPollError]
 * @param {string} options.stateSaveError
 */
const registerMonitorRoutes = (app, prefix, monitor, {
  name, getConfig, updateConfig, validateConfig, getAlertFilter, dismissScopes,
  getPollResponse = (status) => status, disabledPollError, stateSaveError, validateClear,
}) => {
  const routeLogger = (path) => createContextLogger({ module: `${name.toLowerCase()}-routes`, route: prefix + path });

  app.get(`${prefix}/status`, (req, res) => {
    res.json({ success: true, ...monitor.getStatus(), config: getConfig() });
  });

  app.get(`${prefix}/alerts`, (req, res) => {
    const alertRevision = typeof monitor.getAlertRevision === 'function'
      ? monitor.getAlertRevision()
      : monitor.getStatus?.()?.alertRevision;
    res.json({
      ...pagedEnvelope(monitor.getAlerts(getAlertFilter(req.query)), parsePaging(req.query)),
      ...(Number.isInteger(alertRevision) ? { alertRevision } : {}),
      ...(typeof monitor.getAlertEpoch === 'function' ? { alertEpoch: monitor.getAlertEpoch() } : {}),
    });
  });

  app.post(`${prefix}/poll`, asyncRoute(async (req, res) => {
    if (disabledPollError && !getConfig().enabled) {
      return res.status(409).json({ success: false, error: disabledPollError });
    }
    routeLogger('/poll').info(`ℹ️ ${name} force poll requested via API`, { action: 'force-poll' });
    await monitor.forcePoll();
    res.json({ success: true, ...getPollResponse(monitor.getStatus()) });
  }));

  app.post(`${prefix}/dismiss/:alertId`, (req, res) => {
    if (!monitor.dismissAlert(req.params.alertId)) return res.status(404).json({ success: false, error: 'Alert not found' });
    res.json({ success: true });
  });

  // Optional body `{ ids: string[] }` limits the batch to the alerts the caller shows,
  // or `{ scope: string }` dismisses a server-defined scope (e.g. `active-banner`).
  // Malformed `ids` or `scope` is refused rather than read as "dismiss everything".
  app.post(`${prefix}/dismiss-all`, (req, res) => {
    const hasIds = req.body?.ids !== undefined;
    if (hasIds && !(Array.isArray(req.body.ids) && req.body.ids.every((id) => typeof id === 'string'))) {
      return res.status(400).json({ success: false, error: 'ids must be an array of alert IDs' });
    }
    const hasScope = req.body?.scope !== undefined;
    if (hasScope && (!dismissScopes || typeof req.body.scope !== 'string' || !Object.hasOwn(dismissScopes, req.body.scope))) {
      return res.status(400).json({ success: false, error: 'Invalid dismiss scope' });
    }
    if (hasIds && hasScope) {
      return res.status(400).json({ success: false, error: 'Specify either ids or scope, not both' });
    }
    const selector = hasIds
      ? req.body.ids
      : hasScope
        ? dismissScopes[req.body.scope]()
        : undefined;
    res.json({ success: true, dismissed: monitor.dismissAllAlerts(selector) });
  });

  app.delete(`${prefix}/alerts`, (req, res) => {
    const rejected = validateClear?.(req.body);
    if (rejected) return res.status(rejected.status).json({ success: false, error: rejected.error });
    monitor.clearAlerts();
    routeLogger('/alerts').info(`ℹ️ ${name} alerts cleared via API`, { action: 'clear-alerts' });
    res.json({ success: true });
  });

  app.put(`${prefix}/config`, asyncRoute(async (req, res) => {
    const logger = routeLogger('/config');
    const validation = await validateConfig(req.body, logger);
    if ('errors' in validation) return sendValidationErrors(res, validation.errors);
    if ('error' in validation) return res.status(400).json({ success: false, error: validation.error });

    const { value } = validation;
    await updateConfig(value);
    try {
      monitor.applyConfig();
    } catch (err) {
      // The config is saved; only the alert state could not be written, so this is a success with a warning.
      logger.error(`❌ ${name} alert state could not be saved during restart: ${err.message}`, {
        action: 'update-config', error: err.message,
      });
      return res.json({ success: true, config: getConfig(), warning: `${stateSaveError}: ${err.message}` });
    }

    logger.info(`ℹ️ ${name} config updated via API`, { action: 'update-config', keys: Object.keys(value) });
    res.json({ success: true, config: getConfig() });
  }));
};

module.exports = { httpError, sendValidationErrors, parsePaging, pagedEnvelope, MAX_PAGE_LIMIT, fundRoute, getIPC, getSafeIPC, createIPCResolver, engineError, ipcFailureKind, ipcFailureResponse, sendIpcFailure, asyncRoute, registerMonitorRoutes };
