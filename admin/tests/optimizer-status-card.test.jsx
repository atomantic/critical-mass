import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import OptimizerStatusCard from '../src/components/regime/OptimizerStatusCard'
import SizeOptimizerPanel from '../src/components/regime/SizeOptimizerPanel'
import TpOptimizerPanel from '../src/components/regime/TpOptimizerPanel'

describe('OptimizerStatusCard and optimizer panels', () => {
  it('renders nothing when disabled', () => {
    const card = render(
      <OptimizerStatusCard
        enabled={false}
        title="Test Optimizer"
        accent="purple"
        settingsTitle="Settings"
        settingsItems={[{ label: 'A', value: '1' }]}
        showStats={true}
        statsTitle="Stats"
        statsItems={[{ label: 'B', value: '2' }]}
        evalLeft="Left"
        evalRight="Right"
        adjustmentHistory={[{ timestamp: 1700000000000, reason: 'x' }]}
        formatAdjustment={(adj) => adj.reason}
      />,
    )
    expect(card.container.innerHTML).toBe('')

    const size = render(<SizeOptimizerPanel quoteCurrency="USDC" sizeOptimizer={{ enabled: false }} />)
    expect(size.container.innerHTML).toBe('')

    const tp = render(<TpOptimizerPanel tpOptimizer={{ enabled: false }} />)
    expect(tp.container.innerHTML).toBe('')
  })

  it('omits stats and recent adjustments when below thresholds or empty', () => {
    render(
      <SizeOptimizerPanel
        quoteCurrency="USDC"
        sizeOptimizer={{
          enabled: true,
          totalCycleCount: 2,
          cyclesSinceEval: 1,
          recentCycleCount: 2,
          currentConfig: { baseSizeUsdc: 25, maxUsdcDeployed: 500, maxCycleBuys: 6 },
          adjustmentHistory: [],
        }}
      />,
    )

    expect(screen.getByText('Size Auto-Management')).toBeTruthy()
    expect(screen.getByText('Active')).toBeTruthy()
    expect(screen.getByText('$25')).toBeTruthy()
    expect(screen.getByText('$500.00')).toBeTruthy()
    expect(screen.getByText('6')).toBeTruthy()
    expect(screen.getByText('Cycles since eval: 1')).toBeTruthy()
    expect(screen.getByText('Samples: 2')).toBeTruthy()
    expect(screen.queryByText(/Step Usage/)).toBeNull()
    expect(screen.queryByText('Recent Adjustments')).toBeNull()
  })

  it('shows a dash for Fund equity when there is no reading', () => {
    render(
      <SizeOptimizerPanel
        quoteCurrency="USDC"
        sizeOptimizer={{
          enabled: true,
          totalCycleCount: 3,
          lastKnownBalance: 0,
          stats: { avgStepsUsed: 2, p90StepsUsed: 3 },
          currentConfig: { baseSizeUsdc: 50, maxUsdcDeployed: 1000, maxCycleBuys: 5 },
          adjustmentHistory: [],
        }}
      />
    )
    expect(screen.getByText('—')).toBeTruthy()
    expect(screen.queryByText('$0.00')).toBeNull()
  })

  it('renders SizeOptimizerPanel stats at >= 3 cycles with purple accent and white Fund equity', () => {
    const history = [
      { timestamp: 1700000001000, reason: 'oldest' },
      { timestamp: 1700000002000, reason: 'second' },
      { timestamp: 1700000003000, reason: 'third' },
      { timestamp: 1700000004000, reason: 'latest' },
    ]
    const historySnapshot = history.map((item) => ({ ...item }))

    const { container } = render(
      <SizeOptimizerPanel
        quoteCurrency="USDC"
        sizeOptimizer={{
          enabled: true,
          totalCycleCount: 3,
          lastKnownBalance: 1250,
          stats: { avgStepsUsed: 2.34, p90StepsUsed: 4 },
          currentConfig: { baseSizeUsdc: 50, maxUsdcDeployed: 1000, maxCycleBuys: 5 },
          adjustmentHistory: history,
        }}
      />,
    )

    expect(screen.getByText('Step Usage (3 cycles)')).toBeTruthy()

    const avgValue = screen.getByText('2.3')
    const p90Value = screen.getByText('4')
    const equityValue = screen.getByText('$1,250.00')
    expect(avgValue.className).toBe('text-purple-400 font-mono')
    expect(p90Value.className).toBe('text-purple-400 font-mono')
    expect(equityValue.className).toBe('text-white font-mono')

    // Last 3 adjustments in reverse order without mutating input
    const adjustmentItems = Array.from(container.querySelectorAll('.space-y-0\\.5 > div > span:last-child')).map((el) => el.textContent)
    expect(adjustmentItems).toEqual(['latest', 'third', 'second'])
    expect(screen.queryByText('oldest')).toBeNull()
    expect(history).toEqual(historySnapshot)
  })

  it('renders TpOptimizerPanel with 3-sample threshold, cyan accent, eval age, and reverse adjustments', () => {
    vi.useFakeTimers()
    try {
      const now = 1700001800000
      vi.setSystemTime(now)

      const { rerender, container } = render(
        <TpOptimizerPanel
          tpOptimizer={{
            enabled: true,
            sampleCount: 2,
            volSampleCount: 0,
            cyclesSinceEval: 1,
            currentConfig: { tpMinPercent: 1.25, tpMaxPercent: 3.5, holdbackRatio: 0.2 },
          }}
        />,
      )

      expect(screen.getByText('TP Auto-Management')).toBeTruthy()
      expect(screen.getByText('1.25%')).toBeTruthy()
      expect(screen.getByText('3.50%')).toBeTruthy()
      expect(screen.getByText('0.20')).toBeTruthy()
      expect(screen.getByText('Last eval: 1 sale ago')).toBeTruthy()
      expect(screen.getByText('2 sales + 0 vol')).toBeTruthy()
      expect(screen.queryByText(/Observed Percentiles/)).toBeNull()

      const history = [
        { timestamp: now - 400000, tpMin: 1.0, tpMax: 2.0 },
        { timestamp: now - 300000, tpMin: 1.1, tpMax: 2.2 },
        { timestamp: now - 200000, tpMin: 1.2, tpMax: 2.4 },
        { timestamp: now - 100000, tpMin: 1.3, tpMax: 2.6 },
      ]

      rerender(
        <TpOptimizerPanel
          tpOptimizer={{
            enabled: true,
            totalCombinedSamples: 3,
            sampleCount: 1,
            volSampleCount: 2,
            lastEvaluationTime: now - 10 * 60000,
            lastVolEvaluationTime: now - 5 * 60000,
            currentConfig: { tpMinPercent: 1.25, tpMaxPercent: 3.5, holdbackRatio: 0.2 },
            percentiles: { p25: 1.1, p50: 1.8, p75: 2.75 },
            adjustmentHistory: history,
          }}
        />,
      )

      expect(screen.getByText('Observed Percentiles (1 sale + 2 vol)')).toBeTruthy()
      expect(screen.getByText('1.10%').className).toBe('text-cyan-400 font-mono')
      expect(screen.getByText('1.80%').className).toBe('text-cyan-400 font-mono')
      expect(screen.getByText('2.75%').className).toBe('text-cyan-400 font-mono')
      expect(screen.getByText('Last eval: 5m ago')).toBeTruthy()

      const adjustmentItems = Array.from(container.querySelectorAll('.space-y-0\\.5 > div > span:last-child')).map((el) => el.textContent)
      expect(adjustmentItems).toEqual(['1.3%-2.6%', '1.2%-2.4%', '1.1%-2.2%'])
      expect(screen.queryByText('1.0%-2.0%')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
