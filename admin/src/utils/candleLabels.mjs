const MAX_CACHED_TIME_ZONES = 16
const bucketFormattersByTimeZone = new Map()

function getBucketFormatters(timeZone) {
  let formatters = bucketFormattersByTimeZone.get(timeZone)
  if (!formatters) {
    if (bucketFormattersByTimeZone.size >= MAX_CACHED_TIME_ZONES) {
      bucketFormattersByTimeZone.clear()
    }
    formatters = {
      date: new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone }),
      hour: new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: true, timeZone }),
      time: new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone }),
    }
    bucketFormattersByTimeZone.set(timeZone, formatters)
  }
  return formatters
}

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
    sync(entries, { exchange, bucketMs, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone }) {
      const compatible = context?.exchange === exchange &&
        context?.bucketMs === bucketMs && context?.timeZone === timeZone
      const next = new Map()
      const snapshot = entries.map(([key, bucket]) => {
        const label = next.has(key) ? next.get(key)
          : compatible && labels.has(key) ? labels.get(key) : formatter(key, bucketMs, timeZone)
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
 * @param {string} [timeZone] - IANA time zone ID (defaults to host time zone)
 * @returns {string}
 */
export function formatBucketLabel(ts, bucketMs, timeZone) {
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) {
    return bucketMs >= 3_600_000 && bucketMs < 86_400_000 ? 'Invalid Date Invalid Date' : 'Invalid Date'
  }
  const formatters = getBucketFormatters(timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone)
  if (bucketMs >= 86_400_000) {
    return formatters.date.format(d)
  }
  if (bucketMs >= 3_600_000) {
    return `${formatters.date.format(d)} ${formatters.hour.format(d)}`
  }
  return formatters.time.format(d)
}
