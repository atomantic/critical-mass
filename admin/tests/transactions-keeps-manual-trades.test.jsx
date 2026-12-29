import React from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import App from '../src/App'
import { BrowserRouter } from '../src/lib/router'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

vi.mock('../src/hooks/useTradeEvents', () => ({ useTradeEvents: () => {} }))
vi.mock('../src/hooks/useRealtimeConnection', () => ({ useRealtimeConnection: () => true }))
vi.mock('../src/components/sentinel/AlertBanner', () => ({ default: () => null }))
vi.mock('../src/components/LegacyDcaBanner', () => ({ default: () => null }))

beforeEach(() => {
  fakeRealtime({ shared: true, startConnected: true })
})

const ok = body => Response.json(body)

it('keeps the Manual Trades panel and its input across a fills filter change', async () => {
  window.history.replaceState({}, '', '/coinbase/BTC-USDC/transactions')
  mockApi([
    'GET /api/exchanges',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=buy&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100&revision=r1',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async url => {
    if (url === '/api/exchanges') {
      return ok({ exchanges: [{ name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC' }] })
    }
    if (url.includes('/regime/fills')) {
      return ok({
        revision: 'r1',
        fills: [{ tradeId: 'ledger-buy', timestamp: '2026-12-05T12:00:00.000Z', cycleId: 'cycle-1', side: 'buy', size: 0.01, price: 50000, quoteAmount: 500, fee: 0, holdbackAsset: null, pnl: null }],
        cycleIds: [],
        summary: { totalBuys: 1, totalSells: 0, totalAssetBought: 0.01, totalBtcSold: 0, totalFees: 0, totalPnL: 0, totalHoldbackBtc: 0, totalHoldbackValue: 0 },
        pageInfo: { page: 0, pageCount: 1, total: 1, start: 1, end: 1, hasPrev: false, hasNext: false },
      })
    }
    if (url.includes('/regime/status')) return ok({ status: { isDryRun: false } })
    if (url.includes('/manual-trades')) return ok({ success: true, trades: [] })
  })
  render(<BrowserRouter><App /></BrowserRouter>)

  expect(screen.queryByRole('heading', { name: 'Open Orders' })).toBeNull()
  expect(screen.queryByRole('columnheader', { name: 'Type' })).toBeNull()
  expect(await screen.findByRole('heading', { name: 'Summary' })).toBeTruthy()
  expect(screen.getByRole('columnheader', { name: 'Time' })).toBeTruthy()
  expect(screen.getByText('cycle-1')).toBeTruthy()

  fireEvent.click(await screen.findByRole('button', { name: /Reconcile Ledger/ }))
  fireEvent.change(screen.getByLabelText('Start Date'), { target: { value: '2026-09-01' } })
  const fillsReads = () => fetch.mock.calls.filter(([url]) => url.includes('/regime/fills')).length
  const before = fillsReads()

  fireEvent.click(screen.getByRole('button', { name: 'Buys' }))
  await waitFor(() => expect(fillsReads()).toBeGreaterThan(before))
  await new Promise(resolve => setTimeout(resolve, 0))

  expect(screen.getByLabelText('Start Date').value).toBe('2026-09-01')
})
