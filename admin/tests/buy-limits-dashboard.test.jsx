import React from 'react'
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { BrowserRouter } from '../src/lib/router'
import RiskLimitsPanel from '../src/components/regime/RiskLimitsPanel'
import ConfigurationSummary from '../src/components/regime/ConfigurationSummary'

describe('RiskLimitsPanel 24h Buy Cap', () => {
  const baseProps = {
    quoteCurrency: 'USDC',
    risk: { currentDrawdownPercent: 2.5 },
    position: { totalAsset: 0.1, totalCostBasis: 1000 },
    config: { maxAssetExposure: 1, maxUsdcDeployed: 10000, maxDrawdownPercent: 20 },
    committedUsdc: 0,
    asset: 'BTC',
    setDrawdownResumeConfirm: () => {},
  }

  it('falls back to a 3-column grid when no dailyBuy limit is active', () => {
    const { container } = render(<RiskLimitsPanel {...baseProps} dailyBuy={null} />)
    expect(screen.queryByText('24h Buy Cap')).toBeNull()
    expect(container.querySelector('.grid-cols-3')).toBeTruthy()
    expect(container.querySelector('.sm\\:grid-cols-4')).toBeNull()
  })

  it('renders a 4-column grid with normal utilization styling below 80%', () => {
    const { container } = render(
      <RiskLimitsPanel {...baseProps} dailyBuy={{ heldUsdc: 750, limitUsdc: 2000, reached: false }} />,
    )
    expect(screen.getByText('24h Buy Cap')).toBeTruthy()
    expect(container.querySelector('.sm\\:grid-cols-4')).toBeTruthy()
    const value = screen.getByText('$750.00')
    expect(value.className).toContain('text-white')
    expect(container.querySelector('.bg-cyan-500')).toBeTruthy()
    expect(screen.getByText('/ $2000')).toBeTruthy()
  })

  it('shifts value and progress bar to amber at 80% utilization', () => {
    const { container } = render(
      <RiskLimitsPanel {...baseProps} dailyBuy={{ heldUsdc: 1600, limitUsdc: 2000, reached: false }} />,
    )
    expect(screen.getByText('$1,600.00').className).toContain('text-amber-400')
    expect(container.querySelector('.bg-amber-500')).toBeTruthy()
  })

  it('shifts value and progress bar to red with capped cue when dailyBuy.reached is true', () => {
    const { container } = render(
      <RiskLimitsPanel {...baseProps} dailyBuy={{ heldUsdc: 1998, limitUsdc: 2000, reached: true }} />,
    )
    expect(screen.getByText('$1,998.00').className).toContain('text-red-400')
    expect(container.querySelector('.bg-red-500')).toBeTruthy()
    expect(screen.getByText('/ $2000 · capped')).toBeTruthy()
  })
})

describe('ConfigurationSummary Minimum Buy and Daily Buy Limit', () => {
  const baseConfig = {
    baseSizeUsdc: 50,
    kFactor: 0.65,
    entryOffsetBps: 18,
    minIntervalMs: 120000,
    maxIntervalMs: 3600000,
    tpMinPercent: 0.5,
    tpMaxPercent: 2.5,
    cautionScale: 0.35,
    trendScale: 0.1,
    maxCycleBuys: 500,
  }

  const renderSummary = (props) => render(
    <BrowserRouter>
      <ConfigurationSummary quoteCurrency="USDC" exchange="coinbase" pair="BTC-USDC" {...props} />
    </BrowserRouter>,
  )

  it('displays Off for both Minimum Buy and Daily Buy Limit when disabled', () => {
    renderSummary({ config: { ...baseConfig, minBuyEnabled: false, dailyBuyLimitUsdc: 0 } })
    expect(screen.getByText('Minimum Buy')).toBeTruthy()
    expect(screen.getByText('Daily Buy Limit')).toBeTruthy()
    expect(screen.getAllByText('Off')).toHaveLength(2)
    expect(screen.queryByText('Paused')).toBeNull()
  })

  it('displays active formatted values when Minimum Buy and Daily Buy Limit are configured', () => {
    renderSummary({
      config: { ...baseConfig, minBuyEnabled: true, minBuyUsdc: 100, minBuyIntervalMs: 3_600_000, dailyBuyLimitUsdc: 2500, entryMode: 'reactive' },
      entryMode: 'reactive',
    })
    expect(screen.getByText('$100 / 1hr')).toBeTruthy()
    expect(screen.getByText('$2,500')).toBeTruthy()
    expect(screen.queryByText('Paused')).toBeNull()
  })

  it('displays a compact Paused cue when Minimum Buy is enabled in ladder mode', () => {
    renderSummary({
      config: { ...baseConfig, minBuyEnabled: true, minBuyUsdc: 50, minBuyIntervalMs: 1_800_000, dailyBuyLimitUsdc: 500, entryMode: 'ladder' },
      entryMode: 'ladder',
    })
    expect(screen.getByText('$50 / 30min')).toBeTruthy()
    expect(screen.getByText('Paused')).toBeTruthy()
    expect(screen.getByText('$500')).toBeTruthy()
  })
})
