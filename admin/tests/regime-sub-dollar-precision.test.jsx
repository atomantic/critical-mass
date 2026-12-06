import React, { useState } from 'react'
import { beforeEach, expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import TpEditDialog from '../src/components/regime/TpEditDialog'
import PositionCard from '../src/components/regime/PositionCard'
import { getPriceDecimals } from '../src/utils/format.mjs'
import { fakeRealtime } from './fixtures/fakeRealtime'

// Sub-dollar pairs (e.g. CRO_USD) must keep their price precision across the
// regime UI, and signed/negative reserve figures must render the same way as
// the Overview and Filled Orders surfaces.
beforeEach(() => {
  fakeRealtime({ shared: true, startConnected: true })
})

function TpHarness({ initial, priceDecimals, quoteCurrency }) {
  const [tp, setTp] = useState(initial)
  return <>
    <TpEditDialog tp={tp} setTp={setTp} busy={false} onSubmit={() => {}} priceDecimals={priceDecimals} quoteCurrency={quoteCurrency} />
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
  expect(screen.getByText('= $0.0867')).toBeTruthy()
})

it('previews the rounded target price that the order field will submit', () => {
  render(<TpHarness initial={{ ...baseTp, avgPrice: 0.00123456, priceValue: '0.00123' }} priceDecimals={5} />)
  // 0.00123456 x 1.02 = 0.0012592512; the field holds 0.00126, so the preview must read $0.00126.
  fireEvent.change(screen.getByLabelText('Take-profit % above avg cost'), { target: { value: '2' } })
  expect(tpState().priceValue).toBe('0.00126')
  expect(screen.getByText('= $0.00126')).toBeTruthy()
})

it('shows the current and average cost at the pair precision and accepts sub-cent limit prices', () => {
  render(<TpHarness initial={{ ...baseTp, mode: 'price' }} priceDecimals={5} />)
  expect(screen.getByText('Current: $0.0859')).toBeTruthy()
  expect(screen.getByText('Avg cost: $0.0850')).toBeTruthy()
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

it('preserves 8 decimals for sub-cent prices via getPriceDecimals', () => {
  const decimals = getPriceDecimals(0.00123456)
  expect(decimals).toBe(8)
  render(<TpHarness initial={{ ...baseTp, avgPrice: 0.00123456, priceValue: '0.00123456' }} priceDecimals={decimals} />)
  fireEvent.change(screen.getByLabelText('Take-profit % above avg cost'), { target: { value: '2' } })
  expect(tpState().priceValue).toBe('0.00125925')
  expect(screen.getByText('= $0.00125925')).toBeTruthy()
})

it('labels and prefixes non-USD quote currencies in Limit Price and Percentage modes without hardcoding $', () => {
  const { unmount } = render(<TpHarness initial={{ ...baseTp, mode: 'price' }} priceDecimals={5} quoteCurrency="EUR" />)
  expect(screen.getByLabelText('Limit sell price (EUR)')).toBeTruthy()
  expect(screen.getByText('EUR')).toBeTruthy()
  expect(screen.getByText('Current: 0.0859 EUR')).toBeTruthy()
  expect(screen.getByText('Avg cost: 0.0850 EUR')).toBeTruthy()
  expect(screen.queryByText(/\$/)).toBeNull()
  unmount()

  render(<TpHarness initial={{ ...baseTp, mode: 'pct' }} priceDecimals={5} quoteCurrency="EUR" />)
  fireEvent.change(screen.getByLabelText('Take-profit % above avg cost'), { target: { value: '2' } })
  expect(screen.getByText('= 0.0867 EUR')).toBeTruthy()
  expect(screen.queryByText(/\$/)).toBeNull()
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
    apy={{ capitalBasis: 1000, elapsedDays: 5, realizedReturn: position.realizedPnL, reservesValue: position.realizedAssetPnL * 100 }}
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

it('values the held position and position plus reserves at the current price', () => {
  // 10 BTC x $100 = $1,000 held; reserves value $25 comes from the server.
  renderPosition(positionFixture(0.25))
  expect(screen.getByText('Current Value').nextElementSibling.textContent).toBe('$1,000.00')
  expect(screen.getByText('Combined Value').nextElementSibling.textContent).toBe('$1,025.00')
})

it('marks the position values unavailable when held inventory has no price', () => {
  render(
    <PositionCard
      position={positionFixture(0.25)}
      apy={{ capitalBasis: 1000, elapsedDays: 5, realizedReturn: -12.5, reservesValue: 0, totalReturn: -12.5, priceUnknown: true }}
      market={{ lastPrice: 0 }}
      config={{}}
      asset="BTC"
      isDryRun={false}
      exchange="coinbase"
      pairQuery="?pair=BTC-USDC"
    />,
  )
  expect(screen.getByText('Current Value').nextElementSibling.textContent).toBe('Price unavailable')
  expect(screen.getByText('Combined Value').nextElementSibling.textContent).toBe('Price unavailable')
})

it('colors undefined unrealized P&L neutral gray and formats daily/annual run rate with asset unit and clean negative sign', () => {
  render(
    <PositionCard
      position={{ totalAsset: 0, totalCostBasis: 0, realizedAssetPnL: 0 }}
      apy={{
        engineStartTime: 1,
        capitalBasis: 1000,
        elapsedDays: 5,
        cyclesPerDay: 2,
        realizedReturn: 10,
        totalReturn: 10,
        estimatedDailyUsdc: 4,
        estimatedDailyAsset: -0.001,
      }}
      market={{ lastPrice: 100 }}
      config={{}}
      asset="BTC"
      isDryRun={false}
      exchange="coinbase"
      pairQuery="?pair=BTC-USDC"
    />,
  )
  const unrealized = screen.getByText('Unrealized P&L').nextElementSibling
  expect(unrealized.className).toContain('text-gray-400')
  expect(unrealized.className).not.toContain('text-red-400')
  const daily = screen.getByText('Daily realized run rate').parentElement.textContent
  expect(daily).toContain('0.00100000 BTC')
  expect(daily).not.toContain('+ -')
  expect(daily).toContain('$4.00 - 0.00100000 BTC')
  const annual = screen.getByText('Annual realized run rate').parentElement.textContent
  expect(annual).not.toContain('+ -')
  expect(annual).toContain('0.36500000 BTC')
})
