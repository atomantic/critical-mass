// @ts-check
/**
 * Shared bounded fetch for operator-configured HTTP endpoints (AI providers and
 * Sentinel RSS feeds).
 *
 * Bounds what a remote peer can make us do: http(s) only, no URL credentials,
 * a redirect hop cap, Authorization dropped on cross-origin redirects, a refusal
 * of cross-origin redirects that would resend a request body, an optional
 * overall timeout, and a streamed response-size cap. Destinations are
 * deliberately NOT restricted by address: the operator is the only party who
 * can configure them, and local Ollama/LM Studio/RSSHub instances must work.
 */

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_RESPONSE_BYTES = 20 * 1024 * 1024;

/** A URL the caller must fix (bad scheme, credentials, malformed redirect). */
class BoundedFetchEndpointError extends Error {}

/**
 * Why a URL may not be contacted, or null when it may.
 * @param {URL} url
 * @returns {string | null}
 */
const checkHttpUrl = (url) => {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'must use http or https';
  if (url.username || url.password) return 'must not contain credentials';
  return null;
};

/**
 * Bound bytes before any text/JSON decoding or SSE buffering. Content-Length
 * is only a peer claim, so the streamed count is always authoritative.
 * @param {Response} response
 * @param {AbortSignal | null | undefined} signal
 * @param {string} overflowMessage
 * @param {number} maxBytes
 * @returns {Response}
 */
const boundResponse = (response, signal, overflowMessage, maxBytes) => {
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
        if (bytes > maxBytes) {
          const error = new Error(overflowMessage);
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
 * Build a fetch that follows redirects manually (hop-capped, Authorization
 * dropped cross-origin, cross-origin redirects with a request body refused) and
 * returns a size- and time-bounded response.
 * @param {typeof fetch} [fetchImpl]
 * @param {{ label?: string, maxRedirects?: number, maxResponseBytes?: number, timeoutMs?: number }} [limits]
 *   `label` prefixes error messages; `timeoutMs` bounds the whole call including
 *   redirects and body reads.
 * @returns {(input: string | URL, init?: RequestInit) => Promise<Response>}
 */
const createBoundedFetch = (fetchImpl = globalThis.fetch, {
  label = 'Endpoint',
  maxRedirects = DEFAULT_MAX_REDIRECTS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  timeoutMs,
} = {}) => async (input, init = {}) => {
  const signal = timeoutMs
    ? (init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs))
    : init.signal;
  const overflow = `${label} response exceeded ${maxResponseBytes} bytes (${+(maxResponseBytes / 1048576).toFixed(2)} MiB)`;
  let url = new URL(input);
  /** @type {RequestInit} */
  let options = { ...init, signal, redirect: 'manual' };
  for (let redirects = 0; ; redirects += 1) {
    signal?.throwIfAborted();
    const error = checkHttpUrl(url);
    if (error) throw new BoundedFetchEndpointError(`${label} ${redirects ? 'redirect ' : ''}${error}`);
    const response = await fetchImpl(url, options);
    if (!REDIRECT_STATUSES.has(response.status)) return boundResponse(response, signal, overflow, maxResponseBytes);
    const location = response.headers.get('location');
    if (!location) return boundResponse(response, signal, overflow, maxResponseBytes);
    void response.body?.cancel().catch(() => {});
    if (redirects === maxRedirects) throw new Error(`${label} exceeded the redirect limit`);

    const nextUrl = URL.parse(location, url);
    if (!nextUrl) throw new BoundedFetchEndpointError(`${label} redirect must be a valid URL`);
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && options.method === 'POST')) {
      options = { ...options, method: 'GET' };
      delete options.body;
    }
    // An invalid target keeps its own, more specific error from the next hop's check.
    if (nextUrl.origin !== url.origin && options.body != null && !checkHttpUrl(nextUrl)) {
      throw new BoundedFetchEndpointError(`${label} redirect must not forward a request body to another origin`);
    }
    if (nextUrl.origin !== url.origin && options.headers) {
      const headers = new Headers(options.headers);
      headers.delete('authorization');
      options = { ...options, headers };
    }
    url = nextUrl;
  }
};

/**
 * One-shot form of {@link createBoundedFetch}.
 * @param {string | URL} url
 * @param {RequestInit} [init]
 * @param {Parameters<typeof createBoundedFetch>[1]} [limits]
 */
const fetchBounded = (url, init, limits) => createBoundedFetch(globalThis.fetch, limits)(url, init);

module.exports = {
  BoundedFetchEndpointError,
  checkHttpUrl,
  createBoundedFetch,
  fetchBounded,
};
