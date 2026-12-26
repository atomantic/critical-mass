import { useState, useEffect, useRef, useCallback } from 'react'
import {
  computeAtomoku,
  computeBollingerSeries,
  computeVWAPSeries,
  computeRSISeries,
  computeStochasticSeries,
  computeMACDSeries,
} from '../utils/computeIndicatorSeries'
import { createSharedGet } from '../utils/sharedGet'
import { getRealtimeClient, subscribeToReconnect } from '../lib/realtime'
import computeHeikinAshi from '../utils/computeHeikinAshi'
import { createCandleLabelCache } from '../utils/candleLabels.mjs'
import { syncChartData, floorBucketTimestamp } from '../utils/candleSync.mjs'

const BAR_INTERVAL_MS = {
  '1m': 60_000,
  '3m': 180_000,
  '5m': 300_000,
  '15m': 900_000,
  '1h': 3_600_000,
  '10m': 600_000,
  '30m': 1_800_000,
  '2h': 7_200_000,
  '4h': 14_400_000,
  '1d': 86_400_000,
  '1w': 604_800_000,
}

/**
 * Valid time ranges per bar interval, derived from server ring buffer limits.
 */
const TIME_RANGES_BY_INTERVAL = {
  '1m':  [
    { key: '30m', maxBuckets: 30 },
    { key: '1h', maxBuckets: 60 },
    { key: '3h', maxBuckets: 180 },
  ],
  '3m':  [
    { key: '1h', maxBuckets: 20 },
    { key: '3h', maxBuckets: 60 },
    { key: '8h', maxBuckets: 160 },
  ],
  '5m':  [
    { key: '1h', maxBuckets: 12 },
    { key: '6h', maxBuckets: 72 },
    { key: '15h', maxBuckets: 180 },
  ],
  '15m': [
    { key: '6h', maxBuckets: 24 },
    { key: '1d', maxBuckets: 96 },
    { key: '2d', maxBuckets: 180 },
  ],
  '1h':  [
    { key: '1d', maxBuckets: 24 },
    { key: '3d', maxBuckets: 72 },
    { key: '7d', maxBuckets: 168 },
  ],
  '10m': [
    { key: '3h', maxBuckets: 18 },
    { key: '12h', maxBuckets: 72 },
    { key: '1d', maxBuckets: 144 },
  ],
  '30m': [
    { key: '6h', maxBuckets: 12 },
    { key: '1d', maxBuckets: 48 },
    { key: '2d', maxBuckets: 96 },
  ],
  '2h': [
    { key: '1d', maxBuckets: 12 },
    { key: '3d', maxBuckets: 36 },
    { key: '7d', maxBuckets: 84 },
  ],
  '4h': [
    { key: '3d', maxBuckets: 18 },
    { key: '7d', maxBuckets: 42 },
    { key: '10d', maxBuckets: 60 },
  ],
  '1d': [
    { key: '7d', maxBuckets: 7 },
    { key: '30d', maxBuckets: 30 },
    { key: '60d', maxBuckets: 60 },
  ],
  '1w': [
    { key: '12w', maxBuckets: 12 },
    { key: '26w', maxBuckets: 26 },
    { key: '52w', maxBuckets: 52 },
  ],
}

const SYNC_INTERVAL_MS = 5_000
const NO_CLOSES = []
let observationSeq = 0
const stampHistory = () => ({ startedAt: Date.now(), seq: ++observationSeq })
const readHistory = createSharedGet({ stamp: stampHistory })
const retryHistory = createSharedGet({ stamp: stampHistory, delay: SYNC_INTERVAL_MS })

const buildHistoryUrl = (baseUrl, tf, includeOverlay) => {
  const sep = baseUrl.includes('?') ? '&' : '?'
  return includeOverlay
    ? `${baseUrl}${sep}tf=${encodeURIComponent(tf)}`
    : `${baseUrl}${sep}tf=${encodeURIComponent(tf)}&overlay=false`
}

/**
 * Create an empty bucket at a given time key
 */
