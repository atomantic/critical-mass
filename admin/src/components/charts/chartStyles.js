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

// Verified dark-theme contrast tokens (WCAG 2.2 AA on #1f2937 and tinted #374151 bars)
export const CHART_CONTRAST = {
  // 5.78:1 on #1f2937 (SC 1.4.3 text >= 4.5:1, SC 1.4.11 non-text >= 3:1)
  axisStroke: '#9ca3af',
  axisText: '#9ca3af',
  // 5.31:1 on #1f2937 (SC 1.4.3 bearish annotation text >= 4.5:1)
  bearishText: '#f87171',
  // 5.45:1 to 7.48:1 on tinted #374151 regime bars; 13.34:1 on #1f2937
  regimeSegmentText: '#f3f4f6',
  // 13.34:1 on #1f2937 dark tooltips; 17.74:1 on #fff light tooltips
  tooltipText: '#f3f4f6',
  tooltipLightText: '#111827',
  // Dark-surface plot strokes meeting SC 1.4.11 (>= 3:1 on #1f2937)
  atomokuBaseStroke: '#f87171', // 5.31:1 on #1f2937
  atomokuLead1Stroke: '#22c55e', // 6.44:1 on #1f2937
}

// Regime base colors (solid hex strokes for timeline; RGB triples for translucent XY zone bands)
export const REGIME_COLORS = {
  HARVEST: '#22c55e',
  CAUTION: '#eab308',
  TREND: '#ef4444',
}

const REGIME_RGB = {
  HARVEST: '34, 197, 94',
  CAUTION: '234, 179, 8',
  TREND: '239, 68, 68',
}

export function regimeZoneFill(mode, alpha) {
  const rgb = REGIME_RGB[mode]
  return rgb ? `rgba(${rgb}, ${alpha})` : 'transparent'
}

// BTC chart shared tooltip style (dark theme)
export const BTC_TOOLTIP_STYLE = {
  backgroundColor: '#1f2937',
  border: '1px solid #374151',
  borderRadius: '8px',
  fontSize: '12px',
  color: CHART_CONTRAST.tooltipText,
}
