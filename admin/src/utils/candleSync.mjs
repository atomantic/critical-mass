// Pure candle-sync logic behind useCandleData's syncChart, kept outside the
// hook so it can be exercised without React.

const WEEK_MS = 604_800_000
const WEEK_OFFSET_MS = 4 * 86_400_000

/**
 * Floor a Unix ms timestamp to its candle bucket start.
 * Weekly (1w) buckets align to Monday 00:00 UTC to match the backend aggregator.
 */
export function floorBucketTimestamp(ts, bucketMs) {
  const offset = bucketMs === WEEK_MS ? WEEK_OFFSET_MS : 0
  return Math.floor((ts - offset) / bucketMs) * bucketMs + offset
}

const SIGNAL_PRIORITY = {
  STRONG_BUY: 5, STRONG_SELL: 5, CLOSE: 5,
  BUY: 4, SELL: 4, OPEN: 4,
}

const applySignalAnnotations = (map, annotations, bucketMs) => {
  if (!annotations?.length) return
  const keys = [...map.keys()].sort((a, b) => a - b)
  if (!keys.length) return

  for (const ann of annotations) {
    // Snap to the bucket key (Monday-aligned for 1w), then nearest match
    const bKey = floorBucketTimestamp(ann.timestamp, bucketMs)
    let bucket = map.get(bKey)

    // Fall back to nearest bucket key within one bucket width
    // (handles 1d/1w charts where exchange boundaries differ from epoch multiples)
    if (!bucket) {
      let best = null, bestDist = Infinity
      for (const k of keys) {
        const dist = Math.abs(k - ann.timestamp)
        if (dist < bestDist) { bestDist = dist; best = k }
      }
      if (best != null && bestDist <= bucketMs) {
        bucket = map.get(best)
      }
    }

    if (bucket) {
      // Keep the highest-priority signal when multiple annotations land in the same bucket
      const existing = bucket.signalChange
      const newPri = SIGNAL_PRIORITY[ann.type] || 0
      const oldPri = existing ? (SIGNAL_PRIORITY[existing.type] || 0) : -1
      if (newPri >= oldPri) {
        bucket.signalChange = { type: ann.type, score: ann.score }
      }
    }
  }
}

/**
 * Re-apply signal annotations to the bucket map and publish the displayed,
 * labelled window, once per dirty flag and never while the page is hidden.
 */
export function syncChartData({
  dirtyRef, bucketsRef, signalAnnotationsRef, labelCacheRef, bucketMs, maxBuckets, exchange,
  visibilityState, setChartData,
}) {
  if (!dirtyRef.current || visibilityState === 'hidden') return
  dirtyRef.current = false
  const map = bucketsRef.current
  // Clear previous signal annotations then re-apply current set
  for (const bucket of map.values()) bucket.signalChange = null
  applySignalAnnotations(map, signalAnnotationsRef.current, bucketMs)

  const displayed = [...map.entries()]
    .sort(([a], [b]) => a - b)
    .slice(-maxBuckets)
  setChartData(labelCacheRef.current.sync(displayed, { exchange, bucketMs }))
}
