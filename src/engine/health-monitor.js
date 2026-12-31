// @ts-check
/**
 * Health Monitor
 *
 * Monitors system health and manages SAFE mode transitions.
 * Triggers:
 * - Stale market data
 * - Stale order updates
 * - REST error bursts
 * - Rate limit events
 * - Latency spikes
 * - WebSocket disconnection
 * - API key / IP-allowlist denial (AUTH_DENIED). An `account` denial does not
 *   self-heal on a timer; an `orders` denial (a refused placement) is retried
 *   every ORDERS_DENIAL_RETRY_MS
 */

const { createContextLogger } = require('../logger');
const { restQueueTiming } = require('../adapters/base-adapter');
const { isPostOnlyRejection } = require('../shared-utils');

/**
 * Consecutive failed state persists before the engine trips into SAFE mode
 * (issue #532). At the engine's 5-minute save cadence this is ~15 minutes of
 * state that could not be written — long enough to ride out a transient write
 * error, short enough that the engine stops opening NEW positions it would be
 * unable to recover after a crash.
 */
const MAX_CONSECUTIVE_PERSISTENCE_FAILURES = 3;

/** Prefix stamped on a SAFE-mode reason caused by unpersistable state. */
const PERSISTENCE_FAILED_PREFIX = 'persistence_failed:';

/**
 * Default time a freshly created monitor waits for its first WebSocket connect
 * before "not connected yet" counts as "feed lost". Engine boots, deploys and
 * the hourly backup resume all build a new monitor whose first health tick
 * lands before the feed reconnects (issue #1235).
 */
const DEFAULT_WS_CONNECT_GRACE_MS = 30000;

/**
 * How long an `orders` denial blocks entries before one more placement is
 * allowed. A fund with no take-profit to place would otherwise never learn that
 * the exchange accepts orders again (issue #3441).
 */
const ORDERS_DENIAL_RETRY_MS = 10 * 60 * 1000;

/**
 * True when EVERY reason in a SAFE-mode reason string is a persistence
 * failure — the disk is broken but the exchange connection is not. Callers use
 * this to keep resting orders in place: cancelling live orders because a write
 * failed would turn a save fault into an unmanaged-position fault (issue #532).
 * @param {string|null|undefined} reason - SAFE-mode reason string
 * @returns {boolean}
 */
const isPersistenceOnlySafeReason = (reason) => {
  const parts = (reason || '').split(', ').filter(Boolean);
  return parts.length > 0 && parts.every((part) => part.startsWith(PERSISTENCE_FAILED_PREFIX));
};

/**
 * @typedef {import('../types').HealthState} HealthState
 * @typedef {import('../types').HealthMode} HealthMode
 * @typedef {import('../types').DenialScope} DenialScope
 * @typedef {import('../types').RegimeStrategyConfig} RegimeStrategyConfig
 */

/**
 * Create initial health state
 * @returns {HealthState}
 */
const createInitialHealthState = () => ({
  mode: 'ACTIVE',
  since: Date.now(),
  reason: null,
  denialScope: null,
  healthChecks: {
    wsConnected: false,
    lastTickerMs: 0,
    lastOrderUpdateMs: 0,
    restErrorCount: 0,
    rateLimitCount: 0,
    avgLatencyMs: 0,
    persistenceFailureCount: 0,
  },
});

/**
 * Create health monitor instance
 * @param {string} exchange - Exchange name
 * @param {Pick<RegimeStrategyConfig, 'staleDataMs'|'staleOrdersMs'|'maxRestErrors'|
 *   'maxRateLimits'|'maxLatencyMs'|'safeRecoveryMs'> & {productId?: string, wsConnectGraceMs?: number}} config - Configuration
 * @param {Object} [callbacks] - Event callbacks
 * @param {Function} [callbacks.onSafeMode] - Called when entering SAFE mode
 * @param {(reason: string, scope: DenialScope) => void} [callbacks.onAuthDenied] - Called when the exchange rejects authentication or new orders
 * @param {Function} [callbacks.onActiveMode] - Called when entering ACTIVE mode
 * @returns {Object} Health monitor instance
 */
