// @ts-check
/**
 * Regime Engine API Routes (Gateway Proxy)
 *
 * Forwards regime engine commands and queries to the Coinbase engine
 * process via IPC WebSocket. The config read stays local (file-based); fund
 * config writes go through PUT /api/:exchange/config.
 */

const config = require('../config/config-utils');
const exchanges = require('../config/exchanges');
const { validateConfigUpdate } = require('../schema-validate');
const { REGIME_FIELD_RULES } = require('../../shared/regime-fields.mjs');
const { buildClientConfig } = require('./config-update');
const { resolvePlacementIntentAsync } = require('../storage/placement-intent-storage');
const { buildStoppedRegimeStatus } = require('../regime/regime-status');
const { createContextLogger } = require('../logger');
const { parseFiniteNumber, readBooleanFlag } = require('../shared-utils');
const { isRequestObject, parseSellImport, parseBuyImport, parsePairImport, parseDismissFills, parseTradeIdPayload, parseRetryRecovery } = require('../ledger/manual-trade-input');
const { parseFillsQuery, parseAggregateQuery } = require('../ledger/transactions-regime-query');
const {
  CSV_HEADER_LINE, formatFillCsvRow, parseExportQuery, buildExportFilename,
  resolveExportValuationPrice, applyPinnedHoldbackToRow,
} = require('../ledger/transactions-export');
const {
  asyncRoute, createIPCResolver, fundRoute, engineError, ipcFailureKind, ipcFailureResponse, sendIpcFailure,
} = require('./route-utils');
const { IPC_CHANNELS, IPC_ERROR_CODE } = require('../ipc/ipc-protocol');
const { LADDER_WAIT_MS, FILL_DRAIN_MS } = require('../engine/engine-locks');

/**
 * IPC deadlines for commands whose engine-side work is a sequence of exchange
 * calls, far beyond the 10s request default (ipc-protocol.js). A deadline the
 * operation outlives is worse than a long wait: the gateway reports "Engine
 * unavailable" while the engine keeps working, so the operator retries and
 * the engine queues the same sweep a second time (withLadderLock).
 *
 * - Ladder sweeps (rebuild, cancel, reset-cycle) cancel every rung in turn —
 *   each with up to three verified cancel attempts and 1s polls — then place
 *   the new rungs. Their lock wait is bounded by LADDER_WAIT_MS; the sweep
 *   itself finishes well inside the same budget (engine-locks.js).
 * - Start runs startup reconciliation against the exchange for every open
 *   order; stop drains in-flight fills for up to FILL_DRAIN_MS, flushes state
 *   and ledger, then starts the standalone market-data service (candle fetch).
 *   The 50s on top of the fill drain covers that handover on a paced exchange
 *   REST queue.
 */
const LADDER_SWEEP_TIMEOUT_MS = LADDER_WAIT_MS;
const LIFECYCLE_TIMEOUT_MS = FILL_DRAIN_MS + 50_000;
// Verified TP cancellation and replacement can exceed the default IPC deadline.
const BODY_TP_REPLACE_TIMEOUT_MS = 60_000;
// Cap concurrent bulk lifecycle calls per exchange so startup reconciliation
// and fill drain do not saturate exchange REST rate limits.
const BULK_EXCHANGE_CONCURRENCY = 2;
/** @type {Record<string, string>} */
const BULK_ACTION_CHANNELS = {
  start: IPC_CHANNELS.REGIME_START,
  stop: IPC_CHANNELS.REGIME_STOP,
  reopen: IPC_CHANNELS.REGIME_REOPEN,
};

const VALID_REOPEN_LIFECYCLES = new Set(['draining', 'closed']);

/**
 * Parse and validate an optional `expectedLifecycle` precondition for reopen.
 * @param {unknown} raw
 * @returns {{ value: string|null, error: string|null }}
 */
const parseExpectedLifecycle = (raw) => {
  if (raw === undefined || raw === null) return { value: null, error: null };
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!VALID_REOPEN_LIFECYCLES.has(trimmed)) {
    return { value: null, error: "expectedLifecycle must be 'draining' or 'closed'" };
  }
  return { value: trimmed, error: null };
};

/**
 * Parse and validate an optional `expectedDryRun` boolean precondition.
 * @param {unknown} raw
 * @returns {{ value: boolean|null, error: string|null }}
 */
const parseExpectedDryRun = (raw) => {
  if (raw === undefined || raw === null) return { value: null, error: null };
  if (typeof raw !== 'boolean') {
    return { value: null, error: 'expectedDryRun must be a boolean' };
  }
  return { value: raw, error: null };
};

/**
 * Create a per-exchange FIFO concurrency limiter shared across concurrent bulk
 * requests and single-fund lifecycle operations on the same gateway instance.
 * Transfers slots directly to the next queued waiter so active count never
 * exceeds `maxConcurrent` across microtask boundaries.
 * @param {number} maxConcurrent
 */
