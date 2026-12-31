import { memo } from 'react'
import usePriceChartCoordinates from './usePriceChartCoordinates'

const HA_FIELDS = { open: 'haOpen', high: 'haHigh', low: 'haLow', close: 'haClose' }

/**
 * Custom SVG candlesticks positioned by the chart's coordinate scales. Heikin Ashi by
 * default; `fields` names the OHLC properties to draw instead.
 */
const HeikinAshiRenderer = ({ data, fields = HA_FIELDS }) => {
  const { points, yScale } = usePriceChartCoordinates(data)
  if (!yScale || points.length < 2) return null

  // Auto-compute candle width from point spacing (70% of gap, min 2px)
  const xGap = points.length > 1 ? Math.abs(points[1].x - points[0].x) : 8
  const bodyWidth = Math.max(2, xGap * 0.7)
  const halfBody = bodyWidth / 2

  const bullishWicks = []
  const bearishWicks = []
  const bullishBodies = []
  const bearishBodies = []

  for (let i = 0; i < points.length; i++) {
    const d = points[i]?.payload
    if (!d) continue
    const open = d[fields.open]
    const high = d[fields.high]
    const low = d[fields.low]
    const close = d[fields.close]
    if (open == null || close == null || high == null || low == null) continue

    const x = points[i].x
    if (!Number.isFinite(x)) continue

    const yOpen = yScale(open)
    const yClose = yScale(close)
    const yHigh = yScale(high)
    const yLow = yScale(low)

    if (!Number.isFinite(yOpen) || !Number.isFinite(yClose) || !Number.isFinite(yHigh) || !Number.isFinite(yLow)) continue

    const bullish = close >= open
    const bodyTop = Math.min(yOpen, yClose)
    const bodyHeight = Math.max(Math.abs(yClose - yOpen), 1)
    const left = x - halfBody

    const wick = `M${x} ${yHigh}V${bodyTop}M${x} ${bodyTop + bodyHeight}V${yLow}`
    const body = `M${left} ${bodyTop}h${bodyWidth}v${bodyHeight}h${-bodyWidth}Z`

    if (bullish) {
      bullishWicks.push(wick)
      bullishBodies.push(body)
    } else {
      bearishWicks.push(wick)
      bearishBodies.push(body)
    }
  }

  return (
    <g>
      {bullishWicks.length > 0 && (
        <path
          className="candle-wicks"
          data-direction="bullish"
          d={bullishWicks.join(' ')}
          fill="none"
          stroke="#10b981"
          strokeWidth={1}
        />
      )}
      {bearishWicks.length > 0 && (
        <path
          className="candle-wicks"
          data-direction="bearish"
          d={bearishWicks.join(' ')}
          fill="none"
          stroke="#ef4444"
          strokeWidth={1}
        />
      )}
      {/* Bodies: hollow outline for bullish, solid fill for bearish (WCAG 2.2 SC 1.4.1 / G111) */}
      {bullishBodies.length > 0 && (
        <path
          className="candle-bodies"
          data-direction="bullish"
          d={bullishBodies.join(' ')}
          fill="transparent"
          stroke="#10b981"
          strokeWidth={1.5}
        />
      )}
      {bearishBodies.length > 0 && (
        <path
          className="candle-bodies"
          data-direction="bearish"
          d={bearishBodies.join(' ')}
          fill="#ef4444"
          stroke="#ef4444"
          strokeWidth={1}
        />
      )}
    </g>
  )
}

export default memo(HeikinAshiRenderer)
