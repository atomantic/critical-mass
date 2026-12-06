import LoadingState from '../ui/LoadingState'
import RetryBanner from '../ui/RetryBanner'
import { formatBTCPrice } from '../../utils/format.mjs'
import { memo, useMemo } from 'react'
import { BarChart3 } from '../icons'
import useCandleData from '../../hooks/useCandleData'
import { floorBucketTimestamp } from '../../utils/candleSync.mjs'
import { AXIS_TICK, GRID } from './chartUtils'
import { BTC_TOOLTIP_STYLE } from './chartStyles'
import { CartesianChart } from './primitives/CartesianChart'
import AtomokuCloudRenderer from './AtomokuCloudRenderer'
import HeikinAshiRenderer from './HeikinAshiRenderer'
import SignalAnnotationRenderer from './SignalAnnotationRenderer'

// Stable empty arrays to avoid re-render loops from default prop values
const EMPTY_ARRAY = []

const MAIN_MARGIN = { top: 5, right: 5, bottom: 0, left: 5 }

const SERIES_LABELS = {
  price: 'Price', bollingerUpper: 'BB Upper', bollingerLower: 'BB Lower',
  bollingerMiddle: 'BB Mid', vwap: 'VWAP',
  atomokuConv: 'Conversion', atomokuBase: 'Base Line',
  atomokuLead1: 'Lead 1', atomokuLead2: 'Lead 2',
  atomokuLagging: 'Lagging Span',
}

const ATOMOKU_SERIES = [
  { dataKey: 'atomokuConv', stroke: '#0496ff', strokeWidth: 2, connectNulls: true },
  { dataKey: 'atomokuBase', stroke: '#991515', strokeWidth: 2, connectNulls: true },
  { dataKey: 'atomokuLead1', stroke: 'green', strokeWidth: 1, strokeDasharray: '4 3', connectNulls: true },
  { dataKey: 'atomokuLead2', stroke: 'red', strokeWidth: 1, strokeDasharray: '4 3', connectNulls: true },
  { dataKey: 'atomokuLagging', stroke: '#459915', strokeWidth: 1, connectNulls: true },
]
const BOLLINGER_SERIES = [
  { dataKey: 'bollingerUpper', stroke: '#6366f1', strokeWidth: 1, strokeDasharray: '3 3', connectNulls: true },
  { dataKey: 'bollingerLower', stroke: '#6366f1', strokeWidth: 1, strokeDasharray: '3 3', connectNulls: true },
  { dataKey: 'bollingerMiddle', stroke: '#818cf8', strokeWidth: 1, strokeDasharray: '5 5', connectNulls: true },
]
const VWAP_SERIES = { dataKey: 'vwap', stroke: '#f59e0b', strokeWidth: 1, strokeDasharray: '4 4', connectNulls: true }

/**
 * Heikin Ashi BTC price chart.
 *
 * @param {Object} props
 * @param {string} [props.ariaLabel] - accessible name for the main price plot
 * @param {string} props.exchange - 'cryptocom' | 'coinbase'
 * @param {string} [props.defaultInterval] - bar interval (e.g. '5m')
 * @param {string} [props.defaultRange] - time range (e.g. '6h')
 *
 * @param {Array<string>} [props.overlays] - ['bollinger', 'vwap', 'atomoku']
 * @param {Array<{y: number, stroke: string, strokeDasharray?: string, label?: string, labelFill?: string}>} [props.referenceLines]
 *
 * @param {{label: string, stroke: string, closes?: Array<{timestamp: number, close: number}>, livePrice?: number}} [props.overlay]
 *   - another venue drawn as a thin line: each bucket takes the last close inside it (the history's
 *   overlayCloses, then `closes`), and the forming bucket takes `livePrice`
 * @param {string} props.historyUrl - candle history endpoint (see useCandleData)
 * @param {string} [props.expectedSource] - the venue the history must come from (see useCandleData)
 *
 * @param {number} [props.height] - main chart height (260)
 * @param {string} [props.className]
 */
