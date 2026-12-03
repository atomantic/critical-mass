import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useMultiRegimeStatuses, useRegimeEvents } from '../src/hooks/useTradeEvents'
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

describe('useMultiRegimeStatuses', () => {
  it('renders with the real hook, receives status events, and removes its listeners on unmount', () => {
    const { result, unmount } = renderHook(() => useMultiRegimeStatuses())

    expect(result.current.connected).toBe(true)
    expect(socket.rooms).toEqual(new Set(['regime:status:all']))
    expect(on.mock.calls.map(([event]) => event)).toEqual([
      'connect', 'disconnect', 'regime:status',
    ])
    expect(client.listeners('regime:status').length).toBe(1)

    const status = { isRunning: true, position: { totalCostBasis: 42 } }
    act(() => socket.emit('regime:status', { exchange: 'coinbase', pair: 'BTC-USDC', status }))

    expect(result.current.statuses['coinbase::BTC-USDC']).toEqual(status)

    unmount()

    expect(socket.rooms.size).toBe(0)
    expect(client.listeners('connect').length).toBe(0)
    expect(client.listeners('disconnect').length).toBe(0)
    expect(client.listeners('regime:status').length).toBe(0)
    expect(off.mock.calls.map(([event]) => event)).toEqual([
      'connect', 'disconnect', 'regime:status',
    ])
  })
})


it('moves dashboard subscriptions when the fund changes and releases them on unmount', () => {
  const { rerender, unmount } = renderHook(({ exchange, pair }) => useRegimeEvents(exchange, pair),
    { initialProps: { exchange: 'gemini', pair: 'BTCUSD' } })
  expect(socket.rooms).toEqual(new Set(['regime:status:gemini:BTCUSD']))
  rerender({ exchange: 'gemini', pair: 'ETHUSD' })
  expect(socket.frames).toContainEqual({ t: 'unsub', r: 'regime:status:gemini:BTCUSD' })
  expect(socket.rooms).toEqual(new Set(['regime:status:gemini:ETHUSD']))
  unmount()
  expect(socket.rooms.size).toBe(0)
})

it('fences old-fund socket and action snapshots while retaining new-fund updates across reconnects', () => {
  const { result, rerender } = renderHook(({ pair }) => useRegimeEvents('gemini', pair),
    { initialProps: { pair: 'BTCUSD' } })
  act(() => socket.emit('regime:status', { exchange: 'gemini', pair: 'BTCUSD', status: { isRunning: true, risk: { old: true }, market: { lastPrice: 100 } } }))
  expect(result.current.status.market.lastPrice).toBe(100)
  const oldHandler = [...client.listeners('regime:status')][0]
  const oldSetStatus = result.current.setStatus

  rerender({ pair: 'ETHUSD' })
  expect(result.current.status).toBeNull()
  expect(result.current.statusSeq).toBe(0)
  act(() => oldHandler({ exchange: 'gemini', pair: 'BTCUSD', status: { isRunning: true, market: { lastPrice: 101 } } }))
  expect(result.current.status).toBeNull()

  act(() => socket.emit('regime:status', { exchange: 'gemini', pair: 'ETHUSD', status: { isRunning: true, market: { lastPrice: 200 } } }))
  expect(result.current.status.market.lastPrice).toBe(200)
  expect(result.current.status.risk).toBeUndefined()
  act(() => oldSetStatus({ isRunning: false, market: { lastPrice: 1 } }))
  expect(result.current.status.market.lastPrice).toBe(200)

  act(() => result.current.setStatus({ isRunning: false, market: { lastPrice: 201 } }))
  expect(result.current.status).toEqual({ isRunning: false, market: { lastPrice: 201 } })
  act(() => socket.latest().fail())
  expect(result.current.connected).toBe(false)
  expect(result.current.status.market.lastPrice).toBe(201)
  act(() => socket.reconnect())
  expect(result.current.connected).toBe(true)
  expect(result.current.status.market.lastPrice).toBe(201)
})

it('does not revive a prior visit or accept its callbacks after A → B → A', () => {
  const { result, rerender } = renderHook(({ pair }) => useRegimeEvents('gemini', pair),
    { initialProps: { pair: 'BTCUSD' } })
  act(() => socket.emit('regime:status', { exchange: 'gemini', pair: 'BTCUSD', status: { isRunning: true, market: { lastPrice: 100 } } }))
  const oldHandler = [...client.listeners('regime:status')][0]
  const oldSetStatus = result.current.setStatus
  rerender({ pair: 'ETHUSD' })
  expect(result.current.status).toBeNull()
  rerender({ pair: 'BTCUSD' })
  expect(result.current.status).toBeNull()
  expect(result.current.statusSeq).toBe(0)

  act(() => socket.emit('regime:status', { exchange: 'gemini', pair: 'BTCUSD', status: { isRunning: true, market: { lastPrice: 200 } } }))
  act(() => oldHandler({ exchange: 'gemini', pair: 'BTCUSD', status: { isRunning: true, market: { lastPrice: 101 } } }))
  act(() => oldSetStatus({ isRunning: false, market: { lastPrice: 1 } }))
  expect(result.current.status).toEqual({ isRunning: true, market: { lastPrice: 200 } })
  act(() => result.current.setStatus({ isRunning: false, market: { lastPrice: 201 } }))
  expect(result.current.status.market.lastPrice).toBe(201)
  act(() => socket.latest().fail())
  act(() => socket.reconnect())
  expect(result.current.connected).toBe(true)
  expect(result.current.status.market.lastPrice).toBe(201)
})
