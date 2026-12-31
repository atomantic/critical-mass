import React from 'react'
import { expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import RegimeDashboard from '../src/components/RegimeDashboard'
import { mockApi } from './fixtures/vitestApi'

// Replaces the source-text 'Wiring' asserts at the end of
// tests/open-order-relations.test.js: Open Orders is fed the UNFILTERED fill
// ledger, and the All Cycles / Current Cycle toggle lives in Filled Orders.
const fixture = vi.hoisted(() => ({ status: null, setStatus: vi.fn(), initializeFromCache: vi.fn() }))
vi.mock('../src/hooks/useChartDataBuffer', () => ({ useChartDataBuffer: () => ({ priceHistory: [], atrHistory: [], regimeHistory: [], initializeFromCache: fixture.initializeFromCache }) }))
vi.mock('../src/components/charts/RegimePriceChart', () => ({ default: () => null }))
vi.mock('../src/components/charts/VolatilityChart', () => ({ default: () => null }))
vi.mock('../src/components/charts/RegimeTimeline', () => ({ default: () => null }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({ default: () => null }))

const buy = (orderId, extra) => ({ orderId, side: 'buy', size: 1, price: 100, quoteAmount: 100, timestamp: 1, ...extra })

it('keeps an older cycle\'s buy linked to its open TP when Filled Orders is narrowed to the current cycle', async () => {
  fixture.status = {
    isRunning: true, entryMode: 'ladder', lifecycle: { lifecycle: 'active' },
    market: { lastPrice: 60000 }, position: { cycleBuys: 1, totalAsset: 1, totalCostBasis: 100, avgCostBasis: 100 },
    regime: { mode: 'HARVEST', since: Date.now() }, health: { mode: 'ACTIVE' }, risk: {},
    pendingOrders: [{ orderId: 'tp-old', type: 'take_profit', status: 'open', size: 1, price: 120, placedAt: Date.now() - 1000 }],
  }
  const fills = [buy('old-buy', { cycleId: 'cycle-1', sellOrderId: 'tp-old' }), buy('new-buy', { cycleId: 'cycle-2' })]
  mockApi([
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/state?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
  ], async url => Response.json(url.includes('/regime/status') ? { status: fixture.status }
    : url.includes('/regime/config') ? { config: { productId: 'BTC-USDC' } }
    : url.includes('/regime/fills') ? { detailFills: fills, fillCount: 2, fillCycleGroups: [], latestCycleId: 'cycle-2' }
    : {}))
  render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)

  fireEvent.click(await screen.findByRole('tab', { name: /Orders & Execution/ }))
  const toggle = await screen.findByRole('button', { name: 'All Cycles' })
  const openRow = async () => (await screen.findByText('tp-old', { exact: false })).closest('tr')
  expect(within(await openRow()).getByText('(1 buy)')).toBeTruthy()
  fireEvent.click(toggle)
  expect(screen.getByRole('button', { name: 'Current Cycle' })).toBeTruthy()
  expect(within(await openRow()).getByText('(1 buy)')).toBeTruthy()
})

it('focuses the order ID filter after Clear filter empties the no-match state', async () => {
  fixture.status = {
    isRunning: true, entryMode: 'ladder', lifecycle: { lifecycle: 'active' },
    market: { lastPrice: 60000 }, position: {}, regime: { mode: 'HARVEST', since: Date.now() }, health: { mode: 'ACTIVE' }, risk: {},
    pendingOrders: [{ orderId: 'tp-open', type: 'take_profit', status: 'open', size: 1, price: 120, placedAt: Date.now() - 1000 }],
  }
  mockApi([
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/state?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
  ], async url => Response.json(url.includes('/regime/status') ? { status: fixture.status }
    : url.includes('/regime/config') ? { config: { productId: 'BTC-USDC' } }
    : url.includes('/regime/fills') ? { detailFills: [], fillCount: 0, fillCycleGroups: [] }
    : {}))
  render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)

  fireEvent.click(await screen.findByRole('tab', { name: /Orders & Execution/ }))
  const filter = await screen.findByLabelText('Filter open orders by ID')
  fireEvent.change(filter, { target: { value: 'nothing' } })
  const clear = screen.getByRole('button', { name: 'Clear filter' })
  clear.focus()
  fireEvent.click(clear)
  expect(document.activeElement).toBe(filter)
  expect(filter.value).toBe('')
})