const createHealthMonitor = (exchange, config, callbacks = {}) => {
  const logger = createContextLogger({ exchange, pair: config.productId });
  /** @type {HealthState} */
  let state = createInitialHealthState();

  /** @type {{ts: number, latencyMs: number}[]} */
  let restLatencies = [];

  /** @type {number[]} */
  let errorTimestamps = [];

  /** @type {number[]} */
  let rateLimitTimestamps = [];

  let lastHealthyTimestamp = Date.now();

  /** Monitor creation time — start of the initial WebSocket connect grace (issue #1235) */
  const monitorStartedAt = Date.now();

  /** True once the feed has connected at least once; ends the connect grace */
  let wsEverConnected = false;

  /** @type {number} Consecutive failed state persists (issue #532) */
  let persistenceFailures = 0;

  /**
   * True from the alert for an `orders` denial until a placement succeeds (or
   * an `account` denial or a manual resume takes over). Outlasts the retry
   * window, so a repeat refusal does not alert again (issue #3441).
   */
  let ordersDenialOpen = false;

  const ERROR_WINDOW_MS = 5 * 60 * 1000; // 5 minute window

  /**
   * Record WebSocket connection status
   * @param {boolean} connected
   */
  const recordWsStatus = (connected) => {
    state.healthChecks.wsConnected = connected;
    if (connected) wsEverConnected = true;

    if (!connected && state.mode === 'ACTIVE') {
      enterSafeMode('websocket_disconnected');
    }
  };

  /**
   * Record ticker update
   */
  const recordTickerUpdate = () => {
    state.healthChecks.lastTickerMs = Date.now();
  };

  /**
   * Record order update
   */
  const recordOrderUpdate = () => {
    state.healthChecks.lastOrderUpdateMs = Date.now();
  };

  /**
   * Drop latency samples older than the error window and re-average the rest.
   * An empty window averages 0, so a paused fund that makes no REST calls can
   * still leave a `high_latency` SAFE mode (issue #2994).
   * @param {number} now
   */
  const refreshAvgLatency = (now) => {
    restLatencies = restLatencies.filter(s => now - s.ts < ERROR_WINDOW_MS);
    const total = restLatencies.reduce((sum, s) => sum + s.latencyMs, 0);
    state.healthChecks.avgLatencyMs = restLatencies.length ? Math.round(total / restLatencies.length) : 0;
  };

  /**
   * Record REST API latency
   * @param {number} latencyMs - Latency in milliseconds
   */
  const recordRestLatency = (latencyMs) => {
    const now = Date.now();
    restLatencies.push({ ts: now, latencyMs });

    // Keep last 20 latencies
    if (restLatencies.length > 20) {
      restLatencies.shift();
    }

    refreshAvgLatency(now);
  };

  /**
   * Record REST API error
   */
  const recordRestError = () => {
    const now = Date.now();
    errorTimestamps.push(now);

    // Prune old timestamps
    errorTimestamps = errorTimestamps.filter(t => now - t < ERROR_WINDOW_MS);
    state.healthChecks.restErrorCount = errorTimestamps.length;
  };

  /**
   * Record rate limit response
   */
  const recordRateLimit = () => {
    const now = Date.now();
    rateLimitTimestamps.push(now);

    // Prune old timestamps
    rateLimitTimestamps = rateLimitTimestamps.filter(t => now - t < ERROR_WINDOW_MS);
    state.healthChecks.rateLimitCount = rateLimitTimestamps.length;
  };

  /**
   * Record a failed state persist. A sustained run of failures trips SAFE mode
   * so no NEW entries are opened while the engine cannot write down what it
   * already holds. The reason carries PERSISTENCE_FAILED_PREFIX so the engine
   * can tell a disk fault from a market/connectivity fault and leave resting
   * orders untouched (issue #532).
   * @param {string} [detail] - Error detail for operator display
   * @returns {number} Consecutive failure count including this one
   */
  const recordPersistenceFailure = (detail = '') => {
    persistenceFailures += 1;
    state.healthChecks.persistenceFailureCount = persistenceFailures;

    // Only an ACTIVE engine escalates. AUTH_DENIED already blocks new
    // entries, while SAFE exits by itself — so overwriting it here would turn a
    // disk fault into a silent resume once saves recover. checkHealth() trips
    // SAFE after AUTH_DENIED ends instead.
    if (persistenceFailures >= MAX_CONSECUTIVE_PERSISTENCE_FAILURES && state.mode === 'ACTIVE') {
      // ", " is the issue separator in a SAFE reason (see checkHealth), and an
      // fs error message readily contains one ("ENOSPC: ..., write '/path'") —
      // sanitise it so the reason stays one parseable token.
      const note = detail ? ` (${String(detail).replace(/,\s*/g, '; ')})` : '';
      enterSafeMode(`${PERSISTENCE_FAILED_PREFIX}${persistenceFailures}${note}`);
    }

    return persistenceFailures;
  };

  /**
   * Record a successful state persist — clears the consecutive failure run so
   * checkHealth() can exit SAFE mode once the disk is writable again.
   */
  const recordPersistenceSuccess = () => {
    persistenceFailures = 0;
    state.healthChecks.persistenceFailureCount = 0;
  };

  /**
   * Enter SAFE mode
   * @param {string} reason - Reason for entering SAFE mode
   */
  const enterSafeMode = (reason) => {
    if (state.mode === 'SAFE') return;

    state.mode = 'SAFE';
    state.since = Date.now();
    state.reason = reason;

    logger.warn(`⚠️ [${exchange}] Entering SAFE mode: ${reason}`, { reason, mode: 'SAFE' });

    if (callbacks.onSafeMode) {
      callbacks.onSafeMode(reason);
    }
  };

  /**
   * Exit SAFE mode and return to ACTIVE
   */
  const exitSafeMode = () => {
    if (state.mode !== 'SAFE') return;

    state.mode = 'ACTIVE';
    state.since = Date.now();
    state.reason = null;

    logger.info(`✅ [${exchange}] Exiting SAFE mode, returning to ACTIVE`, { mode: 'ACTIVE' });

    if (callbacks.onActiveMode) {
      callbacks.onActiveMode();
    }
  };

  /**
   * Record an authentication / authorization denial from the exchange — a
   * rejected API key, a server IP that is not on the key's allowlist, or new
   * orders being refused. These enter a dedicated AUTH_DENIED mode. The scope
   * says what was refused, and so which success may clear it (issue #3441):
   * - `account`: a read or a cancel was refused. Stays until a later
   *   authenticated call succeeds or a manual resume().
   * - `orders`: a placement was refused while reads may still work. Only an
   *   accepted placement clears it; checkHealth() allows a retry every
   *   ORDERS_DENIAL_RETRY_MS. A refused read turns it into `account`.
   * @param {string} [reason] - Raw error detail for operator display
   * @param {DenialScope} [scope]
   */
  const recordAuthDenied = (reason = 'api_key_denied', scope = 'account') => {
    if (state.mode === 'AUTH_DENIED') {
      if (scope === 'account' && state.denialScope === 'orders') {
        state.denialScope = 'account';
        state.reason = reason;
        ordersDenialOpen = false;
        logger.warn(`🔑 [${exchange}] Reads are refused too — now waiting for API access: ${reason}`, { reason, mode: 'AUTH_DENIED' });
      }
      return;
    }

    const alreadyAlerted = scope === 'orders' && ordersDenialOpen;
    ordersDenialOpen = scope === 'orders';
    state.mode = 'AUTH_DENIED';
    state.since = Date.now();
    state.reason = reason;
    state.denialScope = scope;
    lastHealthyTimestamp = 0;

    if (alreadyAlerted) {
      logger.info(`ℹ️ [${exchange}] New orders are still refused: ${reason}`, { reason, mode: 'AUTH_DENIED' });
      return;
    }

    const what = scope === 'orders' ? 'Exchange is refusing new orders' : 'API key denied';
    logger.error(`🔑 [${exchange}] ${what} — entering AUTH_DENIED (halting new orders): ${reason}`, { reason, mode: 'AUTH_DENIED' });

    if (callbacks.onAuthDenied) {
      callbacks.onAuthDenied(reason, scope);
    }
  };

  /**
   * Clear AUTH_DENIED after a successful authenticated call. `account` (a read,
   * a cancel, or a placement the exchange answered without accepting) clears
   * only an `account` denial. `orders` (an accepted placement) clears either,
   * including an `orders` denial whose retry window already returned the mode
   * to ACTIVE.
   * @param {DenialScope} [source]
   */
  const clearAuthDenied = (source = 'account') => {
    const denied = state.mode === 'AUTH_DENIED';
    const accepted = source === 'orders';
    if (denied && !accepted && state.denialScope === 'orders') return;
    if (!denied && !(accepted && ordersDenialOpen)) return;
    ordersDenialOpen = false;
    // SAFE mode announces its own recovery when it exits.
    if (state.mode === 'SAFE') return;

    state.mode = 'ACTIVE';
    state.since = Date.now();
    state.reason = null;
    state.denialScope = null;
    lastHealthyTimestamp = Date.now();

    logger.info(`✅ [${exchange}] API access restored — returning to ACTIVE`, { mode: 'ACTIVE' });

    if (callbacks.onActiveMode) {
      callbacks.onActiveMode();
    }
  };

  /**
   * Resume system from SAFE or AUTH_DENIED mode (manual override)
   */
  const resume = () => {
    // Before the mode check: the retry window may already have set ACTIVE, and
    // a refusal after a manual Resume must alert again.
    ordersDenialOpen = false;
    if (state.mode === 'ACTIVE') return;

    const previousMode = state.mode;
    state.mode = 'ACTIVE';
    state.since = Date.now();
    state.reason = null;
    state.denialScope = null;
    lastHealthyTimestamp = Date.now();

    logger.info(`▶️ [${exchange}] System resumed from ${previousMode}`, { previousMode, mode: 'ACTIVE' });
  };

  /**
   * Check all health conditions and update state
   * @param {Object} [opts]
   * @param {number} [opts.openOrderCount] - Number of open orders. When 0, the
   *   stale-orders check is exempted — a flat engine has no orders that can go
   *   stale, and there's no order update that could ever refresh the timestamp,
   *   so the check would otherwise deadlock the engine in SAFE mode (issue #211-A).
   * @returns {HealthState}
   */
  const checkHealth = (opts = {}) => {
    const now = Date.now();
    const { openOrderCount } = opts;

    // An `account` denial won't self-heal — it clears only via
    // clearAuthDenied() or a manual resume(). An `orders` denial is let through
    // after the retry window, silently: nothing shows yet that it is over.
    if (state.mode === 'AUTH_DENIED') {
      if (state.denialScope !== 'orders' || now - state.since < ORDERS_DENIAL_RETRY_MS) {
        return state;
      }
      state.mode = 'ACTIVE';
      state.since = now;
      state.reason = null;
      state.denialScope = null;
      logger.info(`ℹ️ [${exchange}] Retrying new orders after the refusal pause`, { mode: 'ACTIVE' });
    }

    // Prune stale error/rate-limit timestamps and latency samples here (not only inside record*),
    // so recovery from a past burst doesn't require a fresh error to re-prune
    // (issue #211-B secondary bug).
    errorTimestamps = errorTimestamps.filter(t => now - t < ERROR_WINDOW_MS);
    rateLimitTimestamps = rateLimitTimestamps.filter(t => now - t < ERROR_WINDOW_MS);
    state.healthChecks.restErrorCount = errorTimestamps.length;
    state.healthChecks.rateLimitCount = rateLimitTimestamps.length;
    refreshAvgLatency(now);

    // Check for conditions that trigger SAFE mode
    const issues = [];

    // Stale market data
    if (state.healthChecks.lastTickerMs > 0) {
      const tickerAge = now - state.healthChecks.lastTickerMs;
      if (tickerAge > config.staleDataMs) {
        issues.push(`stale_data:${Math.round(tickerAge / 1000)}s`);
      }
    }

    // Stale order updates — exempt the flat (no-open-orders) state.
    if (state.healthChecks.lastOrderUpdateMs > 0 && openOrderCount !== 0) {
      const orderAge = now - state.healthChecks.lastOrderUpdateMs;
      if (orderAge > config.staleOrdersMs) {
        issues.push(`stale_orders:${Math.round(orderAge / 1000)}s`);
      }
    }

    // REST error burst
    if (state.healthChecks.restErrorCount > config.maxRestErrors) {
      issues.push(`rest_errors:${state.healthChecks.restErrorCount}`);
    }

    // Rate limit burst
    if (state.healthChecks.rateLimitCount > config.maxRateLimits) {
      issues.push(`rate_limits:${state.healthChecks.rateLimitCount}`);
    }

    // Latency spike
    if (state.healthChecks.avgLatencyMs > config.maxLatencyMs) {
      issues.push(`high_latency:${state.healthChecks.avgLatencyMs}ms`);
    }

    // WebSocket disconnected. A feed that has never connected is given
    // wsConnectGraceMs to come up before it counts as lost (issue #1235); once
    // it has connected, any drop trips immediately.
    const wsGraceMs = config.wsConnectGraceMs ?? DEFAULT_WS_CONNECT_GRACE_MS;
    const inWsConnectGrace = !wsEverConnected && now - monitorStartedAt < wsGraceMs;
    if (!state.healthChecks.wsConnected && !inWsConnectGrace) {
      issues.push('ws_disconnected');
    }

    // Unpersistable state — holds SAFE mode until a save succeeds again, so the
    // safeRecoveryMs timer can't quietly re-enable entries while the disk is
    // still refusing writes (issue #532).
    if (persistenceFailures >= MAX_CONSECUTIVE_PERSISTENCE_FAILURES) {
      issues.push(`${PERSISTENCE_FAILED_PREFIX}${persistenceFailures}`);
    }

    if (issues.length > 0) {
      // Something is wrong
      if (state.mode === 'ACTIVE') {
        enterSafeMode(issues.join(', '));
      }
      lastHealthyTimestamp = 0;
    } else {
      // All healthy
      if (lastHealthyTimestamp === 0) {
        lastHealthyTimestamp = now;
      }

      // Check if healthy long enough to exit SAFE mode
      if (state.mode === 'SAFE') {
        const healthyDuration = now - lastHealthyTimestamp;
        if (healthyDuration >= config.safeRecoveryMs) {
          exitSafeMode();
        }
      }
    }

    return state;
  };

  /**
   * Check if entries are allowed
   * @returns {{allowed: boolean, reason: string|null}}
   */
  const canPlaceEntry = () => {
    if (state.mode === 'ACTIVE') {
      return { allowed: true, reason: null };
    }
    return { allowed: false, reason: `system_${state.mode.toLowerCase()}` };
  };

  /**
   * Get current health state
   * @returns {HealthState}
   */
  const getState = () => state;

  return {
    recordWsStatus,
    recordTickerUpdate,
    recordOrderUpdate,
    recordRestLatency,
    recordRestError,
    recordRateLimit,
    recordPersistenceFailure,
    recordPersistenceSuccess,
    enterSafeMode,
    exitSafeMode,
    recordAuthDenied,
    clearAuthDenied,
    resume,
    checkHealth,
    canPlaceEntry,
    getState,
  };
};

