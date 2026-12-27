import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import useRealtimeRefresh from '../src/hooks/useRealtimeRefresh'
import { getRealtimeClient, reconnectRealtimeClient } from '../src/lib/realtime'
import { fakeRealtime } from './fixtures/fakeRealtime'

function Probe(props) {
  useRealtimeRefresh(props)
  return null
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

async function mount(props) {
  const realtime = fakeRealtime({ shared: true })
  const onRefresh = vi.fn()
  const view = render(<Probe {...props} onRefresh={onRefresh} />)
  // Let the real client's initial connection arrive before observing later events.
  await act(async () => {})
  expect(onRefresh).not.toHaveBeenCalled()
  return { realtime, view, onRefresh }
}

function expectNoListeners(event) {
  const client = getRealtimeClient()
  expect(client.listeners(event)).toHaveLength(0)
  expect(client.listeners('connect')).toHaveLength(0)
  expect(client.listeners('disconnect')).toHaveLength(0)
}

function setVisibility(state) {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
  document.dispatchEvent(new Event('visibilitychange'))
}

const makeVisible = () => setVisibility('visible')
const makeHidden = () => setVisibility('hidden')

it('refreshes on listed events only, and subscribes and unsubscribes its rooms', async () => {
  const { realtime, view, onRefresh } = await mount({ events: ['a:changed'], rooms: ['a'] })
  expect(realtime.rooms).toEqual(new Set(['a']))
  realtime.emit('other:event')
  expect(onRefresh).not.toHaveBeenCalled()
  realtime.emit('a:changed')
  expect(onRefresh).toHaveBeenCalledOnce()
  view.unmount()
  expect(realtime.rooms.size).toBe(0)
  expectNoListeners('a:changed')
})

it('ignores events the filter rejects', async () => {
  const { realtime, onRefresh } = await mount({ events: ['a:changed'], filter: p => p.pair === 'X' })
  realtime.emit('a:changed', { pair: 'Y' })
  expect(onRefresh).not.toHaveBeenCalled()
  realtime.emit('a:changed', { pair: 'X' })
  expect(onRefresh).toHaveBeenCalledOnce()
})

it('throttles event bursts to one leading and one trailing refresh, counting the mount-time read', async () => {
  const { realtime, onRefresh } = await mount({ events: ['a:changed'], minIntervalMs: 1000 })
  act(() => { vi.advanceTimersByTime(1000) })
  expect(onRefresh).not.toHaveBeenCalled()
  act(() => { vi.advanceTimersByTime(1000) })
  realtime.emit('a:changed')
  realtime.emit('a:changed')
  realtime.emit('a:changed')
  expect(onRefresh).toHaveBeenCalledOnce()
  act(() => { vi.advanceTimersByTime(1000) })
  expect(onRefresh).toHaveBeenCalledTimes(2)
  act(() => { vi.advanceTimersByTime(5000) })
  expect(onRefresh).toHaveBeenCalledTimes(2)
})

it('delays an event right after mount until the interval has passed', async () => {
  const { realtime, onRefresh } = await mount({ events: ['a:changed'], minIntervalMs: 1000 })
  realtime.emit('a:changed')
  expect(onRefresh).not.toHaveBeenCalled()
  act(() => { vi.advanceTimersByTime(1000) })
  expect(onRefresh).toHaveBeenCalledOnce()
})

it('coalesces reconnect and visibility refreshes within the same interval', async () => {
  const { realtime, onRefresh } = await mount({ events: ['a:changed'], minIntervalMs: 1000 })
  await act(async () => { reconnectRealtimeClient() })
  makeVisible()
  realtime.emit('a:changed')
  expect(onRefresh).not.toHaveBeenCalled()
  act(() => { vi.advanceTimersByTime(1000) })
  expect(onRefresh).toHaveBeenCalledOnce()
  await act(async () => { reconnectRealtimeClient() })
  await act(async () => { reconnectRealtimeClient() })
  act(() => { vi.advanceTimersByTime(1000) })
  expect(onRefresh).toHaveBeenCalledTimes(2)
})

it('reconciles on socket reconnect and when the tab becomes visible by default, and not while disabled', async () => {
  const { realtime, view, onRefresh } = await mount({ events: ['a:changed'] })
  await act(async () => { reconnectRealtimeClient() })
  expect(onRefresh).toHaveBeenCalledOnce()
  makeHidden()
  makeVisible()
  expect(onRefresh).toHaveBeenCalledTimes(2)
  view.rerender(<Probe events={['a:changed']} enabled={false} onRefresh={onRefresh} />)
  await act(async () => { reconnectRealtimeClient() })
  realtime.emit('a:changed')
  expect(onRefresh).toHaveBeenCalledTimes(2)
  expectNoListeners('a:changed')
})

it('defers matching events while hidden and coalesces them into one refresh on visible', async () => {
  const { realtime, onRefresh } = await mount({
    events: ['a:changed'],
    filter: p => p.pair === 'X',
    refreshOnFocus: false,
  })
  makeHidden()
  // Filtered-out events while hidden must not mark the hook dirty.
  realtime.emit('a:changed', { pair: 'Y' })
  makeVisible()
  expect(onRefresh).not.toHaveBeenCalled()

  makeHidden()
  realtime.emit('a:changed', { pair: 'X' })
  realtime.emit('a:changed', { pair: 'X' })
  realtime.emit('a:changed', { pair: 'X' })
  expect(onRefresh).not.toHaveBeenCalled()

  makeVisible()
  expect(onRefresh).toHaveBeenCalledOnce()

  // Dirty flag is cleared after catch-up, so a subsequent clean focus switch is a no-op.
  makeHidden()
  makeVisible()
  expect(onRefresh).toHaveBeenCalledOnce()
})

it('defers hidden events even with default refreshOnFocus enabled', async () => {
  const { realtime, onRefresh } = await mount({ events: ['a:changed'] })
  makeHidden()
  realtime.emit('a:changed')
  realtime.emit('a:changed')
  expect(onRefresh).not.toHaveBeenCalled()
  makeVisible()
  expect(onRefresh).toHaveBeenCalledOnce()
})

it('defers reconnects while hidden and catches up on visible when dirty or disconnected', async () => {
  const { realtime, onRefresh } = await mount({ events: ['a:changed'], refreshOnFocus: false })
  makeHidden()
  await act(async () => { reconnectRealtimeClient() })
  expect(onRefresh).not.toHaveBeenCalled()
  makeVisible()
  expect(onRefresh).toHaveBeenCalledOnce()

  // Socket disconnects while hidden and remains disconnected on return to visible.
  makeHidden()
  realtime.latest().fail()
  expect(getRealtimeClient().connected).toBe(false)
  expect(onRefresh).toHaveBeenCalledOnce()
  makeVisible()
  expect(onRefresh).toHaveBeenCalledTimes(2)
})

it('cancels a pending throttle timer when hidden and flushes once when visible again', async () => {
  const { realtime, onRefresh } = await mount({ events: ['a:changed'], minIntervalMs: 1000, refreshOnFocus: false })
  realtime.emit('a:changed')
  expect(onRefresh).not.toHaveBeenCalled()

  makeHidden()
  act(() => { vi.advanceTimersByTime(5000) })
  expect(onRefresh).not.toHaveBeenCalled()

  makeVisible()
  expect(onRefresh).toHaveBeenCalledOnce()
})
