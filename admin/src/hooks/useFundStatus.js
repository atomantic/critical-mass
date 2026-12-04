import { useCallback, useRef, useSyncExternalStore } from 'react'
import { getRealtimeClient } from '../lib/realtime'
import { createFundStatusOwner, STOPPED_STATUS_FIELDS } from '../utils/regimeStatusSnapshot.mjs'

// A running engine emits on market ticks. A quiet stopped fund is left stopped.
export const STATUS_STALE_MS = 30000
export const STATUS_SILENCE_MESSAGE = `No status update in ${STATUS_STALE_MS / 1000}s · showing last known state`

const entries = new Map()
const statusRoom = (exchange, pair) => pair
  ? `regime:status:${encodeURIComponent(exchange)}:${encodeURIComponent(pair)}`
  : 'regime:status:all'
const fundKey = (exchange, pair) => JSON.stringify([exchange, pair || ''])
const EMPTY_VIEW = Object.freeze({ status: null, loading: true, error: null, stale: false, unreachable: false, socketStatus: null })
const INACTIVE_VIEW = Object.freeze({ ...EMPTY_VIEW, loading: false })

function createEntry(exchange, pair) {
  const listeners = new Set()
  const entry = { listeners, view: { ...EMPTY_VIEW }, socketStatus: null }
  entry.owner = createFundStatusOwner({
    exchange,
    pair,
    staleMs: STATUS_STALE_MS,
    onUpdate: ({ status, probeError, isStale }) => {
      entry.view = {
        status,
        socketStatus: entry.socketStatus,
        loading: !status && !probeError,
        error: probeError,
        stale: isStale,
        unreachable: Boolean(status?.engineDown || probeError),
      }
      for (const listener of listeners) listener()
    },
  })

  // The entry owns the socket subscription, so each push reaches the owner once
  // and each consumer renders once, through the store notification.
  const socket = getRealtimeClient()
  const room = statusRoom(exchange, pair)
  const handleStatus = (data) => {
    if (!data?.status || data.exchange !== exchange) return
    if (pair && data.pair && data.pair !== pair) return
    entry.socketStatus = data.status
    entry.owner.acceptSnapshot(data.status, undefined, { isSocket: true })
  }
  socket.on('regime:status', handleStatus)
  socket.subscribe(room)
  entry.release = () => {
    socket.off('regime:status', handleStatus)
    socket.unsubscribe(room)
  }
  return entry
}

// Next status after a compact gateway event or confirmed lifecycle action.
export function applyStatusPatch(previous, { regimeRunning, dryRun, lifecycle, engineDown = false }) {
  const isRunning = !engineDown && (regimeRunning ?? previous?.isRunning ?? false)
  const next = isRunning ? { ...previous } : Object.fromEntries(
    STOPPED_STATUS_FIELDS.filter(field => previous && field in previous).map(field => [field, previous[field]]),
  )
  if (lifecycle) next.lifecycle = { ...next.lifecycle, lifecycle }
  if (dryRun != null) next.isDryRun = dryRun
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

export function useFundStatus(exchange, pair) {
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
    return () => {
      entry.listeners.delete(listener)
      if (entryRef.current === entry) entryRef.current = null
      // Let a same-commit tab swap or Strict Mode replay attach before aborting.
      queueMicrotask(() => {
        if (entry.listeners.size || entries.get(key) !== entry) return
        entry.release()
        entry.owner.dispose()
        entries.delete(key)
      })
    }
  }, [exchange, pair, key])

  const getSnapshot = useCallback(() =>
    exchange ? entries.get(key)?.view ?? EMPTY_VIEW : INACTIVE_VIEW, [exchange, key])
  const view = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const reload = useCallback(options => {
    const entry = entries.get(key)
    if (entry && entryRef.current === entry) return entry.owner.retry(options)
  }, [key])
  return { ...view, reload }
}
