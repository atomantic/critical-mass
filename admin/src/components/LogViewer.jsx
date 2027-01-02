import RetryBanner from './ui/RetryBanner'
import { formatDateTime } from '../utils/format.mjs'
import Button from './ui/Button'
import ClearableFilterInput from './ui/ClearableFilterInput'
import ConfirmDialog from './ui/ConfirmDialog'
import { FormSelect } from './ui/FormControls'
import IconButton from './ui/IconButton'
import ModalDialog from './ui/ModalDialog'
import SegmentedControl from './ui/SegmentedControl'
import StatusAlert from './ui/StatusAlert'
import { memo, useState, useEffect, useLayoutEffect, useRef, useId, useMemo, useCallback, useDeferredValue, useContext } from 'react'
import { RouterContext } from '../lib/routerContext'
import {
  MAX_FILTER_QUERY_LENGTH,
  clampFilterQueryInput,
  normalizeFilterQueryValue,
} from '../utils/fundLinks.mjs'
import { useLogStream } from '../hooks/useLogStream'
import useMinWidth from '../hooks/useMinWidth'
import { useToast } from './useToast'
import { flushResultToast } from '../utils/flushResult.mjs'
import {
  buildLogDownloadFilename,
  buildPairLogMatcher,
  formatLogEntriesForExport,
  formatLogServiceLabel,
  matchesPairLogLine,
} from '../utils/logService.mjs'
import { plural } from '../utils/plural.mjs'
import { formatOperatorErrorText } from '../utils/formatOperatorError.mjs'
import {
  buildOffsets,
  findIndexAtOffset,
  measureElementHeight,
  pruneHeightsCache,
} from '../utils/virtualListLayout.mjs'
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

function readLogFiltersFromSearch(searchStr, hasPair) {
  const params = new URLSearchParams(searchStr || '')
  const q = normalizeFilterQueryValue(params.get('q') || '')
  const rawErrors = (params.get('errors') || '').trim().toLowerCase()
  const errors = rawErrors === '1' || rawErrors === 'true'
  const rawScope = (params.get('scope') || '').trim().toLowerCase()
  const scope = hasPair
    ? (rawScope === 'all' ? 'all' : 'pair')
    : 'all'
  return { q, errors, scope }
}

function buildLogSearchFromFilters(currentSearch, { q, errors, scope }, hasPair) {
  const params = new URLSearchParams(currentSearch || '')
  const cleanQ = normalizeFilterQueryValue(q)
  if (cleanQ) params.set('q', cleanQ)
  else params.delete('q')
  if (errors) params.set('errors', '1')
  else params.delete('errors')
  if (hasPair && scope === 'all') params.set('scope', 'all')
  else params.delete('scope')
  const serialized = params.toString()
  return serialized ? `?${serialized}` : ''
}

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

const getLogEntryId = (entry) => entry.id

