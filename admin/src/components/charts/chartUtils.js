// One colour for the domain bar, tick lines and outlined labels.
export const solidAxis = (color) => ({ stroke: color, domainFill: color, textFill: color, textStroke: color })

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

// Shared recharts axis tick + grid styles (dark theme)
export const AXIS_TICK = { fontSize: 10, fill: '#9ca3af' }
export const GRID = { stroke: '#374151', strokeDasharray: '3 3' }
