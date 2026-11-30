// @ts-check
/**
 * AI provider security policy.
 *
 * Pure helpers shared by the owned AI provider/run routes, Sentinel and
 * UpDown: secret redaction for provider JSON, the outbound origin allowlist
 * (AI_ALLOWED_ENDPOINTS), provider eligibility and an allowlisted fetch that
 * re-checks every redirect hop and every address selected for a connection.
 */

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { Readable } = require('node:stream');
const { createSafeLookup } = require('./url-validator');

const REDACTED = '[REDACTED]';
const SECRET_KEYS = /(api[-_]?key|authorization|credential|password|private[-_]?key|secret|token)$/i;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

/**
 * Replace secret-looking values (and declared secretEnvVars) with REDACTED.
 * @param {any} value
 * @returns {any}
 */
const redactSecrets = (value) => {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (!value || typeof value !== 'object') return value;
  const declaredSecrets = new Set(Array.isArray(value.secretEnvVars) ? value.secretEnvVars : []);
  return Object.fromEntries(Object.entries(value).map(([key, nested]) => [
    key,
    key === 'envVars' && nested && typeof nested === 'object'
      ? Object.fromEntries(Object.entries(nested).map(([envKey, envValue]) => [
        envKey,
        (declaredSecrets.has(envKey) || SECRET_KEYS.test(envKey)) && envValue ? REDACTED : redactSecrets(envValue),
      ]))
      : SECRET_KEYS.test(key) && nested ? REDACTED : redactSecrets(nested),
  ]));
};

/**
 * Put stored values back wherever a client echoed REDACTED.
 * @param {any} incoming
 * @param {any} existing
 * @returns {any}
 */
const restoreRedactedValues = (incoming, existing) => {
  if (incoming === REDACTED) return existing;
  if (Array.isArray(incoming)) return incoming.map((value, index) => restoreRedactedValues(value, existing?.[index]));
  if (!incoming || typeof incoming !== 'object') return incoming;
  return Object.fromEntries(Object.entries(incoming).map(([key, value]) => [
    key,
    restoreRedactedValues(value, existing?.[key]),
  ]));
};

/**
 * @param {string} [value] - comma-separated origins (defaults to AI_ALLOWED_ENDPOINTS)
 * @returns {Set<string>}
 */
const parseAllowedOrigins = (value = process.env.AI_ALLOWED_ENDPOINTS || '') => new Set(
  value.split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => new URL(entry).origin)
);

/**
 * @param {URL} endpoint
 * @param {Set<string>} allowedOrigins
 */
const validateOrigin = (endpoint, allowedOrigins) => {
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') return 'must use http or https';
  if (endpoint.username || endpoint.password) return 'must not contain credentials';
  if (!allowedOrigins.has(endpoint.origin)) return `origin is not allowlisted: ${endpoint.origin}`;
  return null;
};

class AiEndpointError extends Error {}

/** @typedef {(input: string | URL, init?: RequestInit) => Promise<Response>} AiFetch */

/** Only the documented localhost name may resolve to a blocked address, and
 * even then it must resolve to loopback. Exact private IP origins need no DNS
 * exception: the configured literal is already the address Node connects to.
 * @param {string} hostname
 * @param {string} address
 * @param {number} family
 */
const allowLocalhostLoopback = (hostname, address, family) => {
  if (hostname.toLowerCase().replace(/\.$/, '') !== 'localhost') return false;
  if (family === 4 && net.isIPv4(address)) return address.split('.')[0] === '127';
  if (family !== 6 || !net.isIPv6(address)) return false;
  const normalized = address.toLowerCase();
  if (normalized === '::1') return true;
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  return Boolean(mapped && net.isIPv4(mapped[1]) && mapped[1].split('.')[0] === '127');
};

const aiLookup = createSafeLookup({ allowBlockedAddress: allowLocalhostLoopback });

/**
 * Fetch through Node's HTTP transport so the address returned by the safe DNS
 * lookup is the address used by the socket. This preserves HTTPS SNI and Host
 * handling because the request URL retains the configured hostname.
 * @param {string | URL} input
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
const requestWithSafeLookup = async (input, init = {}) => {
  const url = new URL(input);
  const headers = new Headers(init.headers);
  let body = null;
  if (init.body != null) {
    if (typeof init.body === 'string') body = Buffer.from(init.body);
    else if (Buffer.isBuffer(init.body)) body = init.body;
    else if (init.body instanceof Uint8Array) body = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength);
    else if (init.body instanceof ArrayBuffer) body = Buffer.from(init.body);
    else if (init.body instanceof URLSearchParams) {
      body = Buffer.from(init.body.toString());
      if (!headers.has('content-type')) headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
    } else {
      throw new TypeError('AI provider request body must be a string, byte array, ArrayBuffer, or URLSearchParams');
    }
    if (!headers.has('content-length') && !headers.has('transfer-encoding')) {
      headers.set('content-length', String(body.byteLength));
    }
  }

  const method = (init.method || 'GET').toUpperCase();
  const transport = url.protocol === 'https:' ? https : http;
  try {
    return await new Promise((resolve, reject) => {
      const request = transport.request(url, {
        method,
        headers: Object.fromEntries(headers),
        lookup: aiLookup,
        signal: init.signal,
      }, (incoming) => {
        const status = incoming.statusCode;
        if (!status) {
          incoming.destroy();
          reject(new Error('AI provider returned no HTTP status'));
          return;
        }
        const responseHeaders = new Headers();
        for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
          responseHeaders.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1]);
        }
        const hasBody = method !== 'HEAD' && ![204, 205, 304].includes(status);
        if (!hasBody) incoming.resume();
        try {
          const response = new Response(hasBody ? /** @type {any} */ (Readable.toWeb(incoming)) : null, {
            status,
            statusText: incoming.statusMessage,
            headers: responseHeaders,
          });
          Object.defineProperty(response, 'url', { value: url.href });
          resolve(response);
        } catch (error) {
          incoming.destroy();
          reject(error);
        }
      });
      request.on('error', reject);
      if (body === null) request.end();
      else request.end(body);
    });
  } catch (error) {
    const blocked = error && typeof error === 'object'
      ? /** @type {{ code?: unknown, message?: unknown }} */ (error)
      : null;
    if (blocked?.code === 'ERR_BLOCKED_ADDRESS') {
      throw new AiEndpointError(`AI provider ${String(blocked.message || 'resolved to a blocked address')}`);
    }
    throw error;
  }
};

