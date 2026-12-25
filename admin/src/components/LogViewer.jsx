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
import { formatExchangeName } from './exchangeStyles'

const TAIL_OPTIONS = [100, 250, 500, 1000, 2000]
const TAIL_SELECT_OPTIONS = TAIL_OPTIONS.map((n) => ({ value: String(n), label: String(n) }))
const ROW_HEIGHT = 24
const ROW_GAP = 2
const ROW_STRIDE = ROW_HEIGHT + ROW_GAP
const OVERSCAN_ROWS = 12
const DEFAULT_VIEWPORT_HEIGHT = 512

// Streaming status as one { text, dotClass, textClass } triple, so the dot
// and label can never disagree on tone. `terminal` (from useLogStream) is
// set once the log stream child for this service stops on its own — a clean
// exit is a mild "Stopped", an error/crash reads as a red alert.
const describeStatus = (subscribed, terminal, error) => {
  if (subscribed) return { text: 'Streaming', dotClass: 'bg-green-500 animate-pulse', textClass: 'text-green-400' }
  if (error) return { text: `Error: ${error.message || 'stream failed'}`, dotClass: 'bg-red-500', textClass: 'text-red-400' }
  if (!terminal) return { text: 'Disconnected', dotClass: 'bg-gray-500', textClass: 'text-gray-400' }
  if (terminal.reason === 'exited') return { text: 'Stopped', dotClass: 'bg-yellow-500', textClass: 'text-yellow-400' }
  const text = terminal.reason === 'error'
    ? `Error: ${terminal.message || 'stream failed'}`
    : `Crashed${terminal.code != null ? ` (code ${terminal.code})` : ''}${terminal.signal ? ` (${terminal.signal})` : ''}`
  return { text, dotClass: 'bg-red-500', textClass: 'text-red-400' }
}

// Memoized so a row only re-renders when its own entry changes; log entries are
// immutable once buffered, so new lines don't touch existing rows.
const LogRow = memo(function LogRow({ entry }) {
  const isError = entry.type === 'stderr'
  return (
    <div
      data-log-row=""
      style={{ height: ROW_HEIGHT }}
      className={isError
        ? 'flex items-center gap-2 whitespace-nowrap bg-red-950/45 border-l-2 border-red-500 px-1.5 py-0.5 rounded-r-sm'
        : 'flex items-center gap-2 whitespace-nowrap px-1.5 py-0.5 rounded-sm hover:bg-gray-900/50'}
    >
      <span className={isError ? 'text-red-300 shrink-0 select-none' : 'text-gray-400 shrink-0 select-none'}>
        {entry.formattedTime ?? formatDateTime(entry.timestamp, 'logTime')}
      </span>
      <span className={isError ? 'text-red-200' : 'text-gray-300'}>{entry.line}</span>
    </div>
  )
})

