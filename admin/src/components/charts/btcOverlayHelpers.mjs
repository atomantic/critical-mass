import { floorBucketTimestamp } from '../../utils/candleSync.mjs'

const EMPTY_ARRAY = []

/**
 * Build a Map of bucket timestamp -> last overlay close price from historical
 * `overlayCloses` and live per-minute `overlayLiveCloses`.
 */
export function buildOverlayByBucket(hasOverlay, overlayCloses, overlayLiveCloses, bucketMs) {
  if (!hasOverlay) return null
  const byBucket = new Map()
  for (const closes of [overlayCloses, overlayLiveCloses]) {
    for (const { timestamp, close } of closes ?? EMPTY_ARRAY) {
      if (close > 0) byBucket.set(floorBucketTimestamp(timestamp, bucketMs), close)
    }
  }
  return byBucket
}

/**
 * Build base display candles with unique `chartIndex` and closed-bucket `overlayPrice`.
 */
export function buildBaseDisplayData(chartData, overlayByBucket) {
  return chartData.map((point, chartIndex) => (
    overlayByBucket
      ? { ...point, chartIndex, overlayPrice: overlayByBucket.get(point.time) ?? null }
      : { ...point, chartIndex }
  ))
}

/**
 * Patch only the forming (last) candle with `overlayLivePrice`, reusing all prior
 * candle object references without rebuilding `overlayByBucket`.
 */
export function patchFormingOverlay(baseDisplayData, overlayByBucket, overlayLivePrice) {
  if (!overlayByBucket || !baseDisplayData.length || overlayLivePrice == null) return baseDisplayData
  const lastIndex = baseDisplayData.length - 1
  const lastPoint = baseDisplayData[lastIndex]
  if (lastPoint.overlayPrice === overlayLivePrice) return baseDisplayData
  const next = baseDisplayData.slice()
  next[lastIndex] = { ...lastPoint, overlayPrice: overlayLivePrice }
  return next
}