/**
 * Why a provider may not be stored or contacted, or null when it may.
 * @param {any} provider
 * @param {Set<string>} allowedOrigins
 * @returns {string | null}
 */
const validateProvider = (provider, allowedOrigins) => {
  if (provider?.type === 'cli') return 'CLI providers are not supported; configure an API provider';
  if (provider?.type !== 'api') return 'Provider type must be api';
  const endpoint = typeof provider.endpoint === 'string' ? URL.parse(provider.endpoint) : null;
  if (!endpoint) return 'Provider endpoint must be a valid URL';
  const error = validateOrigin(endpoint, allowedOrigins);
  return error ? `Provider endpoint ${error}` : null;
};

/**
 * Bound bytes before any text/JSON decoding or SSE buffering. Content-Length
 * is only a peer claim, so the streamed count is always authoritative.
 * @param {Response} response
 * @param {AbortSignal | null | undefined} signal
 * @returns {Response}
 */
const boundResponse = (response, signal) => {
  if (!response.body) return response;
  const reader = response.body.getReader();
  let bytes = 0;
  let finished = false;
  let onAbort;
  const finish = () => {
    finished = true;
    signal?.removeEventListener('abort', onAbort);
  };
  // Cancellation must not delay the bounded failure if the peer stalls while
  // closing. Release the lock after an outstanding read/cancel has settled.
  const cancel = (reason) => {
    finish();
    void reader.cancel(reason).catch(() => {}).finally(() => reader.releaseLock());
  };
  const body = new ReadableStream({
    start(controller) {
      onAbort = () => {
        if (finished) return;
        const error = signal?.reason || new DOMException('The operation was aborted', 'AbortError');
        controller.error(error);
        cancel(error);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (finished) return;
        if (done) {
          finish();
          reader.releaseLock();
          controller.close();
          return;
        }
        bytes += value.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) {
          const error = new Error(`AI provider response exceeded ${MAX_RESPONSE_BYTES} bytes (20 MiB)`);
          controller.error(error);
          cancel(error);
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        if (finished) return;
        controller.error(error);
        cancel(error);
      }
    },
    cancel(reason) { cancel(reason); },
  }, { highWaterMark: 0 });
  const bounded = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  for (const key of ['url', 'redirected', 'type']) {
    Object.defineProperty(bounded, key, { value: response[key] });
  }
  return bounded;
};

/**
 * A fetch that only contacts allowlisted origins and follows redirects
 * manually, re-checking each hop and dropping Authorization across origins.
 * @param {Set<string>} allowedOrigins
 * @param {AiFetch} [fetchImpl] - explicit test or caller-supplied transport
 * @returns {(input: string | URL, init?: RequestInit) => Promise<Response>}
 */
const createAllowlistedFetch = (allowedOrigins, fetchImpl = requestWithSafeLookup) => async (input, init = {}) => {
  let url = new URL(input);
  /** @type {RequestInit} */
  let options = { ...init, redirect: 'manual' };
  for (let redirects = 0; ; redirects += 1) {
    options.signal?.throwIfAborted();
    const error = validateOrigin(url, allowedOrigins);
    if (error) throw new AiEndpointError(`AI provider ${redirects ? 'redirect ' : ''}${error}`);
    const response = await fetchImpl(url, options);
    if (!REDIRECT_STATUSES.has(response.status)) return boundResponse(response, options.signal);
    const location = response.headers.get('location');
    if (!location) return boundResponse(response, options.signal);
    void response.body?.cancel().catch(() => {});
    if (redirects === MAX_REDIRECTS) throw new Error('AI provider exceeded the redirect limit');

    const nextUrl = URL.parse(location, url);
    if (!nextUrl) throw new AiEndpointError('AI provider redirect must be a valid URL');
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && options.method === 'POST')) {
      options = { ...options, method: 'GET' };
      delete options.body;
    }
    if (nextUrl.origin !== url.origin && options.headers) {
      const headers = new Headers(options.headers);
      headers.delete('authorization');
      options = { ...options, headers };
    }
    url = nextUrl;
  }
};

module.exports = { AiEndpointError, MAX_RESPONSE_BYTES, REDACTED, createAllowlistedFetch, parseAllowedOrigins, redactSecrets, restoreRedactedValues, validateProvider };