// ============================================================================
// Adapter instrumentation for health monitoring
// ============================================================================

// REST adapter methods to instrument for health monitoring (issue #211-B).
// WS/credential helpers are intentionally excluded — only rate-limited REST
// calls should feed the latency/error/rate-limit SAFE-mode triggers.
const INSTRUMENTED_REST_METHODS = [
  'getCandles', 'getOrder', 'getOrders', 'getOpenOrders', 'getOrderFills',
  'placeLimitBuy', 'placeLimitSell',
  'cancelOrder', 'cancelOrders', 'getAccountBalance', 'getCurrentPrice', 'getBidAsk', 'getProductIncrements',
];

/**
 * Detect a rate-limit (HTTP 429) from a thrown adapter error.
 * @param {any} err
 * @returns {boolean}
 */
const isRateLimitError = (err) =>
  err?.status === 429 || err?.statusCode === 429 || err?.response?.status === 429 ||
  /\b429\b|rate.?limit/i.test(err?.message || '');

/**
 * Subset of INSTRUMENTED_REST_METHODS that require a valid API key. A SUCCESS on
 * one of these proves auth is working again, so it's the only signal allowed to
 * auto-clear AUTH_DENIED (an `orders` denial needs an accepted placement). Public methods (getCandles/getCurrentPrice/getBidAsk/
 * getProductIncrements) succeed even while the key's IP is blocked, so a success
 * there must NOT clear the denial.
 */
