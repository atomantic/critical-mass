import React from 'react'
import { beforeEach, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import CostBasisRegime from '../src/components/CostBasisRegime'
import TransactionsRegime from '../src/components/TransactionsRegime'
import { formatDateTime } from '../src/utils/format.mjs'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

// #2729: one fill reads as the same `YYYY-MM-DD HH:MM:SS` local stamp on the Cost
// Basis and Transactions tabs, so an operator can match it across tabs by eye.
beforeEach(() => { fakeRealtime({ shared: true, startConnected: true }) })

const FILL_TIME = new Date(2026, 11, 4, 15, 4, 5).getTime()
const STAMP = '2026-12-04 15:04:05'

it('formats the fill time as a local stamp', () => {
  expect(formatDateTime(FILL_TIME, 'localStamp')).toBe(STAMP)
})

it('shows the full date and time on a Cost Basis fill-details row', async () => {
  mockApi([
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async (url) => Response.json(String(url).includes('/regime/status')
    ? { status: { isDryRun: false, position: { activeCycleId: 'cycle-1' }, market: { lastPrice: 120 } } }
    : {
      cycles: [{ cycleId: 'cycle-1', totalBought: 1, totalCost: 100, totalSold: 0, totalProceeds: 0, totalPnl: 0, entryCount: 1, exitCount: 0 }],
      detailFills: [{ cycleId: 'cycle-1', side: 'buy', timestamp: FILL_TIME, size: 1, price: 100, quoteAmount: 100 }],
      revision: 'r1',
    }))
  render(<CostBasisRegime exchange="coinbase" pair="BTC-USDC" />)
  const cell = (await screen.findByText('2026-12-04')).closest('td')
  expect(cell.textContent).toBe(STAMP)
})

it('shows the same stamp on a Transactions row', async () => {
  mockApi([
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async (url) => {
    url = String(url)
    if (url.includes('/regime/fills?')) {
      return Response.json({
        fills: [{ tradeId: 't1', orderId: 'o1', side: 'buy', cycleId: 'cycle-1', timestamp: FILL_TIME, size: 1, price: 100, quoteAmount: 100 }],
        summary: { totalBuys: 1, totalSells: 0 },
        pageInfo: { page: 0, pageSize: 100, total: 1, totalPages: 1 },
        cycleIds: ['cycle-1'],
        revision: 'r1',
      })
    }
    if (url.includes('/regime/status')) return Response.json({ status: { isDryRun: false } })
    return Response.json({ success: true, trades: [] })
  })
  render(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />)
  expect(await screen.findByText(STAMP)).toBeTruthy()
})
