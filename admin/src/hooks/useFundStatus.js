import { useCallback, useRef, useSyncExternalStore } from 'react'
import { getRealtimeClient } from '../lib/realtime'
import { createFundStatusOwner, STOPPED_STATUS_FIELDS } from '../utils/regimeStatusSnapshot.mjs'

// A running engine emits on market ticks. A quiet stopped fund is left stopped.
export const STATUS_STALE_MS = 30000
export const STATUS_SILENCE_MESSAGE = `No status update in ${STATUS_STALE_MS / 1000}s · showing last known state`

const entries = new Map()
let activeStreams = 0
const statusRoom = (exchange, pair) => pair
  ? `regime:status:${encodeURIComponent(exchange)}:${encodeURIComponent(pair)}`
  : 'regime:status:all'
const fundKey = (exchange, pair) => JSON.stringify([exchange, pair || ''])
const EMPTY_VIEW = Object.freeze({ status: null, loading: true, error: null, stale: false, unreachable: false, socketStatus: null })
const INACTIVE_VIEW = Object.freeze({ ...EMPTY_VIEW, loading: false })
const EMPTY_HEADER = Object.freeze({ hasStatus: false, isRunning: null, isDryRun: null, lifecycle: null, engineDown: false, statusSilent: false, marketStale: false, error: null, positionCoverage: null, fillDrift: null, startState: null })
const readView = entry => entry?.view ?? EMPTY_VIEW
const readHeader = entry => entry?.header ?? EMPTY_HEADER

function dispatchStatus(data) {
  if (!data?.status) return
  // The gateway only delivers statuses with a pair to fund-specific rooms.
  const scoped = entries.get(fundKey(data.exchange, data.pair))
  const exchangeWide = data.pair ? entries.get(fundKey(data.exchange)) : null
  if (scoped?.closeStream) scoped.acceptSocketStatus(data.status)
  if (exchangeWide?.closeStream) exchangeWide.acceptSocketStatus(data.status)
}

function createEntry(exchange, pair) {
  const listeners = new Set()
  const entry = { listeners, streamListeners: new Set(), view: EMPTY_VIEW, header: EMPTY_HEADER, socketStatus: null }
  entry.owner = createFundStatusOwner({
    exchange,
    pair,
    staleMs: STATUS_STALE_MS,
    watch: false,
    onUpdate: ({ status, probeError, isStale, priceStale, isSilent, startup }) => {
      const header = {
        hasStatus: Boolean(status),
        isRunning: status?.isRunning ?? null,
        // null means unknown: a patch can arrive before the first full read.
        isDryRun: status?.isDryRun ?? null,
        lifecycle: status?.lifecycle?.lifecycle || 'active',
        engineDown: Boolean(status?.engineDown),
        statusSilent: isSilent,
        marketStale: Boolean(status?.engineDown && status?.market?.stale),
        error: probeError,
        positionCoverage: status?.positionCoverage ?? null,
        fillDrift: status?.fillDrift ?? null,
        startState: startup?.state ?? null,
      }
      // Price ticks update dashboard data without changing the shell snapshot.
      if (Object.keys(header).some(key => entry.header[key] !== header[key])) entry.header = header
      entry.view = {
        status,
        socketStatus: entry.socketStatus,
        loading: !status && !probeError,
        error: probeError,
        stale: isStale,
        priceStale,
        // A reply that says why the fund is down is not an unreachable engine.
        unreachable: Boolean(status?.engineDown || isSilent || (!status && probeError && !startup)),
        startup,
      }
      for (const listener of listeners) listener()
    },
  })

  // Live views share the stream and its silence watchdog. Header-only views
  // follow compact state events, including the gateway's engine-down notice.
  entry.acceptSocketStatus = status => {
    entry.socketStatus = status
    entry.owner.acceptSnapshot(status, undefined, { isSocket: true })
  }
  entry.openStream = () => {
    if (entry.closeStream) return
    const socket = getRealtimeClient()
    const room = statusRoom(exchange, pair)
    if (activeStreams++ === 0) socket.on('regime:status', dispatchStatus)
    socket.subscribe(room)
    entry.owner.setWatchdogEnabled(true)
    entry.closeStream = () => {
      if (--activeStreams === 0) socket.off('regime:status', dispatchStatus)
      socket.unsubscribe(room)
      entry.closeStream = null
      entry.owner.setWatchdogEnabled(false)
    }
  }
  return entry
}

// Next status after a compact gateway event or confirmed lifecycle action.
function applyStatusPatch(previous, { regimeRunning, dryRun, lifecycle, engineDown = false, startup }) {
  const isRunning = !engineDown && (regimeRunning ?? previous?.isRunning ?? false)
  const next = isRunning ? { ...previous } : Object.fromEntries(
    STOPPED_STATUS_FIELDS.filter(field => previous && field in previous).map(field => [field, previous[field]]),
  )
  if (lifecycle) next.lifecycle = { ...next.lifecycle, lifecycle }
  if (dryRun != null) next.isDryRun = dryRun
  // Only a stopped fund has a pending start; omitted keeps the last known one.
  if (isRunning || startup === null) delete next.startup
  else if (startup) next.startup = startup
  next.isRunning = isRunning
  next.engineDown = engineDown
  if (engineDown) next.health = { mode: 'ENGINE_DOWN' }
  else if (next.health?.mode === 'ENGINE_DOWN') delete next.health
  return next
}

// Compact gateway events and confirmed lifecycle actions can supersede a read.
export function updateFundStatus(exchange, pair, patch) {
  entries.get(fundKey(exchange, pair))?.owner.updateStatus(previous => applyStatusPatch(previous, patch))
}

function useFundStatusView(exchange, pair, read, stream) {
  const key = fundKey(exchange, pair)
  const entryRef = useRef(null)
  const subscribe = useCallback(listener => {
    if (!exchange) return () => {}
    let entry = entries.get(key)
    if (!entry) {
      entry = createEntry(exchange, pair)
      entries.set(key, entry)
      entry.owner.probe()
    }
    entryRef.current = entry
    entry.listeners.add(listener)
    if (stream) {
      entry.streamListeners.add(listener)
      entry.openStream()
    }
    return () => {
      entry.listeners.delete(listener)
      entry.streamListeners.delete(listener)
      if (entryRef.current === entry) entryRef.current = null
      // Let a same-commit tab swap or Strict Mode replay attach before aborting.
      queueMicrotask(() => {
        if (entries.get(key) !== entry) return
        if (!entry.streamListeners.size) entry.closeStream?.()
        if (entry.listeners.size) return
        entry.owner.dispose()
        entries.delete(key)
      })
    }
  }, [exchange, pair, key, stream])

  const getSnapshot = useCallback(() =>
    exchange ? read(entries.get(key)) : read === readHeader ? EMPTY_HEADER : INACTIVE_VIEW, [exchange, key, read])
  const view = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const reload = useCallback(options => {
    const entry = entries.get(key)
    if (entry && entryRef.current === entry) return entry.owner.retry(options)
  }, [key])
  return { view, reload }
}

export function useFundStatus(exchange, pair) {
  const { view, reload } = useFundStatusView(exchange, pair, readView, true)
  return { ...view, reload }
}

export function useFundHeaderStatus(exchange, pair) {
  const { view: header, reload } = useFundStatusView(exchange, pair, readHeader, false)
  return { header, reload }
}
