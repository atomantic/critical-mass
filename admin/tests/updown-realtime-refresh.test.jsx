import React from 'react'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { BrowserRouter } from '../src/lib/router'
import UpDownDashboard from '../src/components/updown/Dashboard.jsx'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

const feed = vi.hoisted(() => ({ tick: null }))
let realtime
beforeEach(() => { realtime = fakeRealtime({ shared: true, startConnected: true }) })
vi.mock('../src/hooks/useUpDownSocket', () => ({
  useUpDownSocket: () => ({ connected: true, tick: feed.tick, indicators: null, signal: null, scorecard: null }),
}))
vi.mock('../src/components/updown/PriceChart', () => ({
  default: ({ contract }) => <div data-testid="chart-target">{contract?.target ?? 'none'}</div>,
}))
vi.mock('../src/components/updown/SignalPanel', () => ({
  default: ({ position }) => <div data-testid="signal-position">{position?.entryPrice ?? 'none'}</div>,
}))
vi.mock('../src/components/updown/SignalBanner', () => ({
  default: ({ position }) => <div data-testid="banner-position">{position?.entryPrice ?? 'none'}</div>,
}))
vi.mock('../src/components/updown/TimeWarningBanner', () => ({
  default: ({ expiry, timeRemaining }) => (
    <div data-testid="countdown">{String(expiry)} / {String(timeRemaining ?? 'status expiry')}</div>
  ),
}))
vi.mock('../src/components/updown/ContractSetup', () => ({ default: () => null }))
vi.mock('../src/components/updown/TradeHistory', () => ({ default: () => null }))
vi.mock('../src/components/updown/ScorecardPanel', () => ({ default: () => null }))
vi.mock('../src/components/updown/TimeframeGrid', () => ({ default: () => null }))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
 feed.tick = null
})

it('refreshes contract and position on change events while stopped, without using an older tick for countdown or P&L', async () => {
  let now = 1_800_000_000_000
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const oldExpiry = now + 2 * 60 * 60 * 1000
  const newExpiry = now + 8 * 60 * 60 * 1000
  feed.tick = {
    price: 100,
    timestamp: now,
    timeRemaining: 2 * 60 * 60 * 1000,
    contract: { expiry: oldExpiry },
    pnl: { pnl: 999 },
  }
  let status = {
    running: false,
    priceSource: 'coinbase',
    contract: { expiry: oldExpiry, target: 100 },
    position: { entryPrice: 80, contracts: 1, direction: 'up' },
    signalHistory: [],
  }
  const fetch = vi.fn(async url => {
    if (url === '/api/updown/status') return Response.json(structuredClone(status))
    return Response.json({})
  })
  mockApi([
    'GET /api/btc-feed/seconds?seconds=300',
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
  ], fetch)

  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  expect((await screen.findByTestId('chart-target')).textContent).toBe('100')
  expect(screen.getByTestId('signal-position').textContent).toBe('80')

  status = {
    ...status,
    contract: { expiry: newExpiry, target: 120 },
    position: { entryPrice: 90, contracts: 2, direction: 'up' },
  }
  now += 2000
  act(() => realtime.emit('updown:changed', { field: 'contract' }))
  await waitFor(() => expect(screen.getByTestId('chart-target').textContent).toBe('120'))
  expect(screen.getByTestId('signal-position').textContent).toBe('90')
  expect(screen.getByTestId('banner-position').textContent).toBe('90')
  expect(screen.getByTestId('countdown').textContent).toBe(`${newExpiry} / status expiry`)
  const pnlRow = screen.getByText('Unrealized P&L').parentElement
  expect(within(pnlRow).getByText(/\$0\.20/)).toBeTruthy()
  expect(screen.queryByText('Contract P&L')).toBeNull()
  expect(screen.queryByText('$999.00')).toBeNull()

  status = { ...status, position: null }
  now += 2000
  act(() => realtime.emit('updown:changed', { field: 'position' }))
  await waitFor(() => expect(screen.getByTestId('signal-position').textContent).toBe('none'))
  expect(screen.getByTestId('banner-position').textContent).toBe('none')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Clear tracker' })).toBeNull())
  expect(fetch.mock.calls.filter(([url]) => url === '/api/updown/status')).toHaveLength(3)
})
