import React from 'react'
import { expect, it } from 'vitest'
import { act, screen, within, cleanup as unmountRendered } from '@testing-library/react'
import Dashboard from '../src/components/Dashboard'
import CostBasisDCA from '../src/components/CostBasisDCA'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'


async function renderDashboard(realizedProfit, costBasis = {}, assetReserves = 0.002) {
  const summary = {
    config: { totalAllocation: 1000, productId: 'ETH-USDC' },
    state: { usdcFundSize: 900, assetReserves, orders: [] },
    stats: { totalBuys: 2, totalSells: 1, pendingOrders: 0, allocationUsed: 200,
      allocationRemaining: 800, intervalsRun: 2, totalFees: 3, totalRebates: 1, netFees: 2, realizedProfit },
    costBasis, nextTrade: { enabled: true, remaining: 800, nextTradeAmount: 30,
      nextTradeTime: '2026-01-01T00:00:00.000Z' },
  }
  await act(async () => { render(<Dashboard pair="ETH-USDC" summary={summary} />) })
}

function stubDashboard() {
  fakeRealtime({ shared: true })
  mockApi({
    'GET /api/coinbase/status?pair=ETH-USDC': { currentPrice: 2000 },
    'GET /api/coinbase/regime/status?pair=ETH-USDC': { running: true },
  })
}

it('shows unavailable DCA realized profit instead of a green zero', async () => {
  stubDashboard()
  await renderDashboard(null)
  const realized = within(screen.getByText('Realized').parentElement)
  expect(realized.getByText('—')).toBeTruthy()
  expect(realized.getByText(/Unavailable for Simple DCA/)).toBeTruthy()
  expect(screen.getByText('$900.00')).toBeTruthy()
  expect(screen.getByText('$30.00')).toBeTruthy()
})

it('continues to display a measured zero or nonzero realized profit', async () => {
  stubDashboard()
  await renderDashboard(0, {}, 0)
  expect(within(screen.getByText('Realized').parentElement).getByText('+$0.00')).toBeTruthy()
  expect(screen.queryByText(/Unavailable for Simple DCA/)).toBeNull()
  unmountRendered()
  await renderDashboard(12.34, {}, 0)
  expect(within(screen.getByText('Realized').parentElement).getByText('+$12.34')).toBeTruthy()
})

it('keeps unavailable Fibonacci holdings costs out of both accounting surfaces', async () => {
  stubDashboard()
  await renderDashboard(null, null)
  const floating = within(screen.getByText('Float P&L').parentElement)
  expect(floating.getByText('—')).toBeTruthy()
  expect(screen.getAllByText(/Unavailable for Fibonacci DCA/).length).toBeGreaterThan(0)
  expect(screen.getAllByText(/Cost: —/).length).toBeGreaterThan(0)
  unmountRendered()
  await act(async () => {
    render(<CostBasisDCA pair="ETH-USDC" summary={{ config: { dcaStrategy: 'fibonacci' }, costBasis: null }} />)
  })
  expect(screen.getByText(/Cost basis is unavailable for Fibonacci DCA/)).toBeTruthy()
  expect(screen.queryByText(/Run the bot/)).toBeNull()
})