const createExchangeLimiter = (maxConcurrent) => {
  const limit = Math.max(1, maxConcurrent);
  /** @type {Map<string, { active: number, queue: Array<() => void> }>} */
  const buckets = new Map();

  /**
   * @template T
   * @param {string} exchange
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  const run = async (exchange, task) => {
    let bucket = buckets.get(exchange);
    if (!bucket) {
      bucket = { active: 0, queue: [] };
      buckets.set(exchange, bucket);
    }
    if (bucket.active >= limit) {
      await new Promise((resolve) => {
        bucket.queue.push(() => resolve(undefined));
      });
    } else {
      bucket.active += 1;
    }
    try {
      return await task();
    } finally {
      const next = bucket.queue.shift();
      if (next) {
        next();
      } else {
        bucket.active -= 1;
        if (bucket.active === 0) buckets.delete(exchange);
      }
    }
  };

  return { run };
};

/**
 * A DCA import (convert-dca, preview:false) rewrites state.json, the fill
 * ledger and regime state in one synchronous step (issue #2100), which on a
 * long ledger can outlast the default IPC deadline. The engine gets an earlier
 * deadline that prevents a rewrite from starting after the gateway times out
 * waiting for the result.
 */
const CONVERT_DCA_TIMEOUT_MS = 50_000;
const CONVERT_DCA_DEADLINE_MARGIN_MS = 10_000;

/**
 * Context logger for the regime routes. Every endpoint here is fund-scoped, so
 * exchange and pair are real context; `route` names the endpoint.
 * @param {string} [exchange] - Exchange the request targets
 * @param {string} [pair] - Fund pair the request targets
 * @param {string} [route] - Express route pattern being served
 * @returns {{info: (message: string, data?: Object) => void, warn: (message: string, data?: Object) => void, error: (message: string, data?: Object) => void}} Context logger
 */
const regimeLogger = (exchange, pair, route) => createContextLogger({
  module: 'regime-routes',
  exchange,
  pair,
  route,
});

/**
 * Read-only status synthesized from disk for when the engine IPC is dead.
 * Delegates to the shared stopped/offline status synthesizer (issue #357),
 * which re-derives P&L from the cached fill ledger and falls back to the
 * ledger's last fill price for `market.lastPrice` when there's no live
 * price to report — the same enrichment the engine's own IPC handler and
 * the realtime stream produce.
 *
 * Returns null when there's no persisted state to fall back on, so a true
 * IPC outage (e.g., first-time fund or broken connection with no saved
 * data) still surfaces as 503 rather than masking as a stopped engine.
 * `health.mode: 'ENGINE_DOWN'` (vs. the engine's own `'STOPPED'`) tells the
 * dashboard this is an unreachable engine, not a clean operator stop, so
 * the operator doesn't take an unsafe control action against a process
 * that may still be running.
 */
const buildOfflineStatus = (exchange, pair) => buildStoppedRegimeStatus(exchange, pair, {
  mode: 'ENGINE_DOWN',
  requireExistingState: true,
});

const REJECT = Symbol('rejectRequest');
/** Payload-builder result that answers 400 with `message` instead of calling the engine. */
const rejectRequest = (message) => ({ [REJECT]: message });

/** @param {unknown} bodyId */
const trimBodyId = (bodyId) => typeof bodyId === 'string' ? bodyId.trim() : '';

const validatedPayload = (parse, getPayload = (req) => req.body) => (req) => {
  const { payload, error } = parse(getPayload(req));
  return error ? rejectRequest(error) : payload;
};

const LADDER_SETTINGS = Object.fromEntries(
  ['ladderMaxAthDropPct', 'ladderMinSpacingPct', 'ladderSpacingMode', 'ladderSizeMode', 'maxCycleBuys']
    .map(key => [key, REGIME_FIELD_RULES[key]])
);

const ladderSettingsPayload = (input) => {
  const { value, errors } = validateConfigUpdate(LADDER_SETTINGS, input, { unknown: 'error' });
  return errors.length ? rejectRequest(errors.join('. ')) : Object.keys(value).length ? { settings: value } : {};
};

/**
 * Ladder settings plus an optional one-off target floor (`floorPrice`, never saved).
 * @param {Record<string, unknown>} input
 * @param {unknown} floorRaw - query string or JSON number; undefined when absent
 */
const ladderPayload = (input, floorRaw) => {
  const payload = ladderSettingsPayload(input);
  if (floorRaw === undefined || REJECT in payload) return payload;
  const floorPrice = typeof floorRaw === 'number' ? floorRaw
    : typeof floorRaw === 'string' && floorRaw.trim() ? Number(floorRaw) : NaN;
  return Number.isFinite(floorPrice) && floorPrice > 0
    ? { ...payload, floorPrice }
    : rejectRequest('floorPrice must be a positive number');
};

/**
 * Check whether an HTTP response stream can no longer accept writes.
 * @param {any} res
 * @returns {boolean}
 */
const isResponseClosed = (res) => Boolean(res.destroyed || res.writableEnded || res.closed);

/**
 * Write a chunk to an HTTP response stream, awaiting `'drain'` (or aborting on
 * `'close'`/`'error'`) when `res.write()` signals backpressure.
 * @param {any} res
 * @param {string} chunk
 * @returns {Promise<boolean>}
 */
const writeStreamChunk = (res, chunk) => {
  if (isResponseClosed(res)) return Promise.resolve(false);
  if (!chunk) return Promise.resolve(true);
  if (res.write(chunk)) return Promise.resolve(true);
  if (isResponseClosed(res)) return Promise.resolve(false);
  if (typeof res.once !== 'function') return Promise.resolve(true);
  const removeListener = typeof res.off === 'function'
    ? res.off.bind(res)
    : (typeof res.removeListener === 'function' ? res.removeListener.bind(res) : null);
  return new Promise((resolve) => {
    const cleanup = () => {
      if (!removeListener) return;
      removeListener('drain', onDrain);
      removeListener('close', onAbort);
      removeListener('error', onAbort);
    };
    const onDrain = () => {
      cleanup();
      resolve(!isResponseClosed(res));
    };
    const onAbort = () => {
      cleanup();
      resolve(false);
    };
    res.once('drain', onDrain);
    res.once('close', onAbort);
    res.once('error', onAbort);
  });
};

/**
 * @param {Pick<import('./route-utils').RouteRegistrar, 'get'|'post'|'delete'>} app
 * @param {{exchangeIPCMap: Object}} deps
 */
module.exports = (app, deps) => {
  const { exchangeIPCMap } = deps;
  const getIPC = createIPCResolver(exchangeIPCMap);
  const lifecycleLimiter = createExchangeLimiter(BULK_EXCHANGE_CONCURRENCY);

  /**
   * Build the handler for a route that forwards one request to the engine over
   * IPC and relays the reply. A resolved `{success:false}` reply or a failed
   * request is answered through `sendIpcFailure` (503 unreachable, 500 engine
   * handler threw, else the reply's `statusCode` or 400).
   *
   * @param {string} channel - IPC_CHANNELS entry
   * @param {Object} [options]
   * @param {number} [options.timeoutMs] - IPC deadline; omitted keeps the client default
   * @param {(req: import('express').Request) => any} [options.payload] - Builds the IPC payload;
   *   return `rejectRequest(message)` to answer 400 without calling the engine
   * @param {(ctx: {exchange: string, pair: string}, payload: any) => void} [options.onSuccess] - Runs before the reply is sent
   * @param {boolean} [options.limitByExchange] - Share the per-exchange lifecycle concurrency cap
   */
  const proxyRegime = (channel, { timeoutMs, payload = () => ({}), onSuccess, limitByExchange = false } = {}) => fundRoute(async (req, res) => {
    const { exchange, pair } = req.fund;
    const body = payload(req);
    if (body?.[REJECT]) return res.status(400).json({ success: false, error: body[REJECT] });
    const timeoutArgs = timeoutMs === undefined ? [] : [timeoutMs];
    const send = () => getIPC(exchange).request(channel, body, exchange, pair, ...timeoutArgs).catch(engineError);
    const result = limitByExchange ? await lifecycleLimiter.run(exchange, send) : await send();
    if (!result.success) return sendIpcFailure(res, result);
    if (onSuccess) onSuccess({ exchange, pair }, body);
    res.json(result);
  });

  // ============ Config read (file-based, stays in gateway) ============

  app.get('/api/:exchange/regime/config', fundRoute((req, res) => {
    const { exchange, pair } = req.fund;
    const config = buildClientConfig(exchange, pair);
    res.json({ success: true, exchange, pair, config });
  }));

  // ============ Engine Commands (forwarded via IPC) ============

  app.get('/api/:exchange/regime/status', fundRoute(async (req, res) => {
    const { exchange, pair } = req.fund;
    const result = await getIPC(exchange).request(IPC_CHANNELS.REGIME_STATUS, {}, exchange, pair).catch(engineError);
    if (!result.success) {
      // Only a broken IPC connection warrants a disk snapshot. An untagged
      // timeout is classified as transport, so retain the legacy message check.
      const isTransportOutage = ipcFailureKind(result) === IPC_ERROR_CODE.TRANSPORT
        && !(result.error || '').toLowerCase().includes('request timeout');
      if (isTransportOutage) {
        const offlineStatus = buildOfflineStatus(exchange, pair);
        if (offlineStatus) {
          return res.json({ success: true, status: offlineStatus, engineDown: true, engineError: result.error });
        }
      }
      return sendIpcFailure(res, result);
    }
    res.json(result);
  }));

  app.get('/api/:exchange/regime/body-buys', proxyRegime(IPC_CHANNELS.REGIME_BODY_BUYS));

  app.post('/api/:exchange/regime/start', proxyRegime(IPC_CHANNELS.REGIME_START, {
    timeoutMs: LIFECYCLE_TIMEOUT_MS,
    limitByExchange: true,
    payload: (req) => {
      const parsed = parseExpectedDryRun(req.body?.expectedDryRun);
      if (parsed.error) return rejectRequest(parsed.error);
      return parsed.value !== null ? { expectedDryRun: parsed.value } : {};
    },
  }));

  app.post('/api/:exchange/regime/stop', proxyRegime(IPC_CHANNELS.REGIME_STOP, {
    timeoutMs: LIFECYCLE_TIMEOUT_MS,
    limitByExchange: true,
    payload: (req) => {
      const parsed = parseExpectedDryRun(req.body?.expectedDryRun);
      if (parsed.error) return rejectRequest(parsed.error);
      return parsed.value !== null ? { expectedDryRun: parsed.value } : {};
    },
  }));

  // Batch lifecycle control across mixed exchanges with shared per-exchange concurrency.
  app.post('/api/regime/bulk', asyncRoute(async (req, res) => {
    const { action, targets, expectedLifecycle: rawTopExpectedLifecycle } = req.body || {};
    const channel = typeof action === 'string' && Object.hasOwn(BULK_ACTION_CHANNELS, action)
      ? BULK_ACTION_CHANNELS[action]
      : null;
    if (!channel) {
      return res.status(400).json({
        success: false,
        error: "action must be one of 'start', 'stop', or 'reopen'",
      });
    }
    if (!Array.isArray(targets) || targets.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'targets must be a non-empty array of { exchange, pair } entries',
      });
    }
    const parsedTopExpected = parseExpectedLifecycle(rawTopExpectedLifecycle);
    if (parsedTopExpected.error) {
      return res.status(400).json({ success: false, error: parsedTopExpected.error });
    }
    if (parsedTopExpected.value && action !== 'reopen') {
      return res.status(400).json({
        success: false,
        error: "expectedLifecycle is only supported for action 'reopen'",
      });
    }
    // Bulk reactivate targets draining funds by default so a fund that auto-closed
    // while queued or awaiting confirmation is rejected instead of reopened.
    const defaultExpectedLifecycle = action === 'reopen'
      ? (parsedTopExpected.value ?? 'draining')
      : null;

    /** @type {Array<{exchange: string, pair: string, success: boolean, status?: unknown, autoClosed?: boolean, message?: string, statusCode?: number, error?: string}>} */
    const results = new Array(targets.length);
    /** @type {Array<{index: number, exchange: string, pair: string, ipcPayload: Object}>} */
    const validTargets = [];
    const seenKeys = new Set();

    for (let index = 0; index < targets.length; index += 1) {
      const rawTarget = targets[index];
      if (!rawTarget || typeof rawTarget !== 'object') {
        results[index] = {
          exchange: '',
          pair: '',
          success: false,
          statusCode: 400,
          error: 'Each target must be an object with exchange and pair',
        };
        continue;
      }
      const exchange = typeof rawTarget.exchange === 'string' ? rawTarget.exchange.trim() : '';
      const rawPair = typeof rawTarget.pair === 'string' ? rawTarget.pair.trim() : '';
      if (!exchange || !exchanges.some(({ name }) => exchange === name)) {
        results[index] = {
          exchange,
          pair: rawPair,
          success: false,
          statusCode: 400,
          error: `Unknown exchange: ${exchange}`,
        };
        continue;
      }
      const { pair, error } = config.resolveConfiguredPair(exchange, rawPair || undefined);
      if (pair === null) {
        results[index] = {
          exchange,
          pair: rawPair,
          success: false,
          statusCode: 400,
          error: error || 'Invalid pair',
        };
        continue;
      }
      const parsedTargetExpected = parseExpectedLifecycle(rawTarget.expectedLifecycle);
      if (parsedTargetExpected.error) {
        results[index] = {
          exchange,
          pair,
          success: false,
          statusCode: 400,
          error: parsedTargetExpected.error,
        };
        continue;
      }
      if (parsedTargetExpected.value && action !== 'reopen') {
        results[index] = {
          exchange,
          pair,
          success: false,
          statusCode: 400,
          error: "expectedLifecycle is only supported for action 'reopen'",
        };
        continue;
      }
      const parsedTargetDryRun = parseExpectedDryRun(rawTarget.expectedDryRun);
      if (parsedTargetDryRun.error) {
        results[index] = {
          exchange,
          pair,
          success: false,
          statusCode: 400,
          error: parsedTargetDryRun.error,
        };
        continue;
      }
      const key = `${exchange}::${pair}`;
      if (seenKeys.has(key)) {
        results[index] = {
          exchange,
          pair,
          success: false,
          statusCode: 400,
          error: 'Duplicate target fund in batch request',
        };
        continue;
      }
      seenKeys.add(key);
      const targetExpectedLifecycle = action === 'reopen'
        ? (parsedTargetExpected.value ?? defaultExpectedLifecycle)
        : null;
      validTargets.push({
        index,
        exchange,
        pair,
        ipcPayload: {
          ...(targetExpectedLifecycle ? { expectedLifecycle: targetExpectedLifecycle } : {}),
          ...(parsedTargetDryRun.value !== null ? { expectedDryRun: parsedTargetDryRun.value } : {}),
        },
      });
    }

    await Promise.all(
      validTargets.map(({ index, exchange, pair, ipcPayload }) =>
        lifecycleLimiter.run(exchange, async () => {
          const reply = await getIPC(exchange)
            .request(channel, ipcPayload, exchange, pair, LIFECYCLE_TIMEOUT_MS)
            .catch(engineError);
          if (!reply?.success) {
            const { status: statusCode, body } = ipcFailureResponse(reply);
            const error = typeof body?.error === 'string' ? body.error
              : typeof body?.message === 'string' ? body.message
                : 'Engine rejected the request';
            results[index] = { exchange, pair, success: false, statusCode, error };
            return;
          }
          results[index] = {
            exchange,
            pair,
            success: true,
            status: reply.status ?? null,
            ...(reply.autoClosed !== undefined ? { autoClosed: Boolean(reply.autoClosed) } : {}),
            ...(typeof reply.message === 'string' ? { message: reply.message } : {}),
          };
        })),
    );

    const succeeded = results.filter((item) => item.success).length;
    const failed = results.length - succeeded;
    const failures = results
      .filter((item) => !item.success)
      .map((item) => ({ exchange: item.exchange, pair: item.pair, statusCode: item.statusCode, error: item.error }));

    const bulkLogger = createContextLogger({ module: 'regime-routes', route: '/api/regime/bulk' });
    const auditPayload = {
      action: 'bulk-regime-action',
      bulkAction: action,
      total: results.length,
      succeeded,
      failed,
      targets: results.map((item) => `${item.exchange}/${item.pair}`),
      ...(failures.length > 0 ? { failures } : {}),
    };
    if (failed === 0) {
      bulkLogger.info(`ℹ️ 🚦 Bulk regime ${action} completed (${succeeded}/${results.length} succeeded)`, auditPayload);
    } else {
      bulkLogger.warn(`⚠️ 🚦 Bulk regime ${action} completed with failures (${succeeded}/${results.length} succeeded, ${failed} failed)`, auditPayload);
    }

    res.json({
      success: failed === 0,
      action,
      results,
      summary: { total: results.length, succeeded, failed },
    });
  }));


  app.post('/api/:exchange/regime/resume', proxyRegime(IPC_CHANNELS.REGIME_RESUME));

  // Mark fund as draining: blocks new entries, lets the current TP cycle complete,
  // then auto-stops the engine and marks lifecycle 'closed'.
  app.post('/api/:exchange/regime/close', proxyRegime(IPC_CHANNELS.REGIME_CLOSE, {
    limitByExchange: true,
    payload: (req) => ({ reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined }),
    onSuccess: ({ exchange, pair }, payload) => {
      regimeLogger(exchange, pair, '/api/:exchange/regime/close').info(`ℹ️ 🚦 [${exchange}/${pair}] Fund close requested${payload.reason ? `: ${payload.reason}` : ''}`, {
        action: 'close-fund',
        reason: payload.reason,
      });
    },
  }));

  // Reopen a closed or draining fund: lifecycle → 'active'. Does not restart the engine.
  app.post('/api/:exchange/regime/reopen', proxyRegime(IPC_CHANNELS.REGIME_REOPEN, {
    limitByExchange: true,
    payload: (req) => {
      const parsedLifecycle = parseExpectedLifecycle(req.body?.expectedLifecycle);
      if (parsedLifecycle.error) return rejectRequest(parsedLifecycle.error);
      const parsedDryRun = parseExpectedDryRun(req.body?.expectedDryRun);
      if (parsedDryRun.error) return rejectRequest(parsedDryRun.error);
      return {
        ...(parsedLifecycle.value ? { expectedLifecycle: parsedLifecycle.value } : {}),
        ...(parsedDryRun.value !== null ? { expectedDryRun: parsedDryRun.value } : {}),
      };
    },
    onSuccess: ({ exchange, pair }) => {
      regimeLogger(exchange, pair, '/api/:exchange/regime/reopen').info(`ℹ️ 🔓 [${exchange}/${pair}] Fund reopened`, { action: 'reopen-fund' });
    },
  }));

  app.post('/api/:exchange/regime/resume-drawdown', proxyRegime(IPC_CHANNELS.REGIME_RESUME_DRAWDOWN));

  app.get('/api/:exchange/regime/preview-ladder', proxyRegime(IPC_CHANNELS.REGIME_PREVIEW_LADDER, {
    payload: req => {
      const settings = {};
      for (const [key, rule] of Object.entries(LADDER_SETTINGS)) {
        if (!Object.hasOwn(req.query ?? {}, key)) continue;
        settings[key] = rule.type === 'number' ? parseFiniteNumber(req.query[key]) : req.query[key];
      }
      return ladderPayload(settings, req.query?.floorPrice);
    },
  }));

  app.post('/api/:exchange/regime/rebuild-ladder', proxyRegime(IPC_CHANNELS.REGIME_REBUILD_LADDER, {
    timeoutMs: LADDER_SWEEP_TIMEOUT_MS,
    payload: req => ladderPayload(req.body?.settings ?? {}, req.body?.floorPrice),
  }));

  app.post('/api/:exchange/regime/cancel-ladder', proxyRegime(IPC_CHANNELS.REGIME_CANCEL_LADDER, { timeoutMs: LADDER_SWEEP_TIMEOUT_MS }));

  app.post('/api/:exchange/regime/rollup-body', proxyRegime(IPC_CHANNELS.REGIME_ROLLUP_BODY, {
    // Two verified cancellations plus placement can exceed the default 10s IPC deadline.
    timeoutMs: BODY_TP_REPLACE_TIMEOUT_MS,
    payload: (req) => {
      const bodyId = trimBodyId(req.body?.bodyId);
      return bodyId ? { bodyId } : rejectRequest('bodyId is required');
    },
  }));

  app.post('/api/:exchange/regime/rollup-all', proxyRegime(IPC_CHANNELS.REGIME_ROLLUP_ALL, { timeoutMs: 300_000 }));

  app.post('/api/:exchange/regime/reset-cycle', proxyRegime(IPC_CHANNELS.REGIME_RESET_CYCLE, { timeoutMs: LADDER_SWEEP_TIMEOUT_MS }));

  // Operator reconcile of an unresolved placement intent. While one exists, the
  // fund refuses every new placement (across restarts), so this is the only way
  // to release it — deliberately: nothing auto-clears an ambiguous placement on
  // a timer or on an empty lookup.
  app.post('/api/:exchange/regime/reconcile-placement-intent', fundRoute(async (req, res) => {
    const { exchange, pair } = req.fund;
    const { intentId: rawIntentId, action } = req.body || {};
    const intentId = typeof rawIntentId === 'string' ? rawIntentId.trim() : '';
    if (!intentId) {
      return res.status(400).json({ success: false, error: 'intentId is required' });
    }
    if (action !== 'adopt' && action !== 'discard') {
      return res.status(400).json({ success: false, error: "action must be 'adopt' or 'discard'" });
    }

    const ipc = getIPC(exchange);
    let transportFailed = false;
    const result = await ipc
      .request(IPC_CHANNELS.REGIME_RECONCILE_PLACEMENT_INTENT, { intentId, action }, exchange, pair, BODY_TP_REPLACE_TIMEOUT_MS)
      .catch((err) => { transportFailed = true; return engineError(err); });
    const disconnected = transportFailed && (
      !Object.hasOwn(exchangeIPCMap, exchange)
      || (typeof ipc.isConnected === 'function' && !ipc.isConnected())
    );

    if (!result.success) {
      // With the engine down there is no in-memory tracking to adopt into, but
      // a discard is purely a disk operation and must stay available — an
      // intent left by a crash is exactly the case where the engine is down.
      // An explicit engine refusal or a timeout on a connected socket does
      // not establish an offline engine; never bypass its intent ownership.
      if (action === 'discard' && disconnected) {
        const removed = await resolvePlacementIntentAsync(exchange, pair, intentId);
        if (removed) {
          regimeLogger(exchange, pair, '/api/:exchange/regime/reconcile-placement-intent').warn(
            `⚠️ 🧹 [${exchange}/${pair}] Operator discarded placement intent ${intentId} with the engine down`,
            { action: 'discard-placement-intent', intentId, engineDown: true },
          );
          return res.json({ success: true, engineDown: true, message: 'Discarded the placement intent; placements resume when the engine starts' });
        }
        return res.status(404).json({ success: false, error: `No pending placement intent ${intentId} on this fund` });
      }
      return sendIpcFailure(res, result);
    }

    regimeLogger(exchange, pair, '/api/:exchange/regime/reconcile-placement-intent').info(
      `ℹ️ 🧾 [${exchange}/${pair}] Placement intent ${intentId} reconciled (${action})`,
      { action: `${action}-placement-intent`, intentId },
    );
    res.json(result);
  }));

  // One route for both units: exactly one of tpPct or limitPrice. `sellNow`
  // lets a target the market has already passed sell immediately as a taker
  // instead of resting just above the market.
  app.post('/api/:exchange/regime/set-body-tp', proxyRegime(IPC_CHANNELS.REGIME_SET_BODY_TP, {
    timeoutMs: BODY_TP_REPLACE_TIMEOUT_MS,
    payload: (req) => {
      const bodyId = trimBodyId(req.body?.bodyId);
      if (!bodyId) return rejectRequest('bodyId is required');
      const hasPct = req.body.tpPct != null;
      const hasPrice = req.body.limitPrice != null;
      const sellNow = req.body.sellNow === true ? { sellNow: true } : {};
      if (hasPct === hasPrice) return rejectRequest('Provide exactly one of tpPct or limitPrice');
      if (hasPrice) {
        const price = parseFiniteNumber(req.body.limitPrice);
        if (!Number.isFinite(price) || price <= 0) return rejectRequest('limitPrice must be a positive number');
        return { bodyId, limitPrice: price, ...sellNow };
      }
      const pct = parseFiniteNumber(req.body.tpPct);
      if (!Number.isFinite(pct) || pct <= 0) return rejectRequest('tpPct must be a positive number');
      return { bodyId, tpPct: pct, ...sellNow };
    },
  }));

  // Hand a manual target back to the engine (Recovery Targets "back to auto").
  app.post('/api/:exchange/regime/clear-body-tp', proxyRegime(IPC_CHANNELS.REGIME_CLEAR_BODY_TP, {
    timeoutMs: BODY_TP_REPLACE_TIMEOUT_MS,
    payload: (req) => {
      const bodyId = trimBodyId(req.body?.bodyId);
      return bodyId ? { bodyId } : rejectRequest('bodyId is required');
    },
  }));

  // Split one body's TP in two (the reverse of a roll-up): preview every
  // split point, then split at the chosen one.
  app.get('/api/:exchange/regime/split-body-preview', proxyRegime(IPC_CHANNELS.REGIME_SPLIT_BODY_PREVIEW, {
    payload: (req) => {
      const bodyId = trimBodyId(req.query?.bodyId);
      return bodyId ? { bodyId } : rejectRequest('bodyId is required');
    },
  }));

  app.post('/api/:exchange/regime/split-body', proxyRegime(IPC_CHANNELS.REGIME_SPLIT_BODY, {
    // One verified cancellation plus two placements.
    timeoutMs: BODY_TP_REPLACE_TIMEOUT_MS,
    payload: (req) => {
      const bodyId = trimBodyId(req.body?.bodyId);
      if (!bodyId) return rejectRequest('bodyId is required');
      const ids = req.body?.movedOrderIds;
      if (!Array.isArray(ids) || ids.length === 0 || !ids.every(id => typeof id === 'string' && id.trim())) {
        return rejectRequest('movedOrderIds must be a non-empty list of buy order ids');
      }
      return { bodyId, movedOrderIds: ids.map(id => id.trim()) };
    },
  }));

  // ============ Data Queries (forwarded via IPC) ============

  app.get('/api/:exchange/regime/chart-data', fundRoute(async (req, res) => {
    const { exchange, pair } = req.fund;
    const result = await getIPC(exchange).request(IPC_CHANNELS.REGIME_CHART_DATA, {}, exchange, pair).catch(engineError);
    if (result?.success === false) return sendIpcFailure(res, result);
    if (!Array.isArray(result?.priceHistory) || !Array.isArray(result.atrHistory) || !Array.isArray(result.regimeHistory)) {
      return sendIpcFailure(res, { success: false, statusCode: 500, error: 'Invalid chart history response' });
    }
    res.json({ success: true, exchange, pair, data: result });
  }));

  app.get('/api/:exchange/regime/fills', fundRoute(async (req, res) => {
    const { exchange, pair } = req.fund;
    const query = parseFillsQuery(req.query);
    if (query.success === false) return res.status(400).json(query);
    const result = await getIPC(exchange).request(IPC_CHANNELS.REGIME_FILLS, query, exchange, pair).catch(engineError);
    if (result.success === false) return sendIpcFailure(res, result);
    res.json({ success: true, exchange, pair, ...result });
  }));

  app.get('/api/:exchange/regime/fills/export', fundRoute(async (req, res) => {
    const { exchange, pair } = req.fund;
    const exportQuery = parseExportQuery(/** @type {Record<string, unknown>} */ (req.query));
    if (exportQuery.success === false) return res.status(400).json(exportQuery);

    const { format, baseQuery, filters } = exportQuery;
    const ipc = getIPC(exchange);
    const first = await ipc.request(IPC_CHANNELS.REGIME_FILLS, { ...baseQuery, page: 0 }, exchange, pair).catch(engineError);
    if (first?.success === false) return sendIpcFailure(res, first);

    const lockedRevision = first.revision ?? null;
    const summary = first.summary ?? null;
    const firstRows = Array.isArray(first.fills) ? first.fills : [];
    const total = first.pageInfo?.total ?? firstRows.length;
    const pageCount = first.pageInfo?.pageCount ?? 1;
    const pinnedPrice = resolveExportValuationPrice(firstRows, summary, first.valuationPrice);

    const filename = buildExportFilename(exchange, pair, format);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');

    let firstRow = true;
    /**
     * @param {Array<Record<string, unknown>>} rows
     * @param {number | null | undefined} pinPrice
     * @returns {Promise<boolean>}
     */
    const writePage = (rows, pinPrice) => {
      if (format === 'csv') {
        let chunk = '';
        for (const row of rows) {
          chunk += formatFillCsvRow(pinPrice === undefined ? row : applyPinnedHoldbackToRow(row, pinPrice));
        }
        return writeStreamChunk(res, chunk);
      }
      let chunk = '';
      for (const row of rows) {
        const formattedRow = pinPrice === undefined ? row : applyPinnedHoldbackToRow(row, pinPrice);
        chunk += `${firstRow ? '' : ','}${JSON.stringify(formattedRow)}`;
        firstRow = false;
      }
      return writeStreamChunk(res, chunk);
    };

    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      if (!(await writeStreamChunk(res, CSV_HEADER_LINE))) return;
    } else {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      const preamble = JSON.stringify({
        exchange,
        pair,
        exportedAt: new Date().toISOString(),
        revision: lockedRevision,
        filters,
        summary,
        total,
      });
      if (!(await writeStreamChunk(res, `${preamble.slice(0, -1)},"fills":[`))) return;
    }
    if (!(await writePage(firstRows, undefined))) return;

    for (let page = 1; page < pageCount; page++) {
      if (isResponseClosed(res)) return;
      const nextPayload = lockedRevision !== null
        ? { ...baseQuery, page, revision: lockedRevision }
        : { ...baseQuery, page };
      const next = await ipc.request(IPC_CHANNELS.REGIME_FILLS, nextPayload, exchange, pair).catch(engineError);
      if (next?.success === false) {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        if (next.statusCode === 409 || next.code === 'STALE_FILL_REVISION') {
          return res.status(409).json({
            success: false,
            code: 'STALE_FILL_REVISION',
            error: 'Fill history changed during export; please retry',
          });
        }
        return sendIpcFailure(res, next);
      }
      if (isResponseClosed(res)) return;
      if (!(await writePage(Array.isArray(next.fills) ? next.fills : [], pinnedPrice))) return;
    }

    if (isResponseClosed(res)) return;
    if (format === 'json' && !(await writeStreamChunk(res, ']}'))) return;
    res.end();
  }));

  app.get('/api/:exchange/regime/fills/cycles', fundRoute(async (req, res) => {
    const { exchange, pair } = req.fund;
    const query = parseAggregateQuery(req.query);
    if (query.success === false) return res.status(400).json(query);
    const result = await getIPC(exchange).request(IPC_CHANNELS.REGIME_FILLS_CYCLES, query, exchange, pair).catch(engineError);
    if (result.success === false) return sendIpcFailure(res, result);
    res.json({ success: true, exchange, pair, ...result });
  }));

  app.post('/api/:exchange/regime/recalculate', proxyRegime(IPC_CHANNELS.REGIME_RECALCULATE, {
    payload: (req) => {
      const applyFlag = readBooleanFlag(req.body || {}, 'apply', false);
      return applyFlag.error ? rejectRequest(applyFlag.error) : { apply: applyFlag.value };
    },
  }));

  // A preview only reads. The engine admits one import at a time per fund.
  app.post('/api/:exchange/regime/convert-dca', fundRoute(async (req, res) => {
    const { exchange, pair } = req.fund;
    const body = req.body || {};
    const previewFlag = readBooleanFlag(body, 'preview', true);
    if (previewFlag.error) return res.status(400).json({ success: false, error: previewFlag.error });
    const mergeFlag = readBooleanFlag(body, 'merge', false);
    if (mergeFlag.error) return res.status(400).json({ success: false, error: mergeFlag.error });
    const payload = { preview: previewFlag.value, merge: mergeFlag.value };
    const ipc = getIPC(exchange);
    let result;
    if (payload.preview) {
      result = await ipc.request(IPC_CHANNELS.REGIME_CONVERT_DCA, payload, exchange, pair).catch(engineError);
    } else {
      const deadlineAt = Date.now() + CONVERT_DCA_TIMEOUT_MS - CONVERT_DCA_DEADLINE_MARGIN_MS;
      result = await ipc.request(IPC_CHANNELS.REGIME_CONVERT_DCA, { ...payload, deadlineAt }, exchange, pair, CONVERT_DCA_TIMEOUT_MS)
        .catch(engineError);
    }
    if (!result.success) return sendIpcFailure(res, result);
    res.json(result);
  }));

  // ============ Manual Trade Tracking ============

  // Starts (or joins) an engine-owned scan and answers promptly (issue #966):
  // `pending: true` + `jobId` means poll the status route below; otherwise
  // the body is the complete result.
  app.post('/api/:exchange/regime/unaccounted-fills', proxyRegime(IPC_CHANNELS.REGIME_UNACCOUNTED_FILLS, {
    payload: (req) => {
      const { startDate } = req.body || {};
      return startDate ? { startDate } : rejectRequest('startDate is required');
    },
  }));

  app.get('/api/:exchange/regime/unaccounted-fills/jobs/:jobId', proxyRegime(IPC_CHANNELS.REGIME_UNACCOUNTED_FILLS_STATUS, { payload: (req) => ({ jobId: req.params.jobId }) }));

  app.get('/api/:exchange/regime/manual-trades', proxyRegime(IPC_CHANNELS.REGIME_MANUAL_TRADES));

  app.post('/api/:exchange/regime/manual-trade', proxyRegime(IPC_CHANNELS.REGIME_MANUAL_TRADE, { payload: validatedPayload(parseSellImport), timeoutMs: BODY_TP_REPLACE_TIMEOUT_MS }));

  app.post('/api/:exchange/regime/manual-trade/:tradeId/check', proxyRegime(IPC_CHANNELS.REGIME_MANUAL_TRADE_CHECK, {
    timeoutMs: BODY_TP_REPLACE_TIMEOUT_MS,
    payload: validatedPayload(parseTradeIdPayload, (req) => ({ tradeId: req.params.tradeId })),
  }));

  // Resume the selected durable body intent, without re-importing fills or
  // starting recovery work for any other manual trade. It places a live TP,
  // so it gets the same deadline as manual-trade-buy.
  app.post('/api/:exchange/regime/manual-trade/:tradeId/resume', proxyRegime(IPC_CHANNELS.REGIME_MANUAL_TRADE_RESUME, {
    timeoutMs: BODY_TP_REPLACE_TIMEOUT_MS,
    payload: validatedPayload(parseTradeIdPayload, (req) => ({ tradeId: req.params.tradeId })),
  }));

  // Continue a sell-first recovery whose buy is confirmed terminal (issue
  // #1034): place a buy for the uncovered remainder, or link a replacement.
  app.post('/api/:exchange/regime/manual-trade/:tradeId/retry', proxyRegime(IPC_CHANNELS.REGIME_MANUAL_TRADE_RETRY, {
    timeoutMs: BODY_TP_REPLACE_TIMEOUT_MS,
    payload: validatedPayload(parseRetryRecovery, (req) => (
      isRequestObject(req.body) ? { ...req.body, tradeId: req.params.tradeId } : req.body
    )),
  }));

  app.post('/api/:exchange/regime/manual-trade-buy', proxyRegime(IPC_CHANNELS.REGIME_MANUAL_TRADE_BUY, {
    timeoutMs: BODY_TP_REPLACE_TIMEOUT_MS,
    payload: validatedPayload(parseBuyImport),
  }));

  app.post('/api/:exchange/regime/manual-trade-pair', proxyRegime(IPC_CHANNELS.REGIME_MANUAL_TRADE_PAIR, {
    timeoutMs: BODY_TP_REPLACE_TIMEOUT_MS,
    payload: validatedPayload(parsePairImport),
  }));

  app.post('/api/:exchange/regime/dismiss-fills', proxyRegime(IPC_CHANNELS.REGIME_DISMISS_FILLS, {
    payload: validatedPayload(parseDismissFills),
  }));

  app.post('/api/:exchange/regime/undismiss-fills', proxyRegime(IPC_CHANNELS.REGIME_UNDISMISS_FILLS, {
    payload: validatedPayload(parseDismissFills),
  }));

  // Undo a paired import, a recorded sell or a dismissed record (issue #3089).
  app.delete('/api/:exchange/regime/manual-trade/:tradeId', proxyRegime(IPC_CHANNELS.REGIME_MANUAL_TRADE_DELETE, {
    payload: validatedPayload(parseTradeIdPayload, (req) => ({ tradeId: req.params.tradeId })),
  }));

  // ============ Dry-Run Reset (forwarded via IPC) ============

  app.post('/api/:exchange/regime/dry-run/reset', proxyRegime(IPC_CHANNELS.REGIME_DRY_RUN_RESET));
};
