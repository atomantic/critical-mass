import { useEffect, useEffectEvent } from 'react'
import { getRealtimeClient, subscribeToReconnect } from '../lib/realtime'

/**
 * Listen for compact header-level state changes for all funds.
 *
 * The gateway sends a compact `regime:state` event ({ exchange, pair,
 * isRunning, isDryRun, lifecycle, engineDown }) to every socket, so the
 * shell needs neither the full status stream nor a timer.
 * Events carry no replay, so `onReconcile` runs when the socket reconnects, or
 * the gateway reaches an engine again (`engine:up`), while visible. While the tab is hidden, disconnects and reconnects defer
 * reconciliation and coalesce into a single catch-up on return to visible.
 * By default (`reconcileOnFocus = true`), returning to visible always
 * reconciles so callers whose state includes changes outside `regime:state`
 * (such as the shell fund list from `/api/exchanges`) stay fresh across tabs.
 * Callers with complete event coverage can pass `reconcileOnFocus: false` to
 * skip clean focus switches unless a hidden disconnect/reconnect occurred or
 * the socket is still disconnected.
 */
function useRegimeStateEvents({ onState, onReconcile, reconcileOnFocus = true }) {
  const receiveState = useEffectEvent(onState)
  const reconcileState = useEffectEvent(onReconcile)

  useEffect(() => {
    const socket = getRealtimeClient()
    let needsReconcile = false
    const handleState = (data) => receiveState(data)
    const reconcile = () => {
      needsReconcile = false
      reconcileState()
    }
    const handleDisconnect = () => {
      if (document.visibilityState === 'hidden') needsReconcile = true
    }
    const handleReconnect = () => {
      if (document.visibilityState === 'hidden') {
        needsReconcile = true
        return
      }
      reconcile()
    }
    const handleVisibility = () => {
      if (document.visibilityState !== 'visible') return
      if (reconcileOnFocus || needsReconcile || !socket.connected) reconcile()
    }
    socket.on('regime:state', handleState)
    socket.on('disconnect', handleDisconnect)
    // The gateway reaching an engine again is a reconnect for that engine's funds.
    socket.on('engine:up', handleReconnect)
    const stopReconnect = subscribeToReconnect(socket, handleReconnect)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      socket.off('regime:state', handleState)
      socket.off('disconnect', handleDisconnect)
      socket.off('engine:up', handleReconnect)
      stopReconnect()
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [reconcileOnFocus])
}

export default useRegimeStateEvents
