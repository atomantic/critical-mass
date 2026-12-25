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
  const usePattern = width >= 3
  const sellFill = usePattern ? `url(#${patternIds.sellVolume})` : colors.red
  const base = yScale(0)

  return (
    <g>
      <ChartPatterns ids={patternIds} names={SELL_PATTERN_NAMES} />
      {points.map(({ payload, x }) => {
        const { buyVolume, sellVolume } = payload
        if (!(buyVolume + sellVolume > 0)) return null
        const buyTop = yScale(buyVolume)
        const top = yScale(buyVolume + sellVolume)
        const left = x - width / 2
        return (
          <g key={payload.chartIndex}>
            <rect className="volume-buy" x={left} width={width} y={buyTop} height={base - buyTop} fill={colors.green} />
            <rect className="volume-sell" x={left} width={width} y={top} height={buyTop - top} fill={sellFill} />
            {buyVolume > 0 && sellVolume > 0 && (
              <line className="volume-divider" x1={left} x2={left + width} y1={buyTop} y2={buyTop} stroke="#1f2937" strokeWidth={1} />
            )}
          </g>
        )
      })}
    </g>
  )
}

export default VolumeRenderer
