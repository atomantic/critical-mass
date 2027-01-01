// @ts-check
/**
 * Gateway runtime-health aggregation (issue #862).
 *
 * Keeps three things distinct:
 *   - connectivity  (is the engine process reachable over IPC?)
 *   - intent        (STOPPED is an operator choice, not outages)
 *   - operational health (SAFE, AUTH_DENIED, unreadable state, malformed
 *     reply, unfinished/failed fund startup, timeouts, stale UpDown prices)
 *
 * Fund statuses (per exchange/pair probe):
 *   ok | stopped               -> not a failure
 *   safe | auth_denied | error | timeout | unreachable -> failure (degrades
 *   the roll-up when the fund is required; reported but non-degrading when the
 *   fund is not required, since nothing is expected to be trading there).
 */

const { IPC_CHANNELS, IPC_ERROR_CODE } = require('../ipc/ipc-protocol');

const DEFAULT_PROBE_TIMEOUT_MS = 3000;
const DEFAULT_MAX_CONCURRENT_PROBES = 4;

const FAILURE_STATUSES = new Set(['safe', 'auth_denied', 'error', 'timeout', 'unreachable']);

// Highest priority first when summarising an exchange from its funds.
const EXCHANGE_PRIORITY = ['timeout', 'unreachable', 'error', 'auth_denied', 'safe', 'ok', 'stopped'];

const MODE_TO_STATUS = {
  ACTIVE: 'ok',
  SAFE: 'safe',
  AUTH_DENIED: 'auth_denied',
  STOPPED: 'stopped',
  ENGINE_DOWN: 'unreachable',
};

const { isPlainObject: isObject } = require('../value-guards');

const UNSUPPORTED_HEALTH_CHANNEL_ERROR = `No handler for channel: ${IPC_CHANNELS.REGIME_HEALTH}`;

/**
 * Only an explicit unsupported-channel rejection from an older engine's IPC
 * server (`No handler for channel: regime:health`, tagged as a handler error
 * by `ipc-client.js`) is eligible for legacy `regime:status` fallback.
 * Transport, timeout, and other handler/health failures must never fall back.
 * @param {*} err
 * @returns {boolean}
 */
const isUnsupportedHealthChannelError = (err) => (
  err?.code === IPC_ERROR_CODE.HANDLER
  && err?.message === UNSUPPORTED_HEALTH_CHANNEL_ERROR
);

/**
 * Convert a rejected IPC probe error into a fund probe result.
 * @param {string} exchange
 * @param {string} pair
 * @param {*} err
 */
const probeErrorResult = (exchange, pair, err) => {
  const msg = err?.message || String(err);
  const isTimeout = err?.code === IPC_ERROR_CODE.TIMEOUT || /timeout/i.test(msg);
  return {
    exchange, pair,
    status: isTimeout ? 'timeout' : 'error',
    mode: null, reason: msg, isRunning: false, uptime: null,
  };
};

/**
 * Interpret a raw `regime:health` (or legacy `regime:status` fallback) IPC
 * reply (envelope `{ success, running, status, error, startup }`) for one fund.
 * @param {*} reply
 * @returns {{status: string, mode: string|null, reason: string|null, isRunning: boolean, uptime: number|null, startup: {state: unknown, error: string|null, nextRetryAt: number|null}|null}}
 */
const interpretFundReply = (reply) => {
  const bad = (reason, extra = {}) => ({ status: 'error', mode: null, reason, isRunning: false, uptime: null, startup: null, ...extra });
  if (!isObject(reply)) return bad('malformed reply');
  const startup = isObject(reply.startup) ? {
    state: reply.startup.state,
    error: typeof reply.startup.error === 'string' ? reply.startup.error : null,
    nextRetryAt: Number.isFinite(reply.startup.nextRetryAt) ? reply.startup.nextRetryAt : null,
  } : null;
  if (reply.success !== true) {
    return bad(typeof reply.error === 'string' && reply.error ? reply.error : 'engine reported failure', { startup });
  }
  const status = reply.status;
  if (!isObject(status)) return bad('reply missing status');
  const mode = status.health?.mode;
  if (typeof mode !== 'string' || !(mode in MODE_TO_STATUS)) return bad(`unrecognized health mode: ${String(mode)}`);
  const isRunning = typeof reply.running === 'boolean' ? reply.running : status.isRunning === true;
  const reasonRaw = status.health?.reason ?? status.health?.safeModeReason ?? status.health?.lastError ?? null;
  // The engine can synthesize STOPPED while auto-resume retries or remains
  // blocked; during start it can also expose an ACTIVE but not-yet-ready
  // engine object. Neither is an intentional stop or a healthy trading fund.
  const startupPending = ['starting', 'retrying', 'blocked'].includes(startup?.state);
  return {
    status: startupPending ? 'error' : MODE_TO_STATUS[mode],
    mode,
    reason: startupPending ? `Fund startup ${startup.state}${startup.error ? `: ${startup.error}` : ''}`
      : typeof reasonRaw === 'string' ? reasonRaw : null,
    isRunning: startupPending ? false : isRunning,
    uptime: typeof status.uptime === 'number' ? status.uptime : null,
    startup,
  };
};

