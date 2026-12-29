import { memo, useMemo } from 'react'
import { areaPath, linePath, linearScale, max } from '../../lib/chart-math'
import { solidAxis } from './chartUtils'
import { CHART_CONTRAST } from './chartStyles'
import RegimeChartFrame from './RegimeChartFrame'
import { useRegimeSeriesData } from './useRegimeSeriesData'
import { Axis } from './primitives/Axis'
import {
  buildRegimeIntervals,
  buildRegimeIntervalTable,
  describeRegimeIntervals,
  describeSeries,
  describeWindow,
  formatClock,
  formatPct,
  formatStamp,
  summarizeSeries,
} from './chartDataText'

const VOL_AMBER = '#f59e0b'
const WINDOW_MS = 15 * 60 * 1000
const MARGIN = { top: 20, right: 60, bottom: 30, left: 50 }
const LEGEND_ITEMS = [
  { label: 'ATR 1m', color: '#3b82f6', dashArray: undefined },
  { label: 'ATR 5m', color: '#8b5cf6', dashArray: '8,3' },
  { label: 'Real Vol', color: VOL_AMBER, dashArray: '4,2' },
]

/**
 * Volatility chart showing ATR 1m/5m as stacked areas
 * with realized vol line overlay and regime-colored background zones
 */
function VolatilityChart({
  atrData = [],
  regimeData = [],
  height = 300,
  className = '',
  quoteCurrency,
  error = null,
  onRetry,
}) {
  const {
    formatPrice,
    quoteLabel,
    formatTick,
    isUsd,
    containerRef,
    containerWidth,
    headingId,
    summaryId,
    chartData,
    sortedRegimes,
    plot,
  } = useRegimeSeriesData({
    data: atrData,
    regimeData,
    windowMs: WINDOW_MS,
    quoteCurrency,
    height,
    margin: MARGIN,
  })

  // Text equivalent derived from the exact samples and regime boundaries plotted.
  const textAlternative = useMemo(() => {
    if (chartData.length < 2) return null
    const start = chartData[0].timestamp
    const end = chartData[chartData.length - 1].timestamp
    const intervals = buildRegimeIntervals(sortedRegimes, start, end)
    const summary = [
      describeWindow(chartData, 'volatility samples'),
      describeSeries('ATR 1m', summarizeSeries(chartData, 'atr1m'), formatPrice),
      describeSeries('ATR 5m', summarizeSeries(chartData, 'atr5m'), formatPrice),
      describeSeries('Realized volatility', summarizeSeries(chartData, 'realizedVol'), formatPct),
      describeSeries('Volatility baseline', summarizeSeries(chartData, 'volBaseline'), formatPct),
      describeRegimeIntervals(intervals, 'the latest sample'),
    ]
    return {
      summary,
      getTables: () => [
        {
          caption: `Volatility samples from ${formatClock(start)} to ${formatClock(end)}`,
          columns: [
            { key: 'time', label: 'Time' },
            { key: 'atr1m', label: `ATR 1m (${quoteLabel})` },
            { key: 'atr5m', label: `ATR 5m (${quoteLabel})` },
            { key: 'realizedVol', label: 'Realized volatility (%)' },
            { key: 'volBaseline', label: 'Volatility baseline (%)' },
          ],
          rows: chartData,
          formatRow: d => ({
            time: formatStamp(d.timestamp),
            atr1m: formatPrice(d.atr1m),
            atr5m: formatPrice(d.atr5m),
            realizedVol: formatPct(d.realizedVol),
            volBaseline: formatPct(d.volBaseline),
          }),
        },
        buildRegimeIntervalTable(intervals),
      ],
    }
  }, [chartData, sortedRegimes, formatPrice, quoteLabel])

  const chart = useMemo(() => {
    if (!plot) return null
    const { innerHeight, xScale } = plot
    // ATR in the quote currency on the left axis, volatility % on the right.
    const atrMax = max(chartData, d => Math.max(d.atr1m, d.atr5m)) || 100
    const yAtr = linearScale([0, atrMax * 1.1], [innerHeight, 0])
    const volMax = max(chartData, d => Math.max(d.realizedVol, d.volBaseline)) || 5
    const yVol = linearScale([0, volMax * 1.1], [innerHeight, 0])

    const atX = d => xScale(d.timestamp)
    const atrArea = key => areaPath(chartData, { x: atX, y0: innerHeight, y1: d => yAtr(d[key]) })
    const atrLine = key => linePath(chartData, { x: atX, y: d => yAtr(d[key]) })
    return {
      yAtr, yVol,
      atr5mArea: atrArea('atr5m'),
      atr1mArea: atrArea('atr1m'),
      atr1mLine: atrLine('atr1m'),
      atr5mLine: atrLine('atr5m'),
      volLine: linePath(chartData, { x: atX, y: d => yVol(d.realizedVol) }),
      baseline: chartData[chartData.length - 1]?.volBaseline,
    }
  }, [chartData, plot])

  return (
    <RegimeChartFrame
      containerRef={containerRef}
      containerWidth={containerWidth}
      height={height}
      className={className}
      hasData={chartData.length >= 2}
      emptyMessage="Collecting volatility data..."
      error={error}
      onRetry={onRetry}
      headingId={headingId}
      summaryId={summaryId}
      heading="Volatility"
      plot={plot}
      zoneAlpha={0.1}
      axisUnitLabel={!isUsd ? `ATR (${quoteLabel})` : null}
      yScale={chart?.yAtr}
      leftAxisTicks={5}
      formatTick={formatTick}
      textAlternative={textAlternative}
      afterAxes={chart && (
        <>
          <Axis
            orient="right"
            transform={`translate(${plot.innerWidth},0)`}
            scale={chart.yVol}
            ticks={chart.yVol.ticks(5)}
            format={d => `${d.toFixed(1)}%`}
            {...solidAxis(VOL_AMBER)}
          />
          {/* Legend at bottom-left over a translucent backing */}
          <g transform={`translate(5, ${plot.innerHeight - 50})`}>
            <rect x={-4} y={-8} width={75} height={50} fill="rgba(31, 41, 55, 0.9)" rx={4} />
            {LEGEND_ITEMS.map((item, i) => (
              <g key={item.label} transform={`translate(0, ${i * 14})`}>
                <line x1={0} x2={16} y1={0} y2={0} stroke={item.color} strokeWidth={2} strokeDasharray={item.dashArray ?? 'none'} />
                <text x={20} y={4} fill={CHART_CONTRAST.axisText} fontSize="10px">{item.label}</text>
              </g>
            ))}
          </g>
        </>
      )}
    >
      {chart && (
        <>
          <path d={chart.atr5mArea} fill="rgba(139, 92, 246, 0.2)" />
          <path d={chart.atr1mArea} fill="rgba(59, 130, 246, 0.3)" />
          <path d={chart.atr1mLine} fill="none" stroke="#3b82f6" strokeWidth={2} />
          <path d={chart.atr5mLine} fill="none" stroke="#8b5cf6" strokeWidth={2} strokeDasharray="8,3" />
          <path d={chart.volLine} fill="none" stroke={VOL_AMBER} strokeWidth={1.5} strokeDasharray="4,2" />
          {Boolean(chart.baseline) && (
            <line
              x1={0}
              x2={plot.innerWidth}
              y1={chart.yVol(chart.baseline)}
              y2={chart.yVol(chart.baseline)}
              stroke={VOL_AMBER}
              strokeWidth={1}
              strokeDasharray="2,4"
              opacity={0.5}
            />
          )}
        </>
      )}
    </RegimeChartFrame>
  )
}

export default memo(VolatilityChart)
