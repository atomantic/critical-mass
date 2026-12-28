import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { BrowserRouter } from '../src/lib/router'
import UpDownDashboard from '../src/components/updown/Dashboard.jsx'
import { useOverlayTicks, OVERLAY_SAMPLE_MINUTES } from '../src/hooks/useOverlayTicks'
import * as btcOverlayHelpers from '../src/components/charts/btcOverlayHelpers.mjs'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

const counters = vi.hoisted(() => ({
  dashboard: 0,
  marketStatus: 0,
  priceSource: 0,
  timeWarning: 0,
  positionTracker: 0,
  priceChart: 0,
  scorecard: 0,
  timeframeGrid: 0,
  signalPanel: 0,
  signalBanner: 0,
  candleData: null,
  cartesian: null,
}))

function wrapMemoComponent(Real, key, { passthrough = true } = {}) {
  const Inner = Real.type ?? Real
  const Counted = (props) => {
    counters[key] += 1
    return passthrough ? Inner(props) : null
  }
  return Real.type ? React.memo(Counted, Real.compare) : Counted
}

async function counted(path, key, options) {
  const actual = await vi.importActual(path)
  return { ...actual, default: wrapMemoComponent(actual.default, key, options) }
}

vi.mock('../src/components/updown/Dashboard.jsx', () => counted('../src/components/updown/Dashboard.jsx', 'dashboard'))
vi.mock('../src/components/ui/ServiceStatusBar', () => counted('../src/components/ui/ServiceStatusBar', 'marketStatus'))
vi.mock('../src/components/updown/PriceSourceControl', () => counted('../src/components/updown/PriceSourceControl', 'priceSource'))
// The banner runs its own 1s clock (useNow). The passthrough counter would count those
// self-driven renders, so pin the clock here: this test measures indicator isolation only.
vi.mock('../src/hooks/useNow', () => ({ useNow: () => Date.now() }))
vi.mock('../src/components/updown/TimeWarningBanner', () => counted('../src/components/updown/TimeWarningBanner', 'timeWarning'))
vi.mock('../src/components/updown/PositionTracker', () => counted('../src/components/updown/PositionTracker', 'positionTracker'))
vi.mock('../src/components/updown/PriceChart', () => counted('../src/components/updown/PriceChart', 'priceChart'))
vi.mock('../src/components/updown/ScorecardPanel', () => counted('../src/components/updown/ScorecardPanel', 'scorecard'))
vi.mock('../src/components/updown/TimeframeGrid', () => counted('../src/components/updown/TimeframeGrid', 'timeframeGrid'))
vi.mock('../src/components/updown/SignalPanel', () => counted('../src/components/updown/SignalPanel', 'signalPanel'))
vi.mock('../src/components/updown/SignalBanner', () => counted('../src/components/updown/SignalBanner', 'signalBanner'))
vi.mock('../src/components/charts/BTCPriceChart', () => ({ default: () => <div data-testid="mock-btc-chart" /> }))
vi.mock('../src/components/updown/SecondChart', () => ({ default: () => null }))
vi.mock('../src/components/updown/TradeHistory', () => ({ default: () => null }))
vi.mock('../src/components/updown/ContractSetup', () => ({ default: () => null }))
vi.mock('../src/components/updown/UpDipPanel', () => ({ default: () => null }))
vi.mock('../src/hooks/useCandleData', () => ({ default: () => counters.candleData }))
vi.mock('../src/components/charts/primitives/CartesianChart', () => ({
  CartesianChart: (props) => {
    counters.cartesian = props
    return null
  },
}))

const resetCounters = () => {
  counters.dashboard = 0
  counters.marketStatus = 0
  counters.priceSource = 0
  counters.timeWarning = 0
  counters.positionTracker = 0
  counters.priceChart = 0
  counters.scorecard = 0
  counters.timeframeGrid = 0
  counters.signalPanel = 0
  counters.signalBanner = 0
  counters.cartesian = null
}

