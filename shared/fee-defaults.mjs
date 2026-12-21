/**
 * Fallback per-side fee rate (10 bps) used when `config.feeRate` is not set.
 *
 * Shared by the regime engine (TP fee floor, stranded-dust budget, dashboard
 * estimates) and the dry-run executor, so every fee estimate starts from the
 * same number. A live fund reads its account's fee tier from the exchange
 * first (`src/regime/account-fee-rate.js`) and uses this only until the
 * exchange answers. Every site uses `??`, so an explicit 0 (zero-fee) is
 * honored consistently.
 */
export const DEFAULT_FEE_RATE_PER_SIDE = 0.001;
