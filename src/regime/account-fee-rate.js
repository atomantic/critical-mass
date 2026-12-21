// @ts-check
/**
 * The per-side fee rate a fund prices its take-profits with.
 *
 * Read from the exchange account's fees on the fund's own pair, so the
 * take-profit fee floor follows what the fund actually pays: an account on a
 * 0.5% tier is never priced as if it paid 0.1%, and a tier that improves
 * lowers the floor.
 * Precedence: an explicit `config.feeRate`, then the account's rate, then the
 * 10 bps default when the exchange has not answered yet. The account rate is
 * the maker rate unless `config.tpFeeBasis` is `taker`: a take-profit is a
 * post-only sell that rests on the book and fills as maker; only an operator's
 * "sell now" edit can cross and pay taker, and that one is priced with
 * `getTaker()`. A failed refresh keeps the last rate the exchange gave.
 */
const { DEFAULT_FEE_RATE_PER_SIDE } = require('../../shared/fee-defaults.mjs');

const REFRESH_INTERVAL_MS = 60 * 60 * 1000;
const RETRY_INTERVAL_MS = 5 * 60 * 1000;

/** @param {number} rate */
const pct = (rate) => `${(rate * 100).toFixed(4)}%`;

/**
 * @param {object} deps
 * @param {string} deps.exchange
 * @param {string} deps.productId - The fund's pair; an exchange may charge each pair differently
 * @param {{feeRate?: number, tpFeeBasis?: string}} deps.config
 * @param {{info: (message: string) => void, warn: (message: string, context?: object) => void}} deps.logger
 * @param {() => Pick<import('../types').ExchangeAdapter, 'getFeeRates'>} deps.getAdapter
 * @param {() => number} [deps.now]
 */
const createAccountFeeRate = ({ exchange, productId, config, logger, getAdapter, now = Date.now }) => {
  /** @type {import('../types').AccountFeeRates|null} */
  let account = null;
  let nextRefreshAt = 0;
  let inFlight = false;
  let failureLogged = false;

  /** The per-side rate to price with right now. */
  const get = () => config.feeRate
    ?? (config.tpFeeBasis === 'taker' ? account?.takerRate : account?.makerRate)
    ?? DEFAULT_FEE_RATE_PER_SIDE;

  /**
   * Ask the exchange for the account's fee tier when the last answer is due
   * for a refresh. Never rejects.
   * @returns {Promise<void>}
   */
  const refresh = async () => {
    const getFeeRates = getAdapter().getFeeRates;
    if (inFlight || typeof getFeeRates !== 'function' || now() < nextRefreshAt) return;
    inFlight = true;
    try {
      const rates = await getFeeRates(productId);
      const changed = !account || account.makerRate !== rates.makerRate || account.takerRate !== rates.takerRate;
      account = rates;
      nextRefreshAt = now() + REFRESH_INTERVAL_MS;
      failureLogged = false;
      if (changed) {
        const override = config.feeRate != null ? `; the configured feeRate ${pct(config.feeRate)} is used instead` : '';
        logger.info(`💸 [${exchange}] Account fee tier${rates.tier ? ` ${rates.tier}` : ''}: maker ${pct(rates.makerRate)}, taker ${pct(rates.takerRate)}${override}`);
      }
    } catch (err) {
      nextRefreshAt = now() + RETRY_INTERVAL_MS;
      // Once per outage: a key that cannot read the fee tier would otherwise warn every retry.
      if (failureLogged) return;
      failureLogged = true;
      logger.warn(
        `⚠️ [${exchange}] Could not read the account fee tier: ${err instanceof Error ? err.message : String(err)}; pricing take-profits with ${pct(get())} per side`,
        { feeRatePerSide: get() }
      );
    } finally {
      inFlight = false;
    }
  };

  /** The per-side rate a sell that crosses the book pays (the operator's "sell now" edit). */
  const getTaker = () => config.feeRate ?? account?.takerRate ?? DEFAULT_FEE_RATE_PER_SIDE;

  return { get, getTaker, refresh, getAccountRates: () => account };
};

module.exports = { createAccountFeeRate, REFRESH_INTERVAL_MS, RETRY_INTERVAL_MS };