const AUTHENTICATED_REST_METHODS = new Set([
  'getOrder', 'getOrders', 'getOpenOrders', 'getOrderFills',
  'placeLimitBuy', 'placeLimitSell',
  'cancelOrder', 'cancelOrders', 'getAccountBalance',
]);

/** Calls whose refusal or success speaks for order entry, not just API access */
const PLACEMENT_METHODS = new Set(['placeLimitBuy', 'placeLimitSell']);

/**
 * The exchange's own auth check timed out or was unreachable, which Coinbase
 * reports as a 403 carrying the gRPC error. Matches the gRPC wording only: a
 * bare "unavailable" also appears in genuine denials.
 */
const AUTH_SERVICE_OUTAGE = /DeadlineExceeded|context deadline exceeded|code\s*=\s*Unavailable\b/i;

/**
 * Detect an authentication / authorization denial from a thrown adapter error:
 * a rejected API key or (the common case here) a server IP that is not on the
 * exchange's allowlist. Distinct from a transient error — it won't self-heal,
 * so it drives the engine into AUTH_DENIED (pause + notify) rather than SAFE.
 *
 * Matches HTTP 401/403 and Crypto.com auth error codes 40101 (UNAUTHORIZED),
 * 40103 (IP_ILLEGAL / IP not whitelisted) and 40104 (BAD_API_KEY_STATUS),
 * whether surfaced on err.status, err.responseData.code, or embedded in the
 * message. Deliberately does NOT match 40401 NOT_FOUND (a routine
 * order-not-found), which would otherwise pause the engine on every stale
 * cancel. Nor does it match a 401/403 that reports an outage of the exchange's
 * auth service: that clears by itself, so it counts as an ordinary REST error.
 * @param {any} err
 * @returns {boolean}
 */
