import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

const DEFAULT_ESTIMATED_HEIGHT = 128
const DEFAULT_GAP = 12
const DEFAULT_OVERSCAN = 5
const DEFAULT_VIRTUALIZE_THRESHOLD = 25
const DEFAULT_VIEWPORT_HEIGHT = 600

const defaultGetItemKey = (item) => item.id

const buildOffsets = (items, getItemKey, heightsMap, estimatedHeight, gap) => {
  const count = items.length
  const offsets = new Float64Array(count + 1)
  let cursor = 0
  for (let i = 0; i < count; i += 1) {
    offsets[i] = cursor
    const key = String(getItemKey(items[i], i))
    const h = heightsMap.get(key) ?? estimatedHeight
    cursor += h + (i < count - 1 ? gap : 0)
  }
  offsets[count] = cursor
  return offsets
}

const findIndexAtOffset = (offsets, count, y) => {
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

const measureElementHeight = (el) => {
  if (!el) return 0
  const rectHeight = el.getBoundingClientRect().height
  if (rectHeight > 0) return rectHeight
  return el.offsetHeight > 0 ? el.offsetHeight : 0
}

const pruneHeightsCache = (heightsMap, items, getItemKey) => {
  if (heightsMap.size === 0) return
  if (items.length === 0) {
    heightsMap.clear()
    return
  }
  if (heightsMap.size > items.length + 64) {
    const activeKeys = new Set()
    for (let i = 0; i < items.length; i += 1) {
      activeKeys.add(String(getItemKey(items[i], i)))
    }
    for (const key of heightsMap.keys()) {
      if (!activeKeys.has(key)) {
        heightsMap.delete(key)
      }
    }
  }
}

const FOCUSABLE_SELECTOR = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * Dependency-free variable-height virtualized list modeled on LogViewer's
 * prefix-sum offset table and ResizeObserver measurement pattern.
 *
 * Lists shorter than `virtualizeThreshold` render as a plain flow container
 * with zero scrolling or measurement overhead.
 */
const VirtualizedList = memo(function VirtualizedList({
  items,
  renderItem,
  getItemKey = defaultGetItemKey,
  estimatedItemHeight = DEFAULT_ESTIMATED_HEIGHT,
  gap = DEFAULT_GAP,
  overscan = DEFAULT_OVERSCAN,
  virtualizeThreshold = DEFAULT_VIRTUALIZE_THRESHOLD,
  maxHeightClassName = 'max-h-[70vh]',
  className = '',
  listClassName = 'space-y-3',
  ariaLabel,
}) {
  const count = items?.length ?? 0
  const shouldVirtualize = count >= virtualizeThreshold

  const containerRef = useRef(null)
  const listRef = useRef(null)
  const heightsRef = useRef(new Map())
  const containerWidthRef = useRef(0)
  const viewportHeightRef = useRef(DEFAULT_VIEWPORT_HEIGHT)
  const scrollTopRef = useRef(0)
  const scrollRafRef = useRef(null)
  const pendingScrollTopRef = useRef(null)
  const rowResizeObserverRef = useRef(null)
  const focusedItemRef = useRef(null)

  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_VIEWPORT_HEIGHT)
  const [measureVersion, setMeasureVersion] = useState(0)

  const latestRef = useRef({
    items,
    getItemKey,
    estimatedItemHeight,
    shouldVirtualize,
    firstVisibleIndex: 0,
  })

  if (shouldVirtualize) {
    pruneHeightsCache(heightsRef.current, items, getItemKey)
  }

  const offsets = useMemo(() => {
    if (!shouldVirtualize || measureVersion < 0) return null
    return buildOffsets(items, getItemKey, heightsRef.current, estimatedItemHeight, gap)
  }, [shouldVirtualize, items, getItemKey, estimatedItemHeight, gap, measureVersion])

  const totalHeight = shouldVirtualize && offsets ? offsets[count] : 0
  const effectiveViewportHeight = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT
  const maxScrollTop = Math.max(0, totalHeight - effectiveViewportHeight)
  const effectiveScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop)

  let startIndex = 0
  let endIndex = count
  let offsetY = 0
  let firstVisibleIndex = 0
  if (shouldVirtualize && offsets && count > 0) {
    firstVisibleIndex = findIndexAtOffset(offsets, count, effectiveScrollTop)
    const lastVisibleIndex = findIndexAtOffset(offsets, count, effectiveScrollTop + effectiveViewportHeight)
    startIndex = Math.max(0, firstVisibleIndex - overscan)
    endIndex = Math.min(count, lastVisibleIndex + 1 + overscan)
    offsetY = offsets[startIndex]
  }

  useLayoutEffect(() => {
    latestRef.current = {
      items,
      getItemKey,
      estimatedItemHeight,
      shouldVirtualize,
      firstVisibleIndex,
    }
  })

  // Cancel any pending rAF scroll update and disconnect item ResizeObserver on unmount.
  useEffect(() => () => {
    if (scrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollRafRef.current)
      scrollRafRef.current = null
    }
    pendingScrollTopRef.current = null
    if (rowResizeObserverRef.current) {
      rowResizeObserverRef.current.disconnect()
      rowResizeObserverRef.current = null
    }
  }, [])

  // Disconnect item ResizeObserver when leaving virtualized mode.
  useEffect(() => {
    if (!shouldVirtualize && rowResizeObserverRef.current) {
      rowResizeObserverRef.current.disconnect()
      rowResizeObserverRef.current = null
    }
  }, [shouldVirtualize])

  // Track container viewport height and invalidate cached item heights when width changes.
  useLayoutEffect(() => {
    if (!shouldVirtualize) return undefined
    const el = containerRef.current
    if (!el) return undefined

    const updateMetrics = () => {
      const nextHeight = el.clientHeight > 0 ? el.clientHeight : DEFAULT_VIEWPORT_HEIGHT
      if (viewportHeightRef.current !== nextHeight) {
        viewportHeightRef.current = nextHeight
        setViewportHeight(nextHeight)
      }
      const nextWidth = el.clientWidth
      if (nextWidth > 0 && containerWidthRef.current !== nextWidth) {
        const hadWidth = containerWidthRef.current > 0
        containerWidthRef.current = nextWidth
        if (hadWidth && heightsRef.current.size > 0) {
          heightsRef.current.clear()
          setMeasureVersion((v) => v + 1)
        }
      }
    }

    updateMetrics()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(updateMetrics)
    observer.observe(el)
    return () => observer.disconnect()
  }, [shouldVirtualize])

  const getRowResizeObserver = useCallback(() => {
    if (typeof ResizeObserver === 'undefined') return null
    if (rowResizeObserverRef.current) return rowResizeObserverRef.current
    const observer = new ResizeObserver((entries) => {
      const {
        shouldVirtualize: active,
        estimatedItemHeight: estHeight,
        firstVisibleIndex: topVisible,
      } = latestRef.current
      if (!active) return
      let anyChanged = false
      let heightDeltaAboveViewport = 0
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]
        const row = entry.target
        const key = row.getAttribute('data-virtual-id')
        if (key == null) continue
        const boxHeight = entry.borderBoxSize?.[0]?.blockSize
        const measured = boxHeight > 0 ? boxHeight : measureElementHeight(row)
        if (measured <= 0) continue
        const prev = heightsRef.current.get(key) ?? estHeight
        if (!heightsRef.current.has(key) || Math.abs(prev - measured) >= 0.5) {
          const delta = measured - prev
          heightsRef.current.set(key, measured)
          anyChanged = true
          const rawIndex = Number(row.getAttribute('data-virtual-index'))
          if (Number.isInteger(rawIndex) && rawIndex < topVisible) {
            heightDeltaAboveViewport += delta
          }
        }
      }
      if (!anyChanged) return
      if (heightDeltaAboveViewport !== 0 && containerRef.current && containerRef.current.scrollTop > 0) {
        const nextScrollTop = Math.max(0, containerRef.current.scrollTop + heightDeltaAboveViewport)
        containerRef.current.scrollTop = nextScrollTop
        scrollTopRef.current = nextScrollTop
      }
      setMeasureVersion((v) => v + 1)
    })
    rowResizeObserverRef.current = observer
    return observer
  }, [])

  const measureItemRef = useCallback((node) => {
    if (!node || typeof ResizeObserver === 'undefined') return undefined
    const observer = getRowResizeObserver()
    if (!observer) return undefined
    observer.observe(node)
    return () => {
      observer.unobserve(node)
    }
  }, [getRowResizeObserver])

  // Synchronously measure any uncached mounted items after commit and clamp scrollTop
  // if the list shrank below the current scroll offset.
  useLayoutEffect(() => {
    if (!shouldVirtualize) return
    const container = containerRef.current
    if (container && container.scrollTop > maxScrollTop) {
      container.scrollTop = maxScrollTop
      scrollTopRef.current = maxScrollTop
      if (scrollTop !== maxScrollTop) {
        setScrollTop(maxScrollTop)
      }
    }
    const listEl = listRef.current
    if (!listEl || count === 0) return

    const children = listEl.children
    let anyMeasured = false
    let heightDeltaAboveViewport = 0
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i]
      const key = child.getAttribute('data-virtual-id')
      if (key == null || heightsRef.current.has(key)) continue
      const measured = measureElementHeight(child)
      if (measured > 0) {
        heightsRef.current.set(key, measured)
        anyMeasured = true
        const rowIndex = startIndex + i
        if (rowIndex < firstVisibleIndex) {
          heightDeltaAboveViewport += measured - estimatedItemHeight
        }
      }
    }
    if (anyMeasured) {
      if (heightDeltaAboveViewport !== 0 && container && container.scrollTop > 0) {
        const nextScrollTop = Math.max(0, container.scrollTop + heightDeltaAboveViewport)
        container.scrollTop = nextScrollTop
        scrollTopRef.current = nextScrollTop
      }
      setMeasureVersion((v) => v + 1)
    }
  }, [shouldVirtualize, items, startIndex, endIndex, firstVisibleIndex, maxScrollTop, scrollTop, count, estimatedItemHeight])

  // Preserve keyboard focus when a focused card is dismissed/removed from the list.
  useLayoutEffect(() => {
    const tracked = focusedItemRef.current
    if (!tracked) return
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null
    const focusDropped = !activeEl || activeEl === document.body
    if (!focusDropped) return
    if (count === 0) {
      focusedItemRef.current = null
      return
    }
    const stillPresent = items.some((item, i) => String(getItemKey(item, i)) === tracked.key)
    if (stillPresent) return

    const targetIndex = Math.min(tracked.index, count - 1)
    const targetKey = String(getItemKey(items[targetIndex], targetIndex))
    const root = listRef.current ?? containerRef.current
    if (root) {
      const targetWrapper = root.querySelector(`[data-virtual-id="${CSS.escape ? CSS.escape(targetKey) : targetKey.replace(/"/g, '\\"')}"]`)
      const focusable = targetWrapper?.querySelector(FOCUSABLE_SELECTOR)
      if (focusable && typeof focusable.focus === 'function') {
        focusable.focus({ preventScroll: true })
        focusedItemRef.current = { key: targetKey, index: targetIndex }
        return
      }
      if (containerRef.current && typeof containerRef.current.focus === 'function') {
        containerRef.current.focus({ preventScroll: true })
      }
    }
    focusedItemRef.current = null
  }, [items, count, getItemKey])

  const handleFocusCapture = useCallback((event) => {
    const itemEl = event.target?.closest?.('[data-virtual-id]')
    if (!itemEl) {
      focusedItemRef.current = null
      return
    }
    const key = itemEl.getAttribute('data-virtual-id')
    const rawIndex = Number(itemEl.getAttribute('data-virtual-index'))
    if (key != null && Number.isInteger(rawIndex)) {
      focusedItemRef.current = { key, index: rawIndex }
    }
  }, [])

  const handleScroll = useCallback((event) => {
    const nextTop = event.currentTarget.scrollTop
    scrollTopRef.current = nextTop
    if (typeof requestAnimationFrame !== 'function') {
      setScrollTop(nextTop)
      return
    }
    pendingScrollTopRef.current = nextTop
    if (scrollRafRef.current !== null) return
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null
      const latest = pendingScrollTopRef.current
      pendingScrollTopRef.current = null
      if (latest !== null) {
        setScrollTop(latest)
      }
    })
  }, [])

  if (count === 0) return null

  if (!shouldVirtualize) {
    return (
      <div
        ref={listRef}
        className={`${listClassName}${className ? ` ${className}` : ''}`}
        onFocusCapture={handleFocusCapture}
      >
        {items.map((item, index) => {
          const key = String(getItemKey(item, index))
          return (
            <div key={key} data-virtual-item="" data-virtual-id={key} data-virtual-index={index}>
              {renderItem(item, index)}
            </div>
          )
        })}
      </div>
    )
  }

  const visibleSlice = items.slice(startIndex, endIndex)

  return (
    <div
      ref={containerRef}
      role={ariaLabel ? 'region' : undefined}
      aria-label={ariaLabel}
      tabIndex={0}
      data-virtualized-list=""
      onScroll={handleScroll}
      onFocusCapture={handleFocusCapture}
      className={`overflow-y-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 rounded-lg ${maxHeightClassName}${className ? ` ${className}` : ''}`}
    >
      <div style={{ position: 'relative', height: totalHeight }}>
        <div
          ref={listRef}
          style={{
            transform: `translateY(${offsetY}px)`,
            display: 'flex',
            flexDirection: 'column',
            gap: `${gap}px`,
            willChange: 'transform',
          }}
        >
          {visibleSlice.map((item, sliceIndex) => {
            const index = startIndex + sliceIndex
            const key = String(getItemKey(item, index))
            return (
              <div
                key={key}
                ref={measureItemRef}
                data-virtual-item=""
                data-virtual-id={key}
                data-virtual-index={index}
              >
                {renderItem(item, index)}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
})

export default VirtualizedList
