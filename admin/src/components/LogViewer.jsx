import RetryBanner from './ui/RetryBanner'
import { formatDateTime } from '../utils/format.mjs'
import Button from './ui/Button'
import ConfirmDialog from './ui/ConfirmDialog'
import { FormSelect } from './ui/FormControls'
import ModalDialog from './ui/ModalDialog'
import { memo, useState, useEffect, useLayoutEffect, useRef, useId, useMemo, useCallback, useDeferredValue } from 'react'
import { useLogStream } from '../hooks/useLogStream'
import { useToast } from './useToast'
import { flushResultToast } from '../utils/flushResult.mjs'
import {
  buildLogDownloadFilename,
  formatLogEntriesForExport,
  formatLogServiceLabel,
} from '../utils/logService.mjs'
import { plural } from '../utils/plural.mjs'
import { formatOperatorErrorText } from '../utils/formatOperatorError.mjs'
import { formatExchangeName } from './exchangeStyles'
import { useFundConnectivity } from './shell/FundConnectivityContext'

const TAIL_OPTIONS = [100, 250, 500, 1000, 2000]
const TAIL_SELECT_OPTIONS = TAIL_OPTIONS.map((n) => ({ value: String(n), label: String(n) }))
const ROW_HEIGHT = 24
const ROW_GAP = 2
const ROW_STRIDE = ROW_HEIGHT + ROW_GAP
const OVERSCAN_ROWS = 12
const DEFAULT_VIEWPORT_HEIGHT = 512
// Matches Tailwind `p-3` (12px top + 12px bottom) on containerRef so
// maxScrollTop aligns with el.scrollHeight - el.clientHeight.
const CONTAINER_PADDING_TOP = 12
const CONTAINER_VERTICAL_PADDING = 24
// Deterministic monospace width estimate at text-xs (12px) plus timestamp and
// row horizontal padding/border allowance, avoiding w-max jitter across rows.
const MONO_CHAR_WIDTH_PX = 7.5
const TIMESTAMP_CHARS = 12
const ROW_HORIZONTAL_ALLOWANCE_PX = 32
const INLINE_FEEDBACK_AUTO_DISMISS_MS = 5000

const findLogIndexById = (logs, targetId) => {
  if (typeof targetId !== 'number') {
    return logs.findIndex((entry) => entry.id === targetId)
  }
  let lo = 0
  let hi = logs.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const midId = logs[mid].id
    if (midId === targetId) return mid
    if (typeof midId !== 'number') {
      return logs.findIndex((entry) => entry.id === targetId)
    }
    if (midId < targetId) lo = mid + 1
    else hi = mid - 1
  }
  return -1
}

const charsToWidthPx = (maxChars) => (
  maxChars > 0 ? Math.ceil(maxChars * MONO_CHAR_WIDTH_PX + ROW_HORIZONTAL_ALLOWANCE_PX) : 0
)

const entryCharLength = (entry) => {
  const timeLen = entry.formattedTime ? entry.formattedTime.length : TIMESTAMP_CHARS
  const lineLen = typeof entry.line === 'string' ? entry.line.length : String(entry.line ?? '').length
  return timeLen + lineLen
}

const getDomMaxScrollTop = (el, fallbackViewportHeight = DEFAULT_VIEWPORT_HEIGHT) => {
  if (!el) return 0
  const clientHeight = el.clientHeight > 0 ? el.clientHeight : fallbackViewportHeight
  return Math.max(0, el.scrollHeight - clientHeight)
}

const hasDomLayoutRects = (el, rows) => {
  if (!rows || rows.length === 0) return false
  const firstRect = rows[0].getBoundingClientRect()
  if (firstRect.height > 0) return true
  const lastRect = rows[rows.length - 1].getBoundingClientRect()
  if (lastRect.height > 0 || lastRect.bottom > firstRect.top) return true
  return el.getBoundingClientRect().height > 0
}

// Measure the topmost visible wrapped row directly from DOM geometry in O(log N)
// so variable-height wrapped lines anchor accurately without fixed ROW_STRIDE drift.
const measureWrappedAnchor = (el, listEl, visibleLogs) => {
  if (!el || !visibleLogs || visibleLogs.length === 0) return null
  const rows = listEl ? listEl.children : el.querySelectorAll('[data-log-row]')
  if (!rows || rows.length === 0) return null

  if (hasDomLayoutRects(el, rows)) {
    const elRect = el.getBoundingClientRect()
    let lo = 0
    let hi = rows.length - 1
    let found = rows.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      if (rows[mid].getBoundingClientRect().bottom > elRect.top) {
        found = mid
        hi = mid - 1
      } else {
        lo = mid + 1
      }
    }
    const row = rows[found]
    const entry = visibleLogs[found]
    if (!row || !entry) return null
    const rowRect = row.getBoundingClientRect()
    return {
      id: entry.id,
      subRowOffset: elRect.top - rowRect.top,
      measured: true,
    }
  }

  if (rows[0].offsetHeight > 0) {
    let lo = 0
    let hi = rows.length - 1
    let found = rows.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      if (rows[mid].offsetTop + rows[mid].offsetHeight > el.scrollTop) {
        found = mid
        hi = mid - 1
      } else {
        lo = mid + 1
      }
    }
    const row = rows[found]
    const entry = visibleLogs[found]
    if (!row || !entry) return null
    return {
      id: entry.id,
      subRowOffset: el.scrollTop - row.offsetTop,
      measured: true,
    }
  }

  return null
}

const resolveWrappedAnchorScrollTop = (el, listEl, anchorIndex, anchor, domMaxScrollTop, fallbackScrollTop) => {
  const rows = listEl ? listEl.children : el.querySelectorAll('[data-log-row]')
  const row = rows?.[anchorIndex]
  if (row) {
    const elRect = el.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    if (rowRect.height > 0 || elRect.height > 0 || rowRect.top !== 0 || elRect.top !== 0) {
      const offset = anchor.measured ? anchor.subRowOffset : 0
      const target = el.scrollTop + (rowRect.top - elRect.top) + offset
      return Math.min(Math.max(0, target), domMaxScrollTop)
    }
    if (row.offsetHeight > 0) {
      const offset = anchor.measured ? anchor.subRowOffset : 0
      return Math.min(Math.max(0, row.offsetTop + offset), domMaxScrollTop)
    }
  }
  return Math.min(Math.max(0, fallbackScrollTop), domMaxScrollTop)
}

