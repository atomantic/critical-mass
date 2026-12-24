import { useEffect, useRef, useState } from 'react'
import { getRealtimeClient, reconnectRealtimeClient } from '../../lib/realtime'
import RetryBanner from '../ui/RetryBanner'

/**
 * Global WebSocket offline banner rendered below the top navigation bar
 * whenever realtime updates drop after initial connection setup.
 *
 * Avoids a false offline flash on initial page load by waiting until the first
 * WebSocket handshake either completes (`connect` / `wsConnected`) or fails
 * (`connect_error` / `disconnect`).
 */
export default function RealtimeOfflineBanner({ wsConnected }) {
  const [hasSettled, setHasSettled] = useState(wsConnected)
  const [reconnecting, setReconnecting] = useState(false)
  const ignoringAbortRef = useRef(false)

  useEffect(() => {
    if (!wsConnected) return
    setHasSettled(true)
    setReconnecting(false)
  }, [wsConnected])

  useEffect(() => {
    const socket = getRealtimeClient()
    const handleConnect = () => {
      setHasSettled(true)
      setReconnecting(false)
    }
    const handleDisconnect = () => {
      setHasSettled(true)
    }
    const handleConnectError = () => {
      setHasSettled(true)
      if (!ignoringAbortRef.current) setReconnecting(false)
    }

    socket.on('connect', handleConnect)
    socket.on('disconnect', handleDisconnect)
    socket.on('connect_error', handleConnectError)
    if (socket.connected) setHasSettled(true)

    return () => {
      socket.off('connect', handleConnect)
      socket.off('disconnect', handleDisconnect)
      socket.off('connect_error', handleConnectError)
    }
  }, [])

  if (!hasSettled || wsConnected) return null

  const handleReconnect = () => {
    setReconnecting(true)
    ignoringAbortRef.current = true
    try {
      reconnectRealtimeClient()
    } finally {
      ignoringAbortRef.current = false
    }
  }

  return (
    <div className="max-w-[95%] xl:max-w-[1400px] 2xl:max-w-[1800px] 3xl:max-w-[2000px] mx-auto px-4 2xl:px-6 pt-6">
      <RetryBanner
        variant="banner"
        tone="warning"
        className="mb-0"
        buttonVariant="caution"
        message={
          <>
            <span className="font-semibold text-amber-200">Live updates paused — connection to the gateway dropped.</span>{' '}
            <span className="text-amber-100/90">Displayed prices and statuses may be stale while reconnecting.</span>
          </>
        }
        onRetry={handleReconnect}
        retrying={reconnecting}
        retryLabel="Reconnect now"
        retryingLabel="Reconnecting..."
      />
    </div>
  )
}
