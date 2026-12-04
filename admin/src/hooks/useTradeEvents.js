import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react'
import { useRealtimeConnection } from './useRealtimeConnection'
import { getRealtimeClient } from '../lib/realtime'

export { useRealtimeConnection } from './useRealtimeConnection'

// Maximum events to keep in history
const MAX_EVENTS = 50

// onEvent runs synchronously for every matching event, so a consumer never
// misses one that arrives in the same tick as another.
export function useTradeEvents(exchange = null, { onEvent } = {}) {
  const [events, setEvents] = useState([])
  const connected = useRealtimeConnection()
  const onEventRef = useRef(onEvent)
  useLayoutEffect(() => { onEventRef.current = onEvent }, [onEvent])

  useEffect(() => {
    const socket = getRealtimeClient()

    const handleTradeEvent = (event) => {
      // Filter by exchange if specified
      if (exchange && event.exchange !== exchange) return

      onEventRef.current?.(event)
      setEvents((prev) => {
        const updated = [event, ...prev]
        return updated.slice(0, MAX_EVENTS)
      })
    }

    socket.on('trade:event', handleTradeEvent)


    return () => {
      socket.off('trade:event', handleTradeEvent)
    }
  }, [exchange])

  const clearEvents = useCallback(() => {
    setEvents([])
  }, [])

  return {
    events,
    connected,
    clearEvents,
  }
}

export default useTradeEvents
