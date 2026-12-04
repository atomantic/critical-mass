import React, { useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import TpEditDialog from '../src/components/regime/TpEditDialog'
import PositionCard from '../src/components/regime/PositionCard'
import ChartsRegime from '../src/components/ChartsRegime'
import CostBasisRegime from '../src/components/CostBasisRegime'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

// Sub-dollar pairs (e.g. CRO_USD) must keep their price precision across the
// regime UI, and signed/negative reserve figures must render the same way as
// the Overview and Filled Orders surfaces.
beforeEach(() => {
  fakeRealtime({ shared: true, startConnected: true })
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  delete HTMLDialogElement.prototype.showModal
  delete HTMLDialogElement.prototype.close
})

function TpHarness({ initial, priceDecimals }) {
  const [tp, setTp] = useState(initial)
  return <>
    <TpEditDialog tp={tp} setTp={setTp} busy={false} onSubmit={() => {}} priceDecimals={priceDecimals} />
    <output data-testid="state">{JSON.stringify(tp)}</output>
  </>
}
const tpState = () => JSON.parse(screen.getByTestId('state').textContent)
const baseTp = { bodyLabel: 'Mercury', mode: 'pct', inputValue: '1', priceValue: '0.08500', avgPrice: 0.085, currentPrice: 0.0859, currentTpPct: null }

it('computes the sub-dollar target price at the pair precision, not 2 decimals', () => {
  render(<TpHarness initial={baseTp} priceDecimals={5} />)
  // 0.085 x 1.02 = 0.0867; a 2-decimal rounding would collapse it to $0.09.
  fireEvent.change(screen.getByLabelText('Take-profit % above avg cost'), { target: { value: '2' } })
  expect(tpState().priceValue).toBe('0.08670')
  expect(screen.getByText('= $0.08670')).toBeTruthy()
})

it('shows the current and average cost at the pair precision and accepts sub-cent limit prices', () => {
  render(<TpHarness initial={{ ...baseTp, mode: 'price' }} priceDecimals={5} />)
  expect(screen.getByText('Current: $0.08590')).toBeTruthy()
  expect(screen.getByText('Avg cost: $0.08500')).toBeTruthy()
  const input = screen.getByLabelText('Limit sell price (USD)')
  expect(input.getAttribute('step')).toBe('any')
  expect(input.getAttribute('min')).toBe('0')
  fireEvent.change(input, { target: { value: '0.08585' } })
  expect(tpState().priceValue).toBe('0.08585')
})

it('defaults to 2-decimal pricing when no precision is supplied', () => {
  render(<TpHarness initial={baseTp} />)
  fireEvent.change(screen.getByLabelText('Take-profit % above avg cost'), { target: { value: '5' } })
  expect(tpState().priceValue).toBe('0.09')
})

const positionFixture = (realizedAssetPnL) => ({
  totalAsset: 10,
  totalCostBasis: 800,
  avgCostBasis: 80,
  realizedPnL: -12.5,
  unrealizedPnL: -4.25,
  realizedAssetPnL,
  cyclesCompleted: 2,
})
const renderPosition = (position) => render(
  <PositionCard
    position={position}
    apy={{ depositedCapital: 1000, elapsedDays: 5 }}
    market={{ lastPrice: 100 }}
    config={{}}
    asset="BTC"
    isDryRun={false}
    exchange="coinbase"
    pairQuery="?pair=BTC-USDC"
  />,
)

it('signs negative unrealized and realized USD and shows a negative reserve draw', () => {
  renderPosition(positionFixture(-0.0005))
  expect(screen.getByText('-$4.25')).toBeTruthy()
  expect(screen.getByText('-$12.50')).toBeTruthy()
  const holdback = screen.getByText(/Holdback: -0\.00050000 BTC/)
  expect(holdback.parentElement.className).toContain('text-amber-400')
  expect(screen.getByText('-$0.05')).toBeTruthy()
})

it('keeps the positive holdback presentation for reserve gains', () => {
  renderPosition(positionFixture(0.25))
  const holdback = screen.getByText(/Holdback: \+0\.25000000 BTC/)
  expect(holdback.parentElement.className).toContain('text-orange-400')
  expect(screen.getByText('+$25.00')).toBeTruthy()
})

it('hides the holdback line when reserves are exactly zero', () => {
  renderPosition(positionFixture(0))
  expect(screen.queryByText(/Holdback:/)).toBeNull()
})

it('renders the ATR for a sub-dollar pair with its magnitude precision', async () => {
  mockApi([
    'GET /api/coinbase/candles?pair=CRO-USD&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/chart-data?pair=CRO-USD',
    'GET /api/coinbase/regime/config?pair=CRO-USD',
    'GET /api/coinbase/regime/fills/cycles?pair=CRO-USD',
    'GET /api/coinbase/regime/status?pair=CRO-USD',
  ], async () => Response.json({
    status: { isRunning: true, market: { lastPrice: 0.0859, atr1m: 0.00234 }, position: {} },
    config: {}, buyOrderCount: 0, sellOrderCount: 0, pnlPoints: [], candles: [],
  }))
  render(<ChartsRegime exchange="coinbase" pair="CRO-USD" />)
  expect(await screen.findByText('$0.00234')).toBeTruthy()
})

it('derives the base currency from the pair when the config has no productId', async () => {
  mockApi([
    'GET /api/coinbase/config?pair=CRO-USD',
    'GET /api/coinbase/regime/fills/cycles?pair=CRO-USD',
    'GET /api/coinbase/regime/status?pair=CRO-USD',
  ], async (url) => {
    url = String(url)
    return Response.json(url.includes('/regime/status')
      ? { status: { isDryRun: false, position: { totalAsset: 2, totalCostBasis: 1, avgCostBasis: 0.5, realizedAssetPnL: 0 }, market: { lastPrice: 0.5 } } }
      : url.includes('/regime/fills/cycles') ? { cycles: [], detailFills: [], revision: 'r1' } : { config: {} })
  })
  render(<CostBasisRegime exchange="coinbase" pair="CRO-USD" />)
  expect(await screen.findByText(/Position \+ Reserves:/)).toBeTruthy()
  expect(screen.getByText('2.00000000 CRO')).toBeTruthy()
  expect(screen.queryByText(/BTC/)).toBeNull()
})

it('describes Total Value with the figures the card actually sums', async () => {
  mockApi([
    'GET /api/coinbase/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async (url) => {
    url = String(url)
    return Response.json(url.includes('/regime/status')
      ? { status: { isDryRun: false, position: { totalAsset: 1, totalCostBasis: 100, avgCostBasis: 100 }, market: { lastPrice: 100 } } }
      : url.includes('/regime/fills/cycles') ? { cycles: [], detailFills: [], revision: 'r1' } : { config: { productId: 'BTC-USDC' } })
  })
  render(<CostBasisRegime exchange="coinbase" pair="BTC-USDC" />)
  expect(await screen.findByText(/Position and reserves valued at the current price/)).toBeTruthy()
  expect(screen.queryByText(/realized profit/)).toBeNull()
})
