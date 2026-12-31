import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import useBtcSeconds from '../src/hooks/useBtcSeconds'
import { getRealtimeClient } from '../src/lib/realtime'
import { fakeRealtime } from './fixtures/fakeRealtime'

let socket
beforeEach(() => { socket = fakeRealtime({ shared: true, startConnected: true }) })
const listenerCount = event => getRealtimeClient().listeners(event).length

const api = vi.hoisted(() => ({ calls: [] }))
vi.mock('../src/utils/apiClient', () => ({
  apiGet: (url, { signal } = {}) => new Promise((resolve, reject) => {
    api.calls.push({ url, resolve, signal })
    signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
  }),
}))

const T0 = 1_800_000_000_000
const bar = (sec, close) => ({ t: T0 + sec * 1000, open: close, high: close, low: close, close, buyVolume: 1, sellVolume: 0, trades: 1 })
const status = (over = {}) => ({ running: true, now: T0, coinbase: { connected: true, lastEventAt: T0 - 400 }, index: { connected: true, lastEventAt: T0 - 900 }, ...over })
const reply = (i, data) => act(async () => { api.calls[i].resolve({ ok: true, data: { success: true, bars: [], index: [], status: status(), ...data } }) })
const push = (data) => act(async () => { socket.emit('btc-feed:update', { bars: [], index: [], status: status(), ...data }) })

beforeEach(() => {
  api.calls.length = 0
  vi.useFakeTimers({ now: T0 })
})
afterEach(() => { vi.useRealTimers() })

it('keeps the initial read through the cold WebSocket handshake', async () => {
  socket.close()
  socket = fakeRealtime({ shared: true, autoConnect: false })
  renderHook(() => useBtcSeconds(300))
  await act(async () => socket.latest().accept())
  expect(api.calls).toHaveLength(1)
  expect(api.calls[0].signal.aborted).toBe(false)

  await act(async () => socket.reconnect())
  expect(api.calls).toHaveLength(2)
})

it('reads the window, then applies updates by second', async () => {
  const { result } = renderHook(() => useBtcSeconds(300))
  expect(api.calls[0].url).toBe('/api/btc-feed/seconds?seconds=300')
  await reply(0, { bars: [bar(-2, 100), bar(-1, 101)], index: [{ t: T0 - 1000, value: 99 }] })
  await push({ bars: [bar(-1, 105), bar(0, 106)] })
  expect(result.current.bars.map(b => b.close)).toEqual([100, 105, 106])
  expect(result.current.index).toEqual([{ t: T0 - 1000, value: 99 }])
})

it('takes ages from the gateway clock, not the browser clock', async () => {
  vi.setSystemTime(T0 + 3_600_000)
  const { result } = renderHook(() => useBtcSeconds(300))
  await reply(0)
  expect(result.current.ages).toEqual({ coinbase: 400, index: 900 })
  expect(result.current.nowMs).toBe(T0)
})

it('keeps aging while no update arrives', async () => {
  const { result } = renderHook(() => useBtcSeconds(300))
  await reply(0)
  await act(async () => { vi.advanceTimersByTime(11_000) })
  expect(result.current.ages.coinbase).toBeGreaterThan(10_000)
  expect(result.current.nowMs).toBeGreaterThanOrEqual(T0 + 10_500)
})

it('has no age before the first event', async () => {
  const { result } = renderHook(() => useBtcSeconds(300))
  expect(result.current.ages).toEqual({ coinbase: null, index: null })
  await reply(0, { status: status({ coinbase: { connected: false, lastEventAt: null } }) })
  expect(result.current.ages.coinbase).toBeNull()
})

it('keeps an update that arrives while the read is pending over an older REST bar', async () => {
  const { result } = renderHook(() => useBtcSeconds(300))
  await push({ bars: [bar(0, 200)] })
  await reply(0, { bars: [bar(-1, 100), bar(0, 150)] })
  expect(result.current.bars.map(b => b.close)).toEqual([100, 200])
})

it('ages an update from when it was received, however late the read replies', async () => {
  const { result } = renderHook(() => useBtcSeconds(300))
  await act(async () => { vi.advanceTimersByTime(1000) })
  await push({ bars: [bar(1, 200)], status: status({ now: T0 + 1000, coinbase: { connected: true, lastEventAt: T0 + 900 } }) })
  await act(async () => { vi.advanceTimersByTime(8000) })
  await reply(0, { status: status({ now: T0 + 500, coinbase: { connected: true, lastEventAt: T0 + 400 } }) })
  expect(result.current.ages.coinbase).toBeGreaterThanOrEqual(8000)
})

it('counts a slow reply against the age instead of treating it as instant', async () => {
  const { result } = renderHook(() => useBtcSeconds(300))
  await act(async () => { vi.advanceTimersByTime(6000) })
  await reply(0)
  expect(result.current.ages.coinbase).toBeGreaterThanOrEqual(6000)
})

