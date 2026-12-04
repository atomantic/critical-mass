// @ts-check
// The fund write lock: registers a state.json writer with the restore drain and
// serializes it against the fund's other writers. Convert DCA's import runs
// under it (issue #2100), and the Simple DCA engine's entry points re-export
// this same module-level instance, so there is exactly one lock and one set of
// counters.
const { getDefaultPair } = require('./config-utils');
const { trackPendingWrite } = require('./pending-writes');
const { fundKey } = require('./shared-utils');

/**
 * Resolve which fund a call targets, once, at the module boundary.
 *
 * Every config read, state read/write and placement-intent lookup is keyed off
 * the resolved pair, so a caller that names a fund can no longer have its order
 * land on the exchange's default fund. An omitted pair still resolves to the
 * default fund; `undefined` is preserved when an exchange has no configured
 * fund so downstream path resolution behaves as it always did.
 * Deliberately lenient (unlike config-utils `requireFundPair`, which throws):
 * checkStatus and friends are legitimately called for exchanges with no fund.
 * @param {string} exchange - Exchange name
 * @param {string} [pair] - Requested fund pair
 * @returns {string|undefined} Resolved pair
 */
const resolveFundPairOrUndefined = (exchange, pair) => pair ?? getDefaultPair(exchange) ?? undefined;

/** @type {Map<string, Promise<void>>} */
const fundLocks = new Map();

/**
 * Serialize state-writing operations on one fund.
 *
 * Each operation loads state.json, awaits the exchange, then saves; two of
 * them interleaved on one fund lose one side's update, and an operator sell
 * retry interleaved with a cycle could hand the same buy to the cycle's
 * awaiting-sell recovery and place two sells for it (issue #1035). A rejected
 * operation still releases the next one.
 * @template T
 * @param {string} key - Fund key
 * @param {() => Promise<T>} run - Operation
 * @returns {Promise<T>} The operation's own result
 */
const withFundLock = (key, run) => {
  const previous = fundLocks.get(key) ?? Promise.resolve();
  const current = previous.then(run);
  const tail = current.then(() => {}, () => {});
  fundLocks.set(key, tail);
  tail.then(() => {
    if (fundLocks.get(key) === tail) fundLocks.delete(key);
  });
  return current;
};

/**
 * Stamp the fund a mutating entry point actually acted on onto its result.
 *
 * Done once here rather than at each of the cycle's many return points, so
 * every outcome — success, skip, refusal, failure — names its fund and a
 * future drift between the caller's selector and the fund the engine used is
 * visible to the client instead of silent (#546).
 * @template {Object} T
 * @param {Promise<T>} result - The entry point's result
 * @param {string|undefined} pair - Fund the call resolved to
 * @returns {Promise<T & {pair: string|null}>} Result carrying its fund
 */
const withFund = (result, pair) => result.then((value) => /** @type {T & {pair: string|null}} */ ({ ...(/** @type {object} */ (value)), pair: pair ?? null }));

const MAX_FUND_OPERATIONS = 8;
const MAX_GATEWAY_OPERATIONS = 32;

/** @type {Map<string, number>} */
const fundOperationCounts = new Map();
let gatewayOperationCount = 0;

class DcaBusyError extends Error {
  constructor(message = 'DCA queue capacity reached; retry after outstanding operations complete', details = {}) {
    super(message);
    this.name = 'DcaBusyError';
    this.code = 'dca-busy';
    this.status = 503;
    this.statusCode = 503;
    this.retryAfter = 1;
    this.headers = { 'Retry-After': '1' };
    this.success = false;
    this.error = message;
    if (details.exchange) this.exchange = details.exchange;
    if (details.pair) this.pair = details.pair;
    if (details.fund) this.fund = details.fund;
  }
}

const isDcaBusy = (value) => Boolean(
  value && (value.code === 'dca-busy' || value.name === 'DcaBusyError')
);

/**
 * Wrap a mutating entry point: resolve its fund once, register it with the
 * restore drain (issue #429) and serialize it with the fund's other
 * state-writing operations (issue #1035).
 *
 * Admitted work is bounded to at most MAX_FUND_OPERATIONS per fund and
 * MAX_GATEWAY_OPERATIONS across the gateway (issue #1814). Excess operations
 * are rejected immediately with a typed dca-busy failure before registering
 * as pending writes or chaining onto fund locks.
 * @template T
 * @param {string} label - Pending-write label prefix
 * @param {string} exchange - Exchange name
 * @param {string|undefined} pair - Requested fund pair
 * @param {(fund: string|undefined) => Promise<T>} run - The operation
 * @returns {Promise<T & {pair: string|null}>} Result carrying its fund
 */
const runFundWrite = (label, exchange, pair, run) => {
  const fund = resolveFundPairOrUndefined(exchange, pair);
  const key = fundKey(exchange, fund);

  const currentFundOps = fundOperationCounts.get(key) || 0;
  if (currentFundOps >= MAX_FUND_OPERATIONS || gatewayOperationCount >= MAX_GATEWAY_OPERATIONS) {
    return Promise.reject(new DcaBusyError(
      `DCA operation capacity reached for fund ${key} (${currentFundOps}/${MAX_FUND_OPERATIONS}) or gateway (${gatewayOperationCount}/${MAX_GATEWAY_OPERATIONS}); retry later`,
      { exchange, pair, fund }
    ));
  }

  gatewayOperationCount++;
  fundOperationCounts.set(key, currentFundOps + 1);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    gatewayOperationCount = Math.max(0, gatewayOperationCount - 1);
    const count = (fundOperationCounts.get(key) || 1) - 1;
    if (count <= 0) {
      fundOperationCounts.delete(key);
    } else {
      fundOperationCounts.set(key, count);
    }
  };

  try {
    return withFund(
      trackPendingWrite(`${label}:${key}`, () => withFundLock(key, () => run(fund))),
      fund
    ).finally(release);
  } catch (syncErr) {
    release();
    throw syncErr;
  }
};

module.exports = {
  runFundWrite,
  DcaBusyError,
  isDcaBusy,
  MAX_FUND_OPERATIONS,
  MAX_GATEWAY_OPERATIONS,
  resolveFundPairOrUndefined,
  _test: {
    getOperationCounts: () => ({
      gateway: gatewayOperationCount,
      funds: new Map(fundOperationCounts),
    }),
    resetOperationCounts: () => {
      gatewayOperationCount = 0;
      fundOperationCounts.clear();
    },
  },
};
