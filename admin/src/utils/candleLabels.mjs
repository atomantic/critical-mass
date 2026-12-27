const bucketDateFormatter = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' })
const bucketHourFormatter = new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: true })
const bucketTimeFormatter = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true })
const DEFAULT_TIME_ZONE = bucketDateFormatter.resolvedOptions().timeZone

/** Retain only labels in the latest displayed slice, scoped to one hook. */
export function createCandleLabelCache(formatter = formatBucketLabel) {
  let labels = new Map()
  let context = null

  return {
    get size() { return labels.size },
    clear() {
      labels = new Map()
      context = null
    },
    sync(entries, { exchange, bucketMs, timeZone = DEFAULT_TIME_ZONE }) {
      const compatible = context?.exchange === exchange &&
        context?.bucketMs === bucketMs && context?.timeZone === timeZone
      const next = new Map()
      const snapshot = entries.map(([key, bucket]) => {
        const label = next.has(key) ? next.get(key)
          : compatible && labels.has(key) ? labels.get(key) : formatter(key, bucketMs)
        next.set(key, label)
        return { ...bucket, label }
      })
      labels = next
      context = { exchange, bucketMs, timeZone }
      return snapshot
    },
  }
}

/**
 * Format a bucket timestamp for the X axis label
 * @param {number} ts - bucket timestamp
 * @param {number} bucketMs - bucket duration in ms
 * @returns {string}
 */
export function formatBucketLabel(ts, bucketMs) {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) {
    return bucketMs >= 3_600_000 && bucketMs < 86_400_000 ? 'Invalid Date Invalid Date' : 'Invalid Date'
  }
  if (bucketMs >= 86_400_000) {
    return bucketDateFormatter.format(d)
  }
  if (bucketMs >= 3_600_000) {
    return `${bucketDateFormatter.format(d)} ${bucketHourFormatter.format(d)}`
  }
  return bucketTimeFormatter.format(d)
}
