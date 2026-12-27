import { useEffect, useRef } from 'react'
import { getRealtimeClient, subscribeToReconnect } from '../lib/realtime'

/**
 * Re-read data when the gateway says it changed, instead of on a timer (#1880).
 *
 * `onRefresh` runs when any of `events` arrives (at most once per
 * `minIntervalMs`, with a trailing run so the last change is never dropped)
 * and when the socket reconnects while visible. While the tab is hidden,
 * matching events and disconnects/reconnects mark the hook dirty and skip
 * `onRefresh`; returning to visible runs one coalesced catch-up. By default
 * (`refreshOnFocus = true`), returning to visible always refreshes so callers
 * without complete event coverage (such as settings pages) stay fresh across
 * tabs. Callers with complete event coverage can pass `refreshOnFocus: false`
 * to skip clean focus switches unless dirty or disconnected. All triggers share
 * the interval. The caller owns the first read; `rooms` are subscribed for the
 * hook's lifetime. An optional `filter(payload)` drops events for other funds.
 * Callbacks are read through refs, so only the lists and options restart it.
 */
function useRealtimeRefresh({
  events = [],
  rooms = [],
  enabled = true,
  minIntervalMs = 0,
  refreshOnFocus = true,
  filter,
  onRefresh,
}) {
  const refreshRef = useRef(onRefresh)
  const filterRef = useRef(filter)
  refreshRef.current = onRefresh
  filterRef.current = filter
  const eventKey = events.join('|')
  const roomKey = rooms.join('|')

  useEffect(() => {
    if (!enabled) return undefined
    const socket = getRealtimeClient()
    const eventNames = eventKey ? eventKey.split('|') : []
    const roomNames = roomKey ? roomKey.split('|') : []
    // The caller's first read happens at mount, so it counts against the interval.
    let lastRun = Date.now()
    let timer = null
    let dirty = false
    const markDirty = () => {
      clearTimeout(timer)
      timer = null
      dirty = true
    }
    const run = () => {
      clearTimeout(timer)
      timer = null
      if (document.visibilityState === 'hidden') {
        dirty = true
        return
      }
      dirty = false
      lastRun = Date.now()
      refreshRef.current?.()
    }
    const schedule = () => {
      if (document.visibilityState === 'hidden') {
        markDirty()
        return
      }
      const wait = lastRun + minIntervalMs - Date.now()
      if (wait <= 0) run()
      else if (!timer) timer = setTimeout(run, wait)
    }
    const onEvent = (payload) => {
      if (filterRef.current && !filterRef.current(payload)) return
      schedule()
    }
    const handleDisconnect = () => {
      if (document.visibilityState === 'hidden') markDirty()
    }
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (timer) markDirty()
        return
      }
      if (document.visibilityState === 'visible' && (refreshOnFocus || dirty || !socket.connected)) {
        schedule()
      }
    }
    for (const name of eventNames) socket.on(name, onEvent)
    for (const room of roomNames) socket.subscribe(room)
    socket.on('disconnect', handleDisconnect)
    const stopReconnect = subscribeToReconnect(socket, schedule)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      clearTimeout(timer)
      for (const name of eventNames) socket.off(name, onEvent)
      for (const room of roomNames) socket.unsubscribe(room)
      socket.off('disconnect', handleDisconnect)
      stopReconnect()
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [eventKey, roomKey, enabled, minIntervalMs, refreshOnFocus])
}

export default useRealtimeRefresh