const computeScrollAnchor = (scrollTop, logs, isWrap, offsets, filterKey, processName) => {
  if (logs.length === 0) return null
  if (isWrap && offsets) {
    const anchorIdx = findIndexAtOffset(
      offsets,
      logs.length,
      Math.max(0, scrollTop - CONTAINER_PADDING_TOP),
    )
    return {
      id: logs[anchorIdx].id,
      subRowOffset: scrollTop - (CONTAINER_PADDING_TOP + offsets[anchorIdx]),
      measured: true,
      filterKey,
      processName,
    }
  }
  const anchorIdx = Math.min(
    logs.length - 1,
    Math.floor(Math.max(0, scrollTop - CONTAINER_PADDING_TOP) / ROW_STRIDE),
  )
  return {
    id: logs[anchorIdx].id,
    subRowOffset: scrollTop - anchorIdx * ROW_STRIDE,
    filterKey,
    processName,
  }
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
const LogRow = memo(function LogRow({ entry, wrap = false, rowRef }) {
  const isError = entry.type === 'stderr'
  return (
    <div
      ref={rowRef}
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
      <span className={`${isError ? 'text-red-200' : 'text-gray-300'}${wrap ? ' min-w-0 whitespace-pre-wrap wrap-break-word' : ''}`}>
        {entry.line}
      </span>
    </div>
  )
})

export default function LogViewer({ processName, exchange, pair, engineOffline }) {
  const router = useContext(RouterContext)
  const { shellBannerActive } = useFundConnectivity()
  const isEngineOffline = Boolean(engineOffline ?? (exchange && shellBannerActive))
  const isDesktop = useMinWidth(768)
  const tailSelectId = useId()
  const searchInputId = useId()
  const mobileControlsId = useId()
  const moreMenuId = useId()
  const moreMenuButtonId = useId()
  const [defaultWrapLines] = useState(() => !isDesktop)
  const normalizedPair = typeof pair === 'string' ? pair.trim().toLowerCase() : ''
  const hasPair = Boolean(normalizedPair)
  const initialSearchStr = router ? router.location.search : ''
  const initialFilters = useMemo(
    () => readLogFiltersFromSearch(initialSearchStr, hasPair),
    [initialSearchStr, hasPair],
  )
  const [tailLines, setTailLines] = useState(500)
  const [scopeMode, setScopeMode] = useState(() => initialFilters.scope)
  const [prevPairProp, setPrevPairProp] = useState(normalizedPair)
  if (normalizedPair !== prevPairProp) {
    setPrevPairProp(normalizedPair)
    setScopeMode(readLogFiltersFromSearch(router?.location.search ?? '', hasPair).scope)
  }
  const pairScopeActive = hasPair && scopeMode === 'pair'
  const [searchQuery, setSearchQuery] = useState(() => initialFilters.q)
  const [errorsOnly, setErrorsOnly] = useState(() => initialFilters.errors)
  const lastSyncedSearchRef = useRef(initialSearchStr)
  const pendingExternalFiltersRef = useRef(null)
  const routerSearch = router?.location.search ?? null

  // Apply external URL query changes (e.g. browser back/forward or deep links).
  // Mark incoming filters pending until React commits the updated state so the
  // URL-writing effect does not overwrite an external navigation with stale filters.
  useEffect(() => {
    if (routerSearch === null || routerSearch === lastSyncedSearchRef.current) return
    lastSyncedSearchRef.current = routerSearch
    const next = readLogFiltersFromSearch(routerSearch, hasPair)
    const stateAlreadyMatches = (
      searchQuery === next.q
      && errorsOnly === next.errors
      && scopeMode === next.scope
    )
    if (!stateAlreadyMatches) {
      pendingExternalFiltersRef.current = next
      setSearchQuery(next.q)
      setErrorsOnly(next.errors)
      setScopeMode(next.scope)
    } else {
      pendingExternalFiltersRef.current = null
    }
  }, [routerSearch, hasPair, searchQuery, errorsOnly, scopeMode])

  // Mirror active filters into URL query parameters when mounted inside BrowserRouter.
  useEffect(() => {
    if (!router) return
    const pending = pendingExternalFiltersRef.current
    if (pending) {
      if (
        searchQuery !== pending.q
        || errorsOnly !== pending.errors
        || scopeMode !== pending.scope
      ) {
        return
      }
      pendingExternalFiltersRef.current = null
    }
    const nextSearch = buildLogSearchFromFilters(
      router.location.search,
      { q: searchQuery, errors: errorsOnly, scope: scopeMode },
      hasPair,
    )
    if (nextSearch === router.location.search) return
    lastSyncedSearchRef.current = nextSearch
    router.navigate(`${router.location.pathname}${nextSearch}${router.location.hash}`, { replace: true })
  }, [router, searchQuery, errorsOnly, scopeMode, hasPair])
  const [wrapLines, setWrapLines] = useState(defaultWrapLines)
  const [mobileControlsOpen, setMobileControlsOpen] = useState(false)
  const [scrollPaused, setScrollPaused] = useState(false)
  const [anchorEvicted, setAnchorEvicted] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [moreMenuOpen, setMoreMenuOpen] = useState(false)
  const [confirmFlushProcess, setConfirmFlushProcess] = useState(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [scrollAnchor, setScrollAnchor] = useState(null)
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_VIEWPORT_HEIGHT)
  const [wrapMeasureVersion, setWrapMeasureVersion] = useState(0)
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
  const containerWidthRef = useRef(0)
  const wrappedHeightsRef = useRef(new Map())
  const rowResizeObserverRef = useRef(null)
  const scrollRafRef = useRef(null)
  const pendingScrollRef = useRef(null)
  const layoutGenRef = useRef(0)
  const containerGenRef = useRef(0)
  const observedContainerRef = useRef(null)
  const renderedWindowRef = useRef({ startIndex: 0, endIndex: 0 })
  const latestLayoutRef = useRef({
    visibleLogs: [],
    wrapLines: false,
    wrapOffsets: null,
    maxScrollTop: 0,
    effectiveViewportHeight: DEFAULT_VIEWPORT_HEIGHT,
    filterKey: '',
    processName,
  })
  const highWaterRef = useRef({ processName, width: 0 })
  const widthScanRef = useRef({ processName, filterKey: '', lastId: -Infinity, maxChars: 0 })
  const renderScrollRef = useRef({
    effectiveScrollTop: 0,
    resolvedAnchorStatus: 'none',
    totalScrollHeight: 0,
    startIndex: 0,
    endIndex: 0,
    promotedPendingAnchor: null,
  })
  const fullscreenRef = useRef(fullscreen)
  const feedbackIdRef = useRef(0)
  const fullscreenButtonRef = useRef(null)
  const controlsToggleRef = useRef(null)
  const moreMenuContainerRef = useRef(null)
  const moreMenuButtonRef = useRef(null)
  const moreMenuRef = useRef(null)
  const pendingMenuFocusRef = useRef(null)
  const wasFullscreenRef = useRef(false)

  const deferredSearchQuery = useDeferredValue(searchQuery)
  const normalizedQuery = normalizeFilterQueryValue(deferredSearchQuery).toLowerCase()
  const hasActiveFilter = pairScopeActive || Boolean(normalizedQuery) || errorsOnly
  const filterKey = `${pairScopeActive ? normalizedPair : '*'}:${errorsOnly ? '1' : '0'}:${normalizedQuery}`

  const pairMatcher = useMemo(() => buildPairLogMatcher(normalizedPair), [normalizedPair])

  const scopedLogs = useMemo(() => {
    if (!pairScopeActive) return logs
    return logs.filter((entry) => {
      const haystack = entry.lineLower ?? String(entry.line ?? '').toLowerCase()
      return matchesPairLogLine(haystack, pairMatcher)
    })
  }, [logs, pairScopeActive, pairMatcher])

  const errorCount = useMemo(
    () => (!pairScopeActive && typeof streamErrorCount === 'number'
      ? streamErrorCount
      : scopedLogs.reduce((count, entry) => count + (entry.type === 'stderr' ? 1 : 0), 0)),
    [pairScopeActive, streamErrorCount, scopedLogs],
  )

  const visibleLogs = useMemo(() => {
    if (!errorsOnly && !normalizedQuery) return scopedLogs
    return scopedLogs.filter((entry) => {
      if (errorsOnly && entry.type !== 'stderr') return false
      if (normalizedQuery) {
        const haystack = entry.lineLower ?? String(entry.line ?? '').toLowerCase()
        if (!haystack.includes(normalizedQuery)) return false
      }
      return true
    })
  }, [scopedLogs, errorsOnly, normalizedQuery])

  // Prune evicted entry IDs from the wrapped height cache so memory stays bounded.
  if (wrapLines) {
    pruneHeightsCache(wrappedHeightsRef.current, logs, getLogEntryId, { monotonicNumericIds: true })
  }

  const wrapOffsets = useMemo(
    () => (
      wrapLines && wrapMeasureVersion >= 0
        ? buildOffsets(visibleLogs, getLogEntryId, wrappedHeightsRef.current, ROW_HEIGHT, ROW_GAP)
        : null
    ),
    [wrapLines, visibleLogs, wrapMeasureVersion],
  )

  const totalHeight = visibleLogs.length > 0
    ? (wrapLines ? wrapOffsets[visibleLogs.length] : visibleLogs.length * ROW_STRIDE - ROW_GAP)
    : 0
  const totalScrollHeight = totalHeight > 0 ? totalHeight + CONTAINER_VERTICAL_PADDING : 0
  const effectiveViewportHeight = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT
  const maxScrollTop = Math.max(0, totalScrollHeight - effectiveViewportHeight)

  // Advance layout generation whenever list, offsets, filter, process, wrap mode,
  // or scroll geometry changes so deferred rAF scroll snapshots captured against
  // an earlier layout cannot overwrite a newer anchor.
  const prevLayout = latestLayoutRef.current
  const layoutChanged = (
    prevLayout.visibleLogs !== visibleLogs
    || prevLayout.wrapLines !== wrapLines
    || prevLayout.wrapOffsets !== wrapOffsets
    || prevLayout.maxScrollTop !== maxScrollTop
    || prevLayout.effectiveViewportHeight !== effectiveViewportHeight
    || prevLayout.filterKey !== filterKey
    || prevLayout.processName !== processName
  )
  if (layoutChanged) {
    layoutGenRef.current += 1
  }

  // If a paused scroll event is pending in the current rAF queue for the same
  // filter/process/container generation, promote its event-time anchor during
  // render so evictions or layout updates reconcile against the user's latest
  // scrolled row before the stale raw scrollTop snapshot is discarded.
  const pendingScroll = pendingScrollRef.current
  const promotedPendingAnchor = (
    scrollPaused
    && !autoScrollRef.current
    && pendingScroll
    && !pendingScroll.atBottom
    && pendingScroll.anchor
    && pendingScroll.containerGen === containerGenRef.current
    && pendingScroll.anchor.filterKey === filterKey
    && pendingScroll.anchor.processName === processName
  )
    ? pendingScroll.anchor
    : null

  // Resolve the paused scroll offset during render using binary search over
  // monotonic entry IDs so Render 1 mounts the exact anchored row window
  // without a synchronous setScrollTop re-render in useLayoutEffect.
  const activeScrollAnchor = promotedPendingAnchor ?? scrollAnchorRef.current ?? scrollAnchor
  const activeScrollTop = scrollTopRef.current || scrollTop
  let effectiveScrollTop = maxScrollTop
  let resolvedAnchorStatus = 'none'
  if (scrollPaused) {
    if (visibleLogs.length === 0) {
      effectiveScrollTop = 0
      resolvedAnchorStatus = 'none'
    } else if (activeScrollAnchor && activeScrollAnchor.filterKey === filterKey && activeScrollAnchor.processName === processName) {
      const anchorIndex = findLogIndexById(visibleLogs, activeScrollAnchor.id)
      if (anchorIndex !== -1) {
        if (wrapLines) {
          const anchorRowHeight = wrappedHeightsRef.current.get(visibleLogs[anchorIndex].id) ?? ROW_HEIGHT
          const resolvedSubRowOffset = activeScrollAnchor.measured
            ? Math.min(activeScrollAnchor.subRowOffset, Math.max(0, anchorRowHeight - 1))
            : 0
          effectiveScrollTop = Math.min(
            Math.max(0, CONTAINER_PADDING_TOP + wrapOffsets[anchorIndex] + resolvedSubRowOffset),
            maxScrollTop,
          )
        } else {
          const resolvedSubRowOffset = activeScrollAnchor.measured
            ? Math.min(Math.max(0, activeScrollAnchor.subRowOffset), ROW_STRIDE - 1)
            : activeScrollAnchor.subRowOffset
          effectiveScrollTop = Math.min(
            Math.max(0, anchorIndex * ROW_STRIDE + resolvedSubRowOffset),
            maxScrollTop,
          )
        }
        resolvedAnchorStatus = 'matched'
      } else {
        const wasEvicted = evictedCount > prevEvictedCountRef.current
          || (typeof activeScrollAnchor.id === 'number' && typeof visibleLogs[0].id === 'number' && visibleLogs[0].id > activeScrollAnchor.id)
        if (wasEvicted) {
          effectiveScrollTop = 0
          resolvedAnchorStatus = 'evicted'
        } else {
          effectiveScrollTop = Math.min(Math.max(0, activeScrollTop), maxScrollTop)
          resolvedAnchorStatus = 'missing'
        }
      }
    } else {
      effectiveScrollTop = Math.min(Math.max(0, activeScrollTop), maxScrollTop)
      resolvedAnchorStatus = activeScrollAnchor ? 'filter-changed' : 'none'
    }
  }

  let startIndex = 0
  let endIndex = 0
  let offsetY = 0
  if (visibleLogs.length > 0) {
    if (wrapLines) {
      const contentTop = Math.max(0, effectiveScrollTop - CONTAINER_PADDING_TOP)
      const firstVisible = findIndexAtOffset(wrapOffsets, visibleLogs.length, contentTop)
      const lastVisible = findIndexAtOffset(wrapOffsets, visibleLogs.length, contentTop + effectiveViewportHeight)
      startIndex = Math.max(0, firstVisible - OVERSCAN_ROWS)
      endIndex = Math.min(visibleLogs.length, lastVisible + 1 + OVERSCAN_ROWS)
      offsetY = wrapOffsets[startIndex]
    } else {
      startIndex = Math.max(0, Math.floor(Math.max(0, effectiveScrollTop - CONTAINER_PADDING_TOP) / ROW_STRIDE) - OVERSCAN_ROWS)
      const visibleCount = Math.ceil(effectiveViewportHeight / ROW_STRIDE) + OVERSCAN_ROWS * 2
      endIndex = Math.min(visibleLogs.length, startIndex + visibleCount)
      offsetY = startIndex * ROW_STRIDE
    }
  }
  const windowedLogs = visibleLogs.slice(startIndex, endIndex)
  renderScrollRef.current = {
    effectiveScrollTop,
    resolvedAnchorStatus,
    totalScrollHeight,
    startIndex,
    endIndex,
    promotedPendingAnchor,
  }
  renderedWindowRef.current = { startIndex, endIndex }
  latestLayoutRef.current = {
    visibleLogs,
    wrapLines,
    wrapOffsets,
    maxScrollTop,
    effectiveViewportHeight,
    filterKey,
    processName,
  }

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

  // Reset paused anchor, wrapped height cache, and inline feedback when switching processes.
  useEffect(() => {
    if (prevProcessNameRef.current === processName) return
    prevProcessNameRef.current = processName
    autoScrollRef.current = true
    scrollAnchorRef.current = null
    scrollTopRef.current = 0
    prevEvictedCountRef.current = 0
    anchorEvictedRef.current = false
    pendingScrollRef.current = null
    wrappedHeightsRef.current.clear()
    setWrapMeasureVersion((v) => v + 1)
    setScrollPaused(false)
    setAnchorEvicted(false)
    setScrollTop(0)
    setScrollAnchor(null)
    setInlineFeedback(null)
    setMoreMenuOpen(false)
  }, [processName])

  // Manage keyboard focus, Escape dismissal, and outside-click dismissal for the More overflow menu.
  useEffect(() => {
    if (!moreMenuOpen) return undefined
    const focusTarget = pendingMenuFocusRef.current ?? 'first'
    pendingMenuFocusRef.current = null
    const items = moreMenuRef.current
      ? [...moreMenuRef.current.querySelectorAll('[role="menuitem"]')]
      : []
    if (items.length > 0) {
      const target = focusTarget === 'last' ? items[items.length - 1] : items[0]
      target?.focus()
    }

    const handlePointerDown = (event) => {
      if (moreMenuContainerRef.current && !moreMenuContainerRef.current.contains(event.target)) {
        setMoreMenuOpen(false)
      }
    }
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setMoreMenuOpen(false)
        moreMenuButtonRef.current?.focus()
      }
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [moreMenuOpen])

  // Cancel any pending scroll rAF and disconnect the wrapped-row ResizeObserver on unmount.
  useEffect(() => () => {
    if (scrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollRafRef.current)
      scrollRafRef.current = null
    }
    pendingScrollRef.current = null
    if (rowResizeObserverRef.current) {
      rowResizeObserverRef.current.disconnect()
      rowResizeObserverRef.current = null
    }
  }, [])

  // Disconnect wrapped-row ResizeObserver when leaving wrap mode.
  useEffect(() => {
    if (!wrapLines && rowResizeObserverRef.current) {
      rowResizeObserverRef.current.disconnect()
      rowResizeObserverRef.current = null
    }
  }, [wrapLines])

  const promotePendingAnchorIfValid = useCallback((expectedContainer = containerRef.current) => {
    const pending = pendingScrollRef.current
    if (
      !autoScrollRef.current
      && pending
      && !pending.atBottom
      && pending.anchor
      && pending.layoutGen === layoutGenRef.current
      && pending.containerGen === containerGenRef.current
      && (!pending.container || pending.container === expectedContainer)
      && pending.anchor.filterKey === latestLayoutRef.current.filterKey
      && pending.anchor.processName === latestLayoutRef.current.processName
    ) {
      scrollAnchorRef.current = pending.anchor
    }
  }, [])

  const getRowResizeObserver = useCallback(() => {
    if (typeof ResizeObserver === 'undefined') return null
    if (rowResizeObserverRef.current) return rowResizeObserverRef.current
    const observer = new ResizeObserver((entries) => {
      const { visibleLogs: currentLogs, wrapLines: isWrap } = latestLayoutRef.current
      if (!isWrap || currentLogs.length === 0) return
      promotePendingAnchorIfValid()
      const anchor = scrollAnchorRef.current
      const anchorIndex = !autoScrollRef.current && anchor
        ? findLogIndexById(currentLogs, anchor.id)
        : -1
      let anyChanged = false
      let heightDeltaAboveAnchor = 0
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]
        const row = entry.target
        const rawId = row.getAttribute('data-log-id')
        if (rawId == null) continue
        const asNum = Number(rawId)
        const id = Number.isFinite(asNum) && String(asNum) === rawId ? asNum : rawId
        const boxHeight = entry.borderBoxSize?.[0]?.blockSize
        const measured = boxHeight > 0 ? boxHeight : measureElementHeight(row)
        if (measured <= 0) continue
        const prev = wrappedHeightsRef.current.get(id) ?? ROW_HEIGHT
        if (!wrappedHeightsRef.current.has(id) || Math.abs(prev - measured) >= 0.5) {
          const delta = measured - prev
          wrappedHeightsRef.current.set(id, measured)
          anyChanged = true
          if (anchorIndex !== -1) {
            const rowIndex = findLogIndexById(currentLogs, id)
            if (rowIndex !== -1 && rowIndex < anchorIndex) {
              heightDeltaAboveAnchor += delta
            }
          }
        }
      }
      if (!anyChanged) return
      layoutGenRef.current += 1
      pendingScrollRef.current = null
      if (!autoScrollRef.current && heightDeltaAboveAnchor !== 0 && containerRef.current) {
        const nextScrollTop = Math.max(0, containerRef.current.scrollTop + heightDeltaAboveAnchor)
        containerRef.current.scrollTop = nextScrollTop
        scrollTopRef.current = nextScrollTop
      }
      setWrapMeasureVersion((v) => v + 1)
    })
    rowResizeObserverRef.current = observer
    return observer
  }, [promotePendingAnchorIfValid])

  const measureRowRef = useCallback((node) => {
    if (!node || typeof ResizeObserver === 'undefined') return undefined
    const observer = getRowResizeObserver()
    if (!observer) return undefined
    observer.observe(node)
    return () => {
      observer.unobserve(node)
    }
  }, [getRowResizeObserver])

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

  // Track viewport height and container width of the active scroll container
  // (inline or fullscreen), falling back to 512px when clientHeight is 0
  // (e.g. before layout or in jsdom). Invalidate cached wrapped row heights when
  // container width changes so wrapped lines re-measure without losing the anchor.
  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return
    if (observedContainerRef.current !== null && observedContainerRef.current !== el) {
      promotePendingAnchorIfValid(observedContainerRef.current)
      containerGenRef.current += 1
      pendingScrollRef.current = null
    }
    observedContainerRef.current = el
    const updateViewportMetrics = () => {
      let metricsChanged = false
      const nextHeight = el.clientHeight > 0 ? el.clientHeight : DEFAULT_VIEWPORT_HEIGHT
      if (viewportHeightRef.current !== nextHeight) {
        viewportHeightRef.current = nextHeight
        metricsChanged = true
        setViewportHeight(nextHeight)
      }
      const nextWidth = el.clientWidth
      if (nextWidth > 0 && containerWidthRef.current !== nextWidth) {
        const hadWidth = containerWidthRef.current > 0
        containerWidthRef.current = nextWidth
        if (hadWidth) {
          metricsChanged = true
          if (wrappedHeightsRef.current.size > 0) {
            wrappedHeightsRef.current.clear()
            setWrapMeasureVersion((v) => v + 1)
          }
        }
      }
      if (metricsChanged) {
        promotePendingAnchorIfValid(el)
        containerGenRef.current += 1
        pendingScrollRef.current = null
      }
    }
    updateViewportMetrics()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(updateViewportMetrics)
    observer.observe(el)
    return () => observer.disconnect()
  }, [fullscreen, promotePendingAnchorIfValid])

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
    prevEvictedCountRef.current = evictedCount

    if (!el) return
    const {
      effectiveScrollTop: targetScrollTop,
      resolvedAnchorStatus: anchorStatus,
      totalScrollHeight: targetTotalScrollHeight,
      startIndex: committedStartIndex,
      promotedPendingAnchor: committedPendingAnchor,
    } = renderScrollRef.current

    // Any pending rAF scroll captured before this layout commit is either
    // reconciled via committedPendingAnchor or superseded by the new layout.
    if (committedPendingAnchor && !autoScrollRef.current && !filterChanged) {
      scrollAnchorRef.current = committedPendingAnchor
    }
    pendingScrollRef.current = null

    // Incrementally measure only uncached mounted wrapped rows after commit.
    let activeOffsets = wrapOffsets
    let activeTotalScrollHeight = targetTotalScrollHeight
    let activeMaxScrollTop = maxScrollTop
    let heightDeltaAboveAnchor = 0
    if (wrapLines && wrappedListRef.current && visibleLogs.length > 0) {
      const rows = wrappedListRef.current.children
      const anchor = scrollAnchorRef.current
      const anchorIndex = !autoScrollRef.current && anchor && anchor.filterKey === filterKey && anchor.processName === processName
        ? findLogIndexById(visibleLogs, anchor.id)
        : -1
      let anyMeasured = false
      for (let i = 0; i < rows.length; i += 1) {
        const rowIndex = committedStartIndex + i
        const entry = visibleLogs[rowIndex]
        if (!entry || wrappedHeightsRef.current.has(entry.id)) continue
        const measured = measureElementHeight(rows[i])
        if (measured > 0) {
          const prev = ROW_HEIGHT
          wrappedHeightsRef.current.set(entry.id, measured)
          anyMeasured = true
          if (anchorIndex !== -1 && rowIndex < anchorIndex) {
            heightDeltaAboveAnchor += measured - prev
          }
        }
      }
      if (anyMeasured) {
        activeOffsets = buildOffsets(visibleLogs, getLogEntryId, wrappedHeightsRef.current, ROW_HEIGHT, ROW_GAP)
        const nextTotalHeight = activeOffsets[visibleLogs.length]
        activeTotalScrollHeight = nextTotalHeight > 0 ? nextTotalHeight + CONTAINER_VERTICAL_PADDING : 0
        activeMaxScrollTop = Math.max(0, activeTotalScrollHeight - effectiveViewportHeight)
        setWrapMeasureVersion((v) => v + 1)
      }
    }

    if (autoScrollRef.current) {
      el.scrollTop = activeTotalScrollHeight
      scrollTopRef.current = activeMaxScrollTop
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
      const clampedScrollTop = Math.min(Math.max(0, scrollTopRef.current), activeMaxScrollTop)
      el.scrollTop = clampedScrollTop
      scrollTopRef.current = clampedScrollTop
      currentScrollTop = clampedScrollTop
      const nextAnchor = computeScrollAnchor(
        clampedScrollTop,
        visibleLogs,
        wrapLines,
        activeOffsets,
        filterKey,
        processName,
      )
      scrollAnchorRef.current = nextAnchor
      setScrollAnchor(nextAnchor)
      setScrollTop((prev) => (prev === clampedScrollTop ? prev : clampedScrollTop))
      if (anchorEvictedRef.current) {
        anchorEvictedRef.current = false
        setAnchorEvicted(false)
      }
    } else if (anchorStatus === 'matched') {
      const reconciledTarget = wrapLines && heightDeltaAboveAnchor !== 0
        ? Math.min(Math.max(0, targetScrollTop + heightDeltaAboveAnchor), activeMaxScrollTop)
        : targetScrollTop
      if (containerRemounted || Math.abs(el.scrollTop - reconciledTarget) >= 0.5 || scrollTopRef.current !== reconciledTarget) {
        el.scrollTop = reconciledTarget
      }
      scrollTopRef.current = reconciledTarget
      currentScrollTop = reconciledTarget
      if (reconciledTarget > 0 && anchorEvictedRef.current) {
        anchorEvictedRef.current = false
        setAnchorEvicted(false)
      }
      if (wrapLines && scrollAnchorRef.current && !scrollAnchorRef.current.measured) {
        const nextAnchor = {
          id: scrollAnchorRef.current.id,
          subRowOffset: 0,
          measured: true,
          filterKey,
          processName,
        }
        scrollAnchorRef.current = nextAnchor
        setScrollAnchor(nextAnchor)
      }
    } else if (anchorStatus === 'evicted') {
      el.scrollTop = 0
      scrollTopRef.current = 0
      currentScrollTop = 0
      const nextAnchor = wrapLines
        ? { id: visibleLogs[0].id, subRowOffset: 0, measured: true, filterKey, processName }
        : { id: visibleLogs[0].id, subRowOffset: 0, filterKey, processName }
      scrollAnchorRef.current = nextAnchor
      setScrollAnchor(nextAnchor)
      setScrollTop((prev) => (prev === 0 ? prev : 0))
      if (!anchorEvictedRef.current) {
        anchorEvictedRef.current = true
        setAnchorEvicted(true)
      }
    } else if (anchorStatus === 'missing') {
      const restoredScrollTop = Math.min(Math.max(0, scrollTopRef.current), activeMaxScrollTop)
      el.scrollTop = restoredScrollTop
      scrollTopRef.current = restoredScrollTop
      currentScrollTop = restoredScrollTop
      const nextAnchor = computeScrollAnchor(
        restoredScrollTop,
        visibleLogs,
        wrapLines,
        activeOffsets,
        filterKey,
        processName,
      )
      scrollAnchorRef.current = nextAnchor
      setScrollAnchor(nextAnchor)
      setScrollTop((prev) => (prev === restoredScrollTop ? prev : restoredScrollTop))
    } else if (containerRemounted) {
      const restoredScrollTop = Math.min(Math.max(0, scrollTopRef.current), activeMaxScrollTop)
      el.scrollTop = restoredScrollTop
      scrollTopRef.current = restoredScrollTop
      currentScrollTop = restoredScrollTop
    }

    const resumeCheckMaxScrollTop = wrapLines && wrappedHeightsRef.current.size === 0
      ? Math.max(activeMaxScrollTop, getDomMaxScrollTop(el, effectiveViewportHeight))
      : activeMaxScrollTop
    if (resumeCheckMaxScrollTop - currentScrollTop < 50) {
      autoScrollRef.current = true
      scrollAnchorRef.current = null
      setScrollAnchor((prev) => (prev === null ? prev : null))
      setScrollPaused(false)
      if (anchorEvictedRef.current) {
        anchorEvictedRef.current = false
        setAnchorEvicted(false)
      }
      scrollTopRef.current = resumeCheckMaxScrollTop
    }
  }, [visibleLogs, fullscreen, maxScrollTop, effectiveViewportHeight, filterKey, evictedCount, processName, wrapLines, wrapOffsets])

  // Toggling inline/fullscreen remounts the Fullscreen button, so restore
  // focus explicitly to the newly mounted inline trigger after closing.
  useEffect(() => {
    if (wasFullscreenRef.current && !fullscreen) {
      if (fullscreenButtonRef.current && (isDesktop || mobileControlsOpen)) {
        fullscreenButtonRef.current.focus()
      } else {
        controlsToggleRef.current?.focus()
      }
    }
    wasFullscreenRef.current = fullscreen
  }, [fullscreen, isDesktop, mobileControlsOpen])

  const applyScrollSnapshot = useCallback((snapshot) => {
    // Discard stale snapshots captured against an older layout, container
    // resize/remount generation, or unmounted container element.
    if (
      snapshot.layoutGen !== layoutGenRef.current
      || snapshot.containerGen !== containerGenRef.current
      || (snapshot.container && snapshot.container !== containerRef.current)
    ) {
      return
    }

    const {
      visibleLogs: currentLogs,
      wrapLines: isWrap,
      wrapOffsets: currentOffsets,
      maxScrollTop: currentMaxScrollTop,
      effectiveViewportHeight: currentViewportHeight,
      filterKey: currentFilterKey,
      processName: currentProcessName,
    } = latestLayoutRef.current

    // Consider "at bottom" if within 50px of the bottom
    const atBottom = snapshot.scrollHeight - snapshot.scrollTop - snapshot.clientHeight < 50
    const wasPaused = !autoScrollRef.current
    const nextPaused = !atBottom
    autoScrollRef.current = atBottom
    if (wasPaused !== nextPaused) {
      setScrollPaused(nextPaused)
    }

    let offsets = currentOffsets
    let effectiveMaxScrollTop = currentMaxScrollTop
    let anySynced = false
    if (isWrap && currentLogs.length > 0 && wrappedHeightsRef.current.size === 0 && wrappedListRef.current) {
      // One-time lazy sync when rows were laid out/mocked after commit (e.g. jsdom).
      const rows = wrappedListRef.current.children
      const committedStart = renderedWindowRef.current.startIndex
      for (let i = 0; i < rows.length; i += 1) {
        const entry = currentLogs[committedStart + i]
        if (!entry) continue
        const measured = measureElementHeight(rows[i])
        if (measured > 0) {
          wrappedHeightsRef.current.set(entry.id, measured)
          anySynced = true
        }
      }
      if (anySynced) {
        offsets = buildOffsets(currentLogs, getLogEntryId, wrappedHeightsRef.current, ROW_HEIGHT, ROW_GAP)
        const nextTotalHeight = offsets[currentLogs.length]
        const nextTotalScrollHeight = nextTotalHeight > 0 ? nextTotalHeight + CONTAINER_VERTICAL_PADDING : 0
        effectiveMaxScrollTop = Math.max(0, nextTotalScrollHeight - currentViewportHeight)
        setWrapMeasureVersion((v) => v + 1)
      } else {
        const clientHeight = snapshot.clientHeight > 0 ? snapshot.clientHeight : currentViewportHeight
        effectiveMaxScrollTop = Math.max(currentMaxScrollTop, Math.max(0, snapshot.scrollHeight - clientHeight))
      }
    }

    const nextScrollTop = Math.min(Math.max(0, snapshot.scrollTop), effectiveMaxScrollTop)
    scrollTopRef.current = nextScrollTop

    let nextStartIndex = 0
    let nextEndIndex = 0
    if (currentLogs.length > 0) {
      if (isWrap && offsets) {
        const contentTop = Math.max(0, nextScrollTop - CONTAINER_PADDING_TOP)
        const firstVisible = findIndexAtOffset(offsets, currentLogs.length, contentTop)
        const lastVisible = findIndexAtOffset(offsets, currentLogs.length, contentTop + currentViewportHeight)
        nextStartIndex = Math.max(0, firstVisible - OVERSCAN_ROWS)
        nextEndIndex = Math.min(currentLogs.length, lastVisible + 1 + OVERSCAN_ROWS)
      } else {
        nextStartIndex = Math.max(0, Math.floor(Math.max(0, nextScrollTop - CONTAINER_PADDING_TOP) / ROW_STRIDE) - OVERSCAN_ROWS)
        const visibleCount = Math.ceil(currentViewportHeight / ROW_STRIDE) + OVERSCAN_ROWS * 2
        nextEndIndex = Math.min(currentLogs.length, nextStartIndex + visibleCount)
      }
    }
    const windowChanged = nextStartIndex !== renderedWindowRef.current.startIndex
      || nextEndIndex !== renderedWindowRef.current.endIndex

    if (atBottom) {
      scrollAnchorRef.current = null
      if (wasPaused || windowChanged) {
        setScrollAnchor((prev) => (prev === null ? prev : null))
        setScrollTop((prev) => (prev === nextScrollTop ? prev : nextScrollTop))
      }
      if (anchorEvictedRef.current) {
        anchorEvictedRef.current = false
        setAnchorEvicted(false)
      }
      return
    }

    let nextAnchor = null
    if (currentLogs.length > 0) {
      nextAnchor = !anySynced && snapshot.anchor
        ? snapshot.anchor
        : computeScrollAnchor(
          nextScrollTop,
          currentLogs,
          isWrap,
          offsets,
          currentFilterKey,
          currentProcessName,
        )
      scrollAnchorRef.current = nextAnchor
      if (nextScrollTop > 0 && anchorEvictedRef.current) {
        anchorEvictedRef.current = false
        setAnchorEvicted(false)
      }
    }

    if (wasPaused !== nextPaused || windowChanged) {
      if (nextAnchor) {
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
      setScrollTop((prev) => (prev === nextScrollTop ? prev : nextScrollTop))
    }
  }, [])

  const scheduleScrollRaf = useCallback(() => {
    if (typeof requestAnimationFrame !== 'function') return
    scrollRafRef.current = requestAnimationFrame(() => {
      const pending = pendingScrollRef.current
      if (!pending) {
        scrollRafRef.current = null
        return
      }
      pendingScrollRef.current = null
      applyScrollSnapshot(pending)
      scheduleScrollRaf()
    })
  }, [applyScrollSnapshot])

  const handleScroll = () => {
    const el = containerRef.current
    if (!el) return
    const layout = latestLayoutRef.current
    const rawScrollTop = el.scrollTop
    const rawScrollHeight = el.scrollHeight
    const rawClientHeight = el.clientHeight
    const atBottom = rawScrollHeight - rawScrollTop - rawClientHeight < 50
    const effectiveMaxScrollTop = layout.wrapLines && wrappedHeightsRef.current.size === 0
      ? Math.max(
        layout.maxScrollTop,
        Math.max(0, rawScrollHeight - (rawClientHeight > 0 ? rawClientHeight : layout.effectiveViewportHeight)),
      )
      : layout.maxScrollTop
    const clampedScrollTop = Math.min(Math.max(0, rawScrollTop), effectiveMaxScrollTop)
    const snapshot = {
      scrollTop: rawScrollTop,
      scrollHeight: rawScrollHeight,
      clientHeight: rawClientHeight,
      atBottom,
      anchor: atBottom
        ? null
        : computeScrollAnchor(
          clampedScrollTop,
          layout.visibleLogs,
          layout.wrapLines,
          layout.wrapOffsets,
          layout.filterKey,
          layout.processName,
        ),
      layoutGen: layoutGenRef.current,
      containerGen: containerGenRef.current,
      container: el,
    }
    const pauseTransition = atBottom !== autoScrollRef.current
    if (scrollRafRef.current === null || pauseTransition) {
      pendingScrollRef.current = null
      applyScrollSnapshot(snapshot)
      if (scrollRafRef.current === null) {
        scheduleScrollRaf()
      }
      return
    }
    pendingScrollRef.current = snapshot
  }

  const jumpToLatest = useCallback(() => {
    layoutGenRef.current += 1
    pendingScrollRef.current = null
    autoScrollRef.current = true
    scrollAnchorRef.current = null
    setScrollAnchor(null)
    setScrollPaused(false)
    anchorEvictedRef.current = false
    setAnchorEvicted(false)
    const el = containerRef.current
    const targetBottom = wrapLines && el
      ? Math.max(maxScrollTop, getDomMaxScrollTop(el, viewportHeightRef.current))
      : maxScrollTop
    if (el) {
      el.scrollTop = el.scrollHeight
    }
    scrollTopRef.current = targetBottom
    setScrollTop((prev) => (prev === targetBottom ? prev : targetBottom))
  }, [maxScrollTop, wrapLines])

  const handleSearchChange = useCallback((nextValue) => {
    pendingExternalFiltersRef.current = null
    setSearchQuery(clampFilterQueryInput(nextValue))
  }, [])

  const handleScopeChange = useCallback((nextScope) => {
    pendingExternalFiltersRef.current = null
    setScopeMode(nextScope)
  }, [])

  const handleToggleErrorsOnly = useCallback(() => {
    pendingExternalFiltersRef.current = null
    setErrorsOnly((prev) => !prev)
  }, [])

  const resetFilters = useCallback(() => {
    pendingExternalFiltersRef.current = null
    if (pairScopeActive && !searchQuery && !errorsOnly) {
      setScopeMode('all')
      return
    }
    setSearchQuery('')
    setErrorsOnly(false)
    if (pairScopeActive && scopedLogs.length === 0) {
      setScopeMode('all')
    }
  }, [pairScopeActive, searchQuery, errorsOnly, scopedLogs.length])

  const handleClear = useCallback(() => {
    layoutGenRef.current += 1
    pendingScrollRef.current = null
    autoScrollRef.current = true
    scrollAnchorRef.current = null
    scrollTopRef.current = 0
    prevEvictedCountRef.current = 0
    anchorEvictedRef.current = false
    wrappedHeightsRef.current.clear()
    highWaterRef.current = { processName, width: 0 }
    widthScanRef.current = { processName, filterKey: '', lastId: -Infinity, maxChars: 0 }
    setWrapMeasureVersion((v) => v + 1)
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
  const deleteLogsHelperText = !connected
    ? 'Reconnect to the gateway to delete saved logs'
    : flushing
      ? 'Deletion in progress'
      : 'Permanently empties the active server log file'
  const deleteLogsTitle = !connected
    ? 'Reconnect to the gateway to delete saved logs'
    : flushing
      ? 'Deleting saved logs in progress'
      : `Delete saved logs for ${serviceLabel}`
  const confirmFlushOpen = confirmFlushProcess === processName
  const handleConfirmFlush = () => {
    setConfirmFlushProcess(null)
    flush()
  }
  const handleMoreButtonKeyDown = (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      pendingMenuFocusRef.current = event.key === 'ArrowUp' ? 'last' : 'first'
      setMoreMenuOpen(true)
    }
  }
  const handleMoreMenuKeyDown = (event) => {
    if (event.key === 'Tab') {
      setMoreMenuOpen(false)
      return
    }
    const items = moreMenuRef.current
      ? [...moreMenuRef.current.querySelectorAll('[role="menuitem"]')]
      : []
    if (items.length === 0) return
    const currentIndex = items.indexOf(document.activeElement)
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      items[(currentIndex + 1) % items.length]?.focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      items[(currentIndex - 1 + items.length) % items.length]?.focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      items[0]?.focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      items[items.length - 1]?.focus()
    }
  }
  const handleOpenDeleteLogs = () => {
    if (flushDisabled) return
    moreMenuButtonRef.current?.focus()
    setMoreMenuOpen(false)
    setConfirmFlushProcess(processName)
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
        message: formatOperatorErrorText(err?.message) || `Failed to copy logs from ${serviceLabel}`,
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

  const activeMobileControlsCount = (tailLines !== 500 ? 1 : 0)
    + (pair && scopeMode !== 'pair' ? 1 : 0)
    + (wrapLines !== defaultWrapLines ? 1 : 0)

  const tailControl = (
    <FormSelect
      id={tailSelectId}
      label="Lines:"
      layout="inline"
      density="compact"
      className="shrink-0"
      controlClassName="min-h-11 md:pointer-fine:min-h-6"
      value={String(tailLines)}
      onChange={(value) => setTailLines(Number(value))}
      options={TAIL_SELECT_OPTIONS}
    />
  )

  const scopeControl = pair && (
    <SegmentedControl
      label="Log scope"
      value={scopeMode}
      onChange={handleScopeChange}
      size="xs"
      activeVariant="primary"
      inactiveVariant="ghost"
      className="inline-flex items-center rounded-sm border border-gray-600 bg-gray-900 p-0.5 gap-0.5 shrink-0"
      options={[
        { value: 'pair', label: `${pair} only` },
        { value: 'all', label: exchangeLabel ? `All ${exchangeLabel} logs` : 'All exchange logs' },
      ]}
    />
  )

  const searchControl = (
    <ClearableFilterInput
      id={searchInputId}
      aria-label="Search logs"
      value={searchQuery}
      onChange={handleSearchChange}
      maxLength={MAX_FILTER_QUERY_LENGTH}
      placeholder="Search logs..."
      clearLabel="Clear search"
      clearTitle="Clear search"
      className="w-full md:w-44 md:flex-none"
      inputClass="md:pointer-fine:min-h-6"
    />
  )

  const errorsButton = (
    <Button
      onClick={handleToggleErrorsOnly}
      aria-pressed={errorsOnly}
      variant={errorsOnly ? 'soft-danger' : 'secondary'}
      size="xs"
      className={`shrink-0 ${errorsOnly ? 'border border-red-700/70' : ''}`.trim()}
    >
      Errors only ({errorCount})
    </Button>
  )

  const statusSection = (
    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 md:gap-3 min-w-0 md:shrink-0 md:ml-auto">
      {/* Streaming status */}
      <RetryBanner
        variant="inline"
        role={hasStreamError ? 'alert' : 'status'}
        className="text-xs min-w-0"
        message={<span className="inline-flex items-center gap-1.5 min-w-0 max-w-full">
          <span aria-hidden="true" className={`w-2 h-2 rounded-full shrink-0 ${status.dotClass}`} />
          <span className={`${status.textClass} truncate max-w-28 sm:max-w-none`}>{status.text}</span>
        </span>}
        onRetry={!subscribed && (error || terminal) ? retry : undefined}
        size="xs"
      />

      <span className="text-xs text-gray-400 shrink-0 whitespace-nowrap">
        {hasActiveFilter ? `${visibleLogs.length} of ${plural(logs.length, 'line')}` : plural(logs.length, 'line')}
      </span>
    </div>
  )

  const fullscreenButton = (
    <Button
      ref={fullscreen ? undefined : fullscreenButtonRef}
      data-dialog-initial-focus={fullscreen ? '' : undefined}
      onClick={() => {
        setMoreMenuOpen(false)
        setFullscreen(!fullscreen)
      }}
      variant="secondary"
      size="xs"
      className="shrink-0"
    >
      {fullscreen ? 'Close' : 'Fullscreen'}
    </Button>
  )

  const showMobileCloseInHeader = !isDesktop && fullscreen

  const actionsSection = (
    <div
      ref={moreMenuContainerRef}
      data-testid="log-viewer-actions"
      className="relative flex flex-wrap items-center gap-2"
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
        title="Empties log lines shown in this browser tab only; saved server logs stay intact"
        variant="secondary"
        size="xs"
        className="shrink-0"
      >
        Clear view
      </Button>

      {!showMobileCloseInHeader && fullscreenButton}

      <Button
        onClick={() => setWrapLines((prev) => !prev)}
        aria-pressed={wrapLines}
        variant={wrapLines ? 'soft-primary' : 'secondary'}
        size="xs"
        className="shrink-0"
      >
        Wrap
      </Button>

      <Button
        ref={moreMenuButtonRef}
        id={moreMenuButtonId}
        onClick={() => {
          pendingMenuFocusRef.current = 'first'
          setMoreMenuOpen((prev) => !prev)
        }}
        onKeyDown={handleMoreButtonKeyDown}
        aria-haspopup="menu"
        aria-expanded={moreMenuOpen}
        aria-controls={moreMenuOpen ? moreMenuId : undefined}
        variant="secondary"
        size="xs"
        className="shrink-0 gap-1"
      >
        <svg aria-hidden="true" className="w-3.5 h-3.5 text-gray-300" fill="currentColor" viewBox="0 0 20 20">
          <path d="M6 10a2 2 0 11-4 0 2 2 0 014 0zM12 10a2 2 0 11-4 0 2 2 0 014 0zM16 12a2 2 0 100-4 2 2 0 000 4z" />
        </svg>
        <span>More</span>
      </Button>

      {moreMenuOpen && (
        <div
          ref={moreMenuRef}
          id={moreMenuId}
          role="menu"
          aria-labelledby={moreMenuButtonId}
          onKeyDown={handleMoreMenuKeyDown}
          className="absolute right-0 top-full mt-1.5 w-64 max-w-[calc(100vw-2rem)] rounded-md bg-gray-800 border border-gray-700 shadow-2xl py-1.5 z-20"
        >
          <div role="separator" className="border-t border-gray-700/80 my-1" />
          <Button
            role="menuitem"
            variant="ghost"
            size="bare"
            aria-disabled={flushDisabled ? 'true' : undefined}
            title={deleteLogsTitle}
            onClick={handleOpenDeleteLogs}
            className="w-full flex-col! items-start! justify-start! text-left px-3 py-2 rounded-none hover:bg-rose-950/50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-400 group"
          >
            <span className="block text-xs font-semibold text-rose-400 group-hover:text-rose-300">
              {flushing ? 'Deleting saved logs...' : 'Delete saved logs'}
            </span>
            <span className="block text-xs text-gray-400 mt-0.5 leading-snug">
              {deleteLogsHelperText}
            </span>
          </Button>
        </div>
      )}
    </div>
  )

  const logContent = (
    <div className={fullscreen ? 'flex-1 min-h-0 bg-gray-900 flex flex-col' : ''}>
      {exchangeLabel && (
        <div className="px-3 pt-2.5 pb-2 md:px-4 md:pt-3 border-b border-gray-700/70 flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <h2 className="text-sm font-semibold text-gray-100">Exchange Engine Logs</h2>
          <p className="text-xs text-gray-400">
            {pair
              ? pairScopeActive
                ? logs.length > 0
                  ? `Filtered to ${pair} (${scopedLogs.length} of ${logs.length} shared ${exchangeLabel} ${logs.length === 1 ? 'line' : 'lines'}) · Switch to All ${exchangeLabel} logs for untagged exchange events.`
                  : `Filtered to ${pair} — switch to All ${exchangeLabel} logs for untagged shared ${exchangeLabel} events.`
                : logs.length > 0
                  ? `Showing all ${exchangeLabel} logs, including untagged shared exchange events (${plural(logs.length, 'line')}).`
                  : `Shared stream across every ${exchangeLabel} pair and untagged exchange events.`
              : `Shared stream across every ${exchangeLabel} pair on this exchange.`}
          </p>
        </div>
      )}
      {/* Header bar */}
      <div className="bg-gray-800 border-b border-gray-700 p-2.5 space-y-2 md:space-y-0 md:px-4 md:py-2 md:flex md:items-center md:gap-2.5 md:flex-wrap">
        {isDesktop ? (
          <>
            {tailControl}
            {scopeControl}
            {searchControl}
            {errorsButton}
            {statusSection}
            {actionsSection}
          </>
        ) : (
          <>
            {/* Row 1 (mobile): Stream status & line count + Errors only, fullscreen Close, & Controls toggle */}
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
              {statusSection}

              <div className="flex flex-wrap items-center gap-1.5 ml-auto">
                {errorsButton}
                {showMobileCloseInHeader && fullscreenButton}
                <Button
                  ref={controlsToggleRef}
                  onClick={() => {
                    setMoreMenuOpen(false)
                    setMobileControlsOpen((prev) => !prev)
                  }}
                  aria-expanded={mobileControlsOpen}
                  aria-controls={mobileControlsId}
                  variant={mobileControlsOpen ? 'soft-primary' : 'secondary'}
                  size="xs"
                  className="shrink-0 gap-1"
                >
                  <span>Controls</span>
                  {activeMobileControlsCount > 0 && (
                    <span
                      data-testid="log-controls-badge"
                      aria-label={`${activeMobileControlsCount} active`}
                      className="inline-flex items-center justify-center rounded-full bg-blue-600/30 border border-blue-500/40 text-blue-300 px-1.5 py-0.5 text-2xs font-semibold leading-none"
                    >
                      {activeMobileControlsCount}
                    </span>
                  )}
                  <svg
                    aria-hidden="true"
                    className={`w-3.5 h-3.5 text-gray-400 transition-transform ${mobileControlsOpen ? 'rotate-180' : ''}`}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    viewBox="0 0 24 24"
                  >
                    <path d="M19 9l-7 7-7-7" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </Button>
              </div>
            </div>

            {/* Row 2 (mobile): Full-width 44px search input */}
            {searchControl}

            {/* Collapsible mobile Controls drawer */}
            <div
              id={mobileControlsId}
              hidden={!mobileControlsOpen}
              className={mobileControlsOpen ? 'flex flex-col gap-2 pt-2 border-t border-gray-700/70' : 'hidden'}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                {tailControl}
                {scopeControl}
              </div>

              {actionsSection}
            </div>
          </>
        )}
      </div>

      {/* Inline fullscreen feedback banner (toasts sit behind native <dialog>) */}
      {fullscreen && inlineFeedback && (
        <StatusAlert
          tone={inlineFeedback.type === 'error' ? 'error' : 'success'}
          size="compact"
          className="w-full rounded-none border-x-0 border-t-0 px-4 py-1.5 shrink-0"
          action={(
            <IconButton
              label="Dismiss notification"
              title="Dismiss notification"
              variant="quiet"
              size="xs"
              onClick={() => setInlineFeedback(null)}
              className={inlineFeedback.type === 'error'
                ? 'text-red-300 hover:text-red-100 shrink-0'
                : 'text-green-300 hover:text-green-100 shrink-0'}
            >
              ✕
            </IconButton>
          )}
        >
          {inlineFeedback.title} — {inlineFeedback.message}
        </StatusAlert>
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
              <span>
                {pairScopeActive && !normalizedQuery && !errorsOnly
                  ? `No ${pair} log lines in the current buffer. Untagged shared ${exchangeLabel ? `${exchangeLabel} ` : ''}events are hidden in pair-only view.`
                  : 'No log lines match the current filters.'}
              </span>
              <Button onClick={resetFilters} variant="secondary" size="xs">
                {pairScopeActive && !normalizedQuery && !errorsOnly
                  ? `Show all ${exchangeLabel ? `${exchangeLabel} ` : ''}logs`
                  : 'Reset filters'}
              </Button>
            </div>
          ) : wrapLines ? (
            <div className="relative w-full" style={{ height: totalHeight }}>
              <div
                ref={wrappedListRef}
                className="flex flex-col w-full"
                style={{ gap: ROW_GAP, transform: `translateY(${offsetY}px)` }}
              >
                {windowedLogs.map((entry) => <LogRow key={entry.id} entry={entry} wrap rowRef={measureRowRef} />)}
              </div>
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
      title={`Delete saved logs for ${serviceLabel}?`}
      description={
        <>
          This permanently removes active server log lines for{' '}
          <span className="font-medium text-gray-100">{serviceLabel}</span>. Removed lines cannot be recovered.
          Archived backups stay intact.
        </>
      }
      confirmLabel="Delete saved logs"
      busyLabel="Deleting saved logs..."
      onConfirm={handleConfirmFlush}
      onClose={() => setConfirmFlushProcess(null)}
      confirmDisabled={!connected || flushing}
      error={!connected ? 'Disconnected from the gateway. Reconnect before deleting saved logs.' : ''}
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