function BTCPriceChart({
  exchange,
  subscribeTicks,
  defaultInterval = '5m',
  defaultRange,

  overlays = EMPTY_ARRAY,
  referenceLines = EMPTY_ARRAY,

  overlay,
  historyUrl,
  expectedSource,

  signalAnnotations,

  maxBucketsOverride,

  height = 260,
  className,
  headerLabel,
  ariaLabel,
}) {
  const { chartData, overlayCloses, isLoading, error, retry, bucketMs } = useCandleData(exchange, {
    defaultInterval, defaultRange, signalAnnotations, maxBucketsOverride, subscribeTicks, historyUrl, expectedSource, overlays,
  })

  // The other venue per bucket: its last close inside the bucket, and the live price on the forming one.
  const overlayByBucket = useMemo(() => {
    if (!overlay) return null
    const byBucket = new Map()
    for (const closes of [overlayCloses, overlay.closes]) {
      for (const { timestamp, close } of closes ?? EMPTY_ARRAY) {
        if (close > 0) byBucket.set(floorBucketTimestamp(timestamp, bucketMs), close)
      }
    }
    return byBucket
  }, [overlay, overlayCloses, bucketMs])

  // A unique category keeps repeated time labels (e.g. across days) aligned.
  const displayData = useMemo(() => chartData.map((point, chartIndex) => {
    if (!overlayByBucket) return { ...point, chartIndex }
    const live = chartIndex === chartData.length - 1 && overlay.livePrice > 0 ? overlay.livePrice : null
    return { ...point, chartIndex, overlayPrice: live ?? overlayByBucket.get(point.time) ?? null }
  }), [chartData, overlayByBucket, overlay])

  const showBollinger = overlays.includes('bollinger')
  const showVwap = overlays.includes('vwap')
  const showAtomoku = overlays.includes('atomoku')

  // Focus on the candle range and clamp how far overlays can extend it.
  const priceDomain = useMemo(() => {
    if (!displayData.length) return ['auto', 'auto']

    // Core price values (candles define the primary range)
    const coreVals = []
    // Overlay values (only extend axis within a clamped range)
    const overlayVals = []

    for (const d of displayData) {
      if (d.price > 0) coreVals.push(d.price)
      if (d.high > 0) coreVals.push(d.high)
      if (d.low > 0) coreVals.push(d.low)
      if (d.haHigh > 0) coreVals.push(d.haHigh)
      if (d.haLow > 0) coreVals.push(d.haLow)
      if (d.bollingerUpper > 0) overlayVals.push(d.bollingerUpper)
      if (d.bollingerLower > 0) overlayVals.push(d.bollingerLower)
      if (showAtomoku) {
        if (d.atomokuConv > 0) overlayVals.push(d.atomokuConv)
        if (d.atomokuBase > 0) overlayVals.push(d.atomokuBase)
        if (d.atomokuLead1 > 0) overlayVals.push(d.atomokuLead1)
        if (d.atomokuLead2 > 0) overlayVals.push(d.atomokuLead2)
        if (d.atomokuLagging > 0) overlayVals.push(d.atomokuLagging)
      }
      if (d.overlayPrice > 0) overlayVals.push(d.overlayPrice)
    }
    for (const ref of referenceLines) {
      if (ref.y > 0) coreVals.push(ref.y)
    }
    if (!coreVals.length) return ['auto', 'auto']

    const coreMin = Math.min(...coreVals)
    const coreMax = Math.max(...coreVals)
    const coreRange = coreMax - coreMin || 100

    const center = (coreMin + coreMax) / 2
    const maxExtent = coreRange * 1.5
    const clampedOverlays = overlayVals.filter(
      value => value >= center - maxExtent && value <= center + maxExtent
    )
    const allVals = [...coreVals, ...clampedOverlays]
    const min = Math.min(...allVals)
    const max = Math.max(...allVals)
    const pad = (max - min) * 0.05 || 50
    return [min - pad, max + pad]
  }, [displayData, referenceLines, showAtomoku])

  // A unique chartIndex category keeps candles at distinct x positions; ticks and the
  // tooltip still show the sample's time label.
  const mainXAxis = useMemo(() => ({
    dataKey: 'chartIndex',
    tickFormatter: index => displayData[index]?.label ?? '',
    tick: AXIS_TICK,
    interval: 'preserveStartEnd',
  }), [displayData])

  const mainYAxes = useMemo(() => [
    { domain: priceDomain, allowDataOverflow: true, tick: AXIS_TICK, tickFormatter: formatBTCPrice, width: 70 },
  ], [priceDomain])

  const mainTooltip = useMemo(() => {
    const labels = { ...SERIES_LABELS }
    if (overlay) labels.overlayPrice = overlay.label
    return {
      labelFormatter: index => displayData[index]?.label ?? '',
      contentStyle: BTC_TOOLTIP_STYLE,
      labelStyle: { color: '#9ca3af' },
      formatter: (value, name) => (value == null || value <= 0 ? [null, null] : [formatBTCPrice(value), labels[name] || name]),
    }
  }, [displayData, overlay])

  // The price line is transparent under Heikin Ashi candles so it still feeds the tooltip.
  const mainSeries = useMemo(() => [
    ...(showAtomoku ? ATOMOKU_SERIES : []),
    ...(showBollinger ? BOLLINGER_SERIES : []),
    ...(showVwap ? [VWAP_SERIES] : []),
    ...(overlay ? [{ dataKey: 'overlayPrice', stroke: overlay.stroke, strokeWidth: 1, connectNulls: true }] : []),
    { dataKey: 'price', stroke: 'transparent', strokeWidth: 1 },
  ], [showAtomoku, showBollinger, showVwap, overlay])

  // Target, stop, strike, entry, SMA... lines.
  const mainReferenceLines = useMemo(() => referenceLines.map(ref => ({
    y: ref.y,
    stroke: ref.stroke,
    strokeDasharray: ref.strokeDasharray || '3 3',
    label: ref.label ? { value: ref.label, fontSize: 10, fill: ref.labelFill || ref.stroke } : undefined,
  })), [referenceLines])

  return (
    <div className={`bg-gray-800 rounded-lg p-4 border border-gray-700 ${className || ''}`}>
      <div className="flex items-center gap-2 mb-3">
        {headerLabel ? (
          <h3 className="text-sm font-semibold">{headerLabel}</h3>
        ) : (
          <>
            <BarChart3 size={16} className="text-blue-400" />
            <h3 className="text-sm font-semibold">Price Chart</h3>
          </>
        )}

        <span className="ml-auto text-xs font-mono text-gray-300 bg-gray-700 px-2 py-0.5 rounded-sm">{defaultInterval}</span>
      </div>

      {error && !isLoading ? (
        <RetryBanner variant="page" className="py-12" message={<>Failed to load price history: {error}</>} onRetry={retry} size="compact" />
      ) : isLoading ? (
        <LoadingState message="Loading chart data..." className="text-sm text-center py-12" />
      ) : displayData.length < 2 ? (
        <div className="text-gray-400 text-sm text-center py-12">Waiting for price data...</div>
      ) : (
        <div className="space-y-0">
          {/* Main Price Chart */}
          <CartesianChart
            ariaLabel={ariaLabel ?? `BTC ${defaultInterval} price chart`}
            data={displayData}
            height={height}
            margin={MAIN_MARGIN}
            grid={GRID}
            xAxis={mainXAxis}
            yAxes={mainYAxes}
            tooltip={mainTooltip}
            series={mainSeries}
            referenceLines={mainReferenceLines}
            underlay={<>
              {/* Heikin Ashi candles, then Atomoku cloud fills, behind every line */}
              <HeikinAshiRenderer data={displayData} />
              {showAtomoku && <AtomokuCloudRenderer data={displayData} />}
            </>}
            overlay={signalAnnotations?.length > 0 && <SignalAnnotationRenderer data={displayData} />}
          />
        </div>
      )}
    </div>
  )
}

export default memo(BTCPriceChart)
