import React, { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { BrowserRouter } from '../src/lib/router'
import { jsonReply, mockApi, scorecardRoute } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

const faultState = vi.hoisted(() => ({
  throwSecondChart: false,
  throwSignalBanner: false,
  throwPerpAccuracyChart: false,
  upDipLoads: 0,
}))

vi.mock('../src/hooks/useUpDownSocket', () => ({
  useUpDownSocket: () => ({
    connected: true,
    subscribeTicks: () => () => {},
    subscribeIndicators: () => () => {},
    getIndicators: () => null,
    signal: null,
    clearLive: () => {},
  }),
}))

vi.mock('../src/components/updown/TradeHistory', () => ({
  default: () => <div data-testid="trade-history">Trade History Live</div>,
}))

vi.mock('../src/components/updown/SecondChart', () => ({
  default: ({ contract }) => {
    if (faultState.throwSecondChart || contract?.malformed) {
      throw new Error("Cannot read properties of undefined (reading 'close')")
    }
    return <div data-testid="second-chart">Second Chart Live</div>
  },
}))

vi.mock('../src/components/updown/PriceChart', () => ({
  default: ({ priceSource }) => <div data-testid="price-chart">Price Chart ({priceSource})</div>,
}))

vi.mock('../src/components/updown/ContractSetup', () => ({
  default: function MockContractSetup({ initialContract }) {
    if (initialContract?.malformed) {
      throw new Error('Malformed contract payload')
    }
    const [target, setTarget] = useState('48698.34')
    return (
      <div data-testid="contract-setup">
        <label htmlFor="mock-target-price">Target Price</label>
        <input
          id="mock-target-price"
          value={target}
          onChange={e => setTarget(e.target.value)}
        />
      </div>
    )
  },
}))

vi.mock('../src/components/updown/PositionTracker', () => ({
  default: () => <div data-testid="position-tracker">Position Tracker Live</div>,
}))

vi.mock('../src/components/updown/SignalBanner', () => ({
  default: () => {
    if (faultState.throwSignalBanner) throw new Error('Signal banner render failure')
    return <div data-testid="signal-banner">Signal Banner Live</div>
  },
}))

vi.mock('../src/components/updown/TimeframeGrid', () => ({
  default: () => <div data-testid="timeframe-grid">Timeframe Grid Live</div>,
}))

vi.mock('../src/components/updown/SignalPanel', () => ({
  default: () => <div data-testid="signal-panel">Signal Panel Live</div>,
}))

vi.mock('../src/components/updown/UpDipPanel', () => ({
  default: () => <div data-testid="up-dip-panel">UpDip Panel Live</div>,
}))

vi.mock('../src/components/updown/ScorecardPanel', () => ({
  default: () => <div data-testid="scorecard-panel">Scorecard Panel Live</div>,
}))

vi.mock('../src/components/charts/primitives/CartesianChart', () => ({
  CartesianChart: ({ ariaLabel }) => {
    if (faultState.throwPerpAccuracyChart && ariaLabel === 'Perp Directional Accuracy Over Time chart') {
      throw new Error('NaN domain in accuracy chart')
    }
    return <div data-testid={`chart-${ariaLabel}`}>{ariaLabel}</div>
  },
}))

import UpDownDashboard from '../src/components/updown/Dashboard.jsx'
import ScorecardAnalysis from '../src/components/updown/ScorecardAnalysis.jsx'

beforeEach(() => {
  faultState.throwSecondChart = false
  faultState.throwSignalBanner = false
  faultState.throwPerpAccuracyChart = false
  faultState.upDipLoads = 0
  window.history.replaceState(null, '', '/updown')
  fakeRealtime({ shared: true, startConnected: true })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('UpDownDashboard panel error isolation', () => {
  it('isolates SecondChart failures without unmounting TradeHistory, PriceChart, PositionTracker, or stateful ContractSetup, and recovers on Retry panel', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    faultState.throwSecondChart = true

    mockApi([
      'GET /api/updown/config',
      'GET /api/updown/status',
      'GET /api/updown/up-dip',
    ], async url => {
      if (url === '/api/updown/up-dip') {
        faultState.upDipLoads += 1
        return jsonReply({ held: null })
      }
      return jsonReply({ running: true, priceSource: 'coinbase', contract: { expiry: '2026-12-30T00:00:00Z' } })
    })

    render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)

    // SecondChart fails inside its own boundary
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('BTC 1s chart unavailable')

    // Sibling panels stay live and interactive
    expect(screen.getByTestId('trade-history')).toBeTruthy()
    expect(screen.getByTestId('price-chart').textContent).toContain('coinbase')
    expect(screen.getByTestId('position-tracker')).toBeTruthy()

    const targetInput = screen.getByLabelText('Target Price')
    fireEvent.change(targetInput, { target: { value: '50123.45' } })
    expect(targetInput.value).toBe('50123.45')

    // Expanding technical details reveals the error message
    fireEvent.click(screen.getByRole('button', { name: 'Technical details' }))
    expect(screen.getByText("Cannot read properties of undefined (reading 'close')")).toBeTruthy()

    // Clicking Retry panel remounts SecondChart, calls onRetry (upDip.load), and preserves ContractSetup state
    const loadsBeforeRetry = faultState.upDipLoads
    faultState.throwSecondChart = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry panel' }))

    expect(await screen.findByTestId('second-chart')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(targetInput.value).toBe('50123.45')
    await waitFor(() => expect(faultState.upDipLoads).toBeGreaterThan(loadsBeforeRetry))
  })

  it('isolates SignalBanner failures in Experimental Signals tab while sibling signal panels survive', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    faultState.throwSignalBanner = true

    mockApi([
      'GET /api/updown/config',
      'GET /api/updown/status',
      'GET /api/updown/up-dip',
    ], async () => jsonReply({ running: true, priceSource: 'coinbase', stateSource: 'paper-1' }))

    render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
    fireEvent.click(await screen.findByRole('tab', { name: /Experimental Signals/ }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Live signal unavailable')
    expect(screen.getByTestId('timeframe-grid')).toBeTruthy()
    expect(screen.getByTestId('signal-panel')).toBeTruthy()
    expect(screen.getByTestId('up-dip-panel')).toBeTruthy()
  })

  it('refreshes UpDown status as well as UpDip held data on Contract setup and BTC 1s chart Retry after a successful malformed status response', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let statusCalls = 0
    let upDipCalls = 0

    mockApi([
      'GET /api/updown/config',
      'GET /api/updown/status',
      'GET /api/updown/up-dip',
    ], async url => {
      if (url === '/api/updown/up-dip') {
        upDipCalls += 1
        return jsonReply({ success: true, held: null })
      }
      if (url === '/api/updown/status') {
        statusCalls += 1
        return jsonReply({
          running: true,
          priceSource: 'coinbase',
          contract: statusCalls === 1
            ? { expiry: '2026-12-30T00:00:00Z', malformed: true }
            : { expiry: '2026-12-30T00:00:00Z', malformed: false },
        })
      }
      return jsonReply({})
    })

    render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)

    // Both panels throw on the first HTTP 200 status payload (no statusError) while expiry stays identical across retry
    await waitFor(() => {
      const alerts = screen.getAllByRole('alert')
      expect(alerts.some(a => a.textContent.includes('BTC 1s chart unavailable'))).toBe(true)
      expect(alerts.some(a => a.textContent.includes('Contract setup unavailable'))).toBe(true)
    })
    expect(statusCalls).toBe(1)
    const upDipBeforeFirstRetry = upDipCalls

    // Retry Contract setup: must refresh /api/updown/status and /api/updown/up-dip and visibly recover
    const contractAlert = screen.getAllByRole('alert').find(a => a.textContent.includes('Contract setup unavailable'))
    await act(async () => {
      fireEvent.click(within(contractAlert).getByRole('button', { name: 'Retry panel' }))
    })
    await waitFor(() => {
      expect(statusCalls).toBeGreaterThanOrEqual(2)
      expect(upDipCalls).toBeGreaterThan(upDipBeforeFirstRetry)
      expect(screen.getByTestId('contract-setup')).toBeTruthy()
    })

    // Retry BTC 1s chart: refreshes status/up-dip and visibly recovers
    const statusBeforeSecondRetry = statusCalls
    const chartAlert = screen.getAllByRole('alert').find(a => a.textContent.includes('BTC 1s chart unavailable'))
    await act(async () => {
      fireEvent.click(within(chartAlert).getByRole('button', { name: 'Retry panel' }))
    })
    await waitFor(() => {
      expect(statusCalls).toBeGreaterThan(statusBeforeSecondRetry)
      expect(screen.getByTestId('second-chart')).toBeTruthy()
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })
})

describe('ScorecardAnalysis panel error isolation', () => {
  it('isolates a failing CartesianChart while summary cards, tables, heatmap, and sibling chart remain visible, and resets on date range change', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    faultState.throwPerpAccuracyChart = true

    const payload = {
      priceSource: 'coinbase',
      summary: {
        perpRealizedPnl: 120,
        perpRounds: 4,
        perpWinRate: 75,
        perpDirectionalAccuracy: 60,
        perpDirectionalOutcomes: 10,
        predictions: 25,
        bestIndicator: 'rsi',
        bestIndicatorSamples: 25,
      },
      catalog: {
        indicators: [{ key: 'rsi', label: 'RSI' }],
        timeframes: ['1m'],
      },
      perpAnalysis: {
        wins: 3,
        losses: 1,
        bySource: {
          composite: { rounds: 4, wins: 3, net: 120 },
        },
      },
      perpAccuracyOverTime: [{ hour: '2026-12-29T10', accuracy: 60, correct: 6, total: 10 }],
      heatmap: { rsi: { '1m': { accuracy: 65, correct: 13, total: 20 } } },
      indicatorAccuracyOverTime: [{ hour: '2026-12-29T10', rsi: 65 }],
      failurePatterns: [{ indicators: ['rsi'], failureRate: 35, failures: 7, total: 20 }],
    }

    mockApi([scorecardRoute(7), scorecardRoute(1)], async () => jsonReply(payload))

    render(<BrowserRouter><ScorecardAnalysis /></BrowserRouter>)

    // Perp accuracy chart fails inside its boundary
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Perp directional accuracy chart unavailable')

    // Sibling panels stay rendered
    expect(screen.getByText('Perp P&L')).toBeTruthy()
    expect(screen.getByRole('table', { name: 'Perp Results by Setup' })).toBeTruthy()
    expect(screen.getByRole('table', { name: 'Indicator × Timeframe Accuracy' })).toBeTruthy()
    expect(screen.getByTestId('chart-Indicator Accuracy Trends chart')).toBeTruthy()
    expect(screen.getByRole('table', { name: 'Failure Patterns' })).toBeTruthy()

    // Switching date range clears the error via resetKeys={[range]} without manual Retry click
    faultState.throwPerpAccuracyChart = false
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '1d' }))
    })
    await waitFor(() => {
      expect(screen.getByTestId('chart-Perp Directional Accuracy Over Time chart')).toBeTruthy()
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
