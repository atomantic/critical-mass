import { memo } from 'react'
import usePriceChartCoordinates from './usePriceChartCoordinates'

const HA_FIELDS = { open: 'haOpen', high: 'haHigh', low: 'haLow', close: 'haClose' }
const OVERLAP_EPS = 1e-6
const BULLISH_BODY_STROKE = 1.5
const BEARISH_BODY_STROKE = 1
const BULLISH_HALF_STROKE = BULLISH_BODY_STROKE / 2
const BEARISH_HALF_STROKE = BEARISH_BODY_STROKE / 2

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

  const paths = []
  let runIndex = 0
  let bullishWicks = []
  let bearishWicks = []
  let bullishBodies = []
  let bearishBodies = []
  let maxBullishRight = -Infinity
  let maxBearishRight = -Infinity
  let prevX = -Infinity

  const flushRun = () => {
    if (bullishWicks.length > 0) {
      paths.push(
        <path
          key={`bw-${runIndex}`}
          className="candle-wicks"
          data-direction="bullish"
          d={bullishWicks.join(' ')}
          fill="none"
          stroke="#10b981"
          strokeWidth={1}
        />,
      )
      bullishWicks = []
    }
    if (bearishWicks.length > 0) {
      paths.push(
        <path
          key={`rw-${runIndex}`}
          className="candle-wicks"
          data-direction="bearish"
          d={bearishWicks.join(' ')}
          fill="none"
          stroke="#ef4444"
          strokeWidth={1}
        />,
      )
      bearishWicks = []
    }
    // Bodies: hollow outline for bullish, solid fill for bearish (WCAG 2.2 SC 1.4.1 / G111)
    if (bullishBodies.length > 0) {
      paths.push(
        <path
          key={`bb-${runIndex}`}
          className="candle-bodies"
          data-direction="bullish"
          d={bullishBodies.join(' ')}
          fill="transparent"
          stroke="#10b981"
          strokeWidth={BULLISH_BODY_STROKE}
        />,
      )
      bullishBodies = []
    }
    if (bearishBodies.length > 0) {
      paths.push(
        <path
          key={`rb-${runIndex}`}
          className="candle-bodies"
          data-direction="bearish"
          d={bearishBodies.join(' ')}
          fill="#ef4444"
          stroke="#ef4444"
          strokeWidth={BEARISH_BODY_STROKE}
        />,
      )
      bearishBodies = []
    }
    maxBullishRight = -Infinity
    maxBearishRight = -Infinity
    runIndex += 1
  }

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
    const right = x + halfBody
    const halfStroke = bullish ? BULLISH_HALF_STROKE : BEARISH_HALF_STROKE
    const paintedLeft = left - halfStroke
    const paintedRight = right + halfStroke

    // Preserve chronological painter order whenever candles overlap opposite-direction
    // marks horizontally, including per-direction half stroke extents.
    if (
      x < prevX - OVERLAP_EPS ||
      (bullish ? paintedLeft < maxBearishRight - OVERLAP_EPS : paintedLeft < maxBullishRight - OVERLAP_EPS)
    ) {
      flushRun()
    }
    prevX = x

    const wick = `M${x} ${yHigh}V${bodyTop}M${x} ${bodyTop + bodyHeight}V${yLow}`
    const body = `M${left} ${bodyTop}h${bodyWidth}v${bodyHeight}h${-bodyWidth}Z`

    if (bullish) {
      bullishWicks.push(wick)
      bullishBodies.push(body)
      if (paintedRight > maxBullishRight) maxBullishRight = paintedRight
    } else {
      bearishWicks.push(wick)
      bearishBodies.push(body)
      if (paintedRight > maxBearishRight) maxBearishRight = paintedRight
    }
  }

  flushRun()

  return <g>{paths}</g>
}

export default memo(HeikinAshiRenderer)