/**
 * Probe one fund with an explicit pair and bounded timeout.
 * Falls back to `IPC_CHANNELS.REGIME_STATUS` only when an older engine
 * explicitly rejects `IPC_CHANNELS.REGIME_HEALTH` as an unsupported channel,
 * spending only the remaining per-fund timeout budget from a monotonic deadline.
 * @param {{request: Function}} ipc
 * @param {string} exchange
 * @param {string} pair
 * @param {number} timeoutMs
 * @param {{ channel: string }} [probeState]
 * @param {() => number} [now]
 */
const probeFund = async (ipc, exchange, pair, timeoutMs, probeState, now = () => performance.now()) => {
  const channel = probeState ? probeState.channel : IPC_CHANNELS.REGIME_HEALTH;
  const deadline = now() + timeoutMs;
  let reply;
  try {
    reply = await ipc.request(channel, {}, exchange, pair, timeoutMs);
  } catch (err) {
    if (channel !== IPC_CHANNELS.REGIME_HEALTH || !isUnsupportedHealthChannelError(err)) {
      return probeErrorResult(exchange, pair, err);
    }
    if (probeState) probeState.channel = IPC_CHANNELS.REGIME_STATUS;
    const remainingMs = Math.floor(deadline - now());
    if (remainingMs <= 0) {
      return makeTransportFailure(
        exchange,
        pair,
        'timeout',
        `IPC request timeout: ${IPC_CHANNELS.REGIME_STATUS} (${exchange})`,
      );
    }
    try {
      reply = await ipc.request(IPC_CHANNELS.REGIME_STATUS, {}, exchange, pair, remainingMs);
    } catch (fallbackErr) {
      return probeErrorResult(exchange, pair, fallbackErr);
    }
  }
  return { exchange, pair, ...interpretFundReply(reply) };
};

/**
 * Build a transport-level failure probe result (unreachable or timeout).
 * @param {string} exchange
 * @param {string} pair
 * @param {'unreachable'|'timeout'} status
 * @param {string|null} reason
 */
const makeTransportFailure = (exchange, pair, status, reason) => ({
  exchange, pair, status, mode: null, reason, isRunning: false, uptime: null, startup: null,
});

/**
 * Summarise an exchange from its fund probes (worst/most-notable first).
 */
const summarizeExchange = (fundResults) => {
  for (const status of EXCHANGE_PRIORITY) {
    const match = fundResults.find((f) => f.status === status);
    if (match) return match;
  }
  return null;
};

/**
 * Build the full health payload.
 *
 * @param {Object} deps
 * @param {Record<string, {isConnected: () => boolean, request: Function}>} deps.exchangeIPCMap
 * @param {() => Array<{exchange: string, pair: string}>} deps.getConfiguredFunds
 * @param {() => Array<{exchange: string, pair: string}>} deps.getRequiredFunds
 * @param {() => Record<string, import('./gateway-features').FeatureHealth>} deps.getFeatureHealth
 * @param {number} [deps.timeoutMs]
 * @param {number} [deps.maxConcurrentProbes]
 * @param {() => number} [deps.now]
 */
