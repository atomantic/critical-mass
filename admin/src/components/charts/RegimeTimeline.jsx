import { memo, useId, useMemo } from 'react'
import { formatTime, timeScale } from '../../lib/chart-math'
import ChartDataAlternative from './ChartDataAlternative'
import { ChartPatterns } from './primitives/ChartPatterns'
import { useChartPatternIds } from './primitives/chartPatternIds'
import { CHART_CONTRAST } from './chartStyles'
import { useElementSize } from './primitives/chartMeasurement'
import {
  REGIME_INTERVAL_COLUMNS,
  buildRegimeIntervals,
  describeRegimeIntervals,
  formatClock,
  regimeIntervalRows,
} from './chartDataText'

// Regime colors, compact codes, and pattern keys
const REGIME_COLORS = {
  HARVEST: '#22c55e',
  CAUTION: '#eab308',
  TREND: '#ef4444',
}

const REGIME_CODES = {
  HARVEST: 'H',
  CAUTION: 'C',
  TREND: 'T',
}

const REGIME_PATTERN_KEYS = {
  HARVEST: 'regimeHarvest',
  CAUTION: 'regimeCaution',
  TREND: 'regimeTrend',
}

const REGIME_PATTERN_NAMES = ['regimeHarvest', 'regimeCaution', 'regimeTrend']
const REGIME_LEGEND_MODES = ['HARVEST', 'CAUTION', 'TREND']

const formatHourMinute = formatTime('%H:%M')

/**
 * Horizontal bar showing regime history
 * Color-coded segments (green=HARVEST, yellow=CAUTION, red=TREND)
 * Compact ~60px height
 */