const emptyBucket = (time, price) => ({
  time,
  open: price,
  price,
  high: price,
  low: price,
  haOpen: null,
  haHigh: null,
  haLow: null,
  haClose: null,
  bollingerUpper: null,
  bollingerLower: null,
  bollingerMiddle: null,
  vwap: null,
  rsi: null,
  stochK: null,
  stochD: null,
  macdLine: null,
  macdSignal: null,
  macdHistogram: null,
  atomokuConv: null,
  atomokuBase: null,
  atomokuLead1: null,
  atomokuLead2: null,
  atomokuLagging: null,
  signalChange: null,
})

const resetBucketIndicators = (bucket) => {
  bucket.haOpen = null
  bucket.haHigh = null
  bucket.haLow = null
  bucket.haClose = null
  bucket.bollingerUpper = null
  bucket.bollingerMiddle = null
  bucket.bollingerLower = null
  bucket.vwap = null
  bucket.rsi = null
  bucket.stochK = null
  bucket.stochD = null
  bucket.macdLine = null
  bucket.macdSignal = null
  bucket.macdHistogram = null
  bucket.atomokuConv = null
  bucket.atomokuBase = null
  bucket.atomokuLead1 = null
  bucket.atomokuLead2 = null
  bucket.atomokuLagging = null
}

// Retain enough candles to reproject display limits and compute indicators.
const pruneRetention = (sourceMap, displayMap, maxBuckets) => {
  const sourceLimit = Math.ceil((Math.max(maxBuckets, 1500) + 100) * 1.5)
  if (sourceMap && sourceMap.size > sourceLimit) {
    const sortedKeys = [...sourceMap.keys()].sort((a, b) => a - b)
    const toDelete = sortedKeys.slice(0, sortedKeys.length - sourceLimit)
    for (const k of toDelete) sourceMap.delete(k)
  }
  const displayLimit = Math.max(1000, Math.ceil((maxBuckets + 100) * 1.5))
  if (displayMap && displayMap.size > displayLimit) {
    const sortedKeys = [...displayMap.keys()].sort((a, b) => a - b)
    const toDelete = sortedKeys.slice(0, sortedKeys.length - displayLimit)
    for (const k of toDelete) displayMap.delete(k)
  }
}

/**
 * Merge signal change annotations into bucket map by matching timestamps to nearest bucket key.
 */
const LIVE_OBSERVATION_CAP = 5000

/** O(1)-per-eviction FIFO trim: Map iterates in insertion order and live keys only grow, so the first key is the oldest. */
export function evictOldest(map, cap) {
  while (map.size > cap) map.delete(map.keys().next().value)
}
const NO_SERIES = []
const NO_ATOMOKU = { conversionLine: NO_SERIES, baseLine: NO_SERIES, laggingSpan: NO_SERIES, leadLine1: NO_SERIES, leadLine2: NO_SERIES }

/**
 * Fetch candle history, merge subscribed live ticks, and project Heikin Ashi buckets.
 *
 * @param {string} exchange - Exchange used for chart projection
 * @param {Object} options
 * @param {string} [options.defaultInterval] - Candle interval
 * @param {string} [options.defaultRange] - Time range at that interval
 * @param {(listener: Function) => Function} [options.subscribeTicks] - Subscribe to live ticks and return an unsubscribe function
 * @param {number} [options.maxBucketsOverride] - Explicit candle count
 * @param {string} options.historyUrl - Candle history endpoint
 * @param {string[]} [options.overlays] - Optional indicator series to compute: rsi, stochastic, macd, atomoku
 * @param {string} [options.expectedSource] - Refetch once if history arrives from another venue
 * @param {boolean} [options.includeOverlay] - Include other-venue overlay closes in history requests (default true)
 */
