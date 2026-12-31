// @ts-check
const { createAmbiguousPlacementError, defaultSleep, awaitAndAccountQueuedTime } = require('./base-adapter');
const { isAuthDeniedError } = require('../engine/health-monitor');
const { REST_TIMEOUT_MS } = require('../timing-constants');

/** Per-request deadline; the shared REST timeout from timing-constants. */
const DEFAULT_REQUEST_TIMEOUT_MS = REST_TIMEOUT_MS;

/**
 * Run `run(signal, controller)` under an abort deadline. The timer stays armed
 * until `run` settles, so a caller that awaits the response BODY inside `run`
 * (not just fetch headers) is covered by the same deadline, and it is always
 * cleared afterwards (success or failure).
 * @template T
 * @param {(signal: AbortSignal, controller: AbortController) => Promise<T>} run
 * @param {{timeoutMs?: number}} [opts]
 * @returns {Promise<T>}
 */
const withAbortTimeout = async (run, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await run(controller.signal, controller);
  } finally {
    clearTimeout(timeout);
  }
};

/**
 * Build the error thrown for a transport failure: `status = 'network'` plus the
 * endpoint label, and `cause` only when an underlying error is supplied.
 * @param {string} message
 * @param {string} endpoint
 * @param {any} [cause]
 * @returns {Error & {status: string, endpoint: string, cause?: any}}
 */
const createNetworkError = (message, endpoint, cause) => {
  const error = /** @type {any} */ (new Error(message));
  error.status = 'network';
  error.endpoint = endpoint;
  if (cause !== undefined) error.cause = cause;
  return error;
};

/**
 * Include transport details from native fetch's wrapped error without repeating
 * a code already present in the underlying message.
 * @param {any} err
 * @returns {string}
 */
const describeTransportError = (err) => {
  const message = err?.message || String(err);
  const { code, message: causeMessage } = err?.cause ?? {};
  const detail = typeof causeMessage === 'string' && !message.includes(causeMessage) ? causeMessage : '';
  const codeDetail = typeof code === 'string' && !message.includes(code) && !detail.includes(code) ? code : '';
  const causeDetail = [codeDetail, detail].filter(Boolean).join(': ');
  return causeDetail ? `${message}: ${causeDetail}` : message;
};

/**
 * Network error for an unauthenticated (public) request: distinguishes a
 * deadline abort ("timed out") from any other transport failure.
 * @param {string} exchangeLabel - e.g. 'Gemini', 'Crypto.com'
 * @param {string} endpoint
 * @param {any} err - The error fetch/body-read threw
 * @returns {Error & {status: string, endpoint: string, cause?: any}}
 */
const createPublicNetworkError = (exchangeLabel, endpoint, err) =>
  createNetworkError(
    err && err.name === 'AbortError'
      ? `${exchangeLabel} public request timed out for ${endpoint}`
      : `${exchangeLabel} public request failed for ${endpoint}: ${describeTransportError(err)}`,
    endpoint,
    err,
  );

/** @typedef {{method: string, path: string, endpoint: string, payload?: any, credentials?: import('../types').ApiCredentials, signal?: AbortSignal}} ExchangeRequest */
/** @typedef {{status?: number, retryAfter?: string, error?: any, attempt: number, httpRetries: number}} RetryContext */

