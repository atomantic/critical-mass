import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { useRegimeEvents } from './useTradeEvents'
import { createFundStatusOwner, STOPPED_STATUS_FIELDS } from '../utils/regimeStatusSnapshot.mjs'

// A running engine emits on market ticks. A quiet stopped fund is left stopped.
export const STATUS_STALE_MS = 30000
export const STATUS_SILENCE_MESSAGE = `No status update in ${STATUS_STALE_MS / 1000}s · showing last known state`

const entries = new Map()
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
  return entry
}

// Compact gateway events and confirmed lifecycle actions can supersede a read.
export function updateFundStatus(exchange, pair, { regimeRunning, dryRun, lifecycle, engineDown = false }) {
  entries.get(fundKey(exchange, pair))?.owner.updateStatus(previous => {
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
  })
}

export function useFundStatus(exchange, pair) {
  const key = fundKey(exchange, pair)
  const entryRef = useRef(null)
  const lastSocket = useRef(null)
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
        entry.owner.dispose()
        entries.delete(key)
      })
    }
  }, [exchange, pair, key])

  const getSnapshot = useCallback(() =>
    exchange ? entries.get(key)?.view ?? EMPTY_VIEW : INACTIVE_VIEW, [exchange, key])
  const view = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const { status: socketStatus, statusSeq } = useRegimeEvents(exchange, pair, { enabled: Boolean(exchange), raw: true })

  useLayoutEffect(() => {
    const entry = entries.get(key)
    if (!entry || !socketStatus) return
    const received = statusSeq || socketStatus
    if (lastSocket.current?.entry === entry && lastSocket.current.received === received) return
    lastSocket.current = { entry, received }
    if (statusSeq ? statusSeq <= entry.owner.getSnapshot().seq : entry.socketStatus === socketStatus) return
    entry.socketStatus = socketStatus
    entry.owner.acceptSnapshot(socketStatus, statusSeq || undefined, { isSocket: true })
  }, [key, socketStatus, statusSeq, view])

  const reload = useCallback(options => {
    const entry = entries.get(key)
    if (entry && entryRef.current === entry) return entry.owner.retry(options)
  }, [key])
  return { ...view, reload }
}