it('shows updates while a read is still pending', async () => {
  const { result } = renderHook(() => useBtcSeconds(300))
  await push({ bars: [bar(0, 200)] })
  expect(result.current.bars.map(b => b.close)).toEqual([200])
})

it('gives up on a hung read after 10s and retries 5s later', async () => {
  const { result } = renderHook(() => useBtcSeconds(300))
  await act(async () => { vi.advanceTimersByTime(9_999) })
  expect(result.current.error).toBe(null)
  await act(async () => { vi.advanceTimersByTime(1) })
  expect(result.current.error).toMatch(/timed out/i)
  expect(api.calls).toHaveLength(1)
  await act(async () => { vi.advanceTimersByTime(5_000) })
  expect(api.calls).toHaveLength(2)
  await reply(1, { bars: [bar(0, 7)] })
  expect(result.current.error).toBe(null)
  expect(result.current.bars).toHaveLength(1)
})

it('retries a failed read and stops retrying after unmount', async () => {
  const { unmount } = renderHook(() => useBtcSeconds(300))
  await act(async () => { api.calls[0].resolve({ ok: false, data: null, error: 'gateway down' }) })
  await act(async () => { vi.advanceTimersByTime(5_000) })
  expect(api.calls).toHaveLength(2)
  await act(async () => { api.calls[1].resolve({ ok: false, data: null, error: 'gateway down' }) })
  unmount()
  await act(async () => { vi.advanceTimersByTime(60_000) })
  expect(api.calls).toHaveLength(2)
})

it('re-reads after a realtime reconnect', async () => {
  const { result } = renderHook(() => useBtcSeconds(300))
  await reply(0, { bars: [bar(-10, 100)] })
  await act(async () => { socket.reconnect() })
  expect(api.calls).toHaveLength(2)
  await reply(1, { bars: [bar(-10, 100), bar(-5, 103)] })
  expect(result.current.bars.map(b => b.close)).toEqual([100, 103])
})

it('lets a reconnect read replace earlier values while keeping updates that overtake it', async () => {
  const { result } = renderHook(() => useBtcSeconds(300))
  await reply(0)
  await push({ bars: [bar(-1, 101)], index: [{ t: T0 - 1000, value: 99 }] })
  await act(async () => { socket.reconnect() })
  await push({ bars: [bar(0, 111)], index: [{ t: T0, value: 109 }] })
  await reply(1, {
    bars: [bar(-1, 104), bar(0, 107)],
    index: [{ t: T0 - 1000, value: 102 }, { t: T0, value: 105 }],
  })
  expect(result.current.bars.map(b => b.close)).toEqual([104, 111])
  expect(result.current.index.map(point => point.value)).toEqual([102, 109])
})

it('ignores a late response for a previous range', async () => {
  const { result, rerender } = renderHook(({ range }) => useBtcSeconds(range), { initialProps: { range: 300 } })
  rerender({ range: 900 })
  expect(api.calls[1].url).toBe('/api/btc-feed/seconds?seconds=900')
  await reply(1, { bars: [bar(-1, 111)] })
  await reply(0, { bars: [bar(-1, 999)] })
  expect(result.current.bars.map(b => b.close)).toEqual([111])
})

it('drops bars that have left the range', async () => {
  const { result } = renderHook(() => useBtcSeconds(300))
  await reply(0, { bars: [bar(-299, 1), bar(0, 2)] })
  await push({ bars: [bar(60, 3)], status: status({ now: T0 + 60_000 }) })
  expect(result.current.bars.map(b => b.close)).toEqual([2, 3])
})

it('reports a failed read and keeps existing bars', async () => {
  const { result } = renderHook(() => useBtcSeconds(300))
  await reply(0, { bars: [bar(0, 5)] })
  await act(async () => { socket.reconnect() })
  await act(async () => { api.calls[1].resolve({ ok: false, data: null, error: 'gateway down' }) })
  expect(result.current.error).toBe('gateway down')
  expect(result.current.bars).toHaveLength(1)
  await act(async () => { socket.reconnect() })
  await reply(2, { bars: [bar(0, 5)] })
  expect(result.current.error).toBe(null)
})

it('keeps updates buffered by a read that a failed reconnect read overtook', async () => {
  const { result } = renderHook(() => useBtcSeconds(300))
  await push({ bars: [bar(0, 200)] })
  await act(async () => { socket.reconnect() })
  await act(async () => { api.calls[1].resolve({ ok: false, data: null, error: 'gateway down' }) })
  expect(result.current.bars.map(b => b.close)).toEqual([200])
})

it('ignores a malformed update', async () => {
  const { result } = renderHook(() => useBtcSeconds(300))
  await reply(0, { bars: [bar(0, 5)] })
  await act(async () => { socket.emit('btc-feed:update', undefined); socket.emit('btc-feed:update', {}) })
  expect(result.current.bars).toHaveLength(1)
})

