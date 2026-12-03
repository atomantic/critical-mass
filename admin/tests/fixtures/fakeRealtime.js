import { onTestFinished, vi } from 'vitest'
import { pauseRealtimeClient, reconnectRealtimeClient } from '../../src/lib/realtime'

// Use createSocket with a client under test, or shared for components that
// obtain the singleton. In both cases the real client encodes and decodes frames.
export function fakeRealtime({ shared = false } = {}) {
  const frames = []
  const rooms = new Set()
  let socket
  const createSocket = () => {
    const connection = {
      readyState: 1,
      send(data) {
        const frame = JSON.parse(data)
        frames.push(frame)
        if (frame.t === 'sub') rooms.add(frame.r)
        if (frame.t === 'unsub') rooms.delete(frame.r)
      },
      close() {
        connection.readyState = 3
        rooms.clear()
      },
    }
    socket = connection
    queueMicrotask(() => {
      if (connection.readyState === 1) {
        connection.onmessage?.({ data: JSON.stringify({ t: 'open', id: 'test-socket' }) })
      }
    })
    return connection
  }

  if (shared) {
    vi.stubGlobal('WebSocket', class {
      constructor() { return createSocket() }
    })
    reconnectRealtimeClient()
    onTestFinished(() => {
      pauseRealtimeClient()
      vi.unstubAllGlobals()
    })
  }

  const emit = (event, payload) => {
    if (socket?.readyState !== 1) throw new Error('Realtime socket is disconnected')
    socket.onmessage({ data: JSON.stringify({ t: 'event', e: event, p: payload }) })
  }
  return { createSocket, emit, frames, rooms }
}
