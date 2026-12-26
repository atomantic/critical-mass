import { useState, useEffect, useRef, useCallback } from 'react'

// Maximum data retention (1 hour in milliseconds) - matches server-side buffer and timeline display
export const MAX_RETENTION_MS = 60 * 60 * 1000

// Minimum interval between data points (to prevent over-sampling)
const MIN_SAMPLE_INTERVAL_MS = 1000

// Hard cap on array length as safety net (1 hour at 1 sample/sec = 3600, add buffer)
const MAX_POINTS = 4000

// Flush accumulated ref data to React state at this interval (ms).
// Keeps render frequency independent of WebSocket tick rate.
const FLUSH_INTERVAL_MS = 5000

function toValidTimestamp(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null
  if (typeof val === 'string' && val.trim() !== '') {
    const num = Number(val)
    return Number.isFinite(num) ? num : null
  }
  return null
}

function mergeSeries(cached, live, cutoff, maxPoints = MAX_POINTS, { predicate, postProcess } = {}) {
  const map = new Map()

  for (const source of [cached, live]) {
    if (!Array.isArray(source)) continue
    for (const item of source) {
      const ts = toValidTimestamp(item?.timestamp)
      if (ts !== null && ts > cutoff && (!predicate || predicate(item))) {
        map.set(ts, item)
      }
    }
  }

  let merged = Array.from(map.values())
  merged.sort((a, b) => a.timestamp - b.timestamp)

  if (postProcess) {
    merged = postProcess(merged)
  }

  if (merged.length > maxPoints) {
    return merged.slice(-maxPoints)
  }
  return merged
}

function deduplicateAdjacentModes(entries) {
  const deduplicated = []
  for (const entry of entries) {
    if (deduplicated.length === 0 || deduplicated[deduplicated.length - 1].mode !== entry.mode) {
      deduplicated.push(entry)
    }
  }
  return deduplicated
}

/**
 * Merges cached time-series data with live accumulated ref data.
 * - Filters out data older than cutoff
 * - Live data wins on equal timestamps
 * - Sorts in ascending timestamp order
 * - Capped at maxPoints
 */
export function mergeTimeSeries(cached, live, cutoff, maxPoints = MAX_POINTS) {
  return mergeSeries(cached, live, cutoff, maxPoints)
}

/**
 * Merges cached regime transitions with live accumulated transitions.
 * - Filters out transitions older than cutoff
 * - Live transitions win on equal timestamps
 * - Sorts in ascending timestamp order
 * - Preserves chronological boundary changes while avoiding duplicate adjacent modes
 * - Capped at maxPoints
 */
export function mergeRegimeHistory(cached, live, cutoff, maxPoints = MAX_POINTS) {
  return mergeSeries(cached, live, cutoff, maxPoints, {
    predicate: (item) => Boolean(item?.mode),
    postProcess: deduplicateAdjacentModes,
  })
}

/**
 * Hook that accumulates WebSocket data for charting.
 *
 * Data is collected in refs on every status tick (rate-limited to 1/sec)
 * and flushed to React state every FLUSH_INTERVAL_MS. This decouples the
 * high-frequency socket updates from the React render cycle, dramatically
 * reducing GC pressure and re-render cost on long-running tabs.
 */
