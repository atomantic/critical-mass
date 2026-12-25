import { useId, useMemo } from 'react'
import { svgId } from './chartMeasurement'

export const CHART_PATTERN_KEYS = [
  'sellVolume',
  'bearishCloud',
  'bearishCloudInner',
  'regimeHarvest',
  'regimeCaution',
  'regimeTrend',
]

/**
 * Generates collision-free SVG pattern IDs scoped to this component instance via React `useId()`.
 */
export function useChartPatternIds() {
  const reactId = useId()
  return useMemo(() => {
    const ids = {}
    for (const key of CHART_PATTERN_KEYS) {
      ids[key] = svgId(`pat-${key}`, reactId)
    }
    return ids
  }, [reactId])
}
