import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getRealtimeClient, subscribeToReconnect } from '../lib/realtime'
import { apiGet } from '../utils/apiClient'
import { freshness, mergeByT } from '../utils/btcSeconds.mjs'
import { useVisibleInterval } from './useVisibleInterval'

const CLOCK_INTERVAL_MS = 500
const READ_TIMEOUT_MS = 10_000
const RETRY_MS = 5_000
const EMPTY_DIRTY = { full: false, minT: null, maxT: null }
const FULL_DIRTY = { full: true, minT: null, maxT: null }
const EMPTY = { bars: [], index: [], status: null, receivedAt: 0, dirty: FULL_DIRTY }

function dirtyBounds(bars, index, cutoff) {
  let minT = Infinity
  let maxT = -Infinity
  for (let i = 0; i < bars.length; i++) {
    const t = bars[i].t
    if (t < cutoff) continue
    if (t < minT) minT = t
    if (t > maxT) maxT = t
  }
  for (let i = 0; i < index.length; i++) {
    const t = index[i].t
    if (t < cutoff) continue
    if (t < minT) minT = t
    if (t > maxT) maxT = t
  }
  return minT === Infinity ? EMPTY_DIRTY : { full: false, minT, maxT }
}

function mergeDirty(prevDirty, nextDirty) {
  if (!prevDirty) return nextDirty
  if (!nextDirty) return prevDirty
  if (prevDirty.full || nextDirty.full) return FULL_DIRTY
  if (prevDirty.minT == null) return nextDirty
  if (nextDirty.minT == null) return prevDirty
  return {
    full: false,
    minT: Math.min(prevDirty.minT, nextDirty.minT),
    maxT: Math.max(prevDirty.maxT, nextDirty.maxT),
  }
}

function ageAt(status, receivedAt, now, source) {
  if (!status || source?.lastEventAt == null) return null
  const elapsed = Math.max(0, now - receivedAt)
  return Math.max(0, status.now - source.lastEventAt + elapsed)
}

function shouldCommitClock(data, committedAt, now, slotMs) {
  if (slotMs == null) return true
  const { status, receivedAt } = data
  if (!status) return false
  const prevNow = status.now + Math.max(0, committedAt - receivedAt)
  const nextNow = status.now + Math.max(0, now - receivedAt)
  if (Math.floor(nextNow / slotMs) !== Math.floor(prevNow / slotMs)) return true
  if (freshness(ageAt(status, receivedAt, now, status.coinbase))
    !== freshness(ageAt(status, receivedAt, committedAt, status.coinbase))) return true
  if (freshness(ageAt(status, receivedAt, now, status.index))
    !== freshness(ageAt(status, receivedAt, committedAt, status.index))) return true
  return false
}