export function useChartDataBuffer(status) {
  const [priceHistory, setPriceHistory] = useState([])
  const [atrHistory, setAtrHistory] = useState([])
  const [regimeHistory, setRegimeHistory] = useState([])
  const [initialized, setInitialized] = useState(false)
  // Ref mirror of `initialized` so initializeFromCache can guard against
  // re-init without taking `initialized` as a dep — otherwise the callback's
  // identity flips on first run, cascading through fetchCachedChartData → the
  // load effect, which re-runs all 5 fetches and flashes the loading state
  // every mount (#111).
  const initializedRef = useRef(false)

  const lastSampleTimeRef = useRef(0)
  // Accumulation refs — mutated on every tick, flushed to state periodically
  const priceRef = useRef([])
  const atrRef = useRef([])
  const regimeRef = useRef([])
  const priceDirtyRef = useRef(false)
  const atrDirtyRef = useRef(false)
  const regimeDirtyRef = useRef(false)

  // Trim old data from an array (time-based + hard cap) — pure, no allocation when nothing to trim
  const trimOldData = useCallback((data) => {
    if (data.length === 0) return data
    const cutoff = Date.now() - MAX_RETENTION_MS
    // Fast path: if the oldest entry is still within window, skip filter
    if (data[0].timestamp > cutoff && data.length <= MAX_POINTS) return data
    const filtered = data.filter(d => d.timestamp > cutoff)
    if (filtered.length > MAX_POINTS) {
      return filtered.slice(-MAX_POINTS)
    }
    return filtered
  }, [])

  // Accumulate into refs (no setState, no render)
  useEffect(() => {
    if (!status?.market) return

    const now = Date.now()

    // Rate limit sampling to prevent over-accumulation
    if (now - lastSampleTimeRef.current < MIN_SAMPLE_INTERVAL_MS) return
    lastSampleTimeRef.current = now

    const { market, regime } = status

    // Add price data point
    if (market.lastPrice) {
      priceRef.current.push({
        timestamp: now,
        price: market.lastPrice,
        atr1m: market.atr1m || 0,
        atr5m: market.atr5m || 0,
      })
      priceDirtyRef.current = true
    }

    // Add ATR/volatility data point
    if (market.atr1m !== undefined || market.realizedVol !== undefined) {
      atrRef.current.push({
        timestamp: now,
        atr1m: market.atr1m || 0,
        atr5m: market.atr5m || 0,
        realizedVol: market.realizedVol || 0,
        volBaseline: market.volBaseline || 0,
      })
      atrDirtyRef.current = true
    }

    // Track regime changes (only add when regime mode changes)
    if (regime?.mode) {
      const arr = regimeRef.current
      const last = arr[arr.length - 1]
      if (!last || last.mode !== regime.mode) {
        arr.push({
          timestamp: now,
          mode: regime.mode,
          since: regime.since,
        })
        regimeDirtyRef.current = true
      }
    }
  }, [status])

  // Periodic flush: trim + copy changed refs into state independently
  useEffect(() => {
    const flush = () => {
      const prevPrice = priceRef.current
      const nextPrice = trimOldData(prevPrice)
      if (priceDirtyRef.current || nextPrice !== prevPrice) {
        priceDirtyRef.current = false
        priceRef.current = nextPrice
        setPriceHistory([...nextPrice])
      }

      const prevAtr = atrRef.current
      const nextAtr = trimOldData(prevAtr)
      if (atrDirtyRef.current || nextAtr !== prevAtr) {
        atrDirtyRef.current = false
        atrRef.current = nextAtr
        setAtrHistory([...nextAtr])
      }

      const prevRegime = regimeRef.current
      const nextRegime = trimOldData(prevRegime)
      if (regimeDirtyRef.current || nextRegime !== prevRegime) {
        regimeDirtyRef.current = false
        regimeRef.current = nextRegime
        setRegimeHistory([...nextRegime])
      }
    }

    // Flush immediately on mount (in case cache was loaded)
    flush()
    // Pause the flush timer while the tab is hidden; flush once on return.
    let interval = null
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        clearInterval(interval)
        interval = null
        return
      }
      flush()
      if (interval == null) {
        // eslint-disable-next-line no-restricted-syntax -- UI-only timer, no network reads: batches already-received ticks
        interval = setInterval(flush, FLUSH_INTERVAL_MS)
      }
    }
    onVisibility()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [trimOldData])

  // Clear all data
  const clearData = useCallback(() => {
    priceRef.current = []
    atrRef.current = []
    regimeRef.current = []
    priceDirtyRef.current = false
    atrDirtyRef.current = false
    regimeDirtyRef.current = false
    setPriceHistory([])
    setAtrHistory([])
    setRegimeHistory([])
    initializedRef.current = false
    setInitialized(false)
  }, [])

  // Initialize from cached server data
  const initializeFromCache = useCallback((cachedData) => {
    if (initializedRef.current ||
        !Array.isArray(cachedData?.priceHistory) ||
        !Array.isArray(cachedData.atrHistory) ||
        !Array.isArray(cachedData.regimeHistory)) return

    const now = Date.now()
    const cutoff = now - MAX_RETENTION_MS

    // Merge cache with existing live refs in timestamp order, live data winning on equal timestamps
    priceRef.current = mergeTimeSeries(cachedData.priceHistory, priceRef.current, cutoff)
    atrRef.current = mergeTimeSeries(cachedData.atrHistory, atrRef.current, cutoff)
    regimeRef.current = mergeRegimeHistory(cachedData.regimeHistory, regimeRef.current, cutoff)

    // Flush to state immediately so charts render
    setPriceHistory([...priceRef.current])
    setAtrHistory([...atrRef.current])
    setRegimeHistory([...regimeRef.current])
    priceDirtyRef.current = false
    atrDirtyRef.current = false
    regimeDirtyRef.current = false

    initializedRef.current = true
    setInitialized(true)
  }, [])

  return {
    priceHistory,
    atrHistory,
    regimeHistory,
    clearData,
    initializeFromCache,
    initialized,
  }
}

export default useChartDataBuffer
