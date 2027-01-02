import { useState, useEffect, useCallback, useRef } from 'react'
import { getRealtimeClient } from '../lib/realtime'
import { shouldAcceptFlushResult } from '../utils/flushResult.mjs'
import { classifyLogError, matchesActiveSubscription } from '../utils/logStreamEvent.mjs'
import { formatDateTime } from '../utils/format.mjs'

const MAX_LINES = 2000
// Incoming lines are collected and flushed into React state at most once per
// window, so a burst (engine restart, error loop) costs one array copy and one
// render per tick instead of one per line.
const FLUSH_INTERVAL_MS = 100
const TIMESTAMP_CHARS = 12
// Shared monotonic token counters surviving hook remounts on the singleton
// realtime connection, so returning to the same process never reuses an
// earlier subscriptionId or requestId that may still have delayed frames
// in flight on the socket.
let nextSubscriptionId = 0
let nextFlushRequestId = 0

export function useLogStream(processName, { lines = 500 } = {}) {
  const [logs, setLogs] = useState([])
  const [errorCount, setErrorCount] = useState(0)
  const [evictedCount, setEvictedCount] = useState(0)
  const [maxLineChars, setMaxLineChars] = useState(0)
  const [subscribed, setSubscribed] = useState(false)
  const [connected, setConnected] = useState(false)
  const [error, setError] = useState(null)
  const [flushing, setFlushing] = useState(false)
  // Latest completed flush outcome — { success, reason? } — one new object
  // per completion, consumed by LogViewer to fire exactly one toast (#451).
  const [flushResult, setFlushResult] = useState(null)
  // Set once the current process's log stream ends on its own (the gateway
  // cannot read the log files) while the socket stays connected —
  // { reason: 'error', message }.
  const [terminal, setTerminal] = useState(null)
  const logsRef = useRef([])
  const errorCountRef = useRef(0)
  const evictedCountRef = useRef(0)
  const maxLineCharsRef = useRef(0)
  const flushedMaxLineCharsRef = useRef(0)
  // Lines received since the last flush, plus the pending flush timer. Both are
  // dropped by resetLogs so a reset can never be followed by stale lines.
  const pendingRef = useRef([])
  const flushTimerRef = useRef(null)
  const nextIdRef = useRef(0)
  // Active subscription generation: { processName, subscriptionId }.
  const activeSubscriptionRef = useRef(null)
  // The in-flight flush request (if any): { processName, requestId }. Cleared the
  // instant it settles — success, failure, disconnect, or a process switch —
  // so a duplicate or stale 'logs:flushed' can never be double-applied or
  // applied to the wrong process.
  const pendingFlushRef = useRef(null)

  // Drop buffered and pending lines and any scheduled flush. Used by clear,
  // resubscribe, reconnect and retry.
  const resetLogs = useCallback(() => {
    if (flushTimerRef.current != null) {
      clearTimeout(flushTimerRef.current)
      flushTimerRef.current = null
    }
    pendingRef.current = []
    logsRef.current = []
    errorCountRef.current = 0
    evictedCountRef.current = 0
    maxLineCharsRef.current = 0
    flushedMaxLineCharsRef.current = 0
    setLogs([])
    setErrorCount(0)
    setEvictedCount(0)
    setMaxLineChars(0)
  }, [])

  const flushPending = useCallback(() => {
    flushTimerRef.current = null
    const pending = pendingRef.current
    if (pending.length === 0) return
    pendingRef.current = []

    let deltaErrors = 0
    for (let i = 0; i < pending.length; i += 1) {
      if (pending[i].type === 'stderr') deltaErrors += 1
    }

    const combined = logsRef.current.concat(pending)
    if (combined.length > MAX_LINES) {
      const evictCount = combined.length - MAX_LINES
      for (let i = 0; i < evictCount; i += 1) {
        if (combined[i].type === 'stderr') deltaErrors -= 1
      }
      logsRef.current = combined.slice(evictCount)
      evictedCountRef.current += evictCount
      setEvictedCount(evictedCountRef.current)
    } else {
      logsRef.current = combined
    }

    if (deltaErrors !== 0) {
      errorCountRef.current += deltaErrors
      setErrorCount(errorCountRef.current)
    }
    if (maxLineCharsRef.current !== flushedMaxLineCharsRef.current) {
      flushedMaxLineCharsRef.current = maxLineCharsRef.current
      setMaxLineChars(maxLineCharsRef.current)
    }
    setLogs(logsRef.current)
  }, [])

  const issueSubscribe = useCallback((socket, targetProcessName, targetLines) => {
    nextSubscriptionId += 1
    const subscriptionId = nextSubscriptionId
    activeSubscriptionRef.current = { processName: targetProcessName, subscriptionId }
    resetLogs()
    socket.emit('logs:subscribe', { processName: targetProcessName, lines: targetLines, subscriptionId })
    return subscriptionId
  }, [resetLogs])

  useEffect(() => {
    if (!processName) return

    const socket = getRealtimeClient()

    const enqueueLines = (batchLines, type, timestamp) => {
      if (batchLines.length === 0) return
      const formattedTime = formatDateTime(timestamp, 'logTime')
      const timeLen = formattedTime ? formattedTime.length : TIMESTAMP_CHARS
      for (const line of batchLines) {
        nextIdRef.current += 1
        const lineStr = typeof line === 'string' ? line : String(line ?? '')
        const totalChars = timeLen + lineStr.length
        if (totalChars > maxLineCharsRef.current) {
          maxLineCharsRef.current = totalChars
        }
        // Stable per-line id: the row key, so React keeps existing DOM rows
        // instead of re-rendering every row when the buffer shifts.
        pendingRef.current.push({
          id: nextIdRef.current,
          line,
          lineLower: lineStr.toLowerCase(),
          formattedTime,
          type,
          timestamp,
        })
      }
      if (flushTimerRef.current == null) {
        flushTimerRef.current = setTimeout(flushPending, FLUSH_INTERVAL_MS)
      }
    }

    const handleLine = (data) => {
      if (!matchesActiveSubscription(activeSubscriptionRef.current, data)) return
      enqueueLines([data.line], data.type, data.timestamp)
    }

    const handleBatch = (data) => {
      if (!matchesActiveSubscription(activeSubscriptionRef.current, data) || !Array.isArray(data.lines) || data.lines.length === 0) return
      enqueueLines(data.lines, data.type, data.timestamp)
    }

    const handleSubscribed = (data) => {
      if (!matchesActiveSubscription(activeSubscriptionRef.current, data)) return
      setSubscribed(true)
      setError(null)
      setTerminal(null)
    }
    const handleUnsubscribed = (data) => {
      if (!matchesActiveSubscription(activeSubscriptionRef.current, data)) return
      setSubscribed(false)
    }
    const handleError = (data) => {
      const target = classifyLogError(activeSubscriptionRef.current, pendingFlushRef.current, data, processName)
      if (target === 'ignore') return
      const message = typeof data?.error === 'string' && data.error.trim()
        ? data.error.trim()
        : 'Log stream request failed'
      console.error('Log stream error:', message)
      if (target === 'flush') {
        pendingFlushRef.current = null
        setFlushing(false)
        setFlushResult({ success: false, reason: message })
        return
      }
      setSubscribed(false)
      setError({ message })
    }
    // The log stream for the currently-selected process ended on its
    // own — the socket is still connected, so stop claiming "Streaming" and
    // surface why instead of leaving the UI looking healthy indefinitely.
    const handleTerminal = (data) => {
      if (!matchesActiveSubscription(activeSubscriptionRef.current, data)) return
      setSubscribed(false)
      setError(null)
      setTerminal({ reason: data.reason, message: data.message, code: data.code, signal: data.signal })
    }
    const handleFlushed = (data) => {
      if (!shouldAcceptFlushResult(pendingFlushRef.current, data, processName)) return
      pendingFlushRef.current = null
      setFlushing(false)
      setFlushResult({ success: data.success, reason: data.reason })
    }
    // On the shared connection, a reconnect (gateway restart, network blip)
    // drops the server-side log tail without telling this hook — re-subscribe
    // whenever the client (re)connects, and stop claiming "Streaming" the
    // instant it disconnects.
    const handleConnect = () => {
      setConnected(true)
      setError(null)
      setTerminal(null)
      issueSubscribe(socket, processName, lines)
    }
    const handleDisconnect = () => {
      activeSubscriptionRef.current = null
      setConnected(false)
      setSubscribed(false)
      setError(null)
      setTerminal(null)
      // A flush in flight when the socket drops never gets its 'logs:flushed'
      // response — settle it as a failure instead of leaving the button
      // stuck on "Flushing..." forever or silently doing nothing.
      if (pendingFlushRef.current) {
        pendingFlushRef.current = null
        setFlushing(false)
        setFlushResult({ success: false, reason: 'disconnected' })
      }
    }

    socket.on('logs:batch', handleBatch)
    socket.on('logs:line', handleLine)
    socket.on('logs:subscribed', handleSubscribed)
    socket.on('logs:unsubscribed', handleUnsubscribed)
    socket.on('logs:error', handleError)
    socket.on('logs:terminal', handleTerminal)
    socket.on('logs:flushed', handleFlushed)
    socket.on('connect', handleConnect)
    socket.on('disconnect', handleDisconnect)

    setConnected(socket.connected)
    if (socket.connected) {
      issueSubscribe(socket, processName, lines)
    } else {
      activeSubscriptionRef.current = null
    }

    return () => {
      if (flushTimerRef.current != null) {
        clearTimeout(flushTimerRef.current)
        flushTimerRef.current = null
      }
      pendingRef.current = []
      const previous = activeSubscriptionRef.current
      activeSubscriptionRef.current = null
      if (previous) {
        socket.emit('logs:unsubscribe', { processName: previous.processName, subscriptionId: previous.subscriptionId })
      }
      socket.off('logs:batch', handleBatch)
      socket.off('logs:line', handleLine)
      socket.off('logs:subscribed', handleSubscribed)
      socket.off('logs:unsubscribed', handleUnsubscribed)
      socket.off('logs:error', handleError)
      socket.off('logs:terminal', handleTerminal)
      socket.off('logs:flushed', handleFlushed)
      socket.off('connect', handleConnect)
      socket.off('disconnect', handleDisconnect)
      setConnected(false)
      setSubscribed(false)
      setError(null)
      setTerminal(null)
      // Switching processes (or unmounting) mid-flush: drop the pending
      // request silently — no completion event means no toast — rather than
      // leaving the button stuck on "Flushing..." for whichever process is
      // now selected.
      pendingFlushRef.current = null
      setFlushing(false)
      // A completed flush result belongs to the process it was for; drop it
      // so switching processes never re-fires the previous toast.
      setFlushResult(null)
    }
  }, [processName, lines, issueSubscribe, flushPending])

  const clear = useCallback(() => {
    resetLogs()
  }, [resetLogs])

  const flush = useCallback(() => {
    if (!processName || pendingFlushRef.current) return
    const socket = getRealtimeClient()
    // Disconnected: no 'logs:flushed' reply can arrive, so don't start a flush
    // that would leave the button stuck on "Flushing...".
    if (!socket.connected) return
    nextFlushRequestId += 1
    const requestId = nextFlushRequestId
    pendingFlushRef.current = { processName, requestId }
    setFlushing(true)
    setFlushResult(null)
    socket.emit('logs:flush', { processName, requestId })
  }, [processName])

  // Explicit retry (no auto-respawn loop): re-issues the same subscription,
  // which the server treats like any other resubscribe.
  const retry = useCallback(() => {
    if (!processName) return
    setError(null)
    setTerminal(null)
    const socket = getRealtimeClient()
    issueSubscribe(socket, processName, lines)
  }, [processName, lines, issueSubscribe])

  return { logs, errorCount, evictedCount, maxLineChars, subscribed, connected, error, clear, flush, flushing, flushResult, terminal, retry }
}
