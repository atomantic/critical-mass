import { useEffect, useState } from 'react'

// The charts redraw every 5 s, so the overlay's live price is published no faster.
export const OVERLAY_PUBLISH_MS = 5_000
// One live sample per minute, for a day, fills buckets that formed after the history load.
export const OVERLAY_SAMPLE_MINUTES = 1_440

/**
 * The other venue's price from updown:tick: per-minute samples and the latest price.
 * `closes` keeps the same array reference across intra-minute 5-second ticks and emits
 * a new array only when a new minute bucket enters or an old bucket evicts from `samples`.
 */
export function useOverlayTicks(subscribeTicks, overlaySource) {
  const [live, setLive] = useState(null)
  useEffect(() => {
    if (!subscribeTicks) return undefined
    const samples = new Map()
    let publishedAt = -Infinity
    let publishedCloses = null
    let closesDirty = false
    return subscribeTicks(tick => {
      const o = tick?.overlay
      if (o?.source !== overlaySource || !(o.price > 0) || !Number.isFinite(o.at)) return
      const minute = Math.floor(o.at / 60_000)
      const isNewBucket = !samples.has(minute)
      samples.set(minute, { timestamp: o.at, close: o.price })
      let evicted = false
      if (samples.size > OVERLAY_SAMPLE_MINUTES) {
        samples.delete(samples.keys().next().value)
        evicted = true
      }
      if (isNewBucket || evicted) closesDirty = true
      if (o.at - publishedAt < OVERLAY_PUBLISH_MS) return
      publishedAt = o.at
      if (closesDirty || !publishedCloses) {
        publishedCloses = [...samples.values()]
        closesDirty = false
      }
      setLive({ source: overlaySource, price: o.price, at: o.at, closes: publishedCloses })
    })
  }, [subscribeTicks, overlaySource])
  return live?.source === overlaySource ? live : null
}

export default useOverlayTicks
