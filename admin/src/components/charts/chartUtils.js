import { formatDateTime } from '../../utils/format.mjs'

// One colour for the domain bar, tick lines and outlined labels.
export const solidAxis = (color) => ({ stroke: color, domainFill: color, textFill: color, textStroke: color })

// Compact currency formatting for axes
export function formatUsdTick(value) {
  const absValue = Math.abs(value)
  const sign = value < 0 ? '-' : ''
  if (absValue >= 1000000) return `${sign}$${(absValue / 1000000).toFixed(1)}M`
  if (absValue >= 1000) return `${sign}$${(absValue / 1000).toFixed(1)}K`
  return `${sign}$${absValue.toFixed(0)}`
}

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

// Smart date formatter based on time span
export function getSmartDateFormatter(startDate, endDate) {
  const spanMs = endDate - startDate
  const spanHours = spanMs / (1000 * 60 * 60)
  const spanDays = spanHours / 24

  if (spanHours < 24) {
    // Less than a day: show time only
    return (d) => formatDateTime(d, 'shortTime')
  } else if (spanDays < 3) {
    // Less than 3 days: show day + time
    return (d) => {
      const date = new Date(d)
      return `${date.getDate()} ${formatDateTime(d, 'shortTime')}`
    }
  } else if (spanDays < 14) {
    // Less than 2 weeks: show date + time
    return (d) => formatDateTime(d)
  } else {
    // More than 2 weeks: show date only
    return (d) => formatDateTime(d, 'shortDate')
  }
}

// Get appropriate tick count based on time span
export function getSmartTickCount(spanMs, containerWidth) {
  const baseTicks = containerWidth < 400 ? 4 : containerWidth < 600 ? 6 : 8
  const spanHours = spanMs / (1000 * 60 * 60)

  if (spanHours < 6) return Math.min(baseTicks, 6)
  if (spanHours < 24) return baseTicks
  return baseTicks
}

// Responsive margin calculation based on container width
export function getResponsiveMargin(containerWidth) {
  return {
    top: 10,
    right: 15,
    bottom: 30,
    left: containerWidth < 300 ? 40 : containerWidth < 400 ? 50 : 60,
  }
}

// Responsive font size for axes
export function getAxisFontSize(containerWidth) {
  if (containerWidth < 300) return '9px'
  if (containerWidth < 400) return '10px'
  return '11px'
}

// Shared recharts axis tick + grid styles (dark theme)
export const AXIS_TICK = { fontSize: 10, fill: '#9ca3af' }
export const GRID = { stroke: '#374151', strokeDasharray: '3 3' }
