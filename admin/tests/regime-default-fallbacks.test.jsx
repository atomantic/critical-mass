import React from 'react'
import { render, screen } from '@testing-library/react'
import { it, expect } from 'vitest'
import PositionCard from '../src/components/regime/PositionCard'
import RiskLimitsPanel from '../src/components/regime/RiskLimitsPanel'

// Dashboards read regime settings through fieldValue (shared REGIME_DEFAULTS), so
// the real default shows before the config loads and a stored 0 is not replaced.
it('PositionCard shows the real Max Cycle Buys default (500) with no loaded config', () => {
  render(
    <PositionCard
      position={{ totalAsset: 1, totalCostBasis: 100, avgCostBasis: 100, cycleBuys: 2 }}
      apy={{ depositedCapital: 1000, elapsedDays: 5 }}
      market={{ lastPrice: 100 }}
      asset="BTC"
      isDryRun={false}
      exchange="coinbase"
      pairQuery=""
    />,
  )
  expect(screen.getByText('Buys 2/500')).toBeTruthy()
})

it('RiskLimitsPanel shows a stored $0 deployment cap as $0, not the default', () => {
  render(<RiskLimitsPanel quoteCurrency="USD" risk={{}} position={{ totalCostBasis: 0 }} config={{ maxUsdcDeployed: 0 }} committedUsdc={0} asset="BTC" setDrawdownResumeConfirm={() => {}} />)
  expect(screen.getByText('/ $0')).toBeTruthy()
})

it('RiskLimitsPanel falls back to the shared defaults when a setting is absent', () => {
  render(<RiskLimitsPanel quoteCurrency="USD" risk={{}} position={{ totalCostBasis: 0 }} config={{}} committedUsdc={0} asset="BTC" setDrawdownResumeConfirm={() => {}} />)
  expect(screen.getByText('/ $10000')).toBeTruthy()
  expect(screen.getByText('/ 20%')).toBeTruthy()
})

it('RiskLimitsPanel keeps the utilization bar finite for a $0 cap with pending orders', () => {
  const { container } = render(<RiskLimitsPanel quoteCurrency="USD" risk={{}} position={{ totalCostBasis: 0 }} config={{ maxUsdcDeployed: 0 }} committedUsdc={50} asset="BTC" setDrawdownResumeConfirm={() => {}} />)
  const widths = [...container.querySelectorAll('[style*="width"]')].map(el => el.style.width)
  expect(widths.length).toBeGreaterThan(0)
  expect(widths.some(width => width.includes('NaN'))).toBe(false)
  expect(widths).toContain('100%')
})