function RegimeTimeline({
  data = [],
  currentRegime,
  height = 60,
  className = '',
}) {
  const [containerRef, { width: containerWidth }] = useElementSize()
  const headingId = useId()
  const summaryId = useId()
  const patternIds = useChartPatternIds()

  // Sort and prepare regime data
  const { regimeData, timeWindow } = useMemo(() => {
    const now = Date.now()
    const timeWindow = { now, timeStart: now - 60 * 60 * 1000 }
    if (data.length === 0 && currentRegime) {
      // If no history but we have current regime, show it
      return { timeWindow, regimeData: [{
        mode: currentRegime.mode,
        timestamp: currentRegime.since || now - 60000,
      }] }
    }
    return { timeWindow, regimeData: [...data].sort((a, b) => a.timestamp - b.timestamp) }
  }, [data, currentRegime])

  const textAlternative = useMemo(() => {
    const { now, timeStart } = timeWindow
    const intervals = buildRegimeIntervals(regimeData, timeStart, now)
    return {
      summary: [
        `Window: ${formatClock(timeStart)} to now (${formatClock(now)}).`,
        describeRegimeIntervals(intervals),
      ],
      getTables: () => [{
        caption: `Regime intervals from ${formatClock(timeStart)} to now`,
        columns: REGIME_INTERVAL_COLUMNS,
        rows: regimeIntervalRows(intervals),
      }],
    }
  }, [regimeData, timeWindow])

  const chart = useMemo(() => {
    if (containerWidth === 0) return null
    const margin = { top: 20, right: 10, bottom: 20, left: 10 }
    const innerWidth = containerWidth - margin.left - margin.right
    const innerHeight = height - margin.top - margin.bottom
    const barHeight = Math.min(24, innerHeight)
    const { now, timeStart } = timeWindow
    const xScale = timeScale([timeStart, now], [0, innerWidth])

    // One segment per regime, from its start (clamped to the window) to the next regime or now.
    const segments = regimeData.flatMap((regime, i) => {
      const startTime = Math.max(regime.timestamp, timeStart)
      const endTime = i < regimeData.length - 1 ? regimeData[i + 1].timestamp : now
      if (!(startTime < now && endTime > timeStart)) return []
      const x = xScale(startTime)
      const segmentWidth = xScale(endTime) - x
      if (!(segmentWidth > 0)) return []
      const left = Math.max(0, x)
      return [{ mode: regime.mode, first: i === 0, left, width: Math.min(segmentWidth, innerWidth - left), segmentWidth }]
    })
    return { margin, innerWidth, innerHeight, barHeight, segments, timeStart }
  }, [regimeData, timeWindow, height, containerWidth])

  return (
    <div ref={containerRef} className={`bg-gray-800 rounded-lg p-3 ${className}`}>
      <span id={headingId} className="sr-only">Regime Timeline (1 hour)</span>
      <svg
        role="img"
        aria-labelledby={headingId}
        aria-describedby={summaryId}
        className="w-full"
        width={chart ? containerWidth : undefined}
        height={chart ? height : undefined}
        style={{ height }}
      >
        <ChartPatterns ids={patternIds} names={REGIME_PATTERN_NAMES} />
        {chart && (
          <g transform={`translate(${chart.margin.left},${chart.margin.top})`}>
            <rect x={0} y={(chart.innerHeight - chart.barHeight) / 2} width={chart.innerWidth} height={chart.barHeight} fill="#374151" rx={4} />
            {regimeData.length > 0 ? chart.segments.map((segment, i) => {
              const patternKey = REGIME_PATTERN_KEYS[segment.mode] || REGIME_PATTERN_KEYS.HARVEST
              const label = segment.width > 50
                ? segment.mode
                : segment.width >= 16
                  ? (REGIME_CODES[segment.mode] || segment.mode.slice(0, 1))
                  : null
              return (
                <g key={i}>
                  <rect
                    className="regime-segment"
                    data-regime={segment.mode}
                    x={segment.left}
                    y={(chart.innerHeight - chart.barHeight) / 2}
                    width={segment.width}
                    height={chart.barHeight}
                    fill={`url(#${patternIds[patternKey]})`}
                    stroke={REGIME_COLORS[segment.mode] || REGIME_COLORS.HARVEST}
                    strokeWidth={1}
                    rx={segment.first ? 4 : 0}
                  />
                  {/* Full name for wide segments (> 50px), compact single-letter code for narrow segments (16-50px) */}
                  {label && (
                    <text
                      x={segment.left + segment.width / 2}
                      y={chart.innerHeight / 2 + 4}
                      textAnchor="middle"
                      fill={CHART_CONTRAST.regimeSegmentText}
                      fontSize="10px"
                      fontWeight="600"
                    >
                      {label}
                    </text>
                  )}
                </g>
              )
            }) : (
              <text x={chart.innerWidth / 2} y={chart.innerHeight / 2 + 4} textAnchor="middle" fill={CHART_CONTRAST.regimeSegmentText} fontSize="10px">
                No regime history
              </text>
            )}
            {/* Current time marker */}
            <line
              x1={chart.innerWidth}
              x2={chart.innerWidth}
              y1={(chart.innerHeight - chart.barHeight) / 2 - 4}
              y2={(chart.innerHeight + chart.barHeight) / 2 + 4}
              stroke="#fff"
              strokeWidth={2}
            />
            <text x={0} y={chart.innerHeight + 12} fill={CHART_CONTRAST.axisText} fontSize="9px">{formatHourMinute(new Date(chart.timeStart))}</text>
            <text x={chart.innerWidth} y={chart.innerHeight + 12} textAnchor="end" fill={CHART_CONTRAST.axisText} fontSize="9px">Now</text>
            <text x={0} y={-6} fill={CHART_CONTRAST.axisText} fontSize="11px" fontWeight="500">Regime Timeline (1 hour)</text>
          </g>
        )}
      </svg>
      <div role="group" className="flex flex-wrap items-center gap-3 mt-1.5 text-2xs text-gray-300" aria-label="Regime legend">
        {REGIME_LEGEND_MODES.map((mode) => (
          <span key={mode} className="inline-flex items-center gap-1.5">
            <svg width={14} height={10} aria-hidden="true" className="shrink-0">
              <rect
                x={0.5}
                y={0.5}
                width={13}
                height={9}
                rx={1.5}
                fill={`url(#${patternIds[REGIME_PATTERN_KEYS[mode]]})`}
                stroke={REGIME_COLORS[mode]}
                strokeWidth={1}
              />
            </svg>
            <span>{REGIME_CODES[mode]} · {mode}</span>
          </span>
        ))}
      </div>
      <ChartDataAlternative summaryId={summaryId} summary={textAlternative.summary} getTables={textAlternative.getTables} />
    </div>
  )
}

export default memo(RegimeTimeline)
