import React from 'react'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import CostBasisRegime from '../src/components/CostBasisRegime'
import { mockApi } from './fixtures/vitestApi'
import { getRealtimeClient } from '../src/lib/realtime'
import { fakeRealtime } from './fixtures/fakeRealtime'

// Cost basis re-reads on `regime:changed` for its own fund, not on a timer.
let socket
beforeEach(() => { socket = fakeRealtime({ shared: true, startConnected: true }) })

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

const body = (url) => {
  if (url.includes('/regime/status')) return { status: { position: {}, market: { lastPrice: 100 } } }
  if (url.includes('/regime/fills/cycles')) return { cycles: [], revision: 'r1' }
  return { config: { productId: 'BTC-USDC' } }
}

it('re-reads for its own fund only, once per throttle window, and rereads a change that lands mid-read', async () => {
  vi.useFakeTimers()
  const reads = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/regime/fills/cycles')).length
  let release
  let hold = false
  const gate = () => new Promise(resolve => { release = resolve })
  const fetchMock = vi.fn(async (url) => {
    url = String(url)
    if (hold && url.includes('/regime/fills/cycles')) await gate()
    return Response.json(body(url))
  })
  mockApi([
    'GET /api/coinbase/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC&revision=r1',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], fetchMock)
  await act(async () => { render(<CostBasisRegime exchange="coinbase" pair="BTC-USDC" />) })
  expect(reads()).toBe(1)

  await act(async () => { socket.emit('regime:changed', { exchange: 'gemini', pair: 'BTC-USDC' }) })
  expect(reads()).toBe(1)

  await act(() => vi.advanceTimersByTimeAsync(2000))
  hold = true
  await act(async () => { socket.emit('regime:changed', { exchange: 'coinbase', pair: 'BTC-USDC' }) })
  expect(reads()).toBe(2)
  // A second change while that read is still pending is queued, not dropped.
  await act(async () => { socket.emit('regime:state', { exchange: 'coinbase', pair: 'BTC-USDC' }) })
  hold = false
  await act(async () => { release() })
  await act(() => vi.advanceTimersByTimeAsync(2000))
  expect(reads()).toBe(3)
  expect(fetchMock.mock.calls.filter(([url]) => url.includes('/regime/status'))).toHaveLength(1)
})

it('keeps a newer socket price when an older HTTP batch settles later', async () => {
  let releaseFills
  mockApi([
    'GET /api/coinbase/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async url => {
    url = String(url)
    if (url.includes('/regime/fills/cycles')) {
      await new Promise(resolve => { releaseFills = resolve })
    }
    return Response.json(body(url))
  })
  render(<CostBasisRegime exchange="coinbase" pair="BTC-USDC" />)
  await waitFor(() => expect(releaseFills).toBeTypeOf('function'))
  await act(async () => {
    socket.emit('regime:status', { exchange: 'coinbase', pair: 'BTC-USDC', status: { isRunning: true, market: { lastPrice: 110 } } })
  })
  await act(async () => { releaseFills() })
  expect(await screen.findByText('$110.00')).toBeTruthy()
  await act(async () => {
    socket.emit('regime:status', { exchange: 'coinbase', pair: 'BTC-USDC', status: { isRunning: true, market: { lastPrice: 110 } } })
  })
  expect(screen.getByText('$110.00')).toBeTruthy()
})

it('ignores a delayed prior-fund socket callback during a new fund read', async () => {
  let releaseNewFills
  mockApi([
    'GET /api/coinbase/config?pair=BTC-USDC',
    'GET /api/coinbase/config?pair=ETH-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=ETH-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=ETH-USDC',
  ], async url => {
    url = String(url)
    const isNewFund = url.includes('ETH-USDC')
    if (isNewFund && url.includes('/regime/fills/cycles')) {
      await new Promise(resolve => { releaseNewFills = resolve })
    }
    const data = url.includes('/regime/status')
      ? { status: { isRunning: true, position: {}, market: { lastPrice: isNewFund ? 200 : 100 } } }
      : url.includes('/regime/fills/cycles') ? { cycles: [], revision: 'r1' } : { config: { productId: isNewFund ? 'ETH-USDC' : 'BTC-USDC' } }
    return Response.json(data)
  })
  const { rerender } = render(<CostBasisRegime exchange="coinbase" pair="BTC-USDC" />)
  expect(await screen.findByText('$100.00')).toBeTruthy()
  await act(async () => {
    socket.emit('regime:status', { exchange: 'coinbase', pair: 'BTC-USDC', status: { isRunning: true, market: { lastPrice: 110 } } })
  })
  expect(screen.getByText('$110.00')).toBeTruthy()
  const oldHandler = getRealtimeClient().listeners('regime:status')[0]
  rerender(<CostBasisRegime exchange="coinbase" pair="ETH-USDC" />)
  await waitFor(() => expect(releaseNewFills).toBeTypeOf('function'))
  await act(async () => {
    oldHandler({ exchange: 'coinbase', pair: 'BTC-USDC', status: { isRunning: true, market: { lastPrice: 120 } } })
    releaseNewFills()
  })
  expect(await screen.findByText('$200.00')).toBeTruthy()
  expect(screen.queryByText('$120.00')).toBeNull()
  await act(async () => {
    socket.emit('regime:status', { exchange: 'coinbase', pair: 'ETH-USDC', status: { isRunning: true, market: { lastPrice: 210 } } })
  })
  expect(screen.getByText('$210.00')).toBeTruthy()
})