export default function LogViewer({ processName, exchange }) {
  const tailSelectId = useId()
  const searchInputId = useId()
  const [tailLines, setTailLines] = useState(500)
  const [searchQuery, setSearchQuery] = useState('')
  const [errorsOnly, setErrorsOnly] = useState(false)
  const [scrollPaused, setScrollPaused] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [confirmFlushProcess, setConfirmFlushProcess] = useState(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_VIEWPORT_HEIGHT)
  const {
    logs,
    errorCount: streamErrorCount,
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
  const prevContainerRef = useRef(null)
  const autoScrollRef = useRef(true)
  const scrollTopRef = useRef(0)
  const fullscreenButtonRef = useRef(null)
  const wasFullscreenRef = useRef(false)

  const deferredSearchQuery = useDeferredValue(searchQuery)
  const normalizedQuery = deferredSearchQuery.trim().toLowerCase()
  const hasActiveFilter = Boolean(normalizedQuery) || errorsOnly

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
  const effectiveViewportHeight = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT
  const maxScrollTop = Math.max(0, totalHeight - effectiveViewportHeight)
  const effectiveScrollTop = !scrollPaused
    ? maxScrollTop
    : Math.min(Math.max(0, scrollTop), maxScrollTop)
  const startIndex = Math.max(0, Math.floor(effectiveScrollTop / ROW_STRIDE) - OVERSCAN_ROWS)
  const visibleCount = Math.ceil(effectiveViewportHeight / ROW_STRIDE) + OVERSCAN_ROWS * 2
  const endIndex = Math.min(visibleLogs.length, startIndex + visibleCount)
  const windowedLogs = visibleLogs.slice(startIndex, endIndex)
  const offsetY = startIndex * ROW_STRIDE

  // Track viewport height of the active scroll container (inline or fullscreen),
  // falling back to 512px when clientHeight is 0 (e.g. before layout or in jsdom).
  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return
    const updateViewportHeight = () => {
      const nextHeight = el.clientHeight > 0 ? el.clientHeight : DEFAULT_VIEWPORT_HEIGHT
      setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight))
    }
    updateViewportHeight()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(updateViewportHeight)
    observer.observe(el)
    return () => observer.disconnect()
  }, [fullscreen])

  // Fire exactly one toast per completed flush — success or failure — and
  // never for a duplicate/stale/disconnect-abandoned response (#451).
  useEffect(() => {
    if (!flushResult) return
    addToast(flushResultToast(flushResult, processName, exchange))
  }, [flushResult, processName, exchange, addToast])

  // Auto-scroll to bottom on new visible lines or fullscreen toggle (unless user scrolled up).
  // When toggling fullscreen while scroll-paused, containerRef remounts at scrollTop = 0, so
  // restore the clamped paused offset before paint so the mounted window stays in view.
  // If filtering, changing tail length, or toggling fullscreen shrinks the list so the
  // viewport is back within 50px of the bottom, resume auto-scroll so the paused pill never
  // stays stuck over a non-scrollable viewport.
  useLayoutEffect(() => {
    const el = containerRef.current
    const containerRemounted = prevContainerRef.current !== null && prevContainerRef.current !== el
    prevContainerRef.current = el
    if (!el) return
    if (autoScrollRef.current) {
      el.scrollTop = el.scrollHeight
      scrollTopRef.current = maxScrollTop
      setScrollTop((prev) => (prev === maxScrollTop ? prev : maxScrollTop))
      return
    }
    if (containerRemounted) {
      const restoredScrollTop = Math.min(Math.max(0, scrollTopRef.current), maxScrollTop)
      el.scrollTop = restoredScrollTop
      scrollTopRef.current = restoredScrollTop
      setScrollTop((prev) => (prev === restoredScrollTop ? prev : restoredScrollTop))
    }
    if (el.clientHeight > 0 && el.scrollHeight - el.scrollTop - el.clientHeight < 50) {
      autoScrollRef.current = true
      setScrollPaused(false)
      scrollTopRef.current = maxScrollTop
      setScrollTop((prev) => (prev === maxScrollTop ? prev : maxScrollTop))
    }
  }, [visibleLogs, fullscreen, maxScrollTop])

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
    const nextScrollTop = Math.min(Math.max(0, el.scrollTop), maxScrollTop)
    scrollTopRef.current = nextScrollTop
    setScrollTop((prev) => (prev === nextScrollTop ? prev : nextScrollTop))
  }

  const jumpToLatest = useCallback(() => {
    autoScrollRef.current = true
    setScrollPaused(false)
    const el = containerRef.current
    if (el) {
      el.scrollTop = el.scrollHeight
    }
    scrollTopRef.current = maxScrollTop
    setScrollTop((prev) => (prev === maxScrollTop ? prev : maxScrollTop))
  }, [maxScrollTop])

  const resetFilters = useCallback(() => {
    setSearchQuery('')
    setErrorsOnly(false)
  }, [])

  const handleClear = useCallback(() => {
    autoScrollRef.current = true
    scrollTopRef.current = 0
    setScrollPaused(false)
    setScrollTop(0)
    clear()
  }, [clear])

  const status = describeStatus(subscribed, terminal, error)
  const hasStreamError = Boolean(error) || (Boolean(terminal) && terminal.reason !== 'exited')
  const exchangeLabel = exchange ? formatExchangeName(exchange) : null
  const serviceLabel = formatLogServiceLabel(processName, exchange)
  const flushDisabled = flushing || !connected
  const flushTitle = !connected
    ? 'Reconnect to the gateway to flush logs'
    : flushing
      ? 'Log flush in progress'
      : `Permanently truncate saved service logs for ${serviceLabel}`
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
      addToast({
        type: 'success',
        title: 'Logs Copied',
        message: `Copied ${plural(visibleLogs.length, 'line')} from ${serviceLabel}`,
      })
    } catch (err) {
      addToast({
        type: 'error',
        title: 'Copy Failed',
        message: err?.message || `Failed to copy logs from ${serviceLabel}`,
      })
    }
  }, [visibleLogs, serviceLabel, addToast])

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
      <div className="flex items-center gap-2.5 px-4 py-2 bg-gray-800 border-b border-gray-700 flex-wrap">
        <div className="flex items-center gap-2.5 flex-wrap">
          <FormSelect
            id={tailSelectId}
            label="Tail:"
            layout="inline"
            density="compact"
            value={String(tailLines)}
            onChange={(value) => setTailLines(Number(value))}
            options={TAIL_SELECT_OPTIONS}
          />

          <div className="relative flex items-center">
            <svg
              aria-hidden="true"
              className="w-3.5 h-3.5 text-gray-400 absolute left-2.5 pointer-events-none"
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
              className="bg-gray-900 border border-gray-600 text-gray-100 placeholder-gray-400 text-xs rounded-sm pl-7 pr-7 py-1 w-44 focus:outline-hidden focus:border-blue-500 focus-visible:ring-2 focus-visible:ring-blue-400"
            />
            {searchQuery && (
              <Button
                variant="quiet-muted"
                size="inline"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute right-2"
              >
                <svg aria-hidden="true" className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth="2.5" viewBox="0 0 24 24">
                  <path d="M6 18L18 6M6 6l12 12" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </Button>
            )}
          </div>

          <Button
            onClick={() => setErrorsOnly((prev) => !prev)}
            aria-pressed={errorsOnly}
            variant={errorsOnly ? 'soft-danger' : 'secondary'}
            size="xs"
            className={errorsOnly ? 'border border-red-700/70' : ''}
          >
            Errors only ({errorCount})
          </Button>

          <span className="text-xs text-gray-400">
            {hasActiveFilter ? `${visibleLogs.length} of ${plural(logs.length, 'line')}` : plural(logs.length, 'line')}
          </span>
        </div>

        <div className="flex items-center gap-2 ml-auto flex-wrap">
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

          <Button
            onClick={handleCopy}
            disabled={visibleLogs.length === 0}
            variant="secondary"
            size="xs"
          >
            Copy
          </Button>

          <Button
            onClick={handleDownload}
            disabled={visibleLogs.length === 0}
            variant="secondary"
            size="xs"
          >
            Download
          </Button>

          <Button
            onClick={handleClear}
            variant="secondary" size="xs"
          >
            Clear
          </Button>

          <Button
            onClick={() => setConfirmFlushProcess(processName)}
            disabled={flushDisabled}
            title={flushTitle}
            variant="warning" size="xs"
          >
            {flushing ? 'Flushing...' : 'Flush'}
          </Button>

          <Button
            ref={fullscreen ? undefined : fullscreenButtonRef}
            data-dialog-initial-focus={fullscreen ? '' : undefined}
            onClick={() => setFullscreen(!fullscreen)}
            variant="secondary" size="xs"
          >
            {fullscreen ? 'Close' : 'Fullscreen'}
          </Button>
        </div>
      </div>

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
          ) : (
            <div className="relative min-w-full w-max" style={{ height: totalHeight }}>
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
            <span>Paused · Jump to latest</span>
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
          This permanently truncates the saved service logs for{' '}
          <span className="font-medium text-gray-100">{serviceLabel}</span>. Flushed logs cannot be recovered.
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
