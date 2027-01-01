const DEFAULT_PRUNE_THRESHOLD = 64

/**
 * Build a Float64Array prefix-sum offset table of length `items.length + 1`.
 * `offsets[i]` is the top position of item `i`, and `offsets[items.length]`
 * is the total content height (with `gap` applied only between adjacent items).
 */
export function buildOffsets(items, getKey, heightsMap, estimatedHeight, gap = 0) {
  const count = items.length
  const offsets = new Float64Array(count + 1)
  let cursor = 0
  for (let i = 0; i < count; i += 1) {
    offsets[i] = cursor
    const key = getKey(items[i], i)
    const h = heightsMap.get(key) ?? estimatedHeight
    cursor += h + (i < count - 1 ? gap : 0)
  }
  offsets[count] = cursor
  return offsets
}

/**
 * Binary-search a prefix-sum offset table for the item index containing `y`.
 */
export function findIndexAtOffset(offsets, count, y) {
  if (count <= 0 || y <= 0) return 0
  if (y >= offsets[count]) return count - 1
  let lo = 0
  let hi = count - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (offsets[mid + 1] <= y) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * Measure a DOM element's rendered height, preferring `getBoundingClientRect`
 * and falling back to `offsetHeight` (useful in jsdom/mocked environments).
 */
export function measureElementHeight(el) {
  if (!el) return 0
  const rectHeight = el.getBoundingClientRect().height
  if (rectHeight > 0) return rectHeight
  return el.offsetHeight > 0 ? el.offsetHeight : 0
}

/**
 * Prune stale entries from a measured-heights Map.
 *
 * When `monotonicNumericIds` is true and the first item's key is a number,
 * evicts numeric keys smaller than the first key in O(cache.size) without
 * allocating a Set. Otherwise, removes inactive keys once the cache exceeds
 * `items.length + threshold`.
 */
export function pruneHeightsCache(heightsMap, items, getKey, options = {}) {
  if (heightsMap.size === 0) return
  if (items.length === 0) {
    heightsMap.clear()
    return
  }
  const {
    monotonicNumericIds = false,
    threshold = DEFAULT_PRUNE_THRESHOLD,
  } = options ?? {}

  if (monotonicNumericIds) {
    const firstKey = getKey(items[0], 0)
    if (typeof firstKey === 'number') {
      for (const key of heightsMap.keys()) {
        if (typeof key === 'number' && key < firstKey) {
          heightsMap.delete(key)
        }
      }
      return
    }
  }

  if (heightsMap.size > items.length + threshold) {
    const activeKeys = new Set()
    for (let i = 0; i < items.length; i += 1) {
      activeKeys.add(getKey(items[i], i))
    }
    for (const key of heightsMap.keys()) {
      if (!activeKeys.has(key)) {
        heightsMap.delete(key)
      }
    }
  }
}
