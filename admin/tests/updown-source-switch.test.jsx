import React from 'react'
import { expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { BrowserRouter } from '../src/lib/router'
import UpDownDashboard from '../src/components/updown/Dashboard.jsx'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

vi.mock('../src/components/updown/PriceChart', () => ({
  default: ({ signalAnnotations }) => <div data-testid="markers">{signalAnnotations.map(a => a.timestamp).join(',')}</div>,
}))
vi.mock('../src/components/updown/SecondChart', () => ({ default: () => null }))
vi.mock('../src/components/updown/ContractSetup', () => ({ default: () => null }))
vi.mock('../src/components/updown/PositionTracker', () => ({ default: () => null }))
vi.mock('../src/components/updown/TradeHistory', () => ({ default: () => null }))
vi.mock('../src/components/updown/PriceSourceControl', () => ({ default: () => null }))
vi.mock('../src/components/updown/UpDipPanel', () => ({ default: () => null }))
vi.mock('../src/components/updown/TimeframeGrid', () => ({ default: () => null }))
vi.mock('../src/components/updown/SignalBanner', () => ({
  default: ({ signal, indicators }) => (
    <div data-testid="banner">{`${signal?.timestamp ?? 'no-signal'} ${indicators?.score ?? 'no-indicators'}`}</div>
  ),
}))
vi.mock('../src/components/updown/ScorecardPanel', () => ({
  default: ({ scorecard, perp }) => <div data-testid="scorecard">{`${scorecard?.calls ?? 0} calls, perp ${perp?.totalPnl ?? 'none'}`}</div>,
}))

const LIVE_AT = Date.UTC(2026, 0, 2, 12, 0, 0)

it('drops the archived source\'s live values when the paper history moves to another source', async () => {
  const realtime = fakeRealtime({ shared: true, startConnected: true })
  let now = 1_800_000_000_000
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  let status = {
    running: true, priceSource: 'coinbase', stateSource: 'coinbase', priceFresh: true, lastPrice: 100, lastTickAt: now,
    scorecard: { calls: 1 }, perp: { totalPnl: 1 }, signalHistory: [],
  }
  mockApi([
    'GET /api/updown/status',
    'GET /api/updown/up-dip',
  ], async url => Response.json(url === '/api/updown/status' ? structuredClone(status) : {}))
  const statusChanged = async (event, payload) => {
    now += 2000
    status = { ...status, lastTickAt: now }
    await act(async () => { realtime.emit(event, payload) })
  }

  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  fireEvent.click(await screen.findByRole('tab', { name: /Experimental Signals/ }))
  fireEvent.click(screen.getByRole('button', { name: /Scorecard & perp paper book/ }))

  // Live values from the first source.
  act(() => {
    realtime.emit('updown:signal', { timestamp: LIVE_AT, type: 'BUY', action: 'OPEN', filled: true, score: 50, confidence: 0.77 })
    realtime.emit('updown:indicators', { type: 'BUY', score: 42, perp: { totalPnl: 999 } })
  })
  status = { ...status, scorecard: { calls: 778 } }
  await statusChanged('updown:scorecard', { calls: 778 })
  await waitFor(() => expect(screen.getByTestId('scorecard').textContent).toBe('778 calls, perp 999'))
  expect(screen.getByTestId('banner').textContent).toBe(`${LIVE_AT} 42`)
  expect(screen.getByText('Strength 77%')).toBeTruthy()

  // A switch back to the stamped source changes only the setting.
  status = { ...status, priceSource: 'cryptocom' }
  await statusChanged('updown:changed', { field: 'priceSource' })
  expect(screen.getByText('Strength 77%')).toBeTruthy()
  expect(screen.getByTestId('banner').textContent).toBe(`${LIVE_AT} 42`)

  // An archiving switch, with UpDown stopped so no live packet replaces the old ones.
  status = { ...status, running: false, stateSource: 'cryptocom', scorecard: { calls: 0 }, perp: { totalPnl: 0 } }
  await statusChanged('updown:changed', { field: 'priceSource' })
  await waitFor(() => expect(screen.getByTestId('scorecard').textContent).toBe('0 calls, perp 0'))
  expect(screen.getByTestId('banner').textContent).toBe('no-signal no-indicators')
  expect(screen.queryByText('Strength 77%')).toBeNull()
  expect(screen.getByText('No signal changes yet.')).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: 'Manual Trading' }))
  expect(screen.getByTestId('markers').textContent).toBe('')

  // The new source's history seeds the markers again.
  status = { ...status, signalHistory: [{ timestamp: LIVE_AT + 1000, type: 'BUY', action: 'OPEN', filled: true }] }
  await statusChanged('updown:changed', { field: 'priceSource' })
  await waitFor(() => expect(screen.getByTestId('markers').textContent).toBe(String(LIVE_AT + 1000)))
})
