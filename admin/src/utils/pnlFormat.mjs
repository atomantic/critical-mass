import { plural } from './plural.mjs'

// Presentation helpers for profit/loss values. Zero counts as non-negative (green, '+');
// missing or non-finite values stay neutral gray with no sign prefix.
export const pnlColorClass = (n) => (!Number.isFinite(n) ? 'text-gray-400' : n >= 0 ? 'text-green-400' : 'text-red-400')

export const signedPrefix = (n) => (Number.isFinite(n) && n >= 0 ? '+' : '')

// The server annualises short windows linearly (apyBasis 'simple'); say so, with
// the window length, instead of calling that figure an APY.
export const apyLabel = (apyBasis, elapsedDays) => (apyBasis === 'simple' && elapsedDays >= 1
  ? `Total return annualised, ${plural(Math.floor(elapsedDays), 'day')}`
  : 'Total-return APY')
