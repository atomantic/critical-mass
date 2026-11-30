// @ts-check

/**
 * Shared limits for fixed-origin outbound services. Exchange market listings
 * and candle pages can legitimately be much larger than Telegram API replies.
 */
const MAX_EXCHANGE_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_TELEGRAM_RESPONSE_BYTES = 256 * 1024;
const RESPONSE_TOO_LARGE_CODE = 'ERR_RESPONSE_TOO_LARGE';

class ResponseTooLargeError extends Error {
  /**
   * @param {string} label
   * @param {number} maxBytes
   */
  constructor(label, maxBytes) {
    super(`${label} exceeded ${maxBytes} bytes`);
    this.name = 'ResponseTooLargeError';
    this.code = RESPONSE_TOO_LARGE_CODE;
    this.maxBytes = maxBytes;
  }
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
const isResponseTooLargeError = (error) =>
  Boolean(error && typeof error === 'object' && /** @type {any} */ (error).code === RESPONSE_TOO_LARGE_CODE);

/**
 * Wrap a fetch response so its decoded body is counted before text or JSON
 * decoding. Content-Length is an early rejection only; the streamed count is
 * authoritative for chunked, compressed, missing, or dishonest lengths.
 *
 * @param {Response} response
 * @param {{maxBytes: number, label: string, signal?: AbortSignal | null}} options
 * @returns {Response}
 */
const boundResponse = (response, { maxBytes, label, signal }) => {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new TypeError('maxBytes must be a positive safe integer');
  }

  const claimed = response.headers?.get?.('content-length');
  if (typeof claimed === 'string' && /^\d+$/.test(claimed.trim()) && BigInt(claimed.trim()) > BigInt(maxBytes)) {
    const error = new ResponseTooLargeError(label, maxBytes);
    void response.body?.cancel(error).catch(() => {});
    throw error;
  }

  // Preserve fetch-compatible test doubles and genuinely bodyless responses.
  if (!response.body) return response;

  const reader = response.body.getReader();
  let bytes = 0;
  let finished = false;
  /** @type {(() => void) | undefined} */
  let onAbort;

  const finish = () => {
    if (finished) return false;
    finished = true;
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    return true;
  };
  const release = () => {
    try { reader.releaseLock(); } catch { /* already released */ }
  };
  const cancel = (reason) => {
    if (!finish()) return;
    // A peer can stall while handling cancellation. Report the bounded failure
    // immediately and release the reader whenever cancellation eventually ends.
    void reader.cancel(reason).catch(() => {}).finally(release);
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
          release();
          controller.close();
          return;
        }
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          const error = new ResponseTooLargeError(label, maxBytes);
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

  return new Response(body, { headers: response.headers });
};

/**
 * @param {Response} response
 * @param {{maxBytes: number, label: string, signal?: AbortSignal | null}} options
 * @returns {Promise<string>}
 */
const readBoundedText = async (response, options) => boundResponse(response, options).text();

/**
 * @param {Response} response
 * @param {{maxBytes: number, label: string, signal?: AbortSignal | null}} options
 * @returns {Promise<any>}
 */
const readBoundedJson = async (response, options) => boundResponse(response, options).json();

module.exports = {
  MAX_EXCHANGE_RESPONSE_BYTES,
  MAX_TELEGRAM_RESPONSE_BYTES,
  ResponseTooLargeError,
  isResponseTooLargeError,
  readBoundedJson,
  readBoundedText,
};
