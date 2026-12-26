import { useState, useEffect, useCallback, useRef } from 'react'
import { getRealtimeClient } from '../lib/realtime'
import { shouldAcceptFlushResult } from '../utils/flushResult.mjs'
import { formatDateTime } from '../utils/format.mjs'

const MAX_LINES = 2000
// Incoming lines are collected and flushed into React state at most once per
// window, so a burst (engine restart, error loop) costs one array copy and one
// render per tick instead of one per line.
const FLUSH_INTERVAL_MS = 100
const TIMESTAMP_CHARS = 12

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
  // Set once the current process's PM2 log child stops streaming on its own
  // (spawn error, clean exit, or crash) while the socket stays connected —
  // { reason: 'error' | 'exited' | 'crashed', message?, code?, signal? }.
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
  // The in-flight flush request (if any): { processName }. Cleared the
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

  useEffect(() => {
    if (!processName) return

    const socket = getRealtimeClient()

    const handleLine = (data) => {
      if (!data || data.processName !== processName) return
      nextIdRef.current += 1
      const formattedTime = formatDateTime(data.timestamp, 'logTime')
      const lineStr = typeof data.line === 'string' ? data.line : String(data.line ?? '')
      const totalChars = (formattedTime ? formattedTime.length : TIMESTAMP_CHARS) + lineStr.length
      if (totalChars > maxLineCharsRef.current) {
        maxLineCharsRef.current = totalChars
      }
      // Stable per-line id: the row key, so React keeps existing DOM rows
      // instead of re-rendering every row when the buffer shifts.
      pendingRef.current.push({
        id: nextIdRef.current,
        line: data.line,
        lineLower: lineStr.toLowerCase(),
        formattedTime,
        type: data.type,
        timestamp: data.timestamp,
      })
      if (flushTimerRef.current == null) {
        flushTimerRef.current = setTimeout(flushPending, FLUSH_INTERVAL_MS)
      }
    }

    const handleBatch = (data) => {
      if (!data || data.processName !== processName || !Array.isArray(data.lines) || data.lines.length === 0) return
      const formattedTime = formatDateTime(data.timestamp, 'logTime')
      const timeLen = formattedTime ? formattedTime.length : TIMESTAMP_CHARS
      for (const line of data.lines) {
        nextIdRef.current += 1
        const lineStr = typeof line === 'string' ? line : String(line ?? '')
        const totalChars = timeLen + lineStr.length
        if (totalChars > maxLineCharsRef.current) {
          maxLineCharsRef.current = totalChars
        }
        pendingRef.current.push({
          id: nextIdRef.current,
          line,
          lineLower: lineStr.toLowerCase(),
          formattedTime,
          type: data.type,
          timestamp: data.timestamp,
        })
      }
      if (flushTimerRef.current == null) {
        flushTimerRef.current = setTimeout(flushPending, FLUSH_INTERVAL_MS)
      }
    }

    const handleSubscribed = () => {
      setSubscribed(true)
      setError(null)
      setTerminal(null)
    }
    const handleUnsubscribed = () => setSubscribed(false)
    const handleError = (data) => {
      const message = typeof data?.error === 'string' && data.error.trim()
        ? data.error.trim()
        : 'Log stream request failed'
      console.error('Log stream error:', message)
      setSubscribed(false)
      setError({ message })
      if (pendingFlushRef.current) {
        pendingFlushRef.current = null
        setFlushing(false)
        setFlushResult({ success: false, reason: message })
      }
    }
    // The PM2 log child for the currently-selected process stopped on its
    // own — the socket is still connected, so stop claiming "Streaming" and
    // surface why instead of leaving the UI looking healthy indefinitely.
    const handleTerminal = (data) => {
      if (data.processName !== processName) return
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
    // drops the server-side PM2 tail without telling this hook — re-subscribe
    // whenever the client (re)connects, and stop claiming "Streaming" the
    // instant it disconnects.
    const handleConnect = () => {
      setConnected(true)
      setError(null)
      setTerminal(null)
      resetLogs()
      socket.emit('logs:subscribe', { processName, lines })
    }
    const handleDisconnect = () => {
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
      resetLogs()
      socket.emit('logs:subscribe', { processName, lines })
    }

    return () => {
      if (flushTimerRef.current != null) {
        clearTimeout(flushTimerRef.current)
        flushTimerRef.current = null
      }
      pendingRef.current = []
      socket.emit('logs:unsubscribe')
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
  }, [processName, lines, resetLogs, flushPending])

  const clear = useCallback(() => {
    resetLogs()
  }, [resetLogs])

  const flush = useCallback(() => {
    if (!processName || pendingFlushRef.current) return
    const socket = getRealtimeClient()
    // Disconnected: no 'logs:flushed' reply can arrive, so don't start a flush
    // that would leave the button stuck on "Flushing...".
    if (!socket.connected) return
    pendingFlushRef.current = { processName }
    setFlushing(true)
    setFlushResult(null)
    socket.emit('logs:flush', { processName })
  }, [processName])

  // Explicit retry (no auto-respawn loop): re-issues the same subscription,
  // which the server treats like any other resubscribe.
  const retry = useCallback(() => {
    if (!processName) return
    setError(null)
    setTerminal(null)
    const socket = getRealtimeClient()
    resetLogs()
    socket.emit('logs:subscribe', { processName, lines })
  }, [processName, lines, resetLogs])

  return { logs, errorCount, evictedCount, maxLineChars, subscribed, connected, error, clear, flush, flushing, flushResult, terminal, retry }
}
