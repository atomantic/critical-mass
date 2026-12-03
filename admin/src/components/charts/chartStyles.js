// Chart color palette (Tailwind-inspired dark theme)
export const colors = {
  blue: '#3b82f6',
  green: '#10b981',
  yellow: '#f59e0b',
  purple: '#8b5cf6',
  red: '#ef4444',
  cyan: '#06b6d4',
  gray: '#64748b',
  lightGray: '#94a3b8',
  darkGray: '#334155',
  darkBg: '#1e293b',
  gridLine: '#374151',
}

// Faint dashed horizontal grid behind the time-series charts
export const DASHED_GRID = { stroke: colors.gridLine, strokeDasharray: '3,3', strokeOpacity: 0.5 }

// Opacity variants for fills
export const colorWithOpacity = (color, opacity = 0.3) => {
  const hex = color.replace('#', '')
  const r = parseInt(hex.substring(0, 2), 16)
  const g = parseInt(hex.substring(2, 4), 16)
  const b = parseInt(hex.substring(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${opacity})`
}

// BTC chart shared tooltip style (dark theme)
export const BTC_TOOLTIP_STYLE = {
  backgroundColor: '#1f2937',
  border: '1px solid #374151',
  borderRadius: '8px',
  fontSize: '12px',
}
