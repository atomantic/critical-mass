// @ts-check
/**
 * Bounded Concurrency Helpers
 *
 * Zero-dependency async worker-pool primitives with input-order preservation,
 * fail-fast error draining, and optional early-stop support.
 */

/**
 * Run an async worker over `items` with at most `concurrency` in-flight calls.
 * Preserves input order, clamps `concurrency` to at least `1`, stops dispatching
 * new items if any call throws or `shouldContinue` returns `false`, waits for
 * all already-active workers to settle, and marks unstarted items as `skipped`.
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} fn
 * @param {() => boolean} [shouldContinue]
 * @returns {Promise<{
 *   results: Array<{status: 'fulfilled', item: T, value: R} | {status: 'rejected', item: T, reason: any} | {status: 'skipped', item: T}>,
 *   hasError: boolean,
 *   firstError: any,
 *   stoppedInactive: boolean,
 * }>}
 */
const mapWithConcurrencySettled = async (items, concurrency, fn, shouldContinue) => {
  /** @type {Array<{status: 'fulfilled', item: T, value: R} | {status: 'rejected', item: T, reason: any} | {status: 'skipped', item: T}>} */
  const results = items.map((item) => ({ status: /** @type {const} */ ('skipped'), item }));
  if (items.length === 0) {
    return { results, hasError: false, firstError: undefined, stoppedInactive: false };
  }
  let nextIndex = 0;
  let hasError = false;
  /** @type {any} */
  let firstError;
  let stoppedInactive = false;
  const normalizedConcurrency = Number.isNaN(concurrency) ? 1 : concurrency;
  const workerCount = Math.min(Math.max(1, Math.floor(normalizedConcurrency)), items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (!hasError && !stoppedInactive && nextIndex < items.length) {
      if (shouldContinue && !shouldContinue()) {
        stoppedInactive = true;
        return;
      }
      const idx = nextIndex++;
      try {
        const value = await fn(items[idx], idx);
        results[idx] = { status: 'fulfilled', item: items[idx], value };
      } catch (err) {
        results[idx] = { status: 'rejected', item: items[idx], reason: err };
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        return;
      }
    }
  }));
  return { results, hasError, firstError, stoppedInactive };
};

/**
 * Run an async mapper over `items` with at most `concurrency` in-flight calls,
 * preserving result order. Stops scheduling new work on the first error while
 * waiting for already-started workers to settle before rethrowing `firstError`.
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} concurrency
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
const mapWithConcurrency = async (items, concurrency, fn) => {
  const settled = await mapWithConcurrencySettled(items, concurrency, fn);
  if (settled.hasError) throw settled.firstError;
  return settled.results.map((r) => /** @type {{status: 'fulfilled', item: T, value: R}} */ (r).value);
};

module.exports = {
  mapWithConcurrency,
  mapWithConcurrencySettled,
};