// Live BTC 1s bars and index values for the last `rangeSeconds`.
//
// Ages come from the gateway's clock at receipt plus time elapsed here since, so a
// wrong browser clock cannot make a stalled feed look live, and the ages keep growing
// when updates stop. When `slotMs` is provided, clock-only ticks notify `clock`
// subscribers without re-rendering the caller until a slot boundary or freshness
// state transition occurs.
export default function useBtcSeconds(rangeSeconds, { slotMs = null } = {}) {
  const [data, setData] = useState(EMPTY)
  const [error, setError] = useState(null)
  const [elapsedAt, setElapsedAt] = useState(() => performance.now())
  const readRef = useRef(null)
  const retry = useCallback(() => {
    readRef.current?.()
  }, [])

  const clockRef = useRef(null)
  if (!clockRef.current) {
    clockRef.current = {
      data: EMPTY,
      committedAt: elapsedAt,
      clockAt: elapsedAt,
      slotMs,
      listeners: new Set(),
    }
  }
  clockRef.current.data = data
  clockRef.current.committedAt = elapsedAt
  clockRef.current.clockAt = Math.max(clockRef.current.clockAt, elapsedAt)
  clockRef.current.slotMs = slotMs

  const clock = useMemo(() => ({
    subscribe(listener) {
      clockRef.current.listeners.add(listener)
      return () => clockRef.current.listeners.delete(listener)
    },
    getCoinbaseAge() {
      const { data: current, clockAt } = clockRef.current
      return ageAt(current.status, current.receivedAt, clockAt, current.status?.coinbase)
    },
  }), [])

  useVisibleInterval(() => {
    const now = performance.now()
    const state = clockRef.current
    state.clockAt = now
    for (const listener of state.listeners) listener()
    if (shouldCommitClock(state.data, state.committedAt, now, state.slotMs)) {
      state.committedAt = now
      setElapsedAt(now)
    }
  }, CLOCK_INTERVAL_MS)

  useEffect(() => {
    const socket = getRealtimeClient()
    let request = 0
    let retryTimer = null
    let abortRead = null
    // Seconds pushed since the pending read began: newer than that read's snapshot.
    let pushed = null

    const apply = ({ bars, index, status }, receivedAt, isRead = false) => {
      const now = performance.now()
      clockRef.current.clockAt = now
      clockRef.current.committedAt = now
      setElapsedAt(now)
      setData((prev) => {
        // A read overtaken by a push must not put an older clock back.
        const newer = !isRead || !prev.status || status.now >= prev.status.now
        const current = newer ? { status, receivedAt } : { status: prev.status, receivedAt: prev.receivedAt }
        const cutoff = current.status.now - rangeSeconds * 1000
        const nextBars = mergeByT(prev.bars, bars, cutoff)
        const nextIndex = mergeByT(prev.index, index, cutoff)
        const batched = prev !== clockRef.current.data
        const nextDirty = isRead ? FULL_DIRTY : dirtyBounds(bars, index, cutoff)
        const dirty = batched ? mergeDirty(prev.dirty, nextDirty) : nextDirty
        return { bars: nextBars, index: nextIndex, ...current, dirty }
      })
    }
    const onUpdate = (update) => {
      if (!update?.status || !Array.isArray(update.bars) || !Array.isArray(update.index)) return
      if (pushed) {
        for (const { t } of update.bars) pushed.bars.add(t)
        for (const { t } of update.index) pushed.index.add(t)
      }
      apply(update, performance.now())
    }
    const read = async () => {
      const mine = ++request
      clearTimeout(retryTimer)
      abortRead?.abort()
      const controller = new AbortController()
      abortRead = controller
      const timeout = setTimeout(() => controller.abort(), READ_TIMEOUT_MS)
      const overtaking = { bars: new Set(), index: new Set() }
      pushed = overtaking
      // Stamped at the request: however long the reply takes counts towards the age.
      const requestedAt = performance.now()
      let res
      try {
        res = await apiGet(`/api/btc-feed/seconds?seconds=${rangeSeconds}`, { signal: controller.signal })
      } catch {
        res = { ok: false, error: 'request timed out' }
      } finally {
        clearTimeout(timeout)
      }
      if (mine !== request) return
      pushed = null
      if (res.ok && res.data?.status) {
        setError(null)
        const { bars, index, status } = res.data
        apply({
          bars: bars.filter(({ t }) => !overtaking.bars.has(t)),
          index: index.filter(({ t }) => !overtaking.index.has(t)),
          status,
        }, requestedAt, true)
      } else {
        setError(res.error || 'BTC feed unavailable')
        retryTimer = setTimeout(read, RETRY_MS)
      }
    }

    readRef.current = read
    socket.on('btc-feed:update', onUpdate)
    const stopReconnect = subscribeToReconnect(socket, read)
    socket.subscribe('btc-feed')
    read()
    return () => {
      readRef.current = null
      request = -1
      clearTimeout(retryTimer)
      abortRead?.abort()
      socket.unsubscribe('btc-feed')
      socket.off('btc-feed:update', onUpdate)
      stopReconnect()
    }
  }, [rangeSeconds])

  const { bars, index, status, receivedAt, dirty } = data
  const elapsed = Math.max(0, elapsedAt - receivedAt)
  const age = (source) => (status && source?.lastEventAt != null ? Math.max(0, status.now - source.lastEventAt + elapsed) : null)
  const result = {
    bars,
    index,
    nowMs: status ? status.now + elapsed : null,
    ages: { coinbase: age(status?.coinbase), index: age(status?.index) },
    error,
    retry,
    dirty,
  }
  return slotMs == null ? result : { ...result, clock }
}
