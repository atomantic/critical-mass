import { memo, useMemo } from 'react'
import { areaPath, linePath, linearScale, max, min } from '../../lib/chart-math'
import { CHART_CONTRAST } from './chartStyles'
import InfoTooltip from '../ui/InfoTooltip'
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
  formatStamp,
  isNum,
  summarizeSeries,
} from './chartDataText'

const PRICE_BLUE = '#60a5fa'
const WINDOW_MS = 60 * 60 * 1000
const MARGIN = { top: 20, right: 60, bottom: 30, left: 60 }

/**
 * Price chart with ATR bands for the regime dashboard
 * Shows 1 hour of price data with trigger zones
 */
function RegimePriceChart({
  priceData = [],
  regimeData = [],
  currentPrice,
  anchorPrice,
  atr,
  kFactor = 0.6,
  height = 280,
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
    data: priceData,
    regimeData,
    windowMs: WINDOW_MS,
    quoteCurrency,
    height,
    margin: MARGIN,
  })
  const tickUnit = isUsd ? '' : ` ${quoteLabel}`
  // useId output contains characters that are awkward inside url(#...) references; sanitize it.
  const clipId = `regime-price-clip-${headingId.replace(/[^a-zA-Z0-9_-]/g, '')}`

  // Text equivalent derived from the exact samples, regime boundaries and trigger bands plotted.
  const textAlternative = useMemo(() => {
    if (chartData.length < 2) return null
    const start = chartData[0].timestamp
    const end = chartData[chartData.length - 1].timestamp
    const intervals = buildRegimeIntervals(sortedRegimes, start, end)
    const priceSummary = summarizeSeries(chartData, 'price')
    const summary = [
      describeWindow(chartData, 'price samples'),
      describeSeries('Price', priceSummary, formatPrice),
    ]
    if (anchorPrice && atr && atr > 0) {
      const distance = kFactor * atr
      summary.push(`ATR trigger bands (${kFactor}x ATR of ${formatPrice(atr)}): anchor ${formatPrice(anchorPrice)}, upper trigger ${formatPrice(anchorPrice + distance)}, lower trigger ${formatPrice(anchorPrice - distance)}.`)
    }
    summary.push(describeRegimeIntervals(intervals, 'the latest sample'))
    return {
      summary,
      getTables: () => [
        {
          caption: `Price samples from ${formatClock(start)} to ${formatClock(end)}`,
          columns: [{ key: 'time', label: 'Time' }, { key: 'price', label: `Price (${quoteLabel})` }],
          rows: chartData,
          formatRow: d => ({ time: formatStamp(d.timestamp), price: isNum(d.price) ? formatPrice(d.price) : 'missing' }),
        },
        buildRegimeIntervalTable(intervals),
      ],
    }
  }, [chartData, sortedRegimes, anchorPrice, atr, kFactor, formatPrice, quoteLabel])

  const chart = useMemo(() => {
    if (!plot) return null
    const { innerHeight, xScale } = plot
    const prices = chartData.map(d => d.price)
    const minPrice = min(prices)
    const maxPrice = max(prices)
    const padding = (maxPrice - minPrice) * 0.15 || Math.max(maxPrice * 0.05, 0.01)
    const yScale = linearScale([Math.max(0, minPrice - padding), maxPrice + padding], [innerHeight, 0])

    const atX = d => xScale(d.timestamp)
    return {
      yScale,
      area: areaPath(chartData, { x: atX, y0: innerHeight, y1: d => yScale(d.price) }),
      line: linePath(chartData, { x: atX, y: d => yScale(d.price) }),
      lastPoint: chartData[chartData.length - 1],
    }
  }, [chartData, plot])

  const renderTriggers = () => {
    const { innerWidth } = plot
    const { yScale } = chart
    const triggerDistance = kFactor * atr
    const upperTrigger = anchorPrice + triggerDistance
    const lowerTrigger = anchorPrice - triggerDistance
    const rule = (value, stroke, dash) => (
      <line x1={0} x2={innerWidth} y1={yScale(value)} y2={yScale(value)} stroke={stroke} strokeWidth={1} strokeDasharray={dash} />
    )
    const label = (y, fill, text, title) => (
      <text x={innerWidth - 5} y={y} textAnchor="end" fill={fill} fontSize="9px" cursor="help">
        {text}
        <title>{title}</title>
      </text>
    )
    return (
      <>
        <rect
          x={0}
          y={yScale(upperTrigger + triggerDistance * 0.5)}
          width={innerWidth}
          height={yScale(upperTrigger) - yScale(upperTrigger + triggerDistance * 0.5)}
          fill="rgba(34, 197, 94, 0.1)"
        />
        <rect
          x={0}
          y={yScale(lowerTrigger)}
          width={innerWidth}
          height={yScale(lowerTrigger - triggerDistance * 0.5) - yScale(lowerTrigger)}
          fill="rgba(239, 68, 68, 0.1)"
        />
        {rule(anchorPrice, PRICE_BLUE, '4,4')}
        {rule(upperTrigger, '#22c55e', '2,2')}
        {rule(lowerTrigger, '#ef4444', '2,2')}
        {label(yScale(anchorPrice) - 4, PRICE_BLUE, `Anchor ${formatTick(anchorPrice)}${tickUnit}`,
          'Anchor price: the reference price used to calculate ATR trigger bands')}
        {label(yScale(upperTrigger) - 4, '#22c55e', `+${kFactor}x ATR`,
          `Upper buy trigger: ${formatTick(upperTrigger)}${tickUnit} — ${kFactor}× ATR above anchor`)}
        {label(yScale(lowerTrigger) + 12, CHART_CONTRAST.bearishText, `-${kFactor}x ATR`,
          `Lower buy trigger: ${formatTick(lowerTrigger)}${tickUnit} — ${kFactor}× ATR below anchor`)}
      </>
    )
  }

  const rightTick = chart && [chart.lastPoint?.price || currentPrice].filter(Boolean)

  return (
    <RegimeChartFrame
      containerRef={containerRef}
      containerWidth={containerWidth}
      height={height}
      className={className}
      hasData={chartData.length >= 2}
      emptyMessage="Collecting price data..."
      error={error}
      onRetry={onRetry}
      headingId={headingId}
      summaryId={summaryId}
      headingClassName="flex items-center gap-1.5"
      heading={<>
        Price & ATR Triggers
        <InfoTooltip
          label="About ATR triggers"
          width="w-80"
          iconClassName="w-3.5 h-3.5"
          className=""
          tip={<>
            <strong className="text-gray-100">ATR</strong> (Average True Range) measures market volatility.
            <br />Trigger lines sit at ±{kFactor}× ATR from the anchor price.
            <br />After Min Interval, a price move past either line can trigger the next single buy.
          </>}
        />
      </>}
      plot={plot}
      defs={plot && (
        <defs>
          <clipPath id={clipId}>
            <rect x={0} y={0} width={plot.innerWidth} height={plot.innerHeight} />
          </clipPath>
        </defs>
      )}
      zoneAlpha={0.08}
      axisUnitLabel={tickUnit ? `Price (${quoteLabel})` : null}
      yScale={chart?.yScale}
      leftAxisTicks={6}
      formatTick={formatTick}
      textAlternative={textAlternative}
      afterAxes={chart && (
        <Axis
          orient="right"
          transform={`translate(${plot.innerWidth},0)`}
          scale={chart.yScale}
          ticks={rightTick}
          format={formatTick}
          stroke={PRICE_BLUE}
          textFill={PRICE_BLUE}
          fontWeight="600"
        />
      )}
    >
      {chart && (
        <>
          {Boolean(anchorPrice) && atr > 0 && <g clipPath={`url(#${clipId})`}>{renderTriggers()}</g>}
          <path d={chart.area} fill="rgba(96, 165, 250, 0.1)" />
          <path d={chart.line} fill="none" stroke={PRICE_BLUE} strokeWidth={2} />
          {chart.lastPoint && (
            <>
              <circle
                cx={plot.xScale(chart.lastPoint.timestamp)}
                cy={chart.yScale(chart.lastPoint.price)}
                r={4}
                fill={PRICE_BLUE}
                stroke="#1e3a5f"
                strokeWidth={2}
              />
              {/* Current price line extending to the right axis */}
              <line
                x1={plot.xScale(chart.lastPoint.timestamp)}
                x2={plot.innerWidth}
                y1={chart.yScale(chart.lastPoint.price)}
                y2={chart.yScale(chart.lastPoint.price)}
                stroke={PRICE_BLUE}
                strokeWidth={1}
                strokeDasharray="2,2"
                opacity={0.5}
              />
            </>
          )}
        </>
      )}
    </RegimeChartFrame>
  )
}

export default memo(RegimePriceChart)
