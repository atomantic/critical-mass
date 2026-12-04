// @ts-check
/**
 * Per-product cache for static instrument increments (tick sizes, minimum
 * sizes). These values change rarely, so limit and stop-limit placement reads
 * them from here instead of re-fetching the public instrument endpoint on
 * every order. Concurrent callers share one in-flight request; a failed load is
 * evicted so the next call retries.
 */

const INCREMENTS_TTL_MS = 60 * 60 * 1000;

/**
 * @param {{ttlMs?: number, now?: () => number}} [options] - ttlMs defaults to one hour; now is injectable for tests
 * @returns {<T>(productId: string, load: () => Promise<T>) => Promise<Readonly<T>>}
 */
const createIncrementsCache = ({ ttlMs = INCREMENTS_TTL_MS, now = Date.now } = {}) => {
  /** @type {Map<string, {promise: Promise<any>, expiresAt: number}>} */
  const entries = new Map();

  return (productId, load) => {
    const existing = entries.get(productId);
    if (existing && existing.expiresAt > now()) return existing.promise;

    const promise = Promise.resolve().then(load).then((value) => Object.freeze(value));
    const entry = { promise, expiresAt: now() + ttlMs };
    entries.set(productId, entry);
    promise.catch(() => {
      if (entries.get(productId) === entry) entries.delete(productId);
    });
    return promise;
  };
};

module.exports = { createIncrementsCache };
