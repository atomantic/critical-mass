import { act, cleanup, render } from '@testing-library/react'
import { Profiler } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useRealtimeConnection } from '../src/hooks/useTradeEvents'
import { getRealtimeClient } from '../src/lib/realtime'
import { fakeRealtime } from './fixtures/fakeRealtime'

let socket
let client
let on
let off
beforeEach(() => {
  socket = fakeRealtime({ shared: true, startConnected: true })
  client = getRealtimeClient()
  on = vi.spyOn(client, 'on')
  off = vi.spyOn(client, 'off')
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('useRealtimeConnection', () => {
  it('tracks connection changes without subscribing to status events', () => {
    let renders = 0
    function Shell() {
      renders += 1
      const connected = useRealtimeConnection()
      return <span>{connected ? 'Live' : 'Offline'}</span>
    }

    const { container, unmount } = render(<Shell />)
    expect(container.textContent).toBe('Live')
    expect(client.listeners('regime:status')).toHaveLength(0)
    expect(on.mock.calls.map(([event]) => event)).toEqual(['connect', 'disconnect'])

    const initialRenders = renders
    act(() => {
      for (let i = 0; i < 100; i++) socket.emit('regime:status', { status: { i } })
    })
    expect(renders).toBe(initialRenders)

    act(() => socket.latest().fail())
    expect(container.textContent).toBe('Offline')
    act(() => socket.reconnect())
    expect(container.textContent).toBe('Live')

    unmount()
    expect(client.listeners('connect').length).toBe(0)
    expect(client.listeners('disconnect').length).toBe(0)
    expect(off.mock.calls.map(([event]) => event)).toEqual(['connect', 'disconnect'])
  })

  it('keeps root commits unchanged during a timed synthetic status stream', async () => {
    const commits = []
    function Shell() {
      const connected = useRealtimeConnection()
      return <span>{connected ? 'Live' : 'Offline'}</span>
    }

    render(<Profiler id="root" onRender={(...args) => commits.push(args)}><Shell /></Profiler>)
    await act(async () => {})
    const startingCommits = commits.length
    const startedAt = performance.now()
    const windowMs = 6500
    await new Promise(resolve => {
      const interval = setInterval(() => {
        socket.emit('regime:status', { exchange: 'coinbase', status: { isRunning: true } })
      }, 1000)
      const finishAfterWindow = () => {
        const remainingMs = windowMs - (performance.now() - startedAt)
        if (remainingMs > 0) {
          setTimeout(finishAfterWindow, Math.ceil(remainingMs))
          return
        }
        clearInterval(interval)
        resolve()
      }
      setTimeout(finishAfterWindow, windowMs)
    })

    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(windowMs)
    expect(startingCommits).toBe(2)
    expect(commits.length).toBe(startingCommits)
  }, 10000)
})