// Streaming status as one { text, dotClass, textClass } triple, so the dot
// and label can never disagree on tone. `terminal` (from useLogStream) is
// set once the log stream child for this service stops on its own — a clean
// exit is a mild "Stopped", an error/crash reads as a red alert.
const describeStatus = (subscribed, terminal, error, exchange, offline = false) => {
  if (subscribed) {
    if (offline) return { text: 'Offline (local log)', dotClass: 'bg-amber-400', textClass: 'text-amber-400' }
    return { text: 'Streaming', dotClass: 'bg-green-500 animate-pulse', textClass: 'text-green-400' }
  }
  if (error) {
    const formatted = formatOperatorErrorText(error.message, { exchange })
    return { text: `Error: ${formatted || 'stream failed'}`, dotClass: 'bg-red-500', textClass: 'text-red-400' }
  }
  if (offline) return { text: 'Offline', dotClass: 'bg-amber-400', textClass: 'text-amber-400' }
  if (!terminal) return { text: 'Disconnected', dotClass: 'bg-gray-500', textClass: 'text-gray-400' }
  if (terminal.reason === 'exited') return { text: 'Stopped', dotClass: 'bg-yellow-500', textClass: 'text-yellow-400' }
  const terminalError = formatOperatorErrorText(terminal.message, { exchange })
  const text = terminal.reason === 'error'
    ? `Error: ${terminalError || 'stream failed'}`
    : `Crashed${terminal.code != null ? ` (code ${terminal.code})` : ''}${terminal.signal ? ` (${terminal.signal})` : ''}`
  return { text, dotClass: 'bg-red-500', textClass: 'text-red-400' }
}

// Memoized so a row only re-renders when its own entry changes; log entries are
// immutable once buffered, so new lines don't touch existing rows.
const LogRow = memo(function LogRow({ entry, wrap = false }) {
  const isError = entry.type === 'stderr'
  return (
    <div
      data-log-row=""
      data-log-id={entry.id}
      style={wrap ? { minHeight: ROW_HEIGHT } : { height: ROW_HEIGHT }}
      className={isError
        ? `flex ${wrap ? 'items-start' : 'items-center whitespace-nowrap'} gap-2 bg-red-950/45 border-l-2 border-red-500 px-1.5 py-0.5 rounded-r-sm`
        : `flex ${wrap ? 'items-start' : 'items-center whitespace-nowrap'} gap-2 px-1.5 py-0.5 rounded-sm hover:bg-gray-900/50`}
    >
      <span className={isError ? 'text-red-300 shrink-0 select-none' : 'text-gray-400 shrink-0 select-none'}>
        {entry.formattedTime ?? formatDateTime(entry.timestamp, 'logTime')}
      </span>
      <span className={`${isError ? 'text-red-200' : 'text-gray-300'}${wrap ? ' min-w-0 whitespace-pre-wrap break-words' : ''}`}>
        {entry.line}
      </span>
    </div>
  )
})

