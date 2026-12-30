import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { BrowserRouter } from '../src/lib/router'
import UpDownDashboard from '../src/components/updown/Dashboard.jsx'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

vi.mock('../src/components/charts/BTCPriceChart', () => ({ default: () => null }))
vi.mock('../src/components/updown/SecondChart', () => ({ default: () => null }))

afterEach(() => vi.useRealTimers())

it('lets a stale tick countdown go while UpDown is stopped', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  const realtime = fakeRealtime({ shared: true, startConnected: true })
  const expiry = Date.now() + 9 * 3600_000
  mockApi([
    'GET /api/updown/config',
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
    'GET /api/updown/trades?order=desc&limit=50&offset=0',
    'GET /api/updown/providers',
  ], async url => Response.json(url === '/api/updown/status'
    ? { running: false, contract: { expiry }, signalHistory: [], scorecard: {} }
    : {}))

  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  await screen.findByRole('tab', { name: 'Manual Trading' })

  const banner = () => screen.getByTestId('time-warning-live').parentElement.textContent
  // A tick a little under the contract's own countdown, so its snapshot is recognisable.
  await act(async () => {
    realtime.emit('updown:tick', { price: 90000, timestamp: Date.now(), timeRemaining: 8.5 * 3600_000, contract: { expiry } })
    await vi.advanceTimersByTimeAsync(500)
  })
  expect(banner()).toContain('08:30:00')

  // Just past the price freshness window: only the banner's own clock can drop the snapshot.
  await act(async () => { await vi.advanceTimersByTimeAsync(40_000) })
  expect(banner()).not.toContain('08:30:00')
  expect(banner()).toContain('08:59:')
})
