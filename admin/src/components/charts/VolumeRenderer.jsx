import { memo } from 'react'
import usePriceChartCoordinates from './usePriceChartCoordinates'
import { colors } from './chartStyles'
import { ChartPatterns } from './primitives/ChartPatterns'
import { useChartPatternIds } from './primitives/chartPatternIds'

const SELL_PATTERN_NAMES = ['sellVolume']
const OVERLAP_EPS = 1e-6

/** Aggressive buy volume (green, solid) with sell volume (red, diagonal hatch when >= 3px) stacked on it. */
const VolumeRenderer = ({ data }) => {
  const patternIds = useChartPatternIds()
  const { points, yScale } = usePriceChartCoordinates(data)
  if (!yScale || points.length < 2) return null

  const xGap = Math.abs(points[1].x - points[0].x)
  const width = Math.min(Math.max(1, xGap * 0.7), xGap)
  const halfWidth = width / 2
  const usePattern = width >= 3
  const sellFill = usePattern ? `url(#${patternIds.sellVolume})` : colors.red
  const base = yScale(0)
  if (!Number.isFinite(base)) return null

  const paths = []
  let runIndex = 0
  let buyPaths = []
  let sellPaths = []
  let dividerPaths = []
  let maxSellRight = -Infinity
  let maxDividerRight = -Infinity
  let prevX = -Infinity

  const flushRun = () => {
    if (buyPaths.length > 0) {
      paths.push(<path key={`vb-${runIndex}`} className="volume-buy" d={buyPaths.join(' ')} fill={colors.green} />)
      buyPaths = []
    }
    if (sellPaths.length > 0) {
      paths.push(<path key={`vs-${runIndex}`} className="volume-sell" d={sellPaths.join(' ')} fill={sellFill} />)
      sellPaths = []
    }
    if (dividerPaths.length > 0) {
      paths.push(
        <path
          key={`vd-${runIndex}`}
          className="volume-divider"
          d={dividerPaths.join(' ')}
          fill="none"
          stroke="#1f2937"
          strokeWidth={1}
        />,
      )
      dividerPaths = []
    }
    maxSellRight = -Infinity
    maxDividerRight = -Infinity
    runIndex += 1
  }

  for (let i = 0; i < points.length; i++) {
    const point = points[i]
    const payload = point?.payload
    if (!payload) continue
    const { buyVolume, sellVolume } = payload
    if (!(buyVolume + sellVolume > 0)) continue

    const x = point.x
    const buyTop = yScale(buyVolume)
    const top = yScale(buyVolume + sellVolume)
    if (!Number.isFinite(x) || !Number.isFinite(buyTop) || !Number.isFinite(top)) continue

    const left = x - halfWidth
    const right = x + halfWidth
    const hasBuy = buyVolume > 0
    const hasSell = sellVolume > 0

    // Preserve chronological painter order whenever minimum-width bars overlap
    // earlier sell/divider marks (e.g. dense mobile charts where xGap < width).
    if (
      x < prevX - OVERLAP_EPS ||
      (hasBuy && left < maxSellRight - OVERLAP_EPS) ||
      (hasSell && left < maxDividerRight - OVERLAP_EPS)
    ) {
      flushRun()
    }
    prevX = x

    if (hasBuy) {
      buyPaths.push(`M${left} ${buyTop}h${width}v${base - buyTop}h${-width}Z`)
    }
    if (hasSell) {
      sellPaths.push(`M${left} ${top}h${width}v${buyTop - top}h${-width}Z`)
      if (right > maxSellRight) maxSellRight = right
    }
    if (hasBuy && hasSell) {
      dividerPaths.push(`M${left} ${buyTop}h${width}`)
      if (right > maxDividerRight) maxDividerRight = right
    }
  }

  flushRun()

  return (
    <g>
      <ChartPatterns ids={patternIds} names={SELL_PATTERN_NAMES} />
      {paths}
    </g>
  )
}

export default memo(VolumeRenderer)