it('releases the room and every listener on unmount', async () => {
  const { unmount } = renderHook(() => useBtcSeconds(300))
  expect(socket.rooms).toEqual(new Set(['btc-feed']))
  unmount()
  expect(socket.rooms.size).toBe(0)
  expect(listenerCount('btc-feed:update') + listenerCount('connect')).toBe(0)
})

it('pauses clock-only updates while hidden and reconciles the age on return', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  try {
    const { result } = renderHook(() => useBtcSeconds(300))
    await reply(0)
    visibility.mockReturnValue('hidden')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    await act(async () => { vi.advanceTimersByTime(5000) })
    expect(result.current.ages.coinbase).toBe(400)

    visibility.mockReturnValue('visible')
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(result.current.ages.coinbase).toBe(5400)
  } finally {
    visibility.mockRestore()
  }
})

it('skips caller re-renders on 500ms clock ticks between slot boundaries when slotMs is set', async () => {
  let renders = 0
  const { result } = renderHook(() => {
    renders += 1
    return useBtcSeconds(300, { slotMs: 5000 })
  })
  await reply(0)
  const rendersAfterReply = renders
  const listener = vi.fn()
  const unsubscribe = result.current.clock.subscribe(listener)

  // +500ms does not cross the 5000ms slot boundary or the 3000ms amber threshold.
  await act(async () => { vi.advanceTimersByTime(500) })
  expect(renders).toBe(rendersAfterReply)
  expect(listener).toHaveBeenCalled()
  expect(result.current.clock.getCoinbaseAge()).toBe(900)

  // Advancing to 3000ms crosses the amber freshness threshold (400 + 2600 = 3000ms).
  await act(async () => { vi.advanceTimersByTime(2500) })
  expect(renders).toBeGreaterThan(rendersAfterReply)
  expect(result.current.ages.coinbase).toBeGreaterThanOrEqual(3000)

  const rendersAfterAmber = renders
  // +500ms stays in the same 5s slot and amber state.
  await act(async () => { vi.advanceTimersByTime(500) })
  expect(renders).toBe(rendersAfterAmber)

  // Crossing the 5000ms slot boundary commits a new render.
  await act(async () => { vi.advanceTimersByTime(1500) })
  expect(renders).toBeGreaterThan(rendersAfterAmber)
  expect(result.current.nowMs).toBeGreaterThanOrEqual(T0 + 5000)
  unsubscribe()
})

it('preserves unchanged array references and tracks dirty bounds across pushes and snapshots', async () => {
  const { result } = renderHook(() => useBtcSeconds(300))
  await reply(0, { bars: [bar(-2, 100), bar(-1, 101)], index: [{ t: T0 - 1000, value: 99 }] })
  expect(result.current.dirty).toEqual({ full: true, minT: null, maxT: null })

  const barsAfterRead = result.current.bars
  const indexAfterRead = result.current.index

  // Push that updates only bars preserves index reference and records exact dirty bounds.
  await push({ bars: [bar(0, 105)], index: [] })
  expect(result.current.bars).not.toBe(barsAfterRead)
  expect(result.current.index).toBe(indexAfterRead)
  expect(result.current.dirty).toEqual({ full: false, minT: T0, maxT: T0 })

  const barsAfterPush = result.current.bars
  // Empty push that prunes nothing preserves both bars and index references.
  await push({ bars: [], index: [] })
  expect(result.current.bars).toBe(barsAfterPush)
  expect(result.current.index).toBe(indexAfterRead)
  expect(result.current.dirty).toEqual({ full: false, minT: null, maxT: null })

  // Batched pushes in one act merge their dirty timestamp bounds.
  await act(async () => {
    socket.emit('btc-feed:update', { bars: [bar(1, 106)], index: [], status: status({ now: T0 + 1000 }) })
    socket.emit('btc-feed:update', { bars: [bar(2, 107)], index: [], status: status({ now: T0 + 2000 }) })
  })
  expect(result.current.dirty).toEqual({ full: false, minT: T0 + 1000, maxT: T0 + 2000 })
})

it('exposes retry() to trigger an immediate read and cancel scheduled retry backoff', async () => {
  const { result } = renderHook(() => useBtcSeconds(300))
  await act(async () => { api.calls[0].resolve({ ok: false, data: null, error: 'gateway down' }) })
  expect(result.current.error).toBe('gateway down')
  expect(api.calls).toHaveLength(1)

  // Manual retry fires immediately without waiting for the 5s timer.
  await act(async () => { result.current.retry() })
  expect(api.calls).toHaveLength(2)

  // The superseded 5s timer must not fire an extra read.
  await act(async () => { vi.advanceTimersByTime(5_000) })
  expect(api.calls).toHaveLength(2)

  await reply(1, { bars: [bar(0, 123)] })
  expect(result.current.error).toBe(null)
  expect(result.current.bars.map(b => b.close)).toEqual([123])
})
