import RetryBanner from './ui/RetryBanner'
import { formatDateTime } from '../utils/format.mjs'
import Button from './ui/Button'
import ConfirmDialog from './ui/ConfirmDialog'
import { inputClassName } from './ui/FormControls'
import ModalDialog from './ui/ModalDialog'
import { memo, useState, useEffect, useRef, useId } from 'react'
import { useLogStream } from '../hooks/useLogStream'
import { useToast } from './useToast'
import { flushResultToast } from '../utils/flushResult.mjs'
import { plural } from '../utils/plural.mjs'

const TAIL_OPTIONS = [100, 250, 500, 1000, 2000]
const EXCHANGE_LABELS = { coinbase: 'Coinbase', gemini: 'Gemini', cryptocom: 'Crypto.com' }

// Streaming status as one { text, dotClass, textClass } triple, so the dot
// and label can never disagree on tone. `terminal` (from useLogStream) is
// set once the PM2 log child for this process stops on its own — a clean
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
  return (
    <div className="flex gap-2 hover:bg-gray-900/50">
      <span className="text-gray-400 shrink-0 select-none">{formatDateTime(entry.timestamp, 'logTime')}</span>
      <span className={entry.type === 'stderr' ? 'text-red-400' : 'text-gray-300'}>{entry.line}</span>
    </div>
  )
})

export default function LogViewer({ processName, exchange }) {
  const tailSelectId = useId()
  const [tailLines, setTailLines] = useState(500)
  const [fullscreen, setFullscreen] = useState(false)
  const [confirmFlushProcess, setConfirmFlushProcess] = useState(null)
  const { logs, subscribed, connected, error, clear, flush, flushing, flushResult, terminal, retry } = useLogStream(processName, { lines: tailLines })
  const { addToast } = useToast()
  const containerRef = useRef(null)
  const autoScrollRef = useRef(true)
  const fullscreenButtonRef = useRef(null)
  const wasFullscreenRef = useRef(false)

  // Fire exactly one toast per completed flush — success or failure — and
  // never for a duplicate/stale/disconnect-abandoned response (#451).
  useEffect(() => {
    if (!flushResult) return
    addToast(flushResultToast(flushResult, processName))
  }, [flushResult, processName, addToast])

  // Auto-scroll to bottom on new lines or fullscreen toggle (unless user scrolled up)
  useEffect(() => {
    const el = containerRef.current
    if (el && autoScrollRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [logs, fullscreen])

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
    autoScrollRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 50
  }

  const status = describeStatus(subscribed, terminal, error)
  const hasStreamError = Boolean(error) || (Boolean(terminal) && terminal.reason !== 'exited')
  const flushDisabled = flushing || !connected
  const flushTitle = !connected
    ? 'Reconnect to the gateway to flush logs'
    : flushing
      ? 'Log flush in progress'
      : `Permanently truncate saved logs for ${processName}`
  const confirmFlushOpen = confirmFlushProcess === processName
  const handleConfirmFlush = () => {
    setConfirmFlushProcess(null)
    flush()
  }
  const exchangeLabel = exchange ? (EXCHANGE_LABELS[exchange] || exchange) : null
  const logRegionLabel = exchangeLabel
    ? `${exchangeLabel} exchange engine log output`
    : 'Gateway log output'
  const fullscreenDialogLabel = exchangeLabel
    ? `${exchangeLabel} Exchange Engine Logs`
    : 'Gateway Logs'

  const logContent = (
    <div className={fullscreen ? 'flex-1 min-h-0 bg-gray-900 flex flex-col' : ''}>
      {exchangeLabel && (
        <div className="px-4 pt-3">
          <h2 className="text-sm font-semibold text-gray-100">Exchange Engine Logs</h2>
          <p className="text-xs text-gray-400">Shared stream across every {exchangeLabel} pair on this exchange.</p>
        </div>
      )}
      {/* Header bar */}
      <div className="flex items-center gap-3 px-4 py-2 bg-gray-800 border-b border-gray-700 flex-wrap">
        <div className="flex items-center gap-2">
          <label htmlFor={tailSelectId} className="text-xs text-gray-400">Tail:</label>
          <select
            id={tailSelectId}
            value={tailLines}
            onChange={(e) => setTailLines(Number(e.target.value))}
            className={inputClassName('compact')}
          >
            {TAIL_OPTIONS.map(n => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
        </div>

        <span className="text-xs text-gray-400">{plural(logs.length, 'line')}</span>

        <div className="flex items-center gap-2 ml-auto">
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
            onClick={clear}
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
      <div
        ref={containerRef}
        role="region"
        aria-label={logRegionLabel}
        tabIndex={0}
        onScroll={handleScroll}
        className={`${fullscreen ? 'flex-1 min-h-0' : 'h-128'} overflow-y-auto bg-gray-950 font-mono text-xs leading-5 p-3 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-400`}
      >
        {logs.length === 0 ? (
          <div className="text-gray-400 text-center py-8">
            {subscribed ? 'Waiting for log output...' : (error || terminal) ? status.text : exchangeLabel ? `Connecting to the shared ${exchangeLabel} exchange engine log...` : `Connecting to ${processName}...`}
          </div>
        ) : (
          logs.map((entry) => <LogRow key={entry.id} entry={entry} />)
        )}
      </div>
    </div>
  )

  const flushDialog = confirmFlushOpen && (
    <ConfirmDialog
      title={`Flush logs for ${processName}?`}
      description={
        <>
          This permanently truncates the saved PM2 log files for{' '}
          <span className="font-mono text-gray-100">{processName}</span>. Flushed logs cannot be recovered.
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
