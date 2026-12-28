import React from 'react'
import { expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { BrowserRouter } from '../src/lib/router'
import UpDownDashboard from '../src/components/updown/Dashboard.jsx'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

// PriceChart reads the indicator store through the same selector hook as the real component,
// so a switch that leaves indicators behind shows up in its header labels and daily SMA values.
vi.mock('../src/components/updown/PriceChart', async () => {
  const { useIndicatorSelector, shallowEqual } = await import('../src/hooks/useIndicatorSelector')
  return {
    default: function PriceChartStandIn({ signalAnnotations, subscribeIndicators, getIndicators }) {
      const picked = useIndicatorSelector(subscribeIndicators, getIndicators, raw => ({
        primary: raw?.timeframes?.['5m']?.score ?? null,
        sma50: raw?.dailySMA?.sma50 ?? null,
      }), shallowEqual)
      return (
        <>
          <div data-testid="markers">{signalAnnotations.map(a => a.timestamp).join(',')}</div>
          <div data-testid="chart-indicators">{`${picked.primary ?? 'none'} ${picked.sma50 ?? 'none'}`}</div>
        </>
      )
    },
  }
})
vi.mock('../src/components/updown/SecondChart', () => ({ default: () => null }))
vi.mock('../src/components/updown/ContractSetup', () => ({ default: () => null }))
vi.mock('../src/components/updown/PositionTracker', () => ({ default: () => null }))
vi.mock('../src/components/updown/TradeHistory', () => ({ default: () => null }))
vi.mock('../src/components/updown/PriceSourceControl', () => ({ default: () => null }))
vi.mock('../src/components/updown/UpDipPanel', () => ({ default: () => null }))
vi.mock('../src/components/updown/TimeframeGrid', () => ({
  default: ({ indicators, tickMomentum }) => (
    <div data-testid="timeframes">{`${indicators?.timeframes?.['5m']?.score ?? 'none'} ${tickMomentum?.direction ?? 'none'}`}</div>
  ),
}))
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
  // Tab changes unmount the other tab's panels; the scorecard section also remounts collapsed.
  const openSignalsTab = () => {
    fireEvent.click(screen.getByRole('tab', { name: /Experimental Signals/ }))
    if (!screen.queryByTestId('scorecard')) fireEvent.click(screen.getByRole('button', { name: /Scorecard & perp paper book/ }))
  }
  const liveIndicators = (score, sma50) => ({
    type: 'BUY', score, perp: { totalPnl: 999 }, timeframes: { '5m': { score } }, dailySMA: { sma50, sma100: 8, sma200: 9 },
  })

  render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
  fireEvent.click(await screen.findByRole('tab', { name: /Experimental Signals/ }))
  fireEvent.click(screen.getByRole('button', { name: /Scorecard & perp paper book/ }))

  // Live values from the first source.
  act(() => {
    realtime.emit('updown:signal', { timestamp: LIVE_AT, type: 'BUY', action: 'OPEN', filled: true, score: 50, confidence: 0.77 })
    realtime.emit('updown:indicators', liveIndicators(42, 7))
    realtime.emit('updown:tick', { price: 100, priceSource: 'coinbase', timestamp: now, tickMomentum: { direction: 'up' } })
  })
  status = { ...status, scorecard: { calls: 778 } }
  await statusChanged('updown:scorecard', { calls: 778 })
  await waitFor(() => expect(screen.getByTestId('scorecard').textContent).toBe('778 calls, perp 999'))
  await waitFor(() => expect(screen.getByTestId('timeframes').textContent).toBe('42 up'))
  expect(screen.getByTestId('banner').textContent).toBe(`${LIVE_AT} 42`)
  expect(screen.getByText('Strength 77%')).toBeTruthy()
  fireEvent.click(screen.getByRole('tab', { name: 'Manual Trading' }))
  expect(screen.getByTestId('chart-indicators').textContent).toBe('42 7')
  openSignalsTab()

  // A switch back to the stamped source changes only the setting.
  status = { ...status, priceSource: 'cryptocom' }
  await statusChanged('updown:changed', { field: 'priceSource' })
  expect(screen.getByText('Strength 77%')).toBeTruthy()
  expect(screen.getByTestId('banner').textContent).toBe(`${LIVE_AT} 42`)
  expect(screen.getByTestId('timeframes').textContent).toBe('42 up')
  fireEvent.click(screen.getByRole('tab', { name: 'Manual Trading' }))
  expect(screen.getByTestId('chart-indicators').textContent).toBe('42 7')
  // Packets sent just before the archiving switch wait in the 250 ms throttle window. Stay on
  // Manual Trading so PriceChart is mounted when the switch clears it.
  fireEvent.click(screen.getByRole('tab', { name: 'Manual Trading' }))
  // Hold the 250 ms throttle timers so a slow runner cannot publish these packets before the switch.
  const held = new Map()
  let heldId = 0
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
    if (delay !== 250) return realSetTimeout(callback, delay, ...args)
    const id = `held-${++heldId}`
    held.set(id, callback)
    return id
  })
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation(id => {
    if (!held.delete(id)) realClearTimeout(id)
  })
  act(() => {
    realtime.emit('updown:indicators', liveIndicators(-30, 9))
    realtime.emit('updown:tick', { price: 90, priceSource: 'coinbase', timestamp: now, tickMomentum: { direction: 'down' } })
  })
  // Still queued: the chart keeps the old values until the throttle timer fires.
  expect(screen.getByTestId('chart-indicators').textContent).toBe('42 7')
  expect(held.size).toBe(2)

  // An archiving switch, with UpDown stopped so no live packet replaces the old ones.
  status = { ...status, running: false, stateSource: 'cryptocom', scorecard: { calls: 0 }, perp: { totalPnl: 0 } }
  await statusChanged('updown:changed', { field: 'priceSource' })
  await waitFor(() => expect(screen.getByTestId('chart-indicators').textContent).toBe('none none'))
  expect(screen.getByTestId('markers').textContent).toBe('')

  // The switch cancels the queued timers; firing any survivor must not restore the cleared values.
  expect(held.size).toBe(0)
  act(() => { for (const callback of held.values()) callback() })
  expect(screen.getByTestId('chart-indicators').textContent).toBe('none none')
  expect(screen.getByTestId('markers').textContent).toBe('')

  // The Signals tab shows the same cleared state.
  openSignalsTab()
  await waitFor(() => expect(screen.getByTestId('scorecard').textContent).toBe('0 calls, perp 0'))
  expect(screen.getByTestId('banner').textContent).toBe('no-signal no-indicators')
  expect(screen.queryByText('Strength 77%')).toBeNull()
  expect(screen.getByText('No signal changes yet.')).toBeTruthy()
  expect(screen.getByTestId('timeframes').textContent).toBe('none none')

  // The new source's history seeds the markers again.
  fireEvent.click(screen.getByRole('tab', { name: 'Manual Trading' }))
  status = { ...status, signalHistory: [{ timestamp: LIVE_AT + 1000, type: 'BUY', action: 'OPEN', filled: true }] }
  await statusChanged('updown:changed', { field: 'priceSource' })
  await waitFor(() => expect(screen.getByTestId('markers').textContent).toBe(String(LIVE_AT + 1000)))
})