const isAuthDeniedError = (err) => {
  const code = Number(err?.responseData?.code ?? err?.code);
  if (code === 40101 || code === 40103 || code === 40104) return true;
  const msg = err?.message || '';
  if (/\bcode:\s*4010[134]\b/.test(msg)) return true;
  if (AUTH_SERVICE_OUTAGE.test(msg)) return false;
  const httpStatus = err?.status ?? err?.statusCode ?? err?.response?.status;
  if (httpStatus === 401 || httpStatus === 403) return true;
  return /unauthorized|not\s*authenticated|ip[_\s-]*illegal|ip\s*address\s*not\s*(?:whitelist|allow)|not\s*(?:whitelist|allow)(?:ed|listed)|invalid\s*api[_\s-]*key/i.test(msg);
};

/**
 * Crypto.com codes that are no verdict on the order itself, though they can
 * arrive with HTTP 400: rate limits (42901, 10006) and its internal fault (50001).
 */
const NON_VERDICT_CODES = new Set([42901, 10006, 50001]);

/**
 * True when a thrown placement error is the exchange's definite answer that it
 * refused the order: an HTTP 4xx, or an error code in an HTTP 200 envelope
 * (Crypto.com). Only positive evidence counts. Auth denials, rate limits,
 * timeouts, transport errors, unknown outcomes and local errors are false.
 * @param {any} err
 * @returns {boolean}
 */
