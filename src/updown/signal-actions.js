// @ts-check
/**
 * Server-side re-exports of canonical UpDown signal action resolution.
 * Canonical implementation lives in shared/signal-actions.mjs.
 */

const {
  isBuyType,
  isSellType,
  signalSide,
  isHeldLong,
  resolveAction,
  resolveActionLabel,
  labelHistoryActions,
  compactHistoryActions,
} = require('../../shared/signal-actions.mjs')

module.exports = {
  isBuyType,
  isSellType,
  signalSide,
  isHeldLong,
  resolveAction,
  resolveActionLabel,
  labelHistoryActions,
  compactHistoryActions,
}
