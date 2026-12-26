import { useId, useMemo } from 'react'
import { extent, timeScale } from '../../lib/chart-math'
import { isUsdQuote, quoteFormatters } from '../../utils/format.mjs'
import { priceTickFormatter } from './chartUtils'
import { ensureSortedByTimestamp, regimeZones } from './chartSeries'
import { useElementSize } from './primitives/chartMeasurement'

/**
 * Shared data-windowing, formatting, measurement, ARIA ID, and regime-zone hook
 * for the XY regime dashboard charts (RegimePriceChart and VolatilityChart).
 */
export function useRegimeSeriesData({
  data,
  regimeData,
  windowMs,
  quoteCurrency,
  height,
  margin,
}) {
  const { formatPrice, quoteLabel } = useMemo(() => quoteFormatters(quoteCurrency), [quoteCurrency])
  const formatTick = useMemo(() => priceTickFormatter(quoteCurrency), [quoteCurrency])
  const isUsd = isUsdQuote(quoteCurrency)
  const [containerRef, { width: containerWidth }] = useElementSize()
  const headingId = useId()
  const summaryId = useId()

  // Filter to rolling window and sort by timestamp — defense in depth against any
  // unsorted/overlapping upstream series (lines and areas draw in array order,
  // so an unsorted series produces a line that jumps backward in time).
  const chartData = useMemo(() => {
    const cutoff = Date.now() - windowMs
    const windowed = data.filter(d => d.timestamp > cutoff)
    return ensureSortedByTimestamp(windowed, { inPlace: true })
  }, [data, windowMs])

  const sortedRegimes = useMemo(() => ensureSortedByTimestamp(regimeData), [regimeData])

  const plot = useMemo(() => {
    if (chartData.length < 2 || containerWidth === 0) return null
    const innerWidth = Math.max(0, containerWidth - margin.left - margin.right)
    const innerHeight = height - margin.top - margin.bottom
    const xExtent = extent(chartData, d => d.timestamp)
    const xScale = timeScale(xExtent, [0, innerWidth])
    return {
      margin,
      innerWidth,
      innerHeight,
      xScale,
      zones: regimeZones(sortedRegimes, xScale, xExtent[0], innerWidth),
    }
  }, [chartData, sortedRegimes, height, containerWidth, margin])

  return {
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
  }
}