export default function LogViewer({ processName, exchange, engineOffline }) {
  const { shellBannerActive } = useFundConnectivity()
  const isEngineOffline = Boolean(engineOffline ?? (exchange && shellBannerActive))
  const tailSelectId = useId()
  const searchInputId = useId()
  const [tailLines, setTailLines] = useState(500)
  const [searchQuery, setSearchQuery] = useState('')
  const [errorsOnly, setErrorsOnly] = useState(false)
  const [wrapLines, setWrapLines] = useState(false)
  const [scrollPaused, setScrollPaused] = useState(false)
  const [anchorEvicted, setAnchorEvicted] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [confirmFlushProcess, setConfirmFlushProcess] = useState(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [scrollAnchor, setScrollAnchor] = useState(null)
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_VIEWPORT_HEIGHT)
  // Inline confirmation/error banner shown inside fullscreen ModalDialog because
  // global ToastProvider renders behind the native <dialog> top-layer backdrop.
  const [inlineFeedback, setInlineFeedback] = useState(null)
  const {
    logs,
    errorCount: streamErrorCount,
    evictedCount = 0,
    maxLineChars: streamMaxLineChars,
    subscribed,
    connected,
    error,
    clear,
    flush,
    flushing,
    flushResult,
    terminal,
    retry,
  } = useLogStream(processName, { lines: tailLines })
  const { addToast } = useToast()
  const containerRef = useRef(null)
  const wrappedListRef = useRef(null)
  const prevContainerRef = useRef(null)
  const autoScrollRef = useRef(true)
  const scrollTopRef = useRef(0)
  const scrollAnchorRef = useRef(null)
  const prevFilterKeyRef = useRef('')
  const prevEvictedCountRef = useRef(0)
  const prevProcessNameRef = useRef(processName)
  const anchorEvictedRef = useRef(false)
  const viewportHeightRef = useRef(DEFAULT_VIEWPORT_HEIGHT)
  const highWaterRef = useRef({ processName, width: 0 })
  const widthScanRef = useRef({ processName, filterKey: '', lastId: -Infinity, maxChars: 0 })
  const renderScrollRef = useRef({ effectiveScrollTop: 0, resolvedAnchorStatus: 'none', totalScrollHeight: 0 })
  const fullscreenRef = useRef(fullscreen)
  const feedbackIdRef = useRef(0)
  const fullscreenButtonRef = useRef(null)
  const wasFullscreenRef = useRef(false)

  const deferredSearchQuery = useDeferredValue(searchQuery)
  const normalizedQuery = deferredSearchQuery.trim().toLowerCase()
  const hasActiveFilter = Boolean(normalizedQuery) || errorsOnly
  const filterKey = `${errorsOnly ? '1' : '0'}:${normalizedQuery}`

  const errorCount = useMemo(
    () => (typeof streamErrorCount === 'number'
      ? streamErrorCount
      : logs.reduce((count, entry) => count + (entry.type === 'stderr' ? 1 : 0), 0)),
    [streamErrorCount, logs],
  )

  const visibleLogs = useMemo(() => {
    if (!hasActiveFilter) return logs
    return logs.filter((entry) => {
      if (errorsOnly && entry.type !== 'stderr') return false
      if (normalizedQuery) {
        const haystack = entry.lineLower ?? String(entry.line ?? '').toLowerCase()
        if (!haystack.includes(normalizedQuery)) return false
      }
      return true
    })
  }, [logs, hasActiveFilter, errorsOnly, normalizedQuery])

  const totalHeight = visibleLogs.length > 0
    ? visibleLogs.length * ROW_STRIDE - ROW_GAP
    : 0
  const totalScrollHeight = totalHeight > 0 ? totalHeight + CONTAINER_VERTICAL_PADDING : 0
  const effectiveViewportHeight = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT
  const maxScrollTop = Math.max(0, totalScrollHeight - effectiveViewportHeight)

  // Resolve the paused scroll offset during render using binary search over
  // monotonic entry IDs so Render 1 mounts the exact anchored row window
  // without a synchronous setScrollTop re-render in useLayoutEffect.
  let effectiveScrollTop = maxScrollTop
  let resolvedAnchorStatus = 'none'
  if (scrollPaused) {
    if (visibleLogs.length === 0) {
      effectiveScrollTop = 0
      resolvedAnchorStatus = 'none'
    } else if (scrollAnchor && scrollAnchor.filterKey === filterKey && scrollAnchor.processName === processName) {
      const anchorIndex = findLogIndexById(visibleLogs, scrollAnchor.id)
      if (anchorIndex !== -1) {
        const resolvedSubRowOffset = scrollAnchor.measured
          ? Math.min(Math.max(0, scrollAnchor.subRowOffset), ROW_STRIDE - 1)
          : scrollAnchor.subRowOffset
        effectiveScrollTop = Math.min(
          Math.max(0, anchorIndex * ROW_STRIDE + resolvedSubRowOffset),
          maxScrollTop,
        )
        resolvedAnchorStatus = 'matched'
      } else {
        const wasEvicted = evictedCount > prevEvictedCountRef.current
          || (typeof scrollAnchor.id === 'number' && typeof visibleLogs[0].id === 'number' && visibleLogs[0].id > scrollAnchor.id)
        if (wasEvicted) {
          effectiveScrollTop = 0
          resolvedAnchorStatus = 'evicted'
        } else {
          effectiveScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop)
          resolvedAnchorStatus = 'missing'
        }
      }
    } else {
      effectiveScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop)
      resolvedAnchorStatus = scrollAnchor ? 'filter-changed' : 'none'
    }
  }
  renderScrollRef.current = { effectiveScrollTop, resolvedAnchorStatus, totalScrollHeight }

  const startIndex = Math.max(0, Math.floor(Math.max(0, effectiveScrollTop - CONTAINER_PADDING_TOP) / ROW_STRIDE) - OVERSCAN_ROWS)
  const visibleCount = Math.ceil(effectiveViewportHeight / ROW_STRIDE) + OVERSCAN_ROWS * 2
  const endIndex = Math.min(visibleLogs.length, startIndex + visibleCount)
  const windowedLogs = visibleLogs.slice(startIndex, endIndex)
  const offsetY = startIndex * ROW_STRIDE

  // Compute horizontal width in O(1) from useLogStream's high-water maxLineChars
  // when unfiltered; fall back to an incremental tail cursor when filters are
  // active or when maxLineChars is absent (e.g. unit test mocks).
  let longestVisibleWidth = 0
  if (visibleLogs.length === 0) {
    widthScanRef.current = { processName, filterKey, lastId: -Infinity, maxChars: 0 }
  } else if (!hasActiveFilter && typeof streamMaxLineChars === 'number') {
    longestVisibleWidth = charsToWidthPx(streamMaxLineChars)
  } else {
    const scan = widthScanRef.current
    const lastEntry = visibleLogs[visibleLogs.length - 1]
    const lastEntryId = typeof lastEntry.id === 'number' ? lastEntry.id : null
    if (
      scan.processName !== processName
      || scan.filterKey !== filterKey
      || lastEntryId === null
      || lastEntryId < scan.lastId
    ) {
      let maxChars = 0
      for (let i = 0; i < visibleLogs.length; i += 1) {
        const len = entryCharLength(visibleLogs[i])
        if (len > maxChars) maxChars = len
      }
      widthScanRef.current = {
        processName,
        filterKey,
        lastId: lastEntryId ?? -Infinity,
        maxChars,
      }
      longestVisibleWidth = charsToWidthPx(maxChars)
    } else {
      let maxChars = scan.maxChars
      if (lastEntryId > scan.lastId) {
        for (let i = visibleLogs.length - 1; i >= 0; i -= 1) {
          const entry = visibleLogs[i]
          if (typeof entry.id === 'number' && entry.id <= scan.lastId) break
          const len = entryCharLength(entry)
          if (len > maxChars) maxChars = len
        }
        scan.lastId = lastEntryId
        scan.maxChars = maxChars
      }
      longestVisibleWidth = charsToWidthPx(maxChars)
    }
  }

  // Persist the high-water horizontal width for the current process so
  // vertical scrolling or eviction never collapses scrollWidth and snaps scrollLeft.
  if (highWaterRef.current.processName !== processName) {
    highWaterRef.current = { processName, width: 0 }
  }
  if (longestVisibleWidth > highWaterRef.current.width) {
    highWaterRef.current.width = longestVisibleWidth
  }
  const contentMinWidth = highWaterRef.current.width

  useLayoutEffect(() => {
    fullscreenRef.current = fullscreen
  }, [fullscreen])

  // Reset paused anchor and inline feedback when switching processes.
  useEffect(() => {
    if (prevProcessNameRef.current === processName) return
    prevProcessNameRef.current = processName
    autoScrollRef.current = true
    scrollAnchorRef.current = null
    scrollTopRef.current = 0
    prevEvictedCountRef.current = 0
    anchorEvictedRef.current = false
    setScrollPaused(false)
    setAnchorEvicted(false)
    setScrollTop(0)
    setScrollAnchor(null)
    setInlineFeedback(null)
  }, [processName])

  // Clear inline fullscreen feedback when closing fullscreen mode.
  useEffect(() => {
    if (wasFullscreenRef.current && !fullscreen) {
      setInlineFeedback(null)
    }
  }, [fullscreen])

  // Auto-dismiss inline success feedback after 5 seconds; keep errors until
  // explicitly dismissed or fullscreen closes.
  useEffect(() => {
    if (!inlineFeedback || inlineFeedback.type !== 'success') return undefined
    const timer = setTimeout(() => {
      setInlineFeedback((current) => (current?.id === inlineFeedback.id ? null : current))
    }, INLINE_FEEDBACK_AUTO_DISMISS_MS)
    return () => clearTimeout(timer)
  }, [inlineFeedback])

  const emitFeedback = useCallback((payload) => {
    if (fullscreenRef.current) {
      feedbackIdRef.current += 1
      setInlineFeedback({ ...payload, id: feedbackIdRef.current })
    } else {
      addToast(payload)
    }
  }, [addToast])

  // Track viewport height of the active scroll container (inline or fullscreen),
  // falling back to 512px when clientHeight is 0 (e.g. before layout or in jsdom).
  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return
    const updateViewportHeight = () => {
      const nextHeight = el.clientHeight > 0 ? el.clientHeight : DEFAULT_VIEWPORT_HEIGHT
      if (viewportHeightRef.current !== nextHeight) {
        viewportHeightRef.current = nextHeight
        setViewportHeight(nextHeight)
      }
    }
    updateViewportHeight()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(updateViewportHeight)
    observer.observe(el)
    return () => observer.disconnect()
  }, [fullscreen])

  // Fire exactly one toast (or inline banner in fullscreen) per completed flush —
  // success or failure — and never for a duplicate/stale/disconnect-abandoned response (#451).
  useEffect(() => {
    if (!flushResult) return
    emitFeedback(flushResultToast(flushResult, processName, exchange))
  }, [flushResult, processName, exchange, emitFeedback])

  // Auto-scroll to bottom on new visible lines or fullscreen toggle (unless user scrolled up).
  // While paused, anchor the viewport to the topmost visible entry ID and sub-row offset so
  // ring-buffer eviction bursts shift scrollTop cleanly without drifting rows. If eviction
  // removes the anchored row itself, clamp to 0 and mark anchorEvicted for the paused pill.
  // When toggling fullscreen while scroll-paused, containerRef remounts at scrollTop = 0, so
  // restore the anchored/clamped paused offset before paint so the mounted window stays in view.
  // If filtering, changing tail length, or toggling fullscreen shrinks the list so the
  // viewport is back within 50px of the bottom, resume auto-scroll so the paused pill never
  // stays stuck over a non-scrollable viewport.
  useLayoutEffect(() => {
    const el = containerRef.current
    const containerRemounted = prevContainerRef.current !== null && prevContainerRef.current !== el
    prevContainerRef.current = el
    const filterChanged = prevFilterKeyRef.current !== filterKey
    prevFilterKeyRef.current = filterKey
    const prevEvictedCount = prevEvictedCountRef.current
    prevEvictedCountRef.current = evictedCount

    if (!el) return
    const {
      effectiveScrollTop: targetScrollTop,
      resolvedAnchorStatus: anchorStatus,
      totalScrollHeight: targetTotalScrollHeight,
    } = renderScrollRef.current

    if (autoScrollRef.current) {
      const nextMaxScrollTop = wrapLines
        ? getDomMaxScrollTop(el, effectiveViewportHeight)
        : maxScrollTop
      el.scrollTop = wrapLines ? el.scrollHeight : targetTotalScrollHeight
      scrollTopRef.current = nextMaxScrollTop
      if (scrollAnchorRef.current !== null) {
        scrollAnchorRef.current = null
        setScrollAnchor(null)
      }
      if (anchorEvictedRef.current) {
        anchorEvictedRef.current = false
        setAnchorEvicted(false)
      }
      return
    }

    if (wrapLines) {
      const domMaxScrollTop = getDomMaxScrollTop(el, effectiveViewportHeight)
      let currentScrollTop = 0

      if (visibleLogs.length === 0) {
        if (scrollAnchorRef.current !== null) {
          scrollAnchorRef.current = null
          setScrollAnchor(null)
        }
        scrollTopRef.current = 0
        el.scrollTop = 0
      } else if (filterChanged) {
        const clampedScrollTop = Math.min(Math.max(0, scrollTopRef.current), domMaxScrollTop)
        el.scrollTop = clampedScrollTop
        scrollTopRef.current = clampedScrollTop
        currentScrollTop = clampedScrollTop
        const measured = measureWrappedAnchor(el, wrappedListRef.current, visibleLogs)
        const nextAnchor = measured
          ? { ...measured, filterKey, processName }
          : { id: visibleLogs[0].id, subRowOffset: 0, measured: true, filterKey, processName }
        scrollAnchorRef.current = nextAnchor
        setScrollAnchor(nextAnchor)
        setScrollTop((prev) => (prev === clampedScrollTop ? prev : clampedScrollTop))
        if (anchorEvictedRef.current) {
          anchorEvictedRef.current = false
          setAnchorEvicted(false)
        }
      } else {
        const anchor = scrollAnchorRef.current
        if (anchor && anchor.filterKey === filterKey && anchor.processName === processName) {
          const anchorIndex = findLogIndexById(visibleLogs, anchor.id)
          if (anchorIndex !== -1) {
            const resolvedScrollTop = resolveWrappedAnchorScrollTop(
              el,
              wrappedListRef.current,
              anchorIndex,
              anchor,
              domMaxScrollTop,
              scrollTopRef.current,
            )
            if (containerRemounted || Math.abs(el.scrollTop - resolvedScrollTop) >= 0.5) {
              el.scrollTop = resolvedScrollTop
            }
            scrollTopRef.current = resolvedScrollTop
            currentScrollTop = resolvedScrollTop
            if (!anchor.measured) {
              const nextAnchor = { id: anchor.id, subRowOffset: 0, measured: true, filterKey, processName }
              scrollAnchorRef.current = nextAnchor
              setScrollAnchor(nextAnchor)
            }
          } else {
            const wasEvicted = evictedCount > prevEvictedCount
              || (typeof anchor.id === 'number' && typeof visibleLogs[0].id === 'number' && visibleLogs[0].id > anchor.id)
            if (wasEvicted) {
              el.scrollTop = 0
              scrollTopRef.current = 0
              currentScrollTop = 0
              const nextAnchor = { id: visibleLogs[0].id, subRowOffset: 0, measured: true, filterKey, processName }
              scrollAnchorRef.current = nextAnchor
              setScrollAnchor(nextAnchor)
              setScrollTop((prev) => (prev === 0 ? prev : 0))
              if (!anchorEvictedRef.current) {
                anchorEvictedRef.current = true
                setAnchorEvicted(true)
              }
            } else {
              const restoredScrollTop = Math.min(Math.max(0, scrollTopRef.current), domMaxScrollTop)
              el.scrollTop = restoredScrollTop
              scrollTopRef.current = restoredScrollTop
              currentScrollTop = restoredScrollTop
              const measured = measureWrappedAnchor(el, wrappedListRef.current, visibleLogs)
              const nextAnchor = measured
                ? { ...measured, filterKey, processName }
                : { id: visibleLogs[0].id, subRowOffset: 0, measured: true, filterKey, processName }
              scrollAnchorRef.current = nextAnchor
              setScrollAnchor(nextAnchor)
              setScrollTop((prev) => (prev === restoredScrollTop ? prev : restoredScrollTop))
            }
          }
        } else {
          const restoredScrollTop = Math.min(Math.max(0, scrollTopRef.current), domMaxScrollTop)
          if (containerRemounted || Math.abs(el.scrollTop - restoredScrollTop) >= 0.5) {
            el.scrollTop = restoredScrollTop
          }
          scrollTopRef.current = restoredScrollTop
          currentScrollTop = restoredScrollTop
        }
      }

      if (domMaxScrollTop - currentScrollTop < 50) {
        autoScrollRef.current = true
        scrollAnchorRef.current = null
        setScrollAnchor((prev) => (prev === null ? prev : null))
        setScrollPaused(false)
        if (anchorEvictedRef.current) {
          anchorEvictedRef.current = false
          setAnchorEvicted(false)
        }
        scrollTopRef.current = domMaxScrollTop
      }
      return
    }

    let currentScrollTop = targetScrollTop
    if (visibleLogs.length === 0) {
      if (scrollAnchorRef.current !== null) {
        scrollAnchorRef.current = null
        setScrollAnchor(null)
      }
      scrollTopRef.current = 0
      el.scrollTop = 0
      currentScrollTop = 0
    } else if (filterChanged) {
      const clampedScrollTop = Math.min(Math.max(0, scrollTopRef.current), maxScrollTop)
      el.scrollTop = clampedScrollTop
      scrollTopRef.current = clampedScrollTop
      currentScrollTop = clampedScrollTop
      const anchorIdx = Math.min(
        visibleLogs.length - 1,
        Math.floor(Math.max(0, clampedScrollTop - CONTAINER_PADDING_TOP) / ROW_STRIDE),
      )
      const nextAnchor = {
        id: visibleLogs[anchorIdx].id,
        subRowOffset: clampedScrollTop - anchorIdx * ROW_STRIDE,
        filterKey,
        processName,
      }
      scrollAnchorRef.current = nextAnchor
      setScrollAnchor(nextAnchor)
      setScrollTop((prev) => (prev === clampedScrollTop ? prev : clampedScrollTop))
      if (anchorEvictedRef.current) {
        anchorEvictedRef.current = false
        setAnchorEvicted(false)
      }
    } else if (anchorStatus === 'matched') {
      if (containerRemounted || scrollTopRef.current !== targetScrollTop) {
        el.scrollTop = targetScrollTop
      }
      scrollTopRef.current = targetScrollTop
      currentScrollTop = targetScrollTop
    } else if (anchorStatus === 'evicted') {
      el.scrollTop = 0
      scrollTopRef.current = 0
      currentScrollTop = 0
      const nextAnchor = { id: visibleLogs[0].id, subRowOffset: 0, filterKey, processName }
      scrollAnchorRef.current = nextAnchor
      setScrollAnchor(nextAnchor)
      setScrollTop((prev) => (prev === 0 ? prev : 0))
      if (!anchorEvictedRef.current) {
        anchorEvictedRef.current = true
        setAnchorEvicted(true)
      }
    } else if (anchorStatus === 'missing') {
      const restoredScrollTop = Math.min(Math.max(0, scrollTopRef.current), maxScrollTop)
      el.scrollTop = restoredScrollTop
      scrollTopRef.current = restoredScrollTop
      currentScrollTop = restoredScrollTop
      const anchorIdx = Math.min(
        visibleLogs.length - 1,
        Math.floor(Math.max(0, restoredScrollTop - CONTAINER_PADDING_TOP) / ROW_STRIDE),
      )
      const nextAnchor = {
        id: visibleLogs[anchorIdx].id,
        subRowOffset: restoredScrollTop - anchorIdx * ROW_STRIDE,
        filterKey,
        processName,
      }
      scrollAnchorRef.current = nextAnchor
      setScrollAnchor(nextAnchor)
      setScrollTop((prev) => (prev === restoredScrollTop ? prev : restoredScrollTop))
    } else if (containerRemounted) {
      const restoredScrollTop = Math.min(Math.max(0, scrollTopRef.current), maxScrollTop)
      el.scrollTop = restoredScrollTop
      scrollTopRef.current = restoredScrollTop
      currentScrollTop = restoredScrollTop
    }

    if (maxScrollTop - currentScrollTop < 50) {
      autoScrollRef.current = true
      scrollAnchorRef.current = null
      setScrollAnchor((prev) => (prev === null ? prev : null))
      setScrollPaused(false)
      if (anchorEvictedRef.current) {
        anchorEvictedRef.current = false
        setAnchorEvicted(false)
      }
      scrollTopRef.current = maxScrollTop
    }
  }, [visibleLogs, fullscreen, maxScrollTop, effectiveViewportHeight, filterKey, evictedCount, processName, wrapLines])

  // Toggling inline/fullscreen remounts the Fullscreen button, so restore
  // focus explicitly to the newly mounted inline trigger after closing.
  useEffect(() => {
    if (wasFullscreenRef.current && !fullscreen) {
      fullscreenButtonRef.current?.focus()
    }
    wasFullscreenRef.current = fullscreen
  }, [fullscreen])

  const handleScroll = () => {
    const el = containerRef.current
    if (!el) return
    // Consider "at bottom" if within 50px of the bottom
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 50
    autoScrollRef.current = atBottom
    setScrollPaused((prev) => (prev === !atBottom ? prev : !atBottom))
    const effectiveMaxScrollTop = wrapLines
      ? getDomMaxScrollTop(el, viewportHeightRef.current)
      : maxScrollTop
    const nextScrollTop = Math.min(Math.max(0, el.scrollTop), effectiveMaxScrollTop)
    scrollTopRef.current = nextScrollTop
    if (atBottom) {
      scrollAnchorRef.current = null
      setScrollAnchor((prev) => (prev === null ? prev : null))
      if (anchorEvictedRef.current) {
        anchorEvictedRef.current = false
        setAnchorEvicted(false)
      }
    } else if (visibleLogs.length > 0) {
      let nextAnchor = null
      if (wrapLines) {
        const measured = measureWrappedAnchor(el, wrappedListRef.current, visibleLogs)
        if (measured) {
          nextAnchor = {
            ...measured,
            filterKey,
            processName,
          }
        }
      } else {
        const anchorIdx = Math.min(
          visibleLogs.length - 1,
          Math.floor(Math.max(0, nextScrollTop - CONTAINER_PADDING_TOP) / ROW_STRIDE),
        )
        nextAnchor = {
          id: visibleLogs[anchorIdx].id,
          subRowOffset: nextScrollTop - anchorIdx * ROW_STRIDE,
          filterKey,
          processName,
        }
      }
      if (nextAnchor) {
        scrollAnchorRef.current = nextAnchor
        setScrollAnchor((prev) => (
          prev
          && prev.id === nextAnchor.id
          && prev.subRowOffset === nextAnchor.subRowOffset
          && prev.measured === nextAnchor.measured
          && prev.filterKey === nextAnchor.filterKey
          && prev.processName === nextAnchor.processName
            ? prev
            : nextAnchor
        ))
      }
      if (nextScrollTop > 0 && anchorEvictedRef.current) {
        anchorEvictedRef.current = false
        setAnchorEvicted(false)
      }
    }
    setScrollTop((prev) => (prev === nextScrollTop ? prev : nextScrollTop))
  }

  const jumpToLatest = useCallback(() => {
    autoScrollRef.current = true
    scrollAnchorRef.current = null
    setScrollAnchor(null)
    setScrollPaused(false)
    anchorEvictedRef.current = false
    setAnchorEvicted(false)
    const el = containerRef.current
    const targetBottom = wrapLines && el
      ? getDomMaxScrollTop(el, viewportHeightRef.current)
      : maxScrollTop
    if (el) {
      el.scrollTop = el.scrollHeight
    }
    scrollTopRef.current = targetBottom
    setScrollTop((prev) => (prev === targetBottom ? prev : targetBottom))
  }, [maxScrollTop, wrapLines])

  const resetFilters = useCallback(() => {
    setSearchQuery('')
    setErrorsOnly(false)
  }, [])

  const handleClear = useCallback(() => {
    autoScrollRef.current = true
    scrollAnchorRef.current = null
    scrollTopRef.current = 0
    prevEvictedCountRef.current = 0
    anchorEvictedRef.current = false
    highWaterRef.current = { processName, width: 0 }
    widthScanRef.current = { processName, filterKey: '', lastId: -Infinity, maxChars: 0 }
    setScrollPaused(false)
    setAnchorEvicted(false)
    setScrollTop(0)
    setScrollAnchor(null)
    clear()
  }, [clear, processName])

  const status = describeStatus(subscribed, terminal, error, exchange, isEngineOffline)
  const hasStreamError = Boolean(error) || (Boolean(terminal) && terminal.reason !== 'exited')
  const exchangeLabel = exchange ? formatExchangeName(exchange) : null
  const serviceLabel = formatLogServiceLabel(processName, exchange)
  const flushDisabled = flushing || !connected
  const flushTitle = !connected
    ? 'Reconnect to the gateway to flush logs'
    : flushing
      ? 'Log flush in progress'
      : `Clear the current saved log for ${serviceLabel}`
  const confirmFlushOpen = confirmFlushProcess === processName
  const handleConfirmFlush = () => {
    setConfirmFlushProcess(null)
    flush()
  }
  const logRegionLabel = exchangeLabel
    ? `${exchangeLabel} exchange engine log output`
    : 'Gateway log output'
  const fullscreenDialogLabel = exchangeLabel
    ? `${exchangeLabel} Exchange Engine Logs`
    : 'Gateway Logs'

  const handleCopy = useCallback(async () => {
    if (visibleLogs.length === 0) return
    const text = formatLogEntriesForExport(visibleLogs)
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard access is unavailable in this browser')
      }
      await navigator.clipboard.writeText(text)
      emitFeedback({
        type: 'success',
        title: 'Logs Copied',
        message: `Copied ${plural(visibleLogs.length, 'line')} from ${serviceLabel}`,
      })
    } catch (err) {
      emitFeedback({
        type: 'error',
        title: 'Copy Failed',
        message: err?.message || `Failed to copy logs from ${serviceLabel}`,
      })
    }
  }, [visibleLogs, serviceLabel, emitFeedback])

  const handleDownload = useCallback(() => {
    if (visibleLogs.length === 0) return
    const text = formatLogEntriesForExport(visibleLogs)
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = buildLogDownloadFilename(processName, exchange)
    document.body.appendChild(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }, [visibleLogs, processName, exchange])

  const logContent = (
    <div className={fullscreen ? 'flex-1 min-h-0 bg-gray-900 flex flex-col' : ''}>
      {exchangeLabel && (
        <div className="px-4 pt-3">
          <h2 className="text-sm font-semibold text-gray-100">Exchange Engine Logs</h2>
          <p className="text-xs text-gray-400">Shared stream across every {exchangeLabel} pair on this exchange.</p>
        </div>
      )}
      {/* Header bar */}
      <div className="bg-gray-800 border-b border-gray-700 p-3.5 space-y-3 md:space-y-0 md:px-4 md:py-2 md:flex md:items-center md:gap-2.5 md:flex-wrap">
        {/* Row 1 (mobile): Tail select + 44px search input */}
        <div className="flex items-center gap-2.5 md:contents">
          <FormSelect
            id={tailSelectId}
            label="Tail:"
            layout="inline"
            density="compact"
            className="shrink-0"
            controlClassName="min-h-11 md:pointer-fine:min-h-6"
            value={String(tailLines)}
            onChange={(value) => setTailLines(Number(value))}
            options={TAIL_SELECT_OPTIONS}
          />

          <div className="relative flex items-center flex-1 min-w-0 md:flex-none">
            <svg
              aria-hidden="true"
              className="w-4 h-4 md:w-3.5 md:h-3.5 text-gray-400 absolute left-3 md:left-2.5 pointer-events-none"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              viewBox="0 0 24 24"
            >
              <path d="M21 21l-4.35-4.35m1.85-5.15a7 7 0 11-14 0 7 7 0 0114 0z" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <input
              id={searchInputId}
              type="text"
              aria-label="Search logs"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search logs..."
              className="w-full min-h-11 md:pointer-fine:min-h-6 md:w-44 bg-gray-900 border border-gray-600 text-gray-100 text-sm md:text-xs rounded-sm pl-9 md:pl-7 pr-8 md:pr-7 py-2 md:py-1 focus:outline-hidden focus:border-blue-500 focus-visible:ring-2 focus-visible:ring-blue-400"
            />
            {searchQuery && (
              <Button
                variant="quiet-muted"
                size="inline"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute right-2.5 md:right-2"
              >
                <svg aria-hidden="true" className="w-3.5 h-3.5 md:w-3 md:h-3" fill="none" stroke="currentColor" strokeWidth="2.5" viewBox="0 0 24 24">
                  <path d="M6 18L18 6M6 6l12 12" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </Button>
            )}
          </div>
        </div>

        {/* Row 2 (mobile): Errors filter toggle + live streaming status & line count */}
        <div className="flex items-center justify-between gap-3 md:contents">
          <Button
            onClick={() => setErrorsOnly((prev) => !prev)}
            aria-pressed={errorsOnly}
            variant={errorsOnly ? 'soft-danger' : 'secondary'}
            size="xs"
            className={`shrink-0 ${errorsOnly ? 'border border-red-700/70' : ''}`.trim()}
          >
            Errors only ({errorCount})
          </Button>

          <div className="flex items-center gap-3 shrink-0 md:order-last md:ml-auto">
            {/* Streaming status */}
            <RetryBanner
              variant="inline"
              role={hasStreamError ? 'alert' : 'status'}
              className="text-xs"
              message={<span className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className={`w-2 h-2 rounded-full ${status.dotClass}`} />
                <span className={status.textClass}>{status.text}</span>
              </span>}
              onRetry={!subscribed && (error || terminal) ? retry : undefined}
              size="xs"
            />

            <span className="text-xs text-gray-400 shrink-0">
              {hasActiveFilter ? `${visibleLogs.length} of ${plural(logs.length, 'line')}` : plural(logs.length, 'line')}
            </span>
          </div>
        </div>

        {/* Row 3 (mobile): Wrapped action bar so Fullscreen and Wrap never clip */}
        <div
          data-testid="log-viewer-actions"
          className="flex flex-wrap items-center gap-2 md:order-last"
        >
          <Button
            onClick={handleCopy}
            disabled={visibleLogs.length === 0}
            variant="secondary"
            size="xs"
            className="shrink-0"
          >
            Copy
          </Button>

          <Button
            onClick={handleDownload}
            disabled={visibleLogs.length === 0}
            variant="secondary"
            size="xs"
            className="shrink-0"
          >
            Download
          </Button>

          <Button
            onClick={handleClear}
            variant="secondary"
            size="xs"
            className="shrink-0"
          >
            Clear
          </Button>

          <Button
            onClick={() => setConfirmFlushProcess(processName)}
            disabled={flushDisabled}
            title={flushTitle}
            variant="warning"
            size="xs"
            className="shrink-0"
          >
            {flushing ? 'Flushing...' : 'Flush'}
          </Button>

          <Button
            ref={fullscreen ? undefined : fullscreenButtonRef}
            data-dialog-initial-focus={fullscreen ? '' : undefined}
            onClick={() => setFullscreen(!fullscreen)}
            variant="secondary"
            size="xs"
            className="shrink-0"
          >
            {fullscreen ? 'Close' : 'Fullscreen'}
          </Button>

          <Button
            onClick={() => setWrapLines((prev) => !prev)}
            aria-pressed={wrapLines}
            variant={wrapLines ? 'soft-primary' : 'secondary'}
            size="xs"
            className="shrink-0"
          >
            Wrap
          </Button>
        </div>
      </div>

      {/* Inline fullscreen feedback banner (toasts sit behind native <dialog>) */}
      {fullscreen && inlineFeedback && (
        <div
          role={inlineFeedback.type === 'error' ? 'alert' : 'status'}
          className={inlineFeedback.type === 'error'
            ? 'w-full bg-red-950/90 border-b border-red-800/70 px-4 py-1.5 flex items-center justify-between gap-2 shrink-0'
            : 'w-full bg-emerald-950/90 border-b border-emerald-800/60 px-4 py-1.5 flex items-center justify-between gap-2 shrink-0'}
        >
          <div className={inlineFeedback.type === 'error'
            ? 'flex items-center gap-2 text-xs text-red-200 min-w-0'
            : 'flex items-center gap-2 text-xs text-emerald-200 min-w-0'}
          >
            {inlineFeedback.type === 'error' ? (
              <svg aria-hidden="true" className="w-3.5 h-3.5 text-red-400 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
                <path d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            ) : (
              <svg aria-hidden="true" className="w-3.5 h-3.5 text-emerald-400 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
                <path d="M5 13l4 4L19 7" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            )}
            <span className="truncate">
              {inlineFeedback.title} — {inlineFeedback.message}
            </span>
          </div>
          <Button
            variant="quiet"
            size="inline"
            aria-label="Dismiss notification"
            onClick={() => setInlineFeedback(null)}
            className={inlineFeedback.type === 'error'
              ? 'text-red-300 hover:text-red-100 p-0.5 shrink-0'
              : 'text-emerald-300 hover:text-emerald-100 p-0.5 shrink-0'}
          >
            <svg aria-hidden="true" className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
              <path d="M6 18L18 6M6 6l12 12" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </Button>
        </div>
      )}

      {/* Log container */}
      <div className={fullscreen ? 'relative flex-1 min-h-0 flex flex-col' : 'relative'}>
        <div
          ref={containerRef}
          role="region"
          aria-label={logRegionLabel}
          tabIndex={0}
          onScroll={handleScroll}
          className={`${fullscreen ? 'flex-1 min-h-0' : 'h-128'} overflow-auto bg-gray-950 font-mono text-xs leading-5 p-3 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-400`}
        >
          {logs.length === 0 ? (
            <div className="text-gray-400 text-center py-8">
              {subscribed
                ? 'Waiting for log output...'
                : (error || terminal)
                  ? status.text
                  : exchangeLabel
                    ? `Connecting to the shared ${exchangeLabel} exchange engine log...`
                    : `Connecting to ${serviceLabel} logs...`}
            </div>
          ) : visibleLogs.length === 0 ? (
            <div className="text-gray-400 text-center py-8 flex flex-col items-center gap-3">
              <span>No log lines match the current filters.</span>
              <Button onClick={resetFilters} variant="secondary" size="xs">
                Reset filters
              </Button>
            </div>
          ) : wrapLines ? (
            <div ref={wrappedListRef} className="flex flex-col w-full" style={{ gap: ROW_GAP }}>
              {visibleLogs.map((entry) => <LogRow key={entry.id} entry={entry} wrap />)}
            </div>
          ) : (
            <div
              data-log-spacer=""
              className="relative"
              style={{
                height: totalHeight,
                minWidth: contentMinWidth > 0 ? `max(100%, ${contentMinWidth}px)` : '100%',
              }}
            >
              <div
                className="flex flex-col"
                style={{ gap: ROW_GAP, transform: `translateY(${offsetY}px)` }}
              >
                {windowedLogs.map((entry) => <LogRow key={entry.id} entry={entry} />)}
              </div>
            </div>
          )}
        </div>

        {scrollPaused && visibleLogs.length > 0 && (
          <Button
            onClick={jumpToLatest}
            variant="secondary"
            size="compact-xs"
            className="absolute bottom-3 right-4 z-10 rounded-full! border border-gray-600 shadow-lg gap-1.5"
          >
            <span>
              {anchorEvicted
                ? 'Paused · Oldest lines evicted · Jump to latest'
                : 'Paused · Jump to latest'}
            </span>
            <svg aria-hidden="true" className="w-3.5 h-3.5 text-gray-300" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
              <path d="M19 14l-7 7m0 0l-7-7m7 7V3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </Button>
        )}
      </div>
    </div>
  )

  const flushDialog = confirmFlushOpen && (
    <ConfirmDialog
      title={`Flush logs for ${serviceLabel}?`}
      description={
        <>
          This clears the current saved log for{' '}
          <span className="font-medium text-gray-100">{serviceLabel}</span>. Cleared lines cannot be recovered unless
          they were already archived. Older compressed logs (<code>.gz</code> files in the <code>logs</code> folder)
          are kept and can be deleted there.
        </>
      }
      confirmLabel="Flush logs"
      onConfirm={handleConfirmFlush}
      onClose={() => setConfirmFlushProcess(null)}
      confirmDisabled={!connected || flushing}
      error={!connected ? 'Disconnected from the gateway. Reconnect before flushing logs.' : ''}
    />
  )

  return (
    <>
      {fullscreen ? (
        <ModalDialog
          fullscreen
          ariaLabel={fullscreenDialogLabel}
          onClose={() => setFullscreen(false)}
        >
          {logContent}
        </ModalDialog>
      ) : (
        <div className="bg-gray-800 rounded-lg border border-gray-700 overflow-hidden">
          {logContent}
        </div>
      )}
      {flushDialog}
    </>
  )
}