export default function useCandleData(exchange, options) {
  const candleTf = Object.hasOwn(BAR_INTERVAL_MS, options.defaultInterval) ? options.defaultInterval : '5m'
  const bucketMs = BAR_INTERVAL_MS[candleTf]
  const ranges = TIME_RANGES_BY_INTERVAL[candleTf]
  const range = ranges.find(item => item.key === options.defaultRange) ?? ranges[1] ?? ranges[0]
  const maxBuckets = options.maxBucketsOverride || range.maxBuckets

  const [chartData, setChartData] = useState([])
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState(null)
  const [retryNonce, setRetryNonce] = useState(0)
  const [overlayCloses, setOverlayCloses] = useState(NO_CLOSES)
  const [overlayLoading, setOverlayLoading] = useState(false)
  const [overlayError, setOverlayError] = useState(null)
  const [historySource, setHistorySource] = useState(null)
  const retry = useCallback(() => setRetryNonce(n => n + 1), [])

  const sourceCandlesMapRef = useRef(new Map())
  const bucketsRef = useRef(new Map())
  const labelCacheRef = useRef(null)
  if (labelCacheRef.current === null) labelCacheRef.current = createCandleLabelCache()
  const lastBucketKeyRef = useRef(null)
  const lastHARef = useRef(null) // previous bucket's HA values for live tick updates
  const activeSeriesKeyRef = useRef(null)
  const dirtyRef = useRef(false)
  const lastTickTimeRef = useRef(null)
  const lastTickWallClockRef = useRef(null)
  const lastProcessedTickRef = useRef({ price: null, timestamp: null, seriesKey: null })
  const liveObservationsMapRef = useRef(new Map())

  const getNow = useCallback(() => {
    if (lastTickTimeRef.current != null && lastTickWallClockRef.current != null) {
      return lastTickTimeRef.current + (Date.now() - lastTickWallClockRef.current)
    }
    return Date.now()
  }, [])

  // Optional indicator series (rsi, stochastic, macd, atomoku) are computed only when requested.
  const overlayKey = [...(options.overlays ?? [])].sort().join(',')
  const wantedOverlaysRef = useRef(new Set())
  wantedOverlaysRef.current = new Set(overlayKey ? overlayKey.split(',') : [])

  // Signal annotations ref (updated from outside via options)
  const signalAnnotationsRef = useRef(options.signalAnnotations || null)
  signalAnnotationsRef.current = options.signalAnnotations || null

  // Sync buckets ref → chart state
  const syncChart = useCallback(() => syncChartData({
    dirtyRef, bucketsRef, signalAnnotationsRef, labelCacheRef, bucketMs, maxBuckets, exchange,
    visibilityState: document.visibilityState, setChartData,
  }), [maxBuckets, bucketMs, exchange])

  /**
   * Compute HA values on sorted bucket array and write them back into the map.
   */
  const applyHeikinAshi = useCallback((map, sortedKeys) => {
    const sortedBuckets = sortedKeys.map(k => map.get(k))
    const ha = computeHeikinAshi(sortedBuckets)
    for (let i = 0; i < sortedKeys.length; i++) {
      const bucket = map.get(sortedKeys[i])
      if (bucket && ha[i]) {
        bucket.haOpen = ha[i].haOpen
        bucket.haHigh = ha[i].haHigh
        bucket.haLow = ha[i].haLow
        bucket.haClose = ha[i].haClose
      }
    }
    // Store last completed bucket's HA for live tick updates
    if (ha.length >= 2) {
      lastHARef.current = ha[ha.length - 2]
    } else if (ha.length === 1) {
      lastHARef.current = ha[0]
    }
  }, [])

  const maxBucketsRef = useRef(maxBuckets)
  maxBucketsRef.current = maxBuckets

  /**
   * Project canonical source candles onto display buckets and compute indicators client-side.
   * Preserves raw candle sequences for indicators and projects values onto buckets.
   */
  const updateFromSourceCandles = useCallback(() => {
    const sourceMap = sourceCandlesMapRef.current
    if (!sourceMap.size && !liveObservationsMapRef.current.size) return
    const sortedSourceCandles = [...sourceMap.values()].sort((a, b) => a.timestamp - b.timestamp)
    const map = bucketsRef.current

    // Group source candles into display buckets
    const bucketSourceGroups = new Map()
    for (const sc of sortedSourceCandles) {
      const bKey = floorBucketTimestamp(sc.timestamp, bucketMs)
      let group = bucketSourceGroups.get(bKey)
      if (!group) {
        group = []
        bucketSourceGroups.set(bKey, group)
      }
      group.push(sc)
    }

    // 1. Populate display buckets from canonical source candles
    for (const [bKey, group] of bucketSourceGroups.entries()) {
      const first = group[0]
      const last = group[group.length - 1]
      let high = first.high
      let low = first.low
      let volume = first.volume || 0
      let hasLiveTicks = Boolean(first.hasLiveTicks)
      for (let i = 1; i < group.length; i++) {
        const c = group[i]
        if (c.high > high) high = c.high
        if (c.low < low) low = c.low
        volume += c.volume || 0
        if (c.hasLiveTicks) hasLiveTicks = true
      }

      let bucket = map.get(bKey)
      if (!bucket) {
        bucket = emptyBucket(bKey, last.close)
        map.set(bKey, bucket)
      } else {
        resetBucketIndicators(bucket)
      }
      bucket.open = first.open
      bucket.high = high
      bucket.low = low
      bucket.price = last.close
      bucket.volume = volume
      bucket.hasLiveTicks = hasLiveTicks
    }

    // 2. Rebuild / overlay finer live observations onto display buckets for the selected width
    const liveBuckets = new Map()
    for (const lo of liveObservationsMapRef.current.values()) {
      const bKey = floorBucketTimestamp(lo.timestamp, bucketMs)
      const agg = liveBuckets.get(bKey)
      if (!agg) {
        liveBuckets.set(bKey, {
          minTs: lo.timestamp,
          maxTs: lo.timestamp,
          open: lo.open,
          high: lo.high,
          low: lo.low,
          close: lo.close,
        })
      } else {
        if (lo.timestamp < agg.minTs) {
          agg.minTs = lo.timestamp
          agg.open = lo.open
        }
        if (lo.timestamp >= agg.maxTs) {
          agg.maxTs = lo.timestamp
          agg.close = lo.close
        }
        if (lo.high > agg.high) agg.high = lo.high
        if (lo.low < agg.low) agg.low = lo.low
      }
    }

    for (const [bKey, agg] of liveBuckets.entries()) {
      let bucket = map.get(bKey)
      if (!bucket) {
        bucket = emptyBucket(bKey, agg.close)
        map.set(bKey, bucket)
      }
      if (bucket.open == null) bucket.open = agg.open
      bucket.high = bucket.high != null ? Math.max(bucket.high, agg.high) : agg.high
      bucket.low = bucket.low != null ? Math.min(bucket.low, agg.low) : agg.low
      bucket.price = agg.close
      bucket.hasLiveTicks = true
    }

    // 3. Prune stale display buckets when aggregation grouping changes
    for (const key of map.keys()) {
      if (!bucketSourceGroups.has(key) && !liveBuckets.has(key)) {
        map.delete(key)
      }
    }

    // Compute indicator series on canonical source candles
    const candleBucketKeys = sortedSourceCandles.map(c => floorBucketTimestamp(c.timestamp, bucketMs))
    const bollinger = computeBollingerSeries(sortedSourceCandles)
    const vwap = computeVWAPSeries(sortedSourceCandles)
    const wants = wantedOverlaysRef.current
    const rsi = wants.has('rsi') ? computeRSISeries(sortedSourceCandles) : NO_SERIES
    const stoch = wants.has('stochastic') ? computeStochasticSeries(sortedSourceCandles) : NO_SERIES
    const macd = wants.has('macd') ? computeMACDSeries(sortedSourceCandles) : NO_SERIES
    const atomoku = wants.has('atomoku') ? computeAtomoku(sortedSourceCandles) : NO_ATOMOKU

    for (let i = 0; i < sortedSourceCandles.length; i++) {
      const bKey = candleBucketKeys[i]
      const bucket = map.get(bKey)
      if (!bucket) continue

      if (bollinger[i]) {
        bucket.bollingerUpper = bollinger[i].upper
        bucket.bollingerMiddle = bollinger[i].middle
        bucket.bollingerLower = bollinger[i].lower
      }
      if (vwap[i] != null) bucket.vwap = vwap[i]
      if (rsi[i] != null) bucket.rsi = rsi[i]
      if (stoch[i]) {
        bucket.stochK = stoch[i].k
        bucket.stochD = stoch[i].d
      }
      if (macd[i]) {
        bucket.macdLine = macd[i].macd
        bucket.macdSignal = macd[i].signal
        bucket.macdHistogram = macd[i].histogram
      }
      if (atomoku.conversionLine[i] != null) bucket.atomokuConv = atomoku.conversionLine[i]
      if (atomoku.baseLine[i] != null) bucket.atomokuBase = atomoku.baseLine[i]
      if (atomoku.laggingSpan[i] != null) bucket.atomokuLagging = atomoku.laggingSpan[i]
    }

    for (let i = 0; i < sortedSourceCandles.length; i++) {
      const bKey = candleBucketKeys[i]
      const bucket = map.get(bKey)
      if (!bucket) continue
      if (atomoku.leadLine1[i] != null) bucket.atomokuLead1 = atomoku.leadLine1[i]
      if (atomoku.leadLine2[i] != null) bucket.atomokuLead2 = atomoku.leadLine2[i]
    }

    // Apply Heikin Ashi on sorted display buckets
    const sortedBucketKeys = [...map.keys()].sort((a, b) => a - b)
    applyHeikinAshi(map, sortedBucketKeys)

    lastBucketKeyRef.current = sortedBucketKeys.length ? sortedBucketKeys[sortedBucketKeys.length - 1] : null
  }, [bucketMs, applyHeikinAshi])

  /**
   * Merge fetched historical candles into the canonical source sequence,
   * preserving newer live observations and observed extrema.
   */
  const mergeHistoricalCandles = useCallback((candles, requestTime, fetchSeq) => {
    if (!candles?.length) return
    const sourceMap = sourceCandlesMapRef.current
    const now = getNow()

    // Aggregate historical candles in incoming batch by sourceKey (sum volume, min/max extrema)
    const batchAggregated = new Map()
    for (const c of candles) {
      const ts = c.timestamp != null ? c.timestamp : (c.time < 1e11 ? c.time * 1000 : c.time)
      const sourceKey = floorBucketTimestamp(ts, bucketMs)
      const vol = c.volume || 0
      const b = batchAggregated.get(sourceKey)
      if (b) {
        if (c.high > b.high) b.high = c.high
        if (c.low < b.low) b.low = c.low
        b.close = c.close
        b.volume += vol
      } else {
        batchAggregated.set(sourceKey, {
          timestamp: sourceKey,
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
          volume: vol,
          hasHistoricalOpen: true,
        })
      }
    }

    const completedKeys = new Set()
    for (const [sourceKey, b] of batchAggregated.entries()) {
      const existing = sourceMap.get(sourceKey)
      if (existing) {
        if (b.high > existing.high) existing.high = b.high
        if (b.low < existing.low) existing.low = b.low
        if (!existing.hasHistoricalOpen && b.open != null) {
          existing.open = b.open
          existing.hasHistoricalOpen = true
        }
        // Replace historical volume on refresh to avoid double counting
        existing.volume = b.volume

        const candleEndTime = sourceKey + bucketMs
        const isCandleCompleted = now >= candleEndTime
        const requestStartedAfterCandleEnd = requestTime != null && requestTime >= candleEndTime
        const isResponseAuthoritative = requestStartedAfterCandleEnd && fetchSeq != null && (existing.lastTickSeq == null || fetchSeq > existing.lastTickSeq)

        if (existing.hasLiveTicks && (!isCandleCompleted || !requestStartedAfterCandleEnd)) {
          // Unfinished source candle or request started before candle completion:
          // Preserve live close; do not overwrite with pre-completion historical snapshot
        } else if (isResponseAuthoritative || !existing.hasLiveTicks) {
          existing.close = b.close
          if (isCandleCompleted) {
            existing.hasLiveTicks = false
            completedKeys.add(sourceKey)
          }
        }
      } else {
        sourceMap.set(sourceKey, b)
      }
    }

    if (completedKeys.size > 0 && liveObservationsMapRef.current.size > 0) {
      const liveMap = liveObservationsMapRef.current
      for (const k of liveMap.keys()) {
        if (completedKeys.has(floorBucketTimestamp(k, bucketMs))) {
          liveMap.delete(k)
        }
      }
    }

    pruneRetention(sourceMap, null, maxBucketsRef.current)

    // Project onto display buckets and compute indicators
    updateFromSourceCandles()
  }, [bucketMs, getNow, updateFromSourceCandles])

  const syncChartRef = useRef(syncChart)
  syncChartRef.current = syncChart
  const mergeHistoricalCandlesRef = useRef(mergeHistoricalCandles)
  mergeHistoricalCandlesRef.current = mergeHistoricalCandles

  const { historyUrl, expectedSource, includeOverlay = true } = options
  const seriesKey = `${historyUrl}:${candleTf}`
  const includeOverlayRef = useRef(includeOverlay)
  includeOverlayRef.current = includeOverlay

  // Tick-built candles carry no volume (and a dropped socket leaves gaps), so
  // history is re-read silently as new buckets open and after a reconnect.
  const rereadHistoryRef = useRef(null)
  const lastReadBucketRef = useRef(-Infinity)

  // Fetch history on mount and when the timeframe or endpoint changes.
  // Retries once after 5s if the requested candleTf is missing (derived TFs may not be ready yet)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller

    if (activeSeriesKeyRef.current !== seriesKey) {
      activeSeriesKeyRef.current = seriesKey
      sourceCandlesMapRef.current = new Map()
      bucketsRef.current = new Map()
      lastBucketKeyRef.current = null
      lastHARef.current = null
      labelCacheRef.current.clear()
      setChartData([])
      lastTickTimeRef.current = null
      lastTickWallClockRef.current = null
      lastProcessedTickRef.current = { price: null, timestamp: null, seriesKey: null }
      liveObservationsMapRef.current = new Map()
      setOverlayCloses(NO_CLOSES)
      setHistorySource(null)
    }

    setIsLoading(true)
    setError(null)
    setOverlayLoading(false)
    setOverlayError(null)
    lastReadBucketRef.current = floorBucketTimestamp(getNow(), bucketMs)
    const read = async (get) => {
      const clockOffset = getNow() - Date.now()
      const requestUrl = buildHistoryUrl(historyUrl, candleTf, includeOverlayRef.current)
      const result = await get(requestUrl, { signal })
      if (!result.ok) throw new Error(result.status >= 400 ? `Candle history request failed (${result.status})` : result.error)
      // Translate the shared transport's start time to this chart's live clock
      // as observed at subscription time. Later ticks cannot move that boundary.
      return { ...result, requestTime: result.startedAt + clockOffset }
    }
    const offSource = (result) => Boolean(expectedSource && result.data?.source && result.data.source !== expectedSource)
    // Reads can overlap and finish out of order: never apply an older one.
    let appliedSeq = 0
    const apply = (result) => {
      if (result.seq < appliedSeq) return
      appliedSeq = result.seq
      const candles = result.data?.candles?.[candleTf]
      setOverlayCloses(result.data?.overlay?.closes?.[candleTf] ?? NO_CLOSES)
      setHistorySource(result.data?.source ?? null)
      if (candles?.length) {
        mergeHistoricalCandlesRef.current(candles, result.requestTime, result.seq)
        dirtyRef.current = true
        syncChartRef.current()
      }
    }
    let overlayReqSeq = 0
    rereadHistoryRef.current = async (get, { surfaceOverlayError = false } = {}) => {
      const reqId = surfaceOverlayError ? ++overlayReqSeq : 0
      if (surfaceOverlayError) {
        setOverlayLoading(true)
      }
      try {
        const result = await read(get)
        if (signal.aborted) return
        if (offSource(result)) {
          if (surfaceOverlayError) {
            throw new Error(`Chart history is on ${result.data.source}, not ${expectedSource}; reload the page`)
          }
          return
        }
        const hasCandles = Boolean(result.data?.candles?.[candleTf]?.length)
        const hasOverlayCloses = Boolean(includeOverlayRef.current && result.data?.overlay?.closes?.[candleTf]?.length)
        if (!hasCandles && !hasOverlayCloses) return
        apply(result)
        setError(null)
        setOverlayError(null)
        // The chart is usable even if the initial read is still pending.
        setIsLoading(false)
      } catch (err) {
        if (surfaceOverlayError && !signal.aborted && includeOverlayRef.current && reqId === overlayReqSeq) {
          setOverlayError(err?.message || 'Overlay history request failed')
        }
        // Background rereads stay silent: the chart keeps what it has and the next bucket reads again.
      } finally {
        if (surfaceOverlayError && !signal.aborted && reqId === overlayReqSeq) {
          setOverlayLoading(false)
        }
      }
    }
    const load = async () => {
      try {
        let result = await read(readHistory)
        if (signal.aborted) return
        if (offSource(result)) {
          result = await read(readHistory)
          if (signal.aborted) return
        }
        if (result.data?.candles && !result.data.candles[candleTf]?.length) {
          result = await read(retryHistory)
          if (signal.aborted) return
        }
        if (offSource(result)) throw new Error(`Chart history is on ${result.data.source}, not ${expectedSource}; reload the page`)
        apply(result)
      } catch (err) {
        // A newer silent read may already have drawn the chart.
        if (!signal.aborted && !appliedSeq) setError(err?.message || 'Candle history request failed')
      } finally {
        if (!signal.aborted) setIsLoading(false)
      }
    }
    load()
    return () => {
      rereadHistoryRef.current = null
      controller.abort()
    }
  }, [historyUrl, expectedSource, candleTf, bucketMs, retryNonce, seriesKey, getNow])

  // When the operator enables the overlay on an already-mounted chart, load historical
  // overlay closes for the active timeframe without resetting primary candles.
  const prevOverlayFetchRef = useRef({ seriesKey, includeOverlay })
  useEffect(() => {
    const prev = prevOverlayFetchRef.current
    prevOverlayFetchRef.current = { seriesKey, includeOverlay }
    if (!includeOverlay) {
      setOverlayError(null)
      setOverlayLoading(false)
      return
    }
    if (prev.seriesKey === seriesKey && !prev.includeOverlay && includeOverlay) {
      rereadHistoryRef.current?.(readHistory, { surfaceOverlayError: true })
    }
  }, [includeOverlay, seriesKey])

  const retryOverlay = useCallback(() => {
    if (!includeOverlayRef.current) return
    rereadHistoryRef.current?.(readHistory, { surfaceOverlayError: true })
  }, [])

  // Derive projection on display limit / range / bucket aggregation / annotations change
  useEffect(() => {
    updateFromSourceCandles()
    dirtyRef.current = true
    syncChart()
  }, [bucketMs, maxBuckets, options.signalAnnotations, overlayKey, syncChart, updateFromSourceCandles])

  // Process live ticks into source candles and buckets (ref mutation only — no re-render per tick)
  const observeTick = useCallback((tickPrice, tickTimestamp) => {
    if (!Number.isFinite(tickPrice) || tickPrice <= 0) return

    // Avoid updating canonical source candles when only display dependencies change without a new tick observation
    const isNewTick = lastProcessedTickRef.current.price !== tickPrice ||
                      lastProcessedTickRef.current.timestamp !== tickTimestamp ||
                      lastProcessedTickRef.current.seriesKey !== seriesKey

    if (!isNewTick) return
    lastProcessedTickRef.current = { price: tickPrice, timestamp: tickTimestamp, seriesKey }

    const now = tickTimestamp != null ? Number(tickTimestamp) : Date.now()
    lastTickTimeRef.current = now
    lastTickWallClockRef.current = Date.now()
    const tickSeq = ++observationSeq
    dirtyRef.current = true

    // 1. Record fine-grained live observation
    const liveKey = Math.floor(now / 1000) * 1000
    const liveMap = liveObservationsMapRef.current
    const lo = liveMap.get(liveKey)
    if (lo) {
      lo.close = tickPrice
      if (tickPrice > lo.high) lo.high = tickPrice
      if (tickPrice < lo.low) lo.low = tickPrice
    } else {
      liveMap.set(liveKey, {
        timestamp: liveKey,
        open: tickPrice,
        high: tickPrice,
        low: tickPrice,
        close: tickPrice,
        hasLiveTicks: true,
      })
    }
    evictOldest(liveMap, LIVE_OBSERVATION_CAP)

    const bKey = floorBucketTimestamp(now, bucketMs)
    const sourceMap = sourceCandlesMapRef.current
    const map = bucketsRef.current

    // Update source candle
    const sc = sourceMap.get(bKey)
    if (sc) {
      sc.close = tickPrice
      sc.hasLiveTicks = true
      sc.lastTickSeq = tickSeq
      if (tickPrice > sc.high) sc.high = tickPrice
      if (tickPrice < sc.low) sc.low = tickPrice
    } else {
      sourceMap.set(bKey, {
        timestamp: bKey,
        open: tickPrice,
        high: tickPrice,
        low: tickPrice,
        close: tickPrice,
        volume: 0,
        hasLiveTicks: true,
        lastTickSeq: tickSeq,
      })
    }

    // Update display bucket
    const b = map.get(bKey)
    if (b) {
      b.price = tickPrice
      b.hasLiveTicks = true
      if (tickPrice > b.high) b.high = tickPrice
      if (tickPrice < b.low) b.low = tickPrice
    } else {
      const nb = emptyBucket(bKey, tickPrice)
      nb.hasLiveTicks = true
      map.set(bKey, nb)
    }

    // Live HA update for the current bucket.
    const current = map.get(bKey)
    const prev = lastHARef.current
    const { open, high, low, price } = current
    const haClose = (open + high + low + price) / 4
    const haOpen = prev ? (prev.haOpen + prev.haClose) / 2 : (open + price) / 2
    current.haOpen = haOpen
    current.haClose = haClose
    current.haHigh = Math.max(high, haOpen, haClose)
    current.haLow = Math.min(low, haOpen, haClose)

    pruneRetention(sourceMap, map, maxBucketsRef.current)

    // Immediate sync when a new bucket opens
    if (lastBucketKeyRef.current != null && lastBucketKeyRef.current !== bKey) {
      // Store the completed bucket's HA as the new prev for future ticks
      const prevBucket = map.get(lastBucketKeyRef.current)
      if (prevBucket && prevBucket.haOpen != null) {
        lastHARef.current = {
          haOpen: prevBucket.haOpen,
          haClose: prevBucket.haClose,
        }
      }
      updateFromSourceCandles()
      syncChart()
      // At most one read per bucket, delayed so the venue has finalized the
      // candle that just closed (and shared with the other charts).
      if (bKey > lastReadBucketRef.current) {
        lastReadBucketRef.current = bKey
        rereadHistoryRef.current?.(retryHistory)
      }
    }
    lastBucketKeyRef.current = bKey
  }, [bucketMs, syncChart, updateFromSourceCandles, seriesKey])

  const { subscribeTicks } = options
  useEffect(() => subscribeTicks?.(tick => observeTick(tick.price, tick.timestamp)), [observeTick, subscribeTicks])

  const isLive = Boolean(subscribeTicks)
  useEffect(() => {
    if (!isLive) return undefined
    // Not counted against the per-bucket read: a reconnect just after a bucket
    // opens can arrive before the venue has finalized the closed candle.
    return subscribeToReconnect(getRealtimeClient(), () => rereadHistoryRef.current?.(readHistory))
  }, [isLive])

  useEffect(() => () => labelCacheRef.current.clear(), [])

  // Periodic sync (renders chart at most every 5s)
  useEffect(() => {
    let timer
    const onVisibility = () => {
      window.clearInterval(timer)
      if (document.visibilityState === 'hidden') return
      syncChart()
      // eslint-disable-next-line no-restricted-syntax -- UI-only timer, no network reads: renders already-received candles
      timer = window.setInterval(syncChart, SYNC_INTERVAL_MS)
    }
    onVisibility()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [syncChart])

  return {
    chartData,
    overlayCloses,
    historySource,
    isLoading,
    error,
    retry,
    overlayLoading,
    overlayError,
    retryOverlay,
    bucketMs,
  }
}
