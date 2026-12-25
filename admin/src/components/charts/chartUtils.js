import { formatTime } from '../../lib/chart-math'
import { isUsdQuote } from '../../utils/format.mjs'
import { CHART_CONTRAST } from './chartStyles'

export const AXIS_STROKE = CHART_CONTRAST.axisStroke
export const formatHourMinute = formatTime('%H:%M')

// One colour for the domain bar, tick lines and outlined labels.
export const solidAxis = (color = AXIS_STROKE) => ({ stroke: color, domainFill: color, textFill: color, textStroke: color })

// Compact price format for axes/charts
export function formatPriceCompact(value) {
  const absValue = Math.abs(value || 0)
  const sign = value < 0 ? '-' : ''
  if (absValue >= 1000000) return `${sign}$${(absValue / 1000000).toFixed(1)}M`
  if (absValue >= 1000) return `${sign}$${(absValue / 1000).toFixed(1)}K`
  if (absValue >= 100) return `${sign}$${absValue.toFixed(0)}`
  if (absValue >= 1) return `${sign}$${absValue.toFixed(2)}`
  if (absValue >= 0.01) return `${sign}$${absValue.toFixed(4)}`
  return `${sign}$${absValue.toFixed(5)}`
}

// Axis-tick form for a pair's quote currency: `$` only for USD-pegged quotes.
// Ticks carry no unit (the margins are fixed); labels name the currency.
export const priceTickFormatter = (quoteCurrency) => isUsdQuote(quoteCurrency)
  ? formatPriceCompact
  // Crypto quotes price far below a cent, where fixed decimals collapse ticks.
  : (value) => value && Math.abs(value) < 0.01
    ? value.toLocaleString('en-US', { maximumSignificantDigits: 4 })
    : formatPriceCompact(value).replace('$', '')

// Shared recharts axis tick + grid styles (dark theme)
export const AXIS_TICK = { fontSize: 10, fill: CHART_CONTRAST.axisText }
export const GRID = { stroke: '#374151', strokeDasharray: '3 3' }
