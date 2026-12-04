// @ts-check
/**
 * Returns a promise plus its resolve/reject functions, for tests that gate async code by hand.
 */
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

module.exports = { deferred };
