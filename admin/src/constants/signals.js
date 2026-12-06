import { TrendingUp, TrendingDown, Minus, CircleDot } from '../components/icons'
import {
  isHeldLong,
  resolveAction,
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

const signalIcons = {
  STRONG_BUY: TrendingUp,
  BUY: TrendingUp,
  NEUTRAL: Minus,
  SELL: TrendingDown,
  STRONG_SELL: TrendingDown,
  NO_TRADE_ZONE: Minus,
  OPEN: CircleDot,
  HOLD: Minus,
  CLOSE: TrendingDown,
}

export const getSignalIcon = (type) => signalIcons[type] || Minus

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

export { isHeldLong, resolveAction, getActionLabel, labelHistoryActions, compactHistoryActions }
