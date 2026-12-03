import { onTestFinished, vi } from 'vitest'
import { getRealtimeClient, pauseRealtimeClient, reconnectRealtimeClient } from '../../src/lib/realtime'

// Use createSocket with a client under test, or shared for components that
// obtain the singleton. In both cases the real client encodes and decodes frames.
export function fakeRealtime({ shared = false, startConnected = false, autoConnect = shared, manualCleanup = false } = {}) {
  const frames = []
  const rooms = new Set()
  const connections = []
  const latest = () => connections.at(-1)
  const createSocket = url => {
    const sent = []
    const connection = {
      url,
      sent,
      readyState: 0,
      send(data) {
        const frame = JSON.parse(data)
        frames.push(frame)
        sent.push(frame)
        if (frame.t === 'sub') rooms.add(frame.r)
        if (frame.t === 'unsub') rooms.delete(frame.r)
      },
      close() {
        connection.readyState = 3
        if (connection === latest()) rooms.clear()
      },
      push(frame) {
        connection.onmessage?.({ data: JSON.stringify(frame) })
      },
      accept({ id = `socket-${connections.length}`, pingInterval = 25000, pingTimeout = 20000 } = {}) {
        connection.readyState = 1
        connection.push({ t: 'open', id, pingInterval, pingTimeout })
      },
      fail() {
        connection.close()
        connection.onclose?.({ code: 1006 })
      },
    }
    connections.push(connection)
    if (autoConnect) {
      queueMicrotask(() => {
        if (connection.readyState === 0) connection.accept()
      })
    }
    return connection
  }

  const close = () => {
    pauseRealtimeClient()
    vi.unstubAllGlobals()
  }
  if (shared) {
    vi.stubGlobal('WebSocket', class {
      constructor(url) { return createSocket(url) }
    })
    reconnectRealtimeClient()
    if (startConnected) {
      getRealtimeClient()
      latest().accept()
    }
    if (!manualCleanup) onTestFinished(close)
  }

  const emit = (event, payload) => {
    if (latest()?.readyState !== 1) throw new Error('Realtime socket is disconnected')
    latest().push({ t: 'event', e: event, p: payload })
  }
  const reconnect = () => {
    reconnectRealtimeClient()
    latest().accept()
  }
  return { createSocket, emit, frames, rooms, connections, latest, reconnect, close }
}
