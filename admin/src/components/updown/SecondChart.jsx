import { memo, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import SegmentedControl from '../ui/SegmentedControl'
import RetryBanner from '../ui/RetryBanner'
import Card from '../ui/Card'
import { AlertTriangle } from '../icons'
import { CartesianChart } from '../charts/primitives/CartesianChart'
import HeikinAshiRenderer from '../charts/HeikinAshiRenderer'
import VolumeRenderer from '../charts/VolumeRenderer'
import { AXIS_TICK, GRID } from '../charts/chartUtils'
import { describeSeries, isNum, summarizeSeries } from '../charts/chartDataText'
import { BTC_TOOLTIP_STYLE, colors } from '../charts/chartStyles'
import useBtcSeconds from '../../hooks/useBtcSeconds'
import { formatUsd, formatBTCPrice, formatDateTime } from '../../utils/format.mjs'
import { INTERVALS, MOVE_SECONDS, RANGES, contractBounds, freshness, isAllowed, priceMoves, updateSlots } from '../../utils/btcSeconds.mjs'

const RANGE_LABELS = { 300: '5m', 900: '15m', 3600: '1h' }
const INTERVAL_OPTIONS = INTERVALS.map(i => ({ value: i, label: `${i}s` }))
const OHLC = { open: 'open', high: 'high', low: 'low', close: 'close' }
const FRESHNESS_COLOR = { live: 'text-green-400', amber: 'text-amber-400', stale: 'text-red-400' }
const SERIES = [
  { dataKey: 'indexValue', name: 'Index (proxy)', stroke: colors.yellow, strokeWidth: 1 },
  // Transparent: the candles draw the price, this only feeds the tooltip.
  { dataKey: 'close', name: 'Coinbase', stroke: 'transparent' },
]
const VOLUME_SERIES = [
  { dataKey: 'buyVolume', name: 'Buy', stroke: 'transparent' },
  { dataKey: 'sellVolume', name: 'Sell', stroke: 'transparent' },
]
const MAIN_MARGIN = { top: 5, right: 5, bottom: 0, left: 5 }
const VOLUME_MARGIN = { top: 2, right: 5, bottom: 0, left: 5 }
const VOLUME_X_AXIS = { dataKey: 'chartIndex', hide: true }
const Y_WIDTH = 70
const PRICE_PLOT_HEIGHT = 240
const VOLUME_PLOT_HEIGHT = 60
// Reserve both plot heights plus their collapsed "View ... data" footer rows
// (matching BTCPriceChart's CHART_FOOTER_HEIGHT = 22) so loading/error states
// do not jump when SecondPricePlots mounts.
const CHART_FOOTER_HEIGHT = 22
const PLOT_SHELL_MIN_HEIGHT = PRICE_PLOT_HEIGHT + VOLUME_PLOT_HEIGHT + CHART_FOOTER_HEIGHT * 2

const usd0 = (value) => formatUsd(value, { decimals: 0 })
const signed = (value) => formatUsd(value, { decimals: 0, signed: true })
const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`
const formatSlotTime = (t) => formatDateTime(t, 'clock24')

const NOOP_SUBSCRIBE = () => () => {}
const NO_DIRTY = { full: false, minT: null, maxT: null }
const SUMMARY_THROTTLE_MS = 10_000
const PRICE_TABLE_COLUMNS = [
  { key: 'time', label: 'Time' },
  { key: 'open', label: 'Open' },
  { key: 'high', label: 'High' },
  { key: 'low', label: 'Low' },
  { key: 'close', label: 'Close' },
  { key: 'indexValue', label: 'Index (proxy)' },
]
const VOLUME_TABLE_COLUMNS = [
  { key: 'time', label: 'Time' },
  { key: 'buyVolume', label: 'Buy volume (BTC)' },
  { key: 'sellVolume', label: 'Sell volume (BTC)' },
  { key: 'totalVolume', label: 'Total volume (BTC)' },
]
const formatPriceRow = (s) => ({
  time: formatSlotTime(s.t),
  open: isNum(s.open) ? formatBTCPrice(s.open) : 'missing',
  high: isNum(s.high) ? formatBTCPrice(s.high) : 'missing',
  low: isNum(s.low) ? formatBTCPrice(s.low) : 'missing',
  close: isNum(s.close) ? formatBTCPrice(s.close) : 'missing',
  indexValue: isNum(s.indexValue) ? formatBTCPrice(s.indexValue) : 'missing',
})
const formatVolumeRow = (s) => ({
  time: formatSlotTime(s.t),
  buyVolume: (s.buyVolume || 0).toFixed(4),
  sellVolume: (s.sellVolume || 0).toFixed(4),
  totalVolume: ((s.buyVolume || 0) + (s.sellVolume || 0)).toFixed(4),
})

function freshnessText(state, age) {
  if (state === 'stale') return age === null ? 'stale' : `stale ${seconds(age)}`
  return state === 'live' ? `live ${seconds(age)}` : `slow ${seconds(age)}`
}

const FreshnessBadge = memo(function FreshnessBadge({ age, clock }) {
  const liveAge = useSyncExternalStore(
    clock ? clock.subscribe : NOOP_SUBSCRIBE,
    clock ? clock.getCoinbaseAge : () => age,
  )
  const currentAge = clock ? liveAge : age
  const state = freshness(currentAge)
  return (
    <span data-testid="second-freshness" className={`ml-auto text-xs font-mono ${FRESHNESS_COLOR[state]}`}>● {freshnessText(state, currentAge)}</span>
  )
})

// Fits visible candles and index values only, so a distant bound never flattens the chart.
function priceDomain(slots) {
  let min = Infinity
  let max = -Infinity
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i]
    if (s.high !== null) {
      if (s.high < min) min = s.high
      if (s.high > max) max = s.high
    }
    if (s.low !== null) {
      if (s.low < min) min = s.low
      if (s.low > max) max = s.low
    }
    if (s.indexValue !== null) {
      if (s.indexValue < min) min = s.indexValue
      if (s.indexValue > max) max = s.indexValue
    }
  }
  if (min === Infinity) return null
  const pad = (max - min) * 0.05 || 1
  return [min - pad, max + pad]
}

function peakSlotVolume(slots) {
  let peak = 0
  for (let i = 0; i < slots.length; i++) {
    const total = slots[i].buyVolume + slots[i].sellVolume
    if (total > peak) peak = total
  }
  return peak
}

function buildPriceSummary(slots, interval, floor, ceiling) {
  const start = slots[0].t
  const end = slots[slots.length - 1].t
  const closeSummary = summarizeSeries(slots, 'close', 't')
  const indexSummary = summarizeSeries(slots, 'indexValue', 't')
  const summary = [
    `${slots.length} ${interval}s slots from ${formatSlotTime(start)} to ${formatSlotTime(end)} (${closeSummary.present} with Coinbase trades).`,
    describeSeries('Coinbase close', closeSummary, formatBTCPrice, formatSlotTime),
  ]
  if (indexSummary.present > 0) {
    summary.push(describeSeries('Index (proxy)', indexSummary, formatBTCPrice, formatSlotTime))
  }
  if (floor != null) {
    summary.push(`Contract bounds: floor ${formatBTCPrice(floor)}, ceiling ${formatBTCPrice(ceiling)}.`)
  }
  return summary
}

function buildVolumeSummary(slots, interval) {
  const start = slots[0].t
  const end = slots[slots.length - 1].t
  let totalBuy = 0
  let totalSell = 0
  let activeSlots = 0
  let peakVol = 0
  let peakT = start
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i]
    const buy = s.buyVolume || 0
    const sell = s.sellVolume || 0
    const total = buy + sell
    totalBuy += buy
    totalSell += sell
    if (total > 0) activeSlots++
    if (total > peakVol) {
      peakVol = total
      peakT = s.t
    }
  }
  const totalVol = totalBuy + totalSell
  return totalVol > 0
    ? [`Buy volume ${totalBuy.toFixed(2)} BTC, sell volume ${totalSell.toFixed(2)} BTC (total ${totalVol.toFixed(2)} BTC across ${activeSlots} active slots; peak ${peakVol.toFixed(2)} BTC at ${formatSlotTime(peakT)}).`]
    : [`No trading volume recorded across ${slots.length} ${interval}s slots from ${formatSlotTime(start)} to ${formatSlotTime(end)}.`]
}

const SecondPricePlots = memo(function SecondPricePlots({ slots, domain, floor, ceiling, interval, range }) {
  const peakVolume = useMemo(() => peakSlotVolume(slots), [slots])
  const xAxis = useMemo(() => ({
    dataKey: 'chartIndex', tickFormatter: i => (slots[i] ? formatDateTime(slots[i].t, 'clock24') : ''), tick: AXIS_TICK, interval: 'preserveStartEnd',
  }), [slots])
  const yAxes = useMemo(() => [{ domain: domain ?? ['auto', 'auto'], allowDataOverflow: true, tick: AXIS_TICK, tickFormatter: formatBTCPrice, width: Y_WIDTH }], [domain])
  const volumeYAxes = useMemo(() => [{
    domain: [0, peakVolume || 1], tick: AXIS_TICK, tickFormatter: v => v.toFixed(1), width: Y_WIDTH,
  }], [peakVolume])
  const tooltip = useMemo(() => ({
    labelFormatter: i => (slots[i] ? formatDateTime(slots[i].t, 'clock24') : ''),
    contentStyle: BTC_TOOLTIP_STYLE,
    labelStyle: { color: '#9ca3af' },
    formatter: (value, name) => [formatBTCPrice(value), name],
  }), [slots])
  const volumeTooltip = useMemo(() => ({
    labelFormatter: i => (slots[i] ? formatDateTime(slots[i].t, 'clock24') : ''),
    contentStyle: BTC_TOOLTIP_STYLE,
    labelStyle: { color: '#9ca3af' },
    formatter: (value, name) => [`${Number(value).toFixed(4)} BTC`, name],
  }), [slots])
  // ReferenceLine itself draws nothing for a level outside the axis.
  const referenceLines = useMemo(() => floor == null ? [] : [
    { y: floor, stroke: colors.red, strokeDasharray: '3 3', label: { value: 'Floor', fontSize: 10, fill: '#f87171' } },
    { y: ceiling, stroke: colors.green, strokeDasharray: '3 3', label: { value: 'Ceiling', fontSize: 10 } },
  ], [floor, ceiling])

  const priceSummaryRef = useRef(null)
  const priceDataAlternative = useMemo(() => {
    if (!slots.length) {
      priceSummaryRef.current = null
      return null
    }
    const start = slots[0].t
    const end = slots[slots.length - 1].t
    const now = performance.now()
    const hasData = domain !== null
    const cached = priceSummaryRef.current
    const shouldRefresh = !cached
      || (!cached.hasData && hasData)
      || cached.interval !== interval
      || cached.range !== range
      || cached.floor !== floor
      || cached.ceiling !== ceiling
      || now - cached.at >= SUMMARY_THROTTLE_MS
    const summary = shouldRefresh ? buildPriceSummary(slots, interval, floor, ceiling) : cached.summary
    if (shouldRefresh) {
      priceSummaryRef.current = { summary, at: now, hasData, interval, range, floor, ceiling }
    }
    return {
      triggerLabel: 'View price data',
      summary,
      getTables: () => [{
        caption: `BTC ${interval}s price and index samples from ${formatSlotTime(start)} to ${formatSlotTime(end)}`,
        columns: PRICE_TABLE_COLUMNS,
        rows: slots,
        formatRow: formatPriceRow,
      }],
    }
  }, [slots, domain, floor, ceiling, interval, range])

  const volumeSummaryRef = useRef(null)
  const volumeDataAlternative = useMemo(() => {
    if (!slots.length) {
      volumeSummaryRef.current = null
      return null
    }
    const start = slots[0].t
    const end = slots[slots.length - 1].t
    const now = performance.now()
    const hasData = peakVolume > 0
    const cached = volumeSummaryRef.current
    const shouldRefresh = !cached
      || (!cached.hasData && hasData)
      || cached.interval !== interval
      || cached.range !== range
      || now - cached.at >= SUMMARY_THROTTLE_MS
    const summary = shouldRefresh ? buildVolumeSummary(slots, interval) : cached.summary
    if (shouldRefresh) {
      volumeSummaryRef.current = { summary, at: now, hasData, interval, range }
    }
    return {
      triggerLabel: 'View volume data',
      summary,
      getTables: () => [{
        caption: `BTC ${interval}s buy and sell volume from ${formatSlotTime(start)} to ${formatSlotTime(end)}`,
        columns: VOLUME_TABLE_COLUMNS,
        rows: slots,
        formatRow: formatVolumeRow,
      }],
    }
  }, [slots, peakVolume, interval, range])

  return domain && (
    <>
      <CartesianChart
        ariaLabel={`BTC ${interval}s price chart`}
        data={slots} height={PRICE_PLOT_HEIGHT} margin={MAIN_MARGIN} grid={GRID} xAxis={xAxis} yAxes={yAxes} tooltip={tooltip}
        series={SERIES} referenceLines={referenceLines} underlay={<HeikinAshiRenderer data={slots} fields={OHLC} />}
        dataAlternative={priceDataAlternative}
      />
      <CartesianChart
        ariaLabel={`BTC ${interval}s volume chart`}
        data={slots} height={VOLUME_PLOT_HEIGHT} margin={VOLUME_MARGIN} xAxis={VOLUME_X_AXIS} yAxes={volumeYAxes}
        tooltip={volumeTooltip} series={VOLUME_SERIES} underlay={<VolumeRenderer data={slots} />}
        dataAlternative={volumeDataAlternative}
      />
    </>
  )
})

/** Sub-minute BTC: Coinbase 1s candles and volume, the Crypto.com index, and contract distances. */
function SecondChart({ contract, held }) {
  const [interval, setIntervalSeconds] = useState(1)
  const [range, setRange] = useState(300)
  const slotMs = interval * 1000
  const { bars, index, nowMs, ages, error, retry, clock, dirty } = useBtcSeconds(range, { slotMs })

  const chooseInterval = (next) => {
    setIntervalSeconds(next)
    if (!isAllowed(next, range)) setRange(RANGES.filter(r => isAllowed(next, r)).at(-1))
  }

  const state = freshness(ages.coinbase)
  const stale = state === 'stale'
  const indexStale = freshness(ages.index) === 'stale'
  const price = bars.at(-1)?.close ?? null
  const indexValue = indexStale ? null : index.at(-1)?.value ?? null
  const moves = useMemo(() => priceMoves(bars, { stale }), [bars, stale])
  const gap = stale || price === null || indexValue === null ? null : price - indexValue
  const bounds = contractBounds(held, contract, nowMs ?? 0)
  // Which price the app knocks out on is not established, so both are shown.
  const distances = (level) => `index ${signed(indexValue === null ? null : level - indexValue)} / Coinbase ${signed(stale || price === null ? null : level - price)}`

  // The clock ticks twice a second; slots only need to move when a slot boundary passes.
  const slotNow = nowMs === null ? null : Math.floor(nowMs / slotMs) * slotMs
  const slotsCacheRef = useRef(null)
  const slots = useMemo(() => {
    if (slotNow === null) {
      slotsCacheRef.current = null
      return []
    }
    const prev = slotsCacheRef.current
    const effectiveDirty = prev && prev.bars === bars && prev.index === index ? NO_DIRTY : dirty
    const nextSlots = updateSlots(prev?.slots ?? null, {
      bars,
      index,
      interval,
      range,
      nowMs: slotNow,
      dirty: effectiveDirty,
    })
    slotsCacheRef.current = { slots: nextSlots, bars, index }
    return nextSlots
  }, [bars, index, interval, range, slotNow, dirty])
  const domain = useMemo(() => priceDomain(slots), [slots])
  const hasPlotData = domain !== null
  const { floor, ceiling } = bounds ?? {}

  const rangeOptions = useMemo(
    () => RANGES.map(r => ({ value: r, label: RANGE_LABELS[r], disabled: !isAllowed(interval, r) })),
    [interval],
  )

  return (
    <Card as="section" aria-label="BTC 1-second chart">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 mb-2">
        <h2 className="text-sm font-semibold">BTC {interval}s</h2>
        <div className="flex items-center gap-1.5">
          <span aria-hidden="true" className="text-xs font-medium text-gray-400">Bar</span>
          <SegmentedControl
            label="Bar"
            options={INTERVAL_OPTIONS}
            value={interval}
            onChange={chooseInterval}
            size="xs"
            className="flex gap-1"
          />
        </div>
        <span aria-hidden="true" className="h-4 w-px bg-gray-700" />
        <div className="flex items-center gap-1.5">
          <span aria-hidden="true" className="text-xs font-medium text-gray-400">Window</span>
          <SegmentedControl
            label="Window"
            options={rangeOptions}
            value={range}
            onChange={setRange}
            activeVariant="soft-info"
            size="xs"
            className="flex gap-1"
          />
        </div>
        <FreshnessBadge age={ages.coinbase} clock={clock} />
      </div>

      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 mb-2 text-xs font-mono">
        <span className={`text-sm ${stale ? 'text-gray-400' : 'text-white'}`}>
          {usd0(price)}{moves[10] !== null && (moves[10] < 0 ? ' ▼' : ' ▲')}
        </span>
        <span data-testid="second-moves" className="text-gray-300">{MOVE_SECONDS.map(s => `${s}s ${signed(moves[s])}`).join(' ')}</span>
        <span data-testid="second-index" className={`inline-flex items-center gap-1 ${indexStale ? 'text-red-400' : 'text-yellow-500'}`}>
          {indexStale && <AlertTriangle size={12} className="shrink-0" />}
          <span>Index {usd0(indexValue)} (proxy) gap {signed(gap)}</span>
          {indexStale && <span className="font-semibold uppercase tracking-wide"> · stale</span>}
        </span>
      </div>

      {error && hasPlotData && (
        <RetryBanner
          variant="inline"
          tone="error"
          size="xs"
          className="text-xs mb-2"
          message={<>1-second feed: {error}</>}
          onRetry={retry}
        />
      )}

      {!hasPlotData ? (
        <div
          data-testid="second-chart-placeholder"
          className="flex items-center justify-center"
          style={{ minHeight: PLOT_SHELL_MIN_HEIGHT }}
        >
          {error ? (
            <RetryBanner
              variant="page"
              className="py-6"
              message={<>1-second feed: {error}</>}
              onRetry={retry}
              size="compact"
            />
          ) : (
            <div className="text-gray-400 text-sm text-center">Waiting for trades…</div>
          )}
        </div>
      ) : (
        <div style={{ minHeight: PLOT_SHELL_MIN_HEIGHT }}>
          <SecondPricePlots slots={slots} domain={domain} floor={floor} ceiling={ceiling} interval={interval} range={range} />
        </div>
      )}

      {bounds && (
        <div data-testid="second-bounds" className="mt-2 text-xs font-mono text-gray-300">
          floor {distances(bounds.floor)} · ceiling {distances(bounds.ceiling)} ({bounds.label}){bounds.note && ` — ${bounds.note}`}
        </div>
      )}
    </Card>
  )
}

export default memo(SecondChart)