const isDefiniteRejectionError = (err) => {
  if (!err || err.unknownOutcome || isAuthDeniedError(err) || isRateLimitError(err)) return false;
  const code = Number(err.responseData?.code);
  if (NON_VERDICT_CODES.has(code)) return false;
  if (err.status === undefined) return code > 0;
  return err.status >= 400 && err.status < 500 && err.status !== 408;
};

/**
 * Wrap an adapter's REST methods so every call feeds the health monitor's
 * latency / error / rate-limit SAFE-mode triggers (issue #211-B). Non-REST
 * methods (WS, credentials) pass through untouched. Pure functional wrapper —
 * no try/catch, errors re-thrown after recording.
 * @param {Object} adapter
 * @param {Object} healthMonitor
 * @returns {Object} instrumented adapter
 */
const instrumentAdapterForHealth = (adapter, healthMonitor) => {
  if (!adapter || !healthMonitor) return adapter;
  const wrapped = { ...adapter };
  for (const name of INSTRUMENTED_REST_METHODS) {
    const fn = adapter[name];
    if (typeof fn !== 'function') continue;
    wrapped[name] = (...args) => {
      const startedAt = Date.now();
      // Run inside a fresh queuedMs store (issue #680): a client-side
      // throttle/backoff wait (e.g. Gemini's REST request spacing and 429
      // backoff) is time the exchange never saw, so it must not count toward
      // the latency SAFE-mode trigger. The request layer adds to
      // `store.queuedMs` when it awaits such a wait; adapters that never
      // touch the store leave it at 0, so this is a no-op for them.
      const timing = { queuedMs: 0 };
      return restQueueTiming.run(timing, () => Promise.resolve(fn.apply(adapter, args)))
        .then((result) => {
          healthMonitor.recordRestLatency(Math.max(0, Date.now() - startedAt - timing.queuedMs));
          // A successful authenticated call means access is back — auto-clear a
          // prior AUTH_DENIED (e.g. the IP was re-allowlisted). No-op otherwise.
          // A placement that resolves `{success:false}` was not accepted, so it
          // counts no more than a read.
          if (AUTHENTICATED_REST_METHODS.has(name)) {
            healthMonitor.clearAuthDenied(PLACEMENT_METHODS.has(name) && result?.success !== false ? 'orders' : 'account');
          }
          return result;
        })
        .catch((err) => {
          healthMonitor.recordRestLatency(Math.max(0, Date.now() - startedAt - timing.queuedMs));
          // An auth/IP-allowlist denial or refused order entry goes to
          // AUTH_DENIED (pause + notify) instead of the transient SAFE-mode
          // error counters, so it does not hammer the blocked API.
          if (isAuthDeniedError(err)) {
            healthMonitor.recordAuthDenied(err.message, PLACEMENT_METHODS.has(name) ? 'orders' : 'account');
          }
          else if (isRateLimitError(err)) healthMonitor.recordRateLimit();
          // A post-only rejection is a healthy answer about price. Coinbase
          // returns it, Crypto.com throws it; neither may trip SAFE mode.
          else if (!isPostOnlyRejection(err)) healthMonitor.recordRestError();
          throw err;
        });
    };
  }
  return wrapped;
};

module.exports = {
  createHealthMonitor,
  createInitialHealthState,
  isPersistenceOnlySafeReason,
  MAX_CONSECUTIVE_PERSISTENCE_FAILURES,
  PERSISTENCE_FAILED_PREFIX,
  instrumentAdapterForHealth,
  isRateLimitError,
  isAuthDeniedError,
  isDefiniteRejectionError,
};