const makeIndicators = (timestamp, overrides = {}) => ({
  timestamp,
  type: 'BUY',
  action: 'OPEN',
  score: 28,
  confidence: 0.6,
  weeklyTrend: { weeklyBias: 'bullish' },
  dailySMA: { sma50: 88000, sma100: 85000, sma200: 80000 },
  perp: { totalPnl: 120, realizedPnl: 120, rounds: 3, contracts: 0, hasLegacyRealizedPnl: true },
  timeframes: {
    '1m': { score: 20, candleCount: 60, indicators: {} },
    '5m': { score: 22, candleCount: 60, indicators: {} },
    '15m': { score: 10, candleCount: 60, indicators: {} },
  },
  ...overrides,
})

describe('UpDownDashboard indicator subscription isolation', () => {
  let realtime

  beforeEach(() => {
    resetCounters()
    realtime = fakeRealtime({ shared: true, startConnected: true })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('does not re-render UpDownDashboard or unchanged sibling panels on repeated 5-second updown:indicators packets', async () => {
    const now = Date.now()
    const status = {
      running: true,
      priceSource: 'coinbase',
      stateSource: 'coinbase',
      priceFresh: true,
      lastPrice: 90000,
      lastTickAt: now,
      contract: { expiry: now + 3600_000, target: 92000, stop: 88000 },
      position: { entryPrice: 89000, contracts: 1, direction: 'up' },
      signalHistory: [],
      scorecard: {},
      perp: { totalPnl: 0, realizedPnl: 0, rounds: 0, contracts: 0 },
    }
    mockApi([
      'GET /api/updown/config',
      'GET /api/updown/status',
      'GET /api/updown/up-dip',
    ], async url => Response.json(url === '/api/updown/status' ? status : {}))

    render(
      <BrowserRouter>
        <UpDownDashboard />
      </BrowserRouter>,
    )

    await screen.findByRole('tab', { name: 'Manual Trading' })
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })

    // Emit an initial indicator packet and flush its 250ms throttle.
    act(() => { realtime.emit('updown:indicators', makeIndicators(now)) })
    await act(async () => { await new Promise(r => setTimeout(r, 300)) })

    const before = { ...counters }

    // Emit 3 steady-state 5-second indicator packets (fresh timestamp, same signal bands & SMA).
    for (let i = 1; i <= 3; i++) {
      act(() => {
        realtime.emit('updown:indicators', makeIndicators(now + i * 5000, {
          timeframes: {
            '1m': { score: 20 + i, candleCount: 60, indicators: {} }, // still BUY (16..34)
            '5m': { score: 22, candleCount: 60, indicators: {} },
            '15m': { score: 10 + i, candleCount: 60, indicators: {} }, // inactive TF
          },
        }))
      })
      await act(async () => { await new Promise(r => setTimeout(r, 300)) })
    }

    expect(counters.dashboard).toBe(before.dashboard)
    expect(counters.marketStatus).toBe(before.marketStatus)
    expect(counters.priceSource).toBe(before.priceSource)
    expect(counters.timeWarning).toBe(before.timeWarning)
    expect(counters.positionTracker).toBe(before.positionTracker)
    expect(counters.priceChart).toBe(before.priceChart)
    expect(counters.scorecard).toBe(0)

    // When an active PriceChart timeframe signal crosses bands (BUY -> STRONG_BUY), PriceChart updates.
    act(() => {
      realtime.emit('updown:indicators', makeIndicators(now + 20_000, {
        timeframes: {
          '1m': { score: 45, candleCount: 60, indicators: {} },
          '5m': { score: 22, candleCount: 60, indicators: {} },
        },
      }))
    })
    await act(async () => { await new Promise(r => setTimeout(r, 300)) })
    expect(counters.dashboard).toBe(before.dashboard)
    expect(counters.priceChart).toBe(before.priceChart + 1)
  })

  it('ignores the single pre-reset indicator snapshot after onPerpReset and renders the next live packet', async () => {
    const now = Date.now()
    let statusPerp = { totalPnl: 120, realizedPnl: 120, rounds: 3, contracts: 0, hasLegacyRealizedPnl: true }
    mockApi([
      'GET /api/updown/config',
      'GET /api/updown/status',
      'GET /api/updown/up-dip',
      'POST /api/updown/paper/reset',
    ], async (url, options) => {
      if (url === '/api/updown/paper/reset' && options?.method === 'POST') {
        statusPerp = { totalPnl: 0, realizedPnl: 0, rounds: 0, contracts: 0, hasLegacyRealizedPnl: false }
        return Response.json({ ok: true })
      }
      if (url === '/api/updown/status') {
        return Response.json({
          running: true,
          priceSource: 'coinbase',
          stateSource: 'coinbase',
          signalHistory: [],
          scorecard: {},
          perp: statusPerp,
        })
      }
      return Response.json({})
    })

    render(<BrowserRouter><UpDownDashboard /></BrowserRouter>)
    await screen.findByRole('tab', { name: 'Manual Trading' })

    // Switch to Experimental Signals tab and open scorecard disclosure
    fireEvent.click(screen.getByRole('tab', { name: /Experimental Signals/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Scorecard & perp paper book' }))

    // Emit pre-reset indicator packet with legacy PnL ($120.00)
    act(() => { realtime.emit('updown:indicators', makeIndicators(now)) })
    await act(async () => { await new Promise(r => setTimeout(r, 300)) })
    expect(screen.getByText('$120.00')).toBeTruthy()

    // Trigger reset via ResetBookButton
    fireEvent.click(screen.getByRole('button', { name: 'Reset book' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(Array.from(dialog.querySelectorAll('button')).find(b => b.textContent === 'Reset book'))

    await vi.waitFor(() => expect(screen.getByText('$0.00')).toBeTruthy())
    expect(screen.queryByText('$120.00')).toBeNull()

    // Next live post-reset indicator packet renders immediately
    act(() => {
      realtime.emit('updown:indicators', makeIndicators(now + 5000, {
        perp: { totalPnl: 15, realizedPnl: 15, rounds: 1, contracts: 0, hasLegacyRealizedPnl: false },
      }))
    })
    await act(async () => { await new Promise(r => setTimeout(r, 300)) })
    expect(screen.getByText('$15.00')).toBeTruthy()
  })
})

describe('useOverlayTicks', () => {
  it('keeps the same closes array reference across intra-minute 5s ticks and updates only on bucket entry or eviction', () => {
    let emit = null
    const subscribeTicks = (listener) => {
      emit = listener
      return () => { emit = null }
    }
    let latest = null
    function Harness({ overlaySource }) {
      latest = useOverlayTicks(subscribeTicks, overlaySource)
      return null
    }

    render(<Harness overlaySource="coinbase" />)
    expect(latest).toBeNull()

    const baseMinute = 1_800_000_000_000 // exact minute boundary (divisible by 60_000)
    // First tick in minute 0
    act(() => emit({ overlay: { source: 'coinbase', price: 90_000, at: baseMinute } }))
    expect(latest.price).toBe(90_000)
    const closesMin0 = latest.closes
    expect(closesMin0).toEqual([{ timestamp: baseMinute, close: 90_000 }])

    // Intra-minute 5s ticks: live price updates, closes keeps the exact same array reference
    act(() => emit({ overlay: { source: 'coinbase', price: 90_010, at: baseMinute + 5_000 } }))
    expect(latest.price).toBe(90_010)
    expect(latest.closes).toBe(closesMin0)

    act(() => emit({ overlay: { source: 'coinbase', price: 90_020, at: baseMinute + 58_000 } }))
    expect(latest.price).toBe(90_020)
    expect(latest.closes).toBe(closesMin0)

    // Minute 1 enters inside the 5s publish throttle window (only 2s after 58s) -> dirty flag queued
    act(() => emit({ overlay: { source: 'coinbase', price: 90_030, at: baseMinute + 60_000 } }))
    expect(latest.price).toBe(90_020) // throttled
    expect(latest.closes).toBe(closesMin0)

    // Next 5s publish in minute 1 emits a NEW closes array containing minute 0's final close and minute 1
    act(() => emit({ overlay: { source: 'coinbase', price: 90_035, at: baseMinute + 63_000 } }))
    expect(latest.price).toBe(90_035)
    expect(latest.closes).not.toBe(closesMin0)
    expect(latest.closes).toEqual([
      { timestamp: baseMinute + 58_000, close: 90_020 },
      { timestamp: baseMinute + 63_000, close: 90_035 },
    ])

    // Fill up to OVERLAY_SAMPLE_MINUTES and verify eviction emits a new reference and caps length
    for (let m = 2; m < OVERLAY_SAMPLE_MINUTES; m++) {
      act(() => emit({ overlay: { source: 'coinbase', price: 90_000 + m, at: baseMinute + m * 60_000 } }))
    }
    expect(latest.closes).toHaveLength(OVERLAY_SAMPLE_MINUTES)
    const prevCloses = latest.closes

    // One more minute triggers eviction of minute 0
    act(() => emit({ overlay: { source: 'coinbase', price: 99_999, at: baseMinute + OVERLAY_SAMPLE_MINUTES * 60_000 } }))
    expect(latest.closes).not.toBe(prevCloses)
    expect(latest.closes).toHaveLength(OVERLAY_SAMPLE_MINUTES)
    expect(latest.closes[0].timestamp).toBe(baseMinute + 63_000)
    expect(latest.closes[latest.closes.length - 1].close).toBe(99_999)
  })
})

describe('BTCPriceChart incremental forming overlay patch', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('patches only the last displayData entry and skips rebuilding overlayByBucket on intra-minute livePrice updates', async () => {
    const buildSpy = vi.spyOn(btcOverlayHelpers, 'buildOverlayByBucket')
    const { default: BTCPriceChart } = await vi.importActual('../src/components/charts/BTCPriceChart')
    const bucket = (time, price) => ({
      time, label: String(time), open: price, high: price, low: price, price,
      haOpen: price, haHigh: price, haLow: price, haClose: price,
    })

    counters.candleData = {
      chartData: [bucket(0, 201), bucket(300_000, 202), bucket(600_000, 203)],
      overlayCloses: [
        { timestamp: 0, close: 101 },
        { timestamp: 300_000, close: 104 },
      ],
      isLoading: false,
      bucketMs: 300_000,
    }

    const stableCloses = [{ timestamp: 360_000, close: 105 }, { timestamp: 620_000, close: 108 }]
    const baseOverlay = { label: 'Coinbase', stroke: '#94a3b8', closes: stableCloses, livePrice: 109 }

    const { rerender } = render(
      <BTCPriceChart
        exchange="coinbase"
        historyUrl="/api/updown/candles"
        defaultInterval="5m"
        defaultRange="6h"
        overlay={baseOverlay}
      />,
    )

    expect(buildSpy).toHaveBeenCalledTimes(1)
    const firstData = counters.cartesian.data
    const firstSeries = counters.cartesian.series
    expect(firstData.map(d => d.overlayPrice)).toEqual([101, 105, 109])

    // Intra-minute 5-second livePrice tick: new overlay object with same closes reference, new livePrice
    rerender(
      <BTCPriceChart
        exchange="coinbase"
        historyUrl="/api/updown/candles"
        defaultInterval="5m"
        defaultRange="6h"
        overlay={{ label: 'Coinbase', stroke: '#94a3b8', closes: stableCloses, livePrice: 112.5 }}
      />,
    )

    // overlayByBucket was NOT rebuilt
    expect(buildSpy).toHaveBeenCalledTimes(1)
    const secondData = counters.cartesian.data
    expect(secondData.map(d => d.overlayPrice)).toEqual([101, 105, 112.5])
    // Prior candle objects are reused by identity; only the forming last candle is replaced
    expect(secondData[0]).toBe(firstData[0])
    expect(secondData[1]).toBe(firstData[1])
    expect(secondData[2]).not.toBe(firstData[2])
    // mainSeries reference stays stable across livePrice updates
    expect(counters.cartesian.series).toBe(firstSeries)
  })
})
