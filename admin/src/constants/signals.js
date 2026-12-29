import {
  isHeldLong,
  resolveActionLabel as getActionLabel,
  labelHistoryActions,
  compactHistoryActions,
} from '../../../shared/signal-actions.mjs'

export const signalBadgeColors = {
  STRONG_BUY: 'bg-green-500/20 border-green-500/40 text-green-400',
  BUY: 'bg-green-500/10 border-green-500/20 text-green-400',
  NEUTRAL: 'bg-gray-500/10 border-gray-500/20 text-gray-400',
  SELL: 'bg-red-500/10 border-red-500/20 text-red-400',
  STRONG_SELL: 'bg-red-500/20 border-red-500/40 text-red-300',
  NO_TRADE_ZONE: 'bg-yellow-500/20 border-yellow-500/40 text-yellow-400',
  OPEN: 'bg-green-500/20 border-green-500/40 text-green-400',
  HOLD: 'bg-gray-500/10 border-gray-500/20 text-gray-400',
  CLOSE: 'bg-red-500/20 border-red-500/40 text-red-300',
}

// Keys are the signal engine's `source` values; `unknown` is rounds opened before it was recorded.
export const SETUP_LABELS = { composite: 'Composite', 'composite-hold': 'Composite hold', 'flush-setup': 'Flush setup', unknown: 'Unknown setup' }

/**
 * Resolve the operator-facing action for SignalBanner / SignalPanel.
 * When the operator has an active manual position in PositionTracker, resolve
 * against that manual position instead of letting the paper perpBook override it.
 */
export const resolveDisplayAction = ({ liveReady, type, indicators, signal, position }) => {
  if (!liveReady) return { action: null, fromManualPosition: false }
  if (isHeldLong(position)) {
    return { action: getActionLabel(type, position), fromManualPosition: true }
  }
  return {
    action: indicators?.action || signal?.action || getActionLabel(type, indicators?.perp || signal?.perp),
    fromManualPosition: false,
  }
}

export { labelHistoryActions, compactHistoryActions }
