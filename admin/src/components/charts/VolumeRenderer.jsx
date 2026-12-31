import { memo } from 'react'
import usePriceChartCoordinates from './usePriceChartCoordinates'
import { colors } from './chartStyles'
import { ChartPatterns } from './primitives/ChartPatterns'
import { useChartPatternIds } from './primitives/chartPatternIds'

const SELL_PATTERN_NAMES = ['sellVolume']

/** Aggressive buy volume (green, solid) with sell volume (red, diagonal hatch when >= 3px) stacked on it. */
const VolumeRenderer = ({ data }) => {
  const patternIds = useChartPatternIds()
  const { points, yScale } = usePriceChartCoordinates(data)
  if (!yScale || points.length < 2) return null

  const width = Math.max(1, Math.abs(points[1].x - points[0].x) * 0.7)
  const halfWidth = width / 2
  const usePattern = width >= 3
  const sellFill = usePattern ? `url(#${patternIds.sellVolume})` : colors.red
  const base = yScale(0)
  if (!Number.isFinite(base)) return null

  const buyPaths = []
  const sellPaths = []
  const dividerPaths = []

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
    if (buyVolume > 0) {
      buyPaths.push(`M${left} ${buyTop}h${width}v${base - buyTop}h${-width}Z`)
    }
    if (sellVolume > 0) {
      sellPaths.push(`M${left} ${top}h${width}v${buyTop - top}h${-width}Z`)
    }
    if (buyVolume > 0 && sellVolume > 0) {
      dividerPaths.push(`M${left} ${buyTop}h${width}`)
    }
  }

  return (
    <g>
      <ChartPatterns ids={patternIds} names={SELL_PATTERN_NAMES} />
      {buyPaths.length > 0 && <path className="volume-buy" d={buyPaths.join(' ')} fill={colors.green} />}
      {sellPaths.length > 0 && <path className="volume-sell" d={sellPaths.join(' ')} fill={sellFill} />}
      {dividerPaths.length > 0 && (
        <path className="volume-divider" d={dividerPaths.join(' ')} fill="none" stroke="#1f2937" strokeWidth={1} />
      )}
    </g>
  )
}

export default memo(VolumeRenderer)
