import { useEffect, useMemo, useRef, useState } from 'react'
import { getRealtimeClient, subscribeToReconnect } from '../lib/realtime'
import { apiGet } from '../utils/apiClient'
import { freshness, mergeByT } from '../utils/btcSeconds.mjs'

const CLOCK_INTERVAL_MS = 500
const READ_TIMEOUT_MS = 10_000
const RETRY_MS = 5_000
const EMPTY = { bars: [], index: [], status: null, receivedAt: 0 }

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

  useEffect(() => {
    let timer
    const updateClock = () => {
      const now = performance.now()
      const state = clockRef.current
      state.clockAt = now
      for (const listener of state.listeners) listener()
      if (shouldCommitClock(state.data, state.committedAt, now, state.slotMs)) {
        state.committedAt = now
        setElapsedAt(now)
      }
    }
    const onVisibility = () => {
      clearInterval(timer)
      if (document.visibilityState === 'hidden') return
      updateClock()
      // eslint-disable-next-line no-restricted-syntax -- UI-only timer, no network reads: feed-age clock
      timer = setInterval(updateClock, CLOCK_INTERVAL_MS)
    }
    onVisibility()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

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
        return { bars: mergeByT(prev.bars, bars, cutoff), index: mergeByT(prev.index, index, cutoff), ...current }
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

    socket.on('btc-feed:update', onUpdate)
    const stopReconnect = subscribeToReconnect(socket, read)
    socket.subscribe('btc-feed')
    read()
    return () => {
      request = -1
      clearTimeout(retryTimer)
      abortRead?.abort()
      socket.unsubscribe('btc-feed')
      socket.off('btc-feed:update', onUpdate)
      stopReconnect()
    }
  }, [rangeSeconds])

  const { bars, index, status, receivedAt } = data
  const elapsed = Math.max(0, elapsedAt - receivedAt)
  const age = (source) => (status && source?.lastEventAt != null ? Math.max(0, status.now - source.lastEventAt + elapsed) : null)
  const result = {
    bars,
    index,
    nowMs: status ? status.now + elapsed : null,
    ages: { coinbase: age(status?.coinbase), index: age(status?.index) },
    error,
  }
  return slotMs == null ? result : { ...result, clock }
}
