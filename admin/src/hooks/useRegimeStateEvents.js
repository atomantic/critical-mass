import { useEffect, useEffectEvent } from 'react'
import { getRealtimeClient, subscribeToReconnect } from '../lib/realtime'

/**
 * Listen for compact header-level state changes for all funds.
 *
 * The gateway sends a compact `regime:state` event ({ exchange, pair,
 * isRunning, isDryRun, lifecycle, engineDown }) to every socket, so the
 * shell needs neither the full status stream nor a timer.
 * Events carry no replay, so `onReconcile` runs when the socket reconnects
 * while visible, or when returning to visible after a hidden disconnect /
 * reconnect or while the socket is still disconnected.
 */
function useRegimeStateEvents({ onState, onReconcile }) {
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
      if (needsReconcile || !socket.connected) reconcile()
    }
    socket.on('regime:state', handleState)
    socket.on('disconnect', handleDisconnect)
    const stopReconnect = subscribeToReconnect(socket, handleReconnect)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      socket.off('regime:state', handleState)
      socket.off('disconnect', handleDisconnect)
      stopReconnect()
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [])
}

export default useRegimeStateEvents
