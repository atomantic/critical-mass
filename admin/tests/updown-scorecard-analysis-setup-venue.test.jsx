import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import { BrowserRouter } from '../src/lib/router'
import ScorecardAnalysis from '../src/components/updown/ScorecardAnalysis.jsx'
import { jsonReply, mockApi, scorecardRoute } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

afterEach(() => { vi.restoreAllMocks() })

it('names the price source, breaks perp results down by setup and reloads when the source changes', async () => {
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const realtime = fakeRealtime({ shared: true, startConnected: true })
  let payload = {
    priceSource: 'coinbase',
    summary: { predictions: 3 },
    catalog: { indicators: [], timeframes: [] },
    perpAnalysis: {
      wins: 2,
      losses: 1,
      bySource: {
        'flush-setup': { rounds: 2, wins: 2, net: 12.5 },
        composite: { rounds: 1, wins: 0, net: -3 },
      },
    },
  }
  mockApi([scorecardRoute(7)], async () => jsonReply(payload))

  render(<BrowserRouter><ScorecardAnalysis /></BrowserRouter>)
  const table = await screen.findByRole('table', { name: 'Perp Results by Setup' })
  const cells = name => within(within(table).getByRole('rowheader', { name }).closest('tr'))
    .getAllByRole('cell').map(cell => cell.textContent)
  expect(cells('Flush setup')).toEqual(['2', '2', '$12.50'])
  expect(cells('Composite')).toEqual(['1', '0', '-$3.00'])
  expect(screen.getByText(/Price source: Coinbase/)).toBeTruthy()

  payload = { ...payload, priceSource: 'cryptocom', perpAnalysis: null }
  now += 31_000
  act(() => realtime.emit('updown:changed', { field: 'priceSource' }))
  await waitFor(() => expect(screen.getByText(/Price source: Crypto\.com index/)).toBeTruthy())
  expect(screen.queryByRole('table', { name: 'Perp Results by Setup' })).toBeNull()
})
