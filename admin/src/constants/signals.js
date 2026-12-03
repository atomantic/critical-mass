import { TrendingUp, TrendingDown, Minus, Plus, CircleDot } from '../components/icons'
import {
  resolveAction,
  resolveActionLabel as getActionLabel,
  labelHistoryActions,
} from '../../../shared/signal-actions.mjs'

export const signalBadgeColors = {
  STRONG_BUY: 'bg-green-500/20 border-green-500/40 text-green-400',
  BUY: 'bg-green-500/10 border-green-500/20 text-green-400',
  NEUTRAL: 'bg-gray-500/10 border-gray-500/20 text-gray-400',
  SELL: 'bg-red-500/10 border-red-500/20 text-red-400',
  STRONG_SELL: 'bg-red-500/20 border-red-500/40 text-red-300',
  NO_TRADE_ZONE: 'bg-yellow-500/20 border-yellow-500/40 text-yellow-400',
  OPEN: 'bg-green-500/20 border-green-500/40 text-green-400',
  ADD: 'bg-teal-500/20 border-teal-500/40 text-teal-400',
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
  ADD: Plus,
  HOLD: Minus,
  CLOSE: TrendingDown,
}

export const getSignalIcon = (type) => signalIcons[type] || Minus

export { resolveAction, getActionLabel, labelHistoryActions }
