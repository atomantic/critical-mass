import { useEffect, useLayoutEffect, useRef } from 'react'
import { getRealtimeClient } from '../lib/realtime'

// Deliver each event synchronously, including bursts in the same tick.
export function useTradeEvents(onEvent) {
  const onEventRef = useRef(onEvent)
  useLayoutEffect(() => { onEventRef.current = onEvent }, [onEvent])

  useEffect(() => {
    const socket = getRealtimeClient()
    const handleTradeEvent = event => onEventRef.current(event)
    socket.on('trade:event', handleTradeEvent)
    return () => { socket.off('trade:event', handleTradeEvent) }
  }, [])
}
