import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useFundStatus } from '../../hooks/useFundStatus'
import { useChartDataBuffer } from '../../hooks/useChartDataBuffer'
import { useOwnedResource } from '../../hooks/useOwnedResource'
import { createRequestOwner } from '../../utils/requestOwner.mjs'
import { apiGet } from '../../utils/apiClient'
import { formatHttpStatusError, formatOperatorErrorText } from '../../utils/formatOperatorError.mjs'
import { shareStructure } from '../../utils/structuralShare.mjs'
import { deriveFillMarker } from '../../utils/regimeFillMarker.mjs'
import { ensureSortedByTimestamp } from '../charts/chartSeries'

const EMPTY_CANDLES = []
// How long a failed config or fills read waits before it is tried again.
const READ_RETRY_MS = 15_000

function advancePriceTrack(tracked, fundKey, validLastPrice) {
  if (tracked.fundKey !== fundKey) {
    return { fundKey, current: validLastPrice, prev: null }
  }
  if (validLastPrice !== null && validLastPrice !== tracked.current) {
    return { fundKey, current: validLastPrice, prev: tracked.current }
  }
  return tracked
}

export default function useRegimeDashboardData(exchange, pair, pairQuery) {
  const { status, loading: statusLoading, error: statusError, stale: statusStale, unreachable, startup, reload } = useFundStatus(exchange, pair)
  const fetchStatus = useCallback(() => reload({ replace: true }), [reload])
  const [config, setConfig] = useState(null)
  // Latches true once status and config have each settled, so a later refetch
  // (Retry, action, silent-engine probe) never swaps the dashboard back to the
  // full-page loading state.
  const [gateOpen, setGateOpen] = useState(false)
  const [reads, setReads] = useState({
    config: { state: 'loading', hasData: false },
    fills: { state: 'loading', hasData: false },
  })
  const [liveFills, setLiveFills] = useState([])
  const [fillAggregates, setFillAggregates] = useState(null)
  // Only a full snapshot accepted for this fund can seed a conditional read.
  const fillsRevisionRef = useRef(null)
  const fundKey = `${exchange}${pairQuery}`
  const lastPrice = status?.market?.lastPrice
  const validLastPrice = Number.isFinite(lastPrice) && lastPrice > 0 ? lastPrice : null
  const priceTrackRef = useRef({ fundKey, current: validLastPrice, prev: null })
  const prevPrice = advancePriceTrack(priceTrackRef.current, fundKey, validLastPrice).prev
  useEffect(() => {
    priceTrackRef.current = advancePriceTrack(priceTrackRef.current, fundKey, validLastPrice)
  }, [fundKey, validLastPrice])
  // Per-mount ownership fence for fills reads (#508). Initial load, the live
  // fill marker refresh and action handlers all refetch fills concurrently; only
  // the newest read may commit, so a slow older response cannot resurrect a
  // pre-fill snapshot over a newer one.
  const [fillsOwner] = useState(createRequestOwner)
  const [configOwner] = useState(createRequestOwner)
  useEffect(() => () => {
    fillsRevisionRef.current = null
    fillsOwner.invalidate()
    configOwner.invalidate()
  }, [fundKey, fillsOwner, configOwner])

  // A silent engine adds no synthetic point at its frozen price.
  const { priceHistory: livePrices, atrHistory, regimeHistory, initializeFromCache } = useChartDataBuffer(unreachable || statusError ? null : status)
  // The last hour of 1-minute candles backfills the price chart, so a stopped
  // fund still draws a line. Failed or malformed candle reads are surfaced via
  // candleError while the live buffer still feeds the chart. Only candles older
  // than the live buffer's first point are kept, and the result is sorted, so
  // candle points never overlap or reorder live points.
  const readCandles = useCallback(async options => {
    const result = await apiGet(`/api/${exchange}/candles${pairQuery}&granularity=ONE_MINUTE&limit=60`, options)
    if (!result.ok) return { ok: false, error: result.error || 'Candle history unavailable.' }
    const candles = result.data?.candles
    if (!Array.isArray(candles)) return { ok: false, error: 'Candle history unavailable: invalid response.' }
    if (!candles.length) return { ok: true, data: EMPTY_CANDLES }
    return {
      ok: true,
      data: candles
        .map(c => ({ timestamp: c.timestamp, price: parseFloat(c.close), high: parseFloat(c.high), low: parseFloat(c.low) }))
        .sort((a, b) => a.timestamp - b.timestamp),
    }
  }, [exchange, pairQuery])
  const { data: candleData, error: candleError, reload: reloadCandles } = useOwnedResource(readCandles, { key: `candles|${fundKey}` })
  const candlePrices = candleData ?? EMPTY_CANDLES
  const priceHistory = useMemo(() => {
    if (!candlePrices.length) return livePrices
    const earliestLive = livePrices[0]?.timestamp
    const older = earliestLive != null ? candlePrices.filter(point => point.timestamp < earliestLive) : candlePrices
    return older.length ? ensureSortedByTimestamp([...older, ...livePrices], { inPlace: true }) : livePrices
  }, [candlePrices, livePrices])

  // Cached chart history seeds the live buffer; it loads behind its own
  // placeholder (not the first-paint gate).
  const { loading: chartLoading, error: chartError, reload: reloadChart } = useOwnedResource(`/api/${exchange}/regime/chart-data${pairQuery}`, {
    key: `chart|${fundKey}`,
    errorMessage: 'Chart history unavailable.',
    onData: data => { if (data?.data) initializeFromCache(data.data) },
  })
  const retryChart = useCallback(() => Promise.all([
    reloadChart(),
    ...(candleError ? [reloadCandles()] : []),
  ]), [reloadChart, candleError, reloadCandles])

  // Aggressiveness presets: a failed read is reported (presets stay null).
  const readPresets = useCallback(async options => {
    const result = await apiGet('/api/presets/aggressiveness', options)
    if (result.status === 0) return { ok: false, error: 'Presets unavailable: request failed' }
    if (result.ok && result.data?.presets && typeof result.data.presets === 'object') return { ok: true, data: result.data.presets }
    return {
      ok: false,
      error: result.ok ? 'Presets unavailable' : formatHttpStatusError(result.status, { prefix: 'Presets unavailable' }),
    }
  }, [])
  const { data: presets, error: presetsError, reload: retryPresets } = useOwnedResource(readPresets, { key: 'presets' })

  // Sync config from status updates (hot-reload without refresh)
  useEffect(() => {
    if (status?.config) {
      setConfig(prev => prev ? shareStructure(prev, { ...prev, ...status.config }) : status.config)
    }
  }, [status?.config])

  // Each resource keeps its last good snapshot independently. An unsuccessful
  // owned read records an error without replacing that snapshot with empty data.
  const readSnapshot = useCallback(async (name, owner, commit) => {
    setReads(prev => ({ ...prev, [name]: { ...prev[name], state: 'loading' } }))
    const isFills = name === 'fills'
    const revision = isFills ? fillsRevisionRef.current : null
    const revisionQuery = revision ? `&revision=${encodeURIComponent(revision)}` : ''
    const { owned, ok, status: httpStatus, data, error: readError } = await owner.read(`/api/${exchange}/regime/${isFills ? 'fills/cycles' : name}${pairQuery}${revisionQuery}`)
    if (!owned) return false
    const value = isFills ? data : data?.[name]
    const unchanged = isFills && Boolean(revision) && data?.unchanged === true && data.revision === revision
    const valid = ok && (unchanged || (isFills ? Array.isArray(value?.detailFills) : value && typeof value === 'object'))
    if (valid && !unchanged) commit(value)
    const label = isFills ? 'Fills' : 'Configuration'
    const detail = !ok && httpStatus
      ? (readError && !/^The server /.test(readError) ? formatOperatorErrorText(readError, { exchange }) : formatHttpStatusError(httpStatus))
      : null
    const errorText = detail ? `${label} request failed (${detail})` : `${label} request failed`
    setReads(prev => ({ ...prev, [name]: valid
      ? { state: 'ready', hasData: true }
      : { ...prev[name], state: 'error', error: errorText },
    }))
    return Boolean(valid)
  }, [exchange, pairQuery])

  const fetchConfig = useCallback(() => readSnapshot('config', configOwner, setConfig), [readSnapshot, configOwner])
  // Auto-follow changes preset values the status config does not carry, so a
  // change of the reported level, or of the time Auto-follow last applied one
  // (same level, edited preset), refetches the config once. The first status
  // for a fund only records the value.
  const aggressivenessCurrentLevel = status?.aggressiveness?.currentLevel
  const aggressivenessAppliedAt = status?.aggressiveness?.appliedAt
  const hasAggressiveness = Boolean(status?.aggressiveness)
  const lastAggressiveness = useRef(null)
  useEffect(() => {
    if (!hasAggressiveness) return
    const signal = `${fundKey}|${aggressivenessCurrentLevel}|${aggressivenessAppliedAt}`
    const previous = lastAggressiveness.current
    lastAggressiveness.current = signal
    if (previous && previous.split('|')[0] === fundKey && previous !== signal) fetchConfig()
  }, [fundKey, hasAggressiveness, aggressivenessCurrentLevel, aggressivenessAppliedAt, fetchConfig])
  // Keep fillsOwner.read's ownership fence for concurrent marker/action reads.
  const fetchFills = useCallback(() => readSnapshot('fills', fillsOwner, data => {
    fillsRevisionRef.current = data.revision ?? null
    setFillAggregates(data)
    setLiveFills(data.detailFills)
  }), [readSnapshot, fillsOwner])
  const retry = useCallback(() => Promise.all([
    ...(presetsError ? [retryPresets()] : []),
    ...(statusError ? [reload()] : []),
    ...(chartError ? [reloadChart()] : []),
    ...(candleError ? [reloadCandles()] : []),
    ...(reads.config.state === 'error' ? [fetchConfig()] : []),
    ...(reads.fills.state === 'error' ? [fetchFills()] : []),
  ]), [reads, presetsError, statusError, chartError, candleError, reload, retryPresets, reloadChart, reloadCandles, fetchConfig, fetchFills])
  // One dropped request must not leave its error up until the page is reloaded.
  // Keyed on the read record, which every attempt replaces: a retry that fails
  // at once can go from error to error without rendering the loading state.
  const { config: configRead, fills: fillsRead } = reads
  useEffect(() => {
    if (configRead.state !== 'error') return
    const t = setTimeout(fetchConfig, READ_RETRY_MS)
    return () => clearTimeout(t)
  }, [configRead, fetchConfig])
  useEffect(() => {
    if (fillsRead.state !== 'error') return
    const t = setTimeout(fetchFills, READ_RETRY_MS)
    return () => clearTimeout(t)
  }, [fillsRead, fetchFills])
  const failedReads = Object.values(reads).filter(read => read.error)
  const error = [statusError, ...failedReads.map(read => read.error)].filter(Boolean).join('. ')
  const stale = (statusStale && Boolean(status)) || failedReads.some(read => read.hasData)

  // Refresh the Filled Orders table and the Cumulative P&L card when a fill
  // lands. fetchFills otherwise ran only on mount + manual actions, so the
  // realized-P&L bar and cycle groupings went stale while the engine traded
  // live — visibly disagreeing with the socket-driven Position card. Key on the
  // shared fill marker; debounce so a burst of partial-fill status emits
  // triggers a single refetch (#111). Declared AFTER fetchFills to avoid a TDZ
  // ReferenceError on the dep array at render (#111 review).
  const fillMarker = deriveFillMarker(status)
  // A boolean, not the status object: price-only pushes replace `status` every
  // second and would otherwise re-run this effect and cancel a pending refresh.
  const hasStatus = Boolean(status)
  const fillRefreshRef = useRef(null)
  useEffect(() => {
    // Wait for the first status snapshot: a null status derives '' and would
    // latch the ref, so the first real marker would trigger a redundant fetch.
    if (!hasStatus) return
    // Skip the very first run (mount already fetched fills).
    if (fillRefreshRef.current === null) { fillRefreshRef.current = fillMarker; return }
    if (fillRefreshRef.current === fillMarker) return
    fillRefreshRef.current = fillMarker
    const t = setTimeout(() => { fetchFills() }, 1500)
    return () => clearTimeout(t)
  }, [hasStatus, fillMarker, fetchFills])

  const isRunning = status?.isRunning
  // First paint waits only for status + config. A socket snapshot that lands
  // before the HTTP status read satisfies the status half (the newest snapshot
  // still wins in the status store), and the config half is also satisfied by the config
  // carried on a status snapshot.
  const statusSettled = !statusLoading
  const configSettled = config != null || reads.config.state !== 'loading'
  const gateReady = statusSettled && configSettled
  useEffect(() => { if (gateReady) setGateOpen(true) }, [gateReady])
  const loading = !gateOpen && !gateReady
  // Fills are still on their first read: consumers must show a loading state,
  // never "no fills" or a zero/partial total. A refetch that already holds data
  // keeps showing the last good snapshot instead.
  const fillsLoading = reads.fills.state === 'loading' && !reads.fills.hasData

  // Initial fund read: config and fills start together; only status + config
  // gate the first paint. Chart, candle and preset reads own themselves above.
  useEffect(() => {
    fetchConfig()
    fetchFills()
  }, [exchange, fetchConfig, fetchFills])

  return { status, config, loading, fillsLoading, chartLoading, chartError, candleError, retryChart, retryCandles: reloadCandles, error, statusError, stale, retry, fillsUnavailable: Boolean(reads.fills.error), liveFills, fillAggregates, presets, presetsError, retryPresets, isRunning, prevPrice, priceHistory, atrHistory, regimeHistory, unreachable, startup, fetchStatus, fetchConfig, fetchFills }
}