const buildRuntimeHealth = async ({
  exchangeIPCMap, getConfiguredFunds, getRequiredFunds, getFeatureHealth,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  maxConcurrentProbes = DEFAULT_MAX_CONCURRENT_PROBES,
  now = () => performance.now(),
}) => {
  const configured = getConfiguredFunds().map(({ exchange, pair }) => ({ exchange, pair }));
  const requiredKeys = new Set(getRequiredFunds().map((f) => `${f.exchange}/${f.pair}`));
  const probeLimit = Number.isFinite(maxConcurrentProbes) && maxConcurrentProbes >= 1
    ? Math.floor(maxConcurrentProbes)
    : DEFAULT_MAX_CONCURRENT_PROBES;
  const engines = {};
  /** @type {Record<string, Record<string, ReturnType<typeof interpretFundReply> & {exchange: string, pair: string, required: boolean}>>} */
  const funds = {};
  /** names of services whose failure degrades the roll-up */
  const failures = [];
  /** statuses of every service that is relevant to readiness */
  const relevant = [];

  const exchangeSweeps = await Promise.allSettled(Object.entries(exchangeIPCMap).map(async ([name, ipc]) => {
    const exchangeFunds = configured.filter((f) => f.exchange === name);
    if (exchangeFunds.length === 0) {
      engines[name] = { status: 'unconfigured', connected: ipc.isConnected(), isRunning: false, mode: null, uptime: null, required: false };
      return;
    }
    const required = exchangeFunds.some((f) => requiredKeys.has(`${name}/${f.pair}`));
    let connected = ipc.isConnected();
    let results;
    if (!connected) {
      results = exchangeFunds.map(({ pair }) => makeTransportFailure(name, pair, 'unreachable', 'engine IPC not connected'));
    } else {
      results = new Array(exchangeFunds.length);
      /** @type {{ status: 'timeout' | 'unreachable' | null, reason: string | null }} */
      const abortState = { status: null, reason: null };
      /** @type {{ channel: string }} */
      const probeState = { channel: IPC_CHANNELS.REGIME_HEALTH };
      let nextIndex = 0;
      const workerCount = Math.min(exchangeFunds.length, probeLimit);
      const workerResults = await Promise.allSettled(Array.from({ length: workerCount }, async () => {
        while (nextIndex < exchangeFunds.length) {
          const index = nextIndex++;
          const { pair } = exchangeFunds[index];
          if (!ipc.isConnected()) {
            connected = false;
            abortState.status = 'unreachable';
            abortState.reason = 'engine IPC not connected';
            results[index] = makeTransportFailure(name, pair, 'unreachable', 'engine IPC not connected');
            continue;
          }
          if (abortState.status) {
            results[index] = makeTransportFailure(name, pair, abortState.status, abortState.reason);
            continue;
          }
          const result = await probeFund(ipc, name, pair, timeoutMs, probeState, now);
          results[index] = result;
          if (result.status === 'timeout' && !abortState.status) {
            abortState.status = 'timeout';
            abortState.reason = result.reason;
          }
        }
      }));
      const failedWorker = workerResults.find((result) => result.status === 'rejected');
      if (failedWorker) throw failedWorker.reason;
    }

    funds[name] = {};
    let requiredFailure = false;
    for (const r of results) {
      const fundRequired = requiredKeys.has(`${name}/${r.pair}`);
      funds[name][r.pair] = {
        exchange: name, pair: r.pair, status: r.status, mode: r.mode, reason: r.reason,
        isRunning: r.isRunning, uptime: r.uptime, required: fundRequired,
        startup: r.startup ?? null,
      };
      if (fundRequired && FAILURE_STATUSES.has(r.status)) requiredFailure = true;
    }

    // Only required funds drive the exchange summary when any exist, so a
    // fund that is not required cannot mask or fake the exchange state.
    const summaryPool = required ? results.filter((r) => requiredKeys.has(`${name}/${r.pair}`)) : results;
    const summary = summarizeExchange(summaryPool);
    engines[name] = {
      status: summary.status,
      connected,
      isRunning: results.some((r) => r.isRunning),
      mode: summary.mode,
      reason: summary.reason,
      startup: summary.startup ?? null,
      uptime: summary.uptime,
      funds: results.length,
      required,
    };
    if (required) {
      relevant.push(summary.status);
      if (requiredFailure) failures.push(name);
    }
  }));

  // Do not release a failed sweep while another exchange still owns a probe.
  const failedSweep = exchangeSweeps.find((result) => result.status === 'rejected');
  if (failedSweep) throw failedSweep.reason;

  for (const [name, report] of Object.entries(getFeatureHealth())) {
    engines[name] = report;
    if (report.status === 'degraded') failures.push(name);
    relevant.push(report.status);
  }

  let status = failures.length > 0 ? 'degraded' : 'ok';
  const downLike = new Set(['unreachable', 'timeout', 'error', 'stopped']);
  if (failures.length > 0 && relevant.every((s) => downLike.has(s))) status = 'critical';

  return { status, engines, funds };
};

/**
 * One gateway-owned monitor shares only the current sweep, never cached health.
 * A subsequent request snapshots current configuration and probes afresh.
 * @param {Parameters<typeof buildRuntimeHealth>[0]} deps
 */
const createRuntimeHealthMonitor = (deps) => {
  let inFlight = null;
  const getHealth = () => {
    if (!inFlight) {
      inFlight = Promise.resolve().then(() => buildRuntimeHealth(deps)).finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  };
  return { getHealth };
};

module.exports = {
  DEFAULT_MAX_CONCURRENT_PROBES,
  interpretFundReply,
  buildRuntimeHealth,
  createRuntimeHealthMonitor,
};