const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const RETRYABLE_NETWORK_CODES = new Set([
  'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EPIPE', 'EAI_AGAIN', 'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);
const RETRYABLE_NETWORK_MESSAGE = /ETIMEDOUT|ECONNRESET|socket disconnected|TLS connection|network socket|timeout|aborted/;

/** @param {string|null|undefined} value */
const parseRetryAfterMs = (value) => {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? 0 : Math.max(0, date - Date.now());
};

/** Coinbase read policy: at most three retries overall, at most two HTTP retries.
 * @param {RetryContext} context
 * @param {() => number} random
 * @param {number|null} [otherDelay] Optional pacing for scan-specific recoverable failures.
 */
const readRetryDelay = ({ status, retryAfter, error, attempt, httpRetries }, random, otherDelay = null) => {
  if (status !== undefined) {
    if (!RETRYABLE_HTTP_STATUSES.has(status)) return otherDelay;
    if (attempt >= 3 || httpRetries >= 2) return null;
    const backoff = 1000 * 2 ** httpRetries * (1 + 0.25 * random());
    return Math.min(10000, Math.max(backoff, parseRetryAfterMs(retryAfter)));
  }
  const transient = [error, error?.cause].some(e =>
    RETRYABLE_NETWORK_CODES.has(e?.code) || RETRYABLE_NETWORK_MESSAGE.test(e?.message ?? ''));
  if (!transient) return otherDelay;
  return attempt < 3 ? 1000 * 2 ** attempt : null;
};

/** Atomically reserve a dispatch time. An open slot returns null so the first
 * request (in particular a Gemini heartbeat) starts in the caller's turn.
 * @param {{minIntervalMs:number, now?:()=>number, sleep?:(ms:number)=>Promise<void>}} opts
 */
const createRestThrottle = ({ minIntervalMs, now = Date.now, sleep = defaultSleep }) => {
  let nextSlot = 0;
  return () => {
    const current = now();
    const wait = Math.max(0, nextSlot - current);
    nextSlot = Math.max(current, nextSlot) + minIntervalMs;
    return wait > 0 ? sleep(wait) : null;
  };
};

/**
 * One private request per attempt, with fresh signing after throttling. An
 * unidentified placement outcome is only safe to reconcile by its sent id.
 * @param {object} config
 * @param {string} config.label
 * @param {(req:ExchangeRequest) => {url:string, options:RequestInit}} config.buildRequest
 * @param {(raw:string, ok:boolean) => any} [config.parseBody] Text decoder for exchanges with oversized JSON integers. Omit for native response.json().
 * @param {(req:ExchangeRequest) => boolean} config.isPlacement
 * @param {(req:ExchangeRequest) => string} config.clientOrderIdOf
 * @param {(body:any) => boolean} config.classifyAck True for identified orders and definitive rejections.
 * @param {(response:Response, body:any, req:ExchangeRequest, placement:boolean) => (Error|null)} config.toApiError
 * @param {(req:ExchangeRequest, ctx:RetryContext) => (number|null)} [config.retryPolicy] Delay in ms or null to propagate.
 * @param {(req:ExchangeRequest) => (Promise<void>|null)} [config.throttle]
 * @param {(ms:number) => Promise<void>} [config.sleep]
 * @param {(req:ExchangeRequest, err:any) => Error} [config.toNetworkError] Overrides the message of a final (non-retried) transport or undecodable-response failure. Defaults to the private-path wording.
 */
const createExchangeRequester = ({
  label, buildRequest, parseBody, isPlacement, clientOrderIdOf, classifyAck, toApiError,
  retryPolicy, throttle, sleep = defaultSleep, toNetworkError,
}) => {
  /** @param {ExchangeRequest} req */
  return async (req, retryDelay = retryPolicy) => {
    const placement = isPlacement(req);
    const ambiguous = reason => createAmbiguousPlacementError(label, req.endpoint.split('?')[0], clientOrderIdOf(req), reason);
    let httpRetries = 0;
    let delay = null;
    const retry = Symbol('retry');

    for (let attempt = 0; ; attempt++) {
      if (delay !== null) await awaitAndAccountQueuedTime(sleep(delay));
      const wait = throttle?.(req);
      if (wait) await awaitAndAccountQueuedTime(wait);
      req.signal?.throwIfAborted();
      // Credential/signing failures happen before dispatch and stay definitive.
      const { url, options } = buildRequest(req);
      const outcome = await withAbortTimeout(async (signal, controller) => {
        let response;
        const transportFailure = err => {
          if (placement) throw ambiguous(err.message);
          // A caller's cancellation is not a transport fault: no retry, no rewrap.
          req.signal?.throwIfAborted();
          delay = retryDelay?.(req, { attempt, httpRetries, error: err }) ?? null;
          if (delay !== null) return retry;
          throw toNetworkError?.(req, err)
            ?? createNetworkError(`${label} API network${parseBody ? '' : ' error'}: ${describeTransportError(err)}`, req.endpoint, err);
        };
        try {
          // Never follow redirects: Fetch strips only Authorization across origins, so
          // Gemini's X-GEMINI-* headers and Crypto.com's signed body would reach the target.
          response = await fetch(url, { ...options, redirect: 'manual', signal: req.signal ? AbortSignal.any([signal, req.signal]) : signal });
        } catch (err) {
          return transportFailure(err);
        }

        const retryAfter = response.headers?.get?.('retry-after');
        const retryHttp = status => {
          if (placement) return false;
          delay = retryDelay?.(req, { attempt, httpRetries, status, retryAfter }) ?? null;
          if (delay === null) return false;
          httpRetries++;
          controller.abort();
          return true;
        };
        if (!response.ok) {
          if (placement && response.status >= 500) {
            controller.abort();
            throw ambiguous(`HTTP ${response.status}`);
          }
          if (retryHttp(response.status)) return retry;
        }

        let rawText;
        if (parseBody) {
          try {
            rawText = await response.text();
          } catch (err) {
            if (response.ok || placement) return transportFailure(err);
            req.signal?.throwIfAborted();
            // A known HTTP rejection is still actionable without its error body.
            rawText = '';
          }
        }
        let body;
        try {
          body = parseBody ? parseBody(rawText, response.ok) : await response.json();
        } catch (err) {
          // A placement keeps its outcome: ambiguous on 2xx, a definitive rejection otherwise.
          if (!placement) req.signal?.throwIfAborted();
          if (response.ok) {
            if (placement) throw ambiguous(`undecodable response: ${err.message}`);
            // Native response.json() also reads the socket. Custom parsers here operate on complete text.
            delay = parseBody ? null : retryDelay?.(req, { attempt, httpRetries, error: err }) ?? null;
            if (delay !== null) return retry;
            if (toNetworkError) throw toNetworkError(req, err);
            const detail = parseBody ? `undecodable response on ${req.endpoint}: ${err.message}` : `network error: ${describeTransportError(err)}`;
            throw createNetworkError(`${label} API ${detail}`, req.endpoint, err);
          }
          body = {}; // HTTP status still establishes a rejection when the error body is unreadable.
        }
        if (response.ok && placement && !classifyAck(body)) throw ambiguous('malformed order acknowledgement');
        const error = toApiError(response, body, req, placement);
        if (error) {
          // Some exchanges carry a rate-limit code inside an HTTP 200 envelope,
          // or report their own fault with a 4xx (`serverFault`): handle it as a 503,
          // so a placement is ambiguous and a read is retried.
          const serverFault = 'serverFault' in error && error.serverFault;
          if (placement && serverFault) throw ambiguous(error.message);
          const retryStatus = serverFault ? 503
            : response.ok && 'status' in error ? error.status : undefined;
          if (typeof retryStatus === 'number' && retryHttp(retryStatus)) return retry;
          if (retryAfter) Object.assign(error, { retryAfter });
          throw error;
        }
        return body;
      });
      if (outcome !== retry) return outcome;
    }
  };
};

/**
 * Requester for unauthenticated market-data reads: GET only, never a placement,
 * no throttle, retried under the read policy. A deadline abort is not retried,
 * so a hung endpoint still fails after one timeout.
 * @param {object} config
 * @param {string} config.label e.g. 'Gemini', 'Crypto.com'
 * @param {(req:ExchangeRequest) => string} config.buildUrl
 * @param {Record<string,string>} [config.headers]
 * @param {(raw:string, ok:boolean) => any} [config.parseBody] Omit for native response.json().
 * @param {(response:Response, body:any, req:ExchangeRequest) => (Error|null)} config.toApiError
 * @param {(ms:number) => Promise<void>} [config.sleep]
 * @param {() => number} [config.random]
 */
const createPublicRequester = ({ label, buildUrl, headers, parseBody, toApiError, sleep = defaultSleep, random = Math.random }) =>
  createExchangeRequester({
    label,
    buildRequest: req => ({ url: buildUrl(req), options: { method: 'GET', ...(headers && { headers }) } }),
    parseBody,
    isPlacement: () => false,
    clientOrderIdOf: () => '',
    classifyAck: () => true,
    toApiError: (response, body, req) => toApiError(response, body, req),
    retryPolicy: (_req, ctx) => ctx.error?.name === 'AbortError' ? null : readRetryDelay(ctx, random),
    toNetworkError: (req, err) => createPublicNetworkError(label, req.endpoint, err),
    sleep,
  });

/**
 * True when a cancel-order rejection is a non-auth order-state refusal
 * (already filled, already cancelled, inactive, or not found). Auth denials,
 * rate limits, transport errors, and generic server errors return false so
 * callers still reject.
 * @param {any} err
 * @param {RegExp} pattern - Exchange-specific refusal phrase pattern
 * @returns {boolean}
 */
const isCancelOrderStateRefusal = (err, pattern) => {
  if (!err || isAuthDeniedError(err) || err.status === 429 || err.status === 'network') return false;
  if (err.orderNotFound) return true;
  const text = [err.responseData?.reason, err.responseData?.message, err.message]
    .filter(Boolean)
    .map(String)
    .join(' ');
  return pattern.test(text);
};

/**
 * Run an async operation and prefix `err.message` in place on failure so
 * structured metadata (`status`, `code`, `responseData`) stays intact for
 * callers such as `isAuthDeniedError`. Non-object throws rethrow untouched.
 * @template T
 * @param {string} prefix
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
const withErrorPrefix = async (prefix, run) => {
  try {
    return await run();
  } catch (err) {
    if (err && typeof err === 'object') {
      err.message = `${prefix}: ${err.message}`;
    }
    throw err;
  }
};

module.exports = {
  createExchangeRequester,
  createPublicRequester,
  createRestThrottle,
  readRetryDelay,
  DEFAULT_REQUEST_TIMEOUT_MS,
  withAbortTimeout,
  createNetworkError,
  createPublicNetworkError,
  describeTransportError,
  isCancelOrderStateRefusal,
  withErrorPrefix,
};
