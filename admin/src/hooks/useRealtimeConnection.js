import { useEffect, useState } from 'react'
import { getRealtimeClient } from '../lib/realtime'

export function useRealtimeConnection(enabled = true) {
  const [connected, setConnected] = useState(false)

  useEffect(() => {
    if (!enabled) return
    const socket = getRealtimeClient()
    const handleConnect = () => setConnected(true)
    const handleDisconnect = () => setConnected(false)

    socket.on('connect', handleConnect)
    socket.on('disconnect', handleDisconnect)
    setConnected(socket.connected)

    return () => {
      socket.off('connect', handleConnect)
      socket.off('disconnect', handleDisconnect)
    }
  }, [enabled])

  return connected
}
