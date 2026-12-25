import usePriceChartCoordinates from './usePriceChartCoordinates'
import { ChartPatterns } from './primitives/ChartPatterns'
import { useChartPatternIds } from './primitives/chartPatternIds'

const CLOUD_PATTERN_NAMES = ['bearishCloud', 'bearishCloudInner']

/**
 * Render atomoku cloud fills as raw SVG polygons.
 * Uses the chart's coordinate scales for the indexed price axis.
 * Bullish clouds use solid fills and solid edges; bearish clouds use diagonal hatch fills and dashed edges.
 */
const AtomokuCloudRenderer = ({ data }) => {
  const patternIds = useChartPatternIds()
  const { points, yScale } = usePriceChartCoordinates(data)
  if (!yScale || points.length < 2) return null

  const n = points.length
  const polygons = []
  let polyKey = 0

  const buildCloud = (key1, key2, { bullFill, bearFill, bullStroke, bearStroke }) => {
    let segStart = -1
    let segBull = null

    const flush = (end) => {
      if (segStart < 0 || end <= segStart) return
      const top = []
      const bot = []
      for (let i = segStart; i <= end; i++) {
        const d = points[i]?.payload
        const v1 = d?.[key1]
        const v2 = d?.[key2]
        if (v1 == null || v2 == null) continue
        const x = points[i].x
        const yT = yScale(Math.max(v1, v2))
        const yB = yScale(Math.min(v1, v2))
        if (!Number.isFinite(x) || !Number.isFinite(yT) || !Number.isFinite(yB)) continue
        top.push(`${x},${yT}`)
        bot.unshift(`${x},${yB}`)
      }
      if (top.length < 2) return
      polygons.push(
        <polygon
          key={`cloud-${polyKey++}`}
          className={segBull ? 'cloud-bullish' : 'cloud-bearish'}
          points={[...top, ...bot].join(' ')}
          fill={segBull ? bullFill : bearFill}
          stroke={segBull ? bullStroke : bearStroke}
          strokeWidth={1}
          strokeDasharray={segBull ? undefined : '4,2'}
        />
      )
    }

    for (let i = 0; i < n; i++) {
      const d = points[i]?.payload
      const v1 = d?.[key1]
      const v2 = d?.[key2]
      if (v1 == null || v2 == null) {
        flush(i - 1); segStart = -1; segBull = null
        continue
      }
      const bull = v1 >= v2
      if (segStart < 0) {
        segStart = i; segBull = bull
      } else if (bull !== segBull) {
        flush(i); segStart = i; segBull = bull
      }
    }
    flush(n - 1)
  }

  buildCloud('atomokuLead1', 'atomokuLead2', {
    bullFill: 'rgba(0,128,0,0.4)',
    bearFill: `url(#${patternIds.bearishCloud})`,
    bullStroke: 'rgba(16,185,129,0.75)',
    bearStroke: 'rgba(239,68,68,0.8)',
  })
  buildCloud('atomokuConv', 'atomokuBase', {
    bullFill: 'rgba(0,51,51,0.3)',
    bearFill: `url(#${patternIds.bearishCloudInner})`,
    bullStroke: 'rgba(20,184,166,0.55)',
    bearStroke: 'rgba(185,28,28,0.65)',
  })

  return (
    <g>
      <ChartPatterns ids={patternIds} names={CLOUD_PATTERN_NAMES} />
      {polygons}
    </g>
  )
}

export default AtomokuCloudRenderer
