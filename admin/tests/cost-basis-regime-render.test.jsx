import React from 'react'
import { beforeEach, expect, it } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import CostBasisDCA from '../src/components/CostBasisDCA'
import CostBasisRegime from '../src/components/CostBasisRegime'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

// Issue #499: the numeric states the Cost Basis page derives (unrealized,
// realized, total return, completed vs current cycles, dry-run badge) and the
// local table overflow wrapper, rendered rather than read from source text.
beforeEach(() => { fakeRealtime({ shared: true, startConnected: true }) })

const serve = ({ position, isDryRun = false, cycles = [], detailFills = [] }) => {
  mockApi([
    'GET /api/coinbase/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async (url) => {
    url = String(url)
    const data = url.includes('/regime/status')
      ? { status: { isDryRun, position, market: { lastPrice: 120 } } }
      : url.includes('/regime/fills/cycles')
        ? { cycles, detailFills, revision: 'r1' }
        : { config: { productId: 'BTC-USDC' } }
    return Response.json(data)
  })
}
const row = (label) => screen.getAllByText(label)[0].parentElement

it('derives unrealized, realized and total-return figures and shows the dry-run badge', async () => {
  serve({
    isDryRun: true,
    position: { totalAsset: 2, totalCostBasis: 200, avgCostBasis: 100, realizedPnL: 30, realizedAssetPnL: 0.5, cyclesCompleted: 3, unrealizedPnL: 40 },
  })
  render(<CostBasisRegime exchange="coinbase" pair="BTC-USDC" />)
  await screen.findByText('Dry-Run Mode')
  // Server unrealized +40 on a 200 cost (20%); 2 BTC x 120 = 240 value; reserves 0.5 x 120 = 60.
  expect(row('Unrealized P&L:').textContent).toContain('+$40.00')
  expect(row('Unrealized P&L:').textContent).toContain('(+20.00%)')
  expect(row('USDC Profit:').textContent).toContain('+$30.00')
  expect(row('Cycles Completed:').textContent).toContain('3')
  expect(row('Combined Value:').textContent).toContain('$300.00')
  expect(row('Total Return:').textContent).toContain('+$130.00')
})

it('omits the dry-run badge for live funds and shows negative unrealized P&L without a plus sign', async () => {
  serve({ position: { totalAsset: 1, totalCostBasis: 150, avgCostBasis: 150, unrealizedPnL: -30 } })
  render(<CostBasisRegime exchange="coinbase" pair="BTC-USDC" />)
  await screen.findByText('Unrealized P&L:')
  expect(screen.queryByText('Dry-Run Mode')).toBeNull()
  const text = row('Unrealized P&L:').textContent
  expect(text).not.toContain('+')
  expect(text).toContain('(')
})

it('shows the server-valued unrealized P&L instead of recomputing it in the browser (#2642)', async () => {
  // A browser recomputation would give 2 x 120 - 200 = +40; the server's value wins.
  serve({ position: { totalAsset: 2, totalCostBasis: 200, avgCostBasis: 100, realizedPnL: 30, realizedAssetPnL: 0.5, unrealizedPnL: 25 } })
  render(<CostBasisRegime exchange="coinbase" pair="BTC-USDC" />)
  await screen.findByText('Unrealized P&L:')
  expect(row('Unrealized P&L:').textContent).toContain('+$25.00')
  expect(row('Unrealized P&L:').textContent).toContain('(+12.50%)')
  // Total Return = realized 30 + unrealized 25 + reserves 0.5 x 120 = 115, APY's totalReturn by construction.
  expect(row('Total Return:').textContent).toContain('+$115.00')
})

it('shows paired USD even for sells with no buys in their cycle and discloses older fills', async () => {
  serve({
    position: { activeCycleId: 'cycle-2' },
    cycles: [
      { cycleId: 'cycle-2', totalBought: 1, totalCost: 100, totalSold: 0.5, totalProceeds: 60, totalPnl: 8, entryCount: 1, exitCount: 1 },
      { cycleId: 'cycle-1', totalBought: 0, totalCost: 0, totalSold: 1, totalProceeds: 110, totalPnl: 7, entryCount: 0, exitCount: 1 },
    ],
    detailFills: [
      { cycleId: 'cycle-2', side: 'sell', timestamp: 2000, size: 0.5, price: 120, quoteAmount: 60 },
      { cycleId: 'cycle-2', side: 'buy', timestamp: 1000, size: 1, price: 100, quoteAmount: 100 },
      { cycleId: 'cycle-1', side: 'sell', timestamp: 900, size: 1, price: 110, quoteAmount: 110 },
    ],
  })
  render(<CostBasisRegime exchange="coinbase" pair="BTC-USDC" />)
  await screen.findByText('Current Cycle (cycle-2)')
  expect(screen.getByText('Realized USD: +$8.00')).toBeTruthy()
  expect(screen.getByText('Realized USD: +$7.00')).toBeTruthy()
  const [active, previous] = screen.getAllByText('Fill details').map(summary => summary.parentElement)
  expect(active.open).toBe(true)
  expect(previous.open).toBe(false)
  expect(previous.querySelector('table')).toBeNull()
  fireEvent.click(within(previous).getByText('Fill details'))
  expect(previous.open).toBe(true)
  expect(await within(previous).findByText('SELL')).toBeTruthy()
  const table = within(active).getByRole('table')
  expect(table.parentElement.className).toContain('overflow-x-auto')
  await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(3))
  expect(within(table).getAllByRole('row').slice(1).map(r => r.cells[1].textContent)).toEqual(['BUY', 'SELL'])
})

it('prices only the held part of a DCA order after a partial cancelled sale', async () => {
  mockApi(['GET /api/coinbase/status?pair=BTC-USDC'], async () => Response.json({ currentPrice: 120 }))
  const order = { date: '2026-11-01', status: 'sell_failed', assetBought: 1, executedSellQuantity: 0.4,
    costBasis: 100, buyPrice: 100, costPerAsset: 100, holdback: 0.1, sellQuantity: 0.5, sellPrice: 130, netFees: 0 }
  render(<CostBasisDCA pair="BTC-USDC" summary={{ config: { productId: 'BTC-USDC' }, costBasis: {
    totalAssetBought: 1, totalCostBasis: 100, avgCostPerAsset: 100, pendingAsset: 0, pendingCostBasis: 0,
    reservesAsset: 0.1, reservesCostBasis: 10, reservesAvgCost: 100, orderBreakdown: [order],
  } }} />)
  expect(await screen.findByText('+$12.00 (20.0%)')).toBeTruthy()
})
