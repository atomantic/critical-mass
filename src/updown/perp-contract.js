// @ts-check

/** BTC represented by one UpDown perpetual contract. */
const PERP_CONTRACT_SIZE_BTC = 0.01

/**
 * Calculate USD P&L for an UpDown perpetual position.
 *
 * @param {number} entryPrice
 * @param {number} exitPrice
 * @param {number} contracts
 * @param {1|-1} [direction=1]
 * @returns {number}
 */
const calculatePerpPnl = (entryPrice, exitPrice, contracts, direction = 1) => {
  if (![entryPrice, exitPrice, contracts, direction].every(Number.isFinite)) return 0
  return (exitPrice - entryPrice) * contracts * PERP_CONTRACT_SIZE_BTC * direction
}

/**
 * Add one closed round to its setup's tally. A round opened before the setup
 * was recorded counts under `unknown`.
 *
 * @param {Record<string, {rounds: number, wins: number, net: number}>} bySource
 * @param {string|undefined} openedBy
 * @param {number} pnl
 */
const addRoundBySource = (bySource, openedBy, pnl) => {
  const tally = bySource[openedBy || 'unknown'] ??= { rounds: 0, wins: 0, net: 0 }
  tally.rounds++
  if (pnl > 0) tally.wins++
  tally.net = Math.round((tally.net + pnl) * 1e8) / 1e8
}

/** @param {Record<string, {rounds: number, wins: number, net: number}>} bySource */
const roundBySourceNet = (bySource) => Object.fromEntries(Object.entries(bySource)
  .map(([source, tally]) => [source, { ...tally, net: Math.round(tally.net * 100) / 100 }]))

module.exports = { PERP_CONTRACT_SIZE_BTC, calculatePerpPnl, addRoundBySource, roundBySourceNet }
