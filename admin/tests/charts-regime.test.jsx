import React, { Component } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import ChartsRegime from '../src/components/ChartsRegime'
import { deriveFillMarker } from '../src/utils/regimeFillMarker.mjs'
import { STATUS_STALE_MS } from '../src/hooks/useFundStatus'
import { mockApi } from './fixtures/vitestApi'
import { getRealtimeClient } from '../src/lib/realtime'
import { fakeRealtime } from './fixtures/fakeRealtime'

const fixture = vi.hoisted(() => ({ initializeFromCache: vi.fn(), pushed: null, socket: null, pair: 'BTC-USDC' }))
// Assigning fixture.status after the chart mounted delivers it as a `regime:status`
// socket push, the way the gateway does. Before mount there is no subscriber.
Object.defineProperty(fixture, 'status', {
  get: () => fixture.pushed,
  set(status) {
    fixture.pushed = status
    if (status && getRealtimeClient().listeners('regime:status').length) {
      act(() => fixture.socket.emit('regime:status', { exchange: 'coinbase', pair: fixture.pair, status }))
    }
  },
})
beforeEach(() => { fixture.socket = fakeRealtime({ shared: true, startConnected: true }) })
vi.mock('../src/hooks/useChartDataBuffer', () => ({ useChartDataBuffer: () => ({ priceHistory: [], atrHistory: [], regimeHistory: [], initializeFromCache: fixture.initializeFromCache }) }))
vi.mock('../src/components/charts/RegimePriceChart', () => ({ default: () => <div>Price chart</div> }))
vi.mock('../src/components/charts/VolatilityChart', () => ({ default: () => <div>Volatility chart</div> }))
vi.mock('../src/components/charts/RegimeTimeline', () => ({ default: () => <div>Regime timeline</div> }))

class RenderBoundary extends Component {
  state = { error: null }
  static getDerivedStateFromError(error) { return { error } }
  render() { return this.state.error ? <p role="alert">{this.state.error.message}</p> : this.props.children }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  fixture.pushed = null
  fixture.pair = 'BTC-USDC'
})

it('renders the regime charts after the initial loading transition', async () => {
  let releaseFetch
  const responseReady = new Promise(resolve => { releaseFetch = resolve })
  mockApi([
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async () => {
    await responseReady
    return Response.json({ status: { isRunning: true }, config: {}, buyOrderCount: 0, sellOrderCount: 0, pnlPoints: [], candles: [] })
  })
  render(<RenderBoundary><ChartsRegime exchange="coinbase" pair="BTC-USDC" /></RenderBoundary>)
  expect(screen.getByText('Loading regime charts...')).toBeTruthy()
  releaseFetch()
  expect(await screen.findByText('Price chart')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByText('Engine Running')).toBeNull()
})

it('shows a retryable error instead of stopped and zero-fill data when status fails', async () => {
  mockApi([
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async url => url.includes('/regime/status')
    ? Response.json({}, { status: 504 })
    : Response.json({ config: {}, buyOrderCount: 0, sellOrderCount: 0, pnlPoints: [], candles: [] }))
  render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" />)
  expect(await screen.findByText('Error: Status fetch failed: HTTP 504')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  expect(screen.queryByText('No chart data available')).toBeNull()
  expect(screen.queryByText('Total Entries')).toBeNull()
})

it.each(['/regime/status', '/regime/config', '/regime/fills/cycles'])('blocks the page when required read %s fails', async failedPath => {
  mockApi([
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async url => url.includes(failedPath)
    ? Response.json({}, { status: 503 })
    : Response.json({ status: { isRunning: true }, config: {}, buyOrderCount: 7, sellOrderCount: 3, pnlPoints: [], candles: [] }))
  render(<ChartsRegime pair="BTC-USDC" />)
  expect(await screen.findByRole('button', { name: 'Retry' })).toBeTruthy()
  expect(screen.queryByText('Price chart')).toBeNull()
  expect(screen.queryByText('Total Entries')).toBeNull()
})

it('retries a network failure and displays the successful snapshot', async () => {
  const fetchMock = vi.fn(async url => {
    if (fetchMock.mock.calls.filter(([called]) => called.includes('/regime/status')).length === 1) throw new Error('offline')
    return Response.json({ status: { isRunning: true }, config: {}, buyOrderCount: 0, sellOrderCount: 0, pnlPoints: [], candles: [] })
  })
  mockApi([
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], fetchMock)
  render(<ChartsRegime pair="BTC-USDC" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('Price chart')).toBeTruthy()
})

it('keeps the last snapshot and marks it stale after a later required read fails', async () => {
  const fetchMock = vi.fn(async url => {
    const statusReads = fetchMock.mock.calls.filter(([called]) => called.includes('/regime/status')).length
    if (url.includes('/regime/status') && statusReads > 1) return Response.json({}, { status: 504 })
    return Response.json({ status: { isRunning: true }, config: {}, buyOrderCount: 7, sellOrderCount: 3, pnlPoints: [], candles: [{ timestamp: 1, close: '100', high: '101', low: '99' }] })
  })
  mockApi([
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], fetchMock)
  render(<ChartsRegime pair="BTC-USDC" />)
  expect(await screen.findByText('Price chart')).toBeTruthy()
  expect(screen.getByText('Total Entries').previousElementSibling.textContent).toBe('7')
  expect(screen.getByText('TPs Filled').previousElementSibling.textContent).toBe('3')
  expect(fetchMock.mock.calls.some(([url]) => url.includes('/regime/fills/cycles'))).toBe(true)
  expect(fetchMock.mock.calls.some(([url]) => /\/regime\/fills(?:\?|$)/.test(url))).toBe(false)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })) })
  expect(screen.getByText(/Data is stale/)).toBeTruthy()
  expect(screen.getByText('Price chart')).toBeTruthy()
  expect(screen.getByText('Total Entries').previousElementSibling.textContent).toBe('7')
})

it('reports optional candle and cache failures while retaining the dashboard', async () => {
  mockApi([
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
  ], async url => url.includes('/candles') || url.includes('/chart-data')
    ? Response.json({}, { status: 503 })
    : Response.json({ status: { isRunning: true }, config: {}, buyOrderCount: 0, sellOrderCount: 0, pnlPoints: [], candles: [] }))
  render(<ChartsRegime pair="BTC-USDC" />)
  expect(await screen.findByText('Price history unavailable.')).toBeTruthy()
  expect(screen.getByText('Price chart')).toBeTruthy()
})

describe('deriveFillMarker', () => {
  it('returns empty string when status is absent', () => {
    expect(deriveFillMarker(null)).toBe('')
    expect(deriveFillMarker(undefined)).toBe('')
  })

  it('encodes position and fill tracking fields into a stable key', () => {
    const marker = deriveFillMarker({
      position: { cyclesCompleted: 2, cycleBuys: 5, realizedPnL: 123.45, realizedAssetPnL: 0.001 },
      lastFillId: 'fill-99',
      lastFillTime: 1700000000,
      fillCount: 7,
    })
    expect(marker).toBe('2:5:123.45:0.001:fill-99:1700000000:7')
  })

  it('stays unchanged when unrelated status fields change', () => {
    const initial = {
      position: { cyclesCompleted: 1, cycleBuys: 2, realizedPnL: 50 },
      market: { lastPrice: 60000, atr1m: 100 },
      regime: { mode: 'HARVEST' },
    }
    const updated = {
      position: { cyclesCompleted: 1, cycleBuys: 2, realizedPnL: 50 },
      market: { lastPrice: 62000, atr1m: 150 },
      regime: { mode: 'CAUTION' },
      health: { mode: 'ACTIVE' },
    }
    expect(deriveFillMarker(initial)).toBe(deriveFillMarker(updated))
  })
})

describe('live fill marker refreshes', () => {
  it('triggers exactly one fills refetch and updates TPs Filled when socket fill marker advances', async () => {
    let fillsCount = 1
    const fetchMock = vi.fn(async url => {
      if (url.includes('/regime/status')) {
        return Response.json({ status: { isRunning: true, position: { cyclesCompleted: 1, cycleBuys: 3, realizedPnL: 10 } } })
      }
      if (url.includes('/regime/config')) {
        return Response.json({ config: {} })
      }
      if (url.includes('/regime/fills/cycles')) {
        return Response.json({ buyOrderCount: 3, sellOrderCount: fillsCount, pnlPoints: [] })
      }
      return Response.json({ candles: [] })
    })
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], fetchMock)

    const { rerender } = render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)
    expect(await screen.findByText('Price chart')).toBeTruthy()
    expect(screen.getByText('TPs Filled').previousElementSibling.textContent).toBe('1')

    const initialFillsCalls = fetchMock.mock.calls.filter(([url]) => url.includes('/regime/fills/cycles')).length
    expect(initialFillsCalls).toBe(1)

    vi.useFakeTimers()

    // Simulate socket status update with advanced fill marker (TP filled, realizedPnL bumped)
    fillsCount = 2
    fixture.status = {
      isRunning: true,
      position: { cyclesCompleted: 2, cycleBuys: 3, realizedPnL: 25 },
    }
    rerender(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)

    // Advance timers by the full debounce duration
    await act(async () => {
      vi.advanceTimersByTime(1500)
    })

    const laterFillsCalls = fetchMock.mock.calls.filter(([url]) => url.includes('/regime/fills/cycles')).length
    expect(laterFillsCalls).toBe(initialFillsCalls + 1)
    expect(screen.getByText('TPs Filled').previousElementSibling.textContent).toBe('2')
  })

  it('does not refetch fills when unrelated status fields change', async () => {
    const fetchMock = vi.fn(async url => {
      if (url.includes('/regime/status')) {
        return Response.json({ status: { isRunning: true, position: { cyclesCompleted: 2, cycleBuys: 3, realizedPnL: 25 } } })
      }
      if (url.includes('/regime/config')) {
        return Response.json({ config: {} })
      }
      if (url.includes('/regime/fills/cycles')) {
        return Response.json({ buyOrderCount: 3, sellOrderCount: 2, pnlPoints: [] })
      }
      return Response.json({ candles: [] })
    })
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], fetchMock)

    const { rerender } = render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)
    fixture.status = {
      isRunning: true,
      position: { cyclesCompleted: 2, cycleBuys: 3, realizedPnL: 25 },
      market: { lastPrice: 60000 },
    }
    expect(await screen.findByText('Price chart')).toBeTruthy()

    const fillsCallsBefore = fetchMock.mock.calls.filter(([url]) => url.includes('/regime/fills/cycles')).length

    vi.useFakeTimers()

    // Update socket status with price tick and regime change, but identical position
    fixture.status = {
      ...fixture.status,
      market: { lastPrice: 61500, atr1m: 120 },
      regime: { mode: 'TREND' },
    }
    rerender(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)

    await act(async () => {
      vi.advanceTimersByTime(1500)
    })

    const fillsCallsAfter = fetchMock.mock.calls.filter(([url]) => url.includes('/regime/fills/cycles')).length
    expect(fillsCallsAfter).toBe(fillsCallsBefore)
  })

  it('debounces rapid bursts of fill marker updates into a single fills refetch', async () => {
    let fillsCount = 1
    const fetchMock = vi.fn(async url => {
      if (url.includes('/regime/status')) {
        return Response.json({ status: { isRunning: true, position: { cyclesCompleted: 1, cycleBuys: 1, realizedPnL: 10 } } })
      }
      if (url.includes('/regime/config')) {
        return Response.json({ config: {} })
      }
      if (url.includes('/regime/fills/cycles')) {
        return Response.json({ buyOrderCount: 3, sellOrderCount: fillsCount, pnlPoints: [] })
      }
      return Response.json({ candles: [] })
    })
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], fetchMock)

    const { rerender } = render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)
    expect(await screen.findByText('Price chart')).toBeTruthy()

    const initialFillsCalls = fetchMock.mock.calls.filter(([url]) => url.includes('/regime/fills/cycles')).length
    expect(initialFillsCalls).toBe(1)

    vi.useFakeTimers()

    // Rapid burst 1: partial fill 1 at t=0
    fixture.status = { isRunning: true, position: { cyclesCompleted: 1, cycleBuys: 2, realizedPnL: 15 } }
    rerender(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)
    await act(async () => {
      vi.advanceTimersByTime(500)
    })

    // Rapid burst 2: partial fill 2 at t=500ms (before 1500ms debounce)
    fixture.status = { isRunning: true, position: { cyclesCompleted: 1, cycleBuys: 3, realizedPnL: 20 } }
    rerender(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)
    await act(async () => {
      vi.advanceTimersByTime(500)
    })

    // Rapid burst 3: terminal fill at t=1000ms
    fillsCount = 3
    fixture.status = { isRunning: true, position: { cyclesCompleted: 2, cycleBuys: 3, realizedPnL: 35 } }
    rerender(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)

    // Wait for the final debounce to settle (1500ms from the last burst at t=1000ms)
    await act(async () => {
      vi.advanceTimersByTime(1500)
    })

    const finalFillsCalls = fetchMock.mock.calls.filter(([url]) => url.includes('/regime/fills/cycles')).length
    // Exactly ONE refetch occurred despite 3 rapid updates
    expect(finalFillsCalls).toBe(initialFillsCalls + 1)
    expect(screen.getByText('TPs Filled').previousElementSibling.textContent).toBe('3')
  })

  it('causes one trailing read and updates counts and P&L when two fills span a pending fills read', async () => {
    let fillsResolve = null
    let fillsCalls = 0
    const fetchMock = vi.fn(async url => {
      if (url.includes('/regime/status')) {
        return Response.json({ status: { isRunning: true, position: { cyclesCompleted: 1, cycleBuys: 3, realizedPnL: 10 } } })
      }
      if (url.includes('/regime/config')) {
        return Response.json({ config: {} })
      }
      if (url.includes('/regime/fills/cycles')) {
        fillsCalls++
        if (fillsCalls === 1) {
          // initial snapshot
          return Response.json({ buyOrderCount: 3, sellOrderCount: 1, pnlPoints: [{ timestamp: 1000, pnl: 10, cumulative: 10 }] })
        }
        if (fillsCalls === 2) {
          // hold second call
          return new Promise(resolve => {
            fillsResolve = resolve
          })
        }
        // third call (trailing read)
        return Response.json({ buyOrderCount: 5, sellOrderCount: 4, pnlPoints: [{ timestamp: 1000, pnl: 10, cumulative: 10 }, { timestamp: 2000, pnl: 40, cumulative: 50 }] })
      }
      return Response.json({ candles: [] })
    })
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], fetchMock)

    const { rerender } = render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)
    expect(await screen.findByText('Price chart')).toBeTruthy()
    expect(screen.getByText('TPs Filled').previousElementSibling.textContent).toBe('1')
    expect(screen.getByText('Total Entries').previousElementSibling.textContent).toBe('3')

    vi.useFakeTimers()

    // 1. First fill advances socket marker
    fixture.status = {
      isRunning: true,
      position: { cyclesCompleted: 2, cycleBuys: 3, realizedPnL: 20 },
    }
    rerender(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)

    // Debounce expires -> starts second fills read (which is held)
    await act(async () => {
      vi.advanceTimersByTime(1500)
    })
    expect(fillsCalls).toBe(2)

    // 2. Second fill arrives while read 2 is pending
    fixture.status = {
      isRunning: true,
      position: { cyclesCompleted: 3, cycleBuys: 4, realizedPnL: 35 },
    }
    rerender(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)

    // 3. Third fill arrives 500ms later, still while read 2 is pending
    await act(async () => {
      vi.advanceTimersByTime(500)
    })
    fixture.status = {
      isRunning: true,
      position: { cyclesCompleted: 4, cycleBuys: 5, realizedPnL: 50 },
    }
    rerender(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)

    // Advance by remaining debounce (1500ms from fill 3) -> debounce expires while read 2 is still held
    await act(async () => {
      vi.advanceTimersByTime(1500)
    })
    // No new read yet because read 2 is still in flight
    expect(fillsCalls).toBe(2)

    // 4. Release older response for read 2
    await act(async () => {
      fillsResolve(Response.json({ buyOrderCount: 3, sellOrderCount: 2, pnlPoints: [{ timestamp: 1000, pnl: 10, cumulative: 10 }, { timestamp: 1500, pnl: 10, cumulative: 20 }] }))
    })

    // Read 3 (trailing read) must have fired automatically and settled
    expect(fillsCalls).toBe(3)
    expect(screen.getByText('TPs Filled').previousElementSibling.textContent).toBe('4')
    expect(screen.getByText('Total Entries').previousElementSibling.textContent).toBe('5')
    expect(screen.getByText('Cycles').previousElementSibling.textContent).toBe('4')
    expect(screen.getByText('Realized USD').previousElementSibling.textContent).toBe('$50.00')
  })

  it('retains and refreshes fills when a marker arrives while the full page read is pending', async () => {
    let statusResolve = null
    let fillsCalls = 0
    let releaseFills
    const fetchMock = vi.fn(async url => {
      if (url.includes('/regime/status')) {
        return new Promise(resolve => {
          statusResolve = resolve
        })
      }
      if (url.includes('/regime/config')) {
        return Response.json({ config: {} })
      }
      if (url.includes('/regime/fills/cycles')) {
        fillsCalls++
        if (fillsCalls === 1) {
          // initial page snapshot fills
          return new Promise(resolve => { releaseFills = resolve })
        }
        // trailing fills
        return Response.json({ buyOrderCount: 3, sellOrderCount: 2, pnlPoints: [] })
      }
      return Response.json({ candles: [] })
    })
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], fetchMock)

    const { rerender } = render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)
    expect(screen.getByText('Loading regime charts...')).toBeTruthy()

    vi.useFakeTimers()

    // While full page read is pending, socket emits a fill marker
    fixture.status = {
      isRunning: true,
      position: { cyclesCompleted: 2, cycleBuys: 3, realizedPnL: 25 },
    }
    rerender(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)

    // Advance 1500ms debounce while page read is still pending
    await act(async () => {
      vi.advanceTimersByTime(1500)
    })
    expect(fillsCalls).toBe(1) // only initial page read requested fills so far

    // Finish the older HTTP status and the older fills page.
    await act(async () => {
      releaseFills(Response.json({ buyOrderCount: 2, sellOrderCount: 1, pnlPoints: [] }))
      statusResolve(Response.json({ status: { isRunning: true, position: { cyclesCompleted: 1, cycleBuys: 2, realizedPnL: 10 } } }))
    })

    // Full page read finishes, trailing fills read fires
    expect(fillsCalls).toBe(2)
    expect(screen.getByText('Price chart')).toBeTruthy()
    expect(screen.getByText('TPs Filled').previousElementSibling.textContent).toBe('2')
    expect(screen.getByText('Total Entries').previousElementSibling.textContent).toBe('3')
  })

  it('preserves data on failed read, displays stale notice, and satisfies pending marker upon retry', async () => {
    let fillsFails = false
    let fillsCalls = 0
    let statusPosition = { cyclesCompleted: 1, cycleBuys: 4, realizedPnL: 10 }
    const fetchMock = vi.fn(async url => {
      if (url.includes('/regime/status')) {
        return Response.json({ status: { isRunning: true, position: statusPosition } })
      }
      if (url.includes('/regime/config')) {
        return Response.json({ config: {} })
      }
      if (url.includes('/regime/fills/cycles')) {
        fillsCalls++
        if (fillsFails) {
          return Response.json({}, { status: 503 })
        }
        return Response.json({ buyOrderCount: 4, sellOrderCount: fillsCalls === 1 ? 1 : 2, pnlPoints: [] })
      }
      return Response.json({ candles: [] })
    })
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], fetchMock)

    const { rerender } = render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)
    expect(await screen.findByText('Price chart')).toBeTruthy()
    expect(screen.getByText('TPs Filled').previousElementSibling.textContent).toBe('1')

    vi.useFakeTimers()

    // Socket advances marker
    fillsFails = true
    fixture.status = {
      isRunning: true,
      position: { cyclesCompleted: 2, cycleBuys: 4, realizedPnL: 30 },
    }
    rerender(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)

    // Advance debounce
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })

    // Last-good view is preserved, but marked stale with Refresh Now button
    expect(screen.getByText(/Data is stale/)).toBeTruthy()
    expect(screen.getByText('TPs Filled').previousElementSibling.textContent).toBe('1')
    expect(screen.getByRole('button', { name: 'Refresh Now' })).toBeTruthy()

    // Inline retry: fix network and click Refresh Now
    fillsFails = false
    statusPosition = { cyclesCompleted: 2, cycleBuys: 4, realizedPnL: 30 }
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Refresh Now' }))
    })

    // Refreshed snapshot satisfies pending marker and clears stale state
    expect(screen.queryByText(/Data is stale/)).toBeNull()
    expect(screen.getByText('TPs Filled').previousElementSibling.textContent).toBe('2')
  })

  it('cancels pending work and prevents trailing read when component is unmounted', async () => {
    let fillsResolve = null
    let fillsCalls = 0
    const fetchMock = vi.fn(async url => {
      if (url.includes('/regime/status')) {
        return Response.json({ status: { isRunning: true, position: { cyclesCompleted: 1, cycleBuys: 2, realizedPnL: 10 } } })
      }
      if (url.includes('/regime/config')) {
        return Response.json({ config: {} })
      }
      if (url.includes('/regime/fills/cycles')) {
        fillsCalls++
        if (fillsCalls === 1) {
          return Response.json({ buyOrderCount: 2, sellOrderCount: 1, pnlPoints: [] })
        }
        return new Promise(resolve => {
          fillsResolve = resolve
        })
      }
      return Response.json({ candles: [] })
    })
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], fetchMock)

    const { rerender, unmount } = render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)
    expect(await screen.findByText('Price chart')).toBeTruthy()

    vi.useFakeTimers()

    // Trigger fills refresh 1
    fixture.status = {
      isRunning: true,
      position: { cyclesCompleted: 2, cycleBuys: 2, realizedPnL: 20 },
    }
    rerender(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)
    await act(async () => {
      vi.advanceTimersByTime(1500)
    })
    expect(fillsCalls).toBe(2)

    // While refresh 1 is pending, trigger marker for fill 2
    fixture.status = {
      isRunning: true,
      position: { cyclesCompleted: 3, cycleBuys: 2, realizedPnL: 30 },
    }
    rerender(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)
    await act(async () => {
      vi.advanceTimersByTime(1500)
    })

    // Unmount before releasing held request
    unmount()

    // Release held read
    await act(async () => {
      fillsResolve(Response.json({ buyOrderCount: 2, sellOrderCount: 2, pnlPoints: [] }))
    })

    // Trailing read must NOT be executed after unmount
    expect(fillsCalls).toBe(2)
  })

  it('does not issue redundant fills read when page refresh loads changed marker while socket is disconnected', async () => {
    let fillsCalls = 0
    let currentCycles = 1
    const fetchMock = vi.fn(async url => {
      if (url.includes('/regime/status')) {
        return Response.json({ status: { isRunning: true, position: { cyclesCompleted: currentCycles, cycleBuys: 2, realizedPnL: 10 * currentCycles } } })
      }
      if (url.includes('/regime/config')) {
        return Response.json({ config: {} })
      }
      if (url.includes('/regime/fills/cycles')) {
        fillsCalls++
        return Response.json({ buyOrderCount: 2, sellOrderCount: currentCycles, pnlPoints: [] })
      }
      return Response.json({ candles: [] })
    })
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], fetchMock)

    fixture.status = null // WebSocket disconnected
    render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)
    expect(await screen.findByText('Price chart')).toBeTruthy()
    expect(screen.getByText('TPs Filled').previousElementSibling.textContent).toBe('1')
    expect(fillsCalls).toBe(1)

    vi.useFakeTimers()

    // Trigger manual refresh where server has updated data
    currentCycles = 2
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    })

    expect(screen.getByText('TPs Filled').previousElementSibling.textContent).toBe('2')
    expect(fillsCalls).toBe(2) // 1 initial + 1 from Refresh button (fetchData), NO trailing redundant fills call

    // Advance timers by more than fillDebounceMs to confirm no trailing debounce was scheduled
    await act(async () => {
      vi.advanceTimersByTime(3000)
    })
    expect(fillsCalls).toBe(2)
  })

  it('refreshes fills when pair switches and then receives a live fill even if initial fillMarker was identical', async () => {
    let fillsCalls = 0
    const fetchMock = vi.fn(async url => {
      if (url.includes('/regime/status')) {
        return Response.json({ status: { isRunning: true, position: { cyclesCompleted: 1, cycleBuys: 2, realizedPnL: 10 } } })
      }
      if (url.includes('/regime/config')) {
        return Response.json({ config: {} })
      }
      if (url.includes('/regime/fills/cycles')) {
        fillsCalls++
        return Response.json({ buyOrderCount: 2, sellOrderCount: fillsCalls, pnlPoints: [] })
      }
      return Response.json({ candles: [] })
    })
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/candles?pair=ETH-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/chart-data?pair=ETH-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=ETH-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=ETH-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=ETH-USDC',
    ], fetchMock)

    const { rerender } = render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)
    expect(await screen.findByText('Price chart')).toBeTruthy()
    expect(fillsCalls).toBe(1)

    // Switch pair to ETH-USDC where initial status has the same marker
    rerender(<ChartsRegime exchange="coinbase" pair="ETH-USDC" fillDebounceMs={1500} />)
    fixture.pair = 'ETH-USDC'
    expect(await screen.findByText('Price chart')).toBeTruthy()
    expect(fillsCalls).toBe(2) // Initial page read for ETH-USDC

    vi.useFakeTimers()

    // Now a live fill occurs on ETH-USDC
    fixture.status = {
      isRunning: true,
      position: { cyclesCompleted: 2, cycleBuys: 2, realizedPnL: 20 },
    }
    rerender(<ChartsRegime exchange="coinbase" pair="ETH-USDC" fillDebounceMs={1500} />)

    await act(async () => {
      vi.advanceTimersByTime(1500)
    })

    // Fills refresh must fire for the new fill on ETH-USDC
    expect(fillsCalls).toBe(3)
    expect(screen.getByText('TPs Filled').previousElementSibling.textContent).toBe('3')
  })

  it('does not queue unnecessary trailing fills read when manual refresh runs after socket status has advanced', async () => {
    let fillsCalls = 0
    let currentCycles = 1
    const fetchMock = vi.fn(async url => {
      if (url.includes('/regime/status')) {
        return Response.json({ status: { isRunning: true, position: { cyclesCompleted: currentCycles, cycleBuys: 2, realizedPnL: 10 * currentCycles } } })
      }
      if (url.includes('/regime/config')) {
        return Response.json({ config: {} })
      }
      if (url.includes('/regime/fills/cycles')) {
        fillsCalls++
        return Response.json({ buyOrderCount: 2, sellOrderCount: currentCycles, pnlPoints: [] })
      }
      return Response.json({ candles: [] })
    })
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], fetchMock)

    const { rerender } = render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)
    expect(await screen.findByText('Price chart')).toBeTruthy()
    expect(fillsCalls).toBe(1)

    vi.useFakeTimers()

    // Socket status advances to Cycles 2, and server fills endpoint reflects it
    currentCycles = 2
    fixture.status = {
      isRunning: true,
      position: { cyclesCompleted: 2, cycleBuys: 2, realizedPnL: 20 },
    }
    rerender(<ChartsRegime exchange="coinbase" pair="BTC-USDC" fillDebounceMs={1500} />)

    // Wait for debounce and fills refetch for Cycles 2
    await act(async () => {
      vi.advanceTimersByTime(1500)
    })
    expect(fillsCalls).toBe(2)
    expect(screen.getByText('TPs Filled').previousElementSibling.textContent).toBe('2')

    // Now HTTP status backend also reflects Cycles 2, and user clicks manual Refresh
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    })

    // Manual refresh runs fetchData (fillsCalls becomes 3)
    expect(fillsCalls).toBe(3)

    // Advance timers; no redundant trailing fills read should be queued
    await act(async () => {
      vi.advanceTimersByTime(3000)
    })
    expect(fillsCalls).toBe(3)
  })
})

describe('HTTP and realtime status snapshot arbitration (#1817)', () => {
  it('accepts a newer HTTP stopped/offline status after an older socket running status', async () => {
    let currentHttpStatus = { isRunning: true }
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], async url => {
      if (url.includes('/regime/status')) {
        return Response.json({ status: currentHttpStatus })
      }
      if (url.includes('/regime/config')) return Response.json({ config: {} })
      if (url.includes('/regime/fills/cycles')) return Response.json({ buyOrderCount: 0, sellOrderCount: 0, pnlPoints: [] })
      return Response.json({ candles: [] })
    })

    // Starts with running socket status
    fixture.status = { isRunning: true }
    fixture.statusSeq = 10
    render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" />)
    expect(await screen.findByText('Price chart')).toBeTruthy()

    // Server transitions to stopped; manual Refresh returns the newer stopped status
    currentHttpStatus = { isRunning: false }
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    })

    // Newer HTTP status replaces the older socket status
    expect(await screen.findByText('No chart data available')).toBeTruthy()
  })

  it('keeps a socket event delivered during an HTTP read over that delayed read', async () => {
    let resolveHttpStatus
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], async url => {
      if (url.includes('/regime/status')) {
        return new Promise(resolve => {
          resolveHttpStatus = () => resolve(Response.json({ status: { isRunning: true } }))
        })
      }
      if (url.includes('/regime/config')) return Response.json({ config: {} })
      if (url.includes('/regime/fills/cycles')) return Response.json({ buyOrderCount: 0, sellOrderCount: 0, pnlPoints: [] })
      return Response.json({ candles: [] })
    })

    fixture.status = null
    const { rerender } = render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" />)

    // While HTTP read is in flight, socket delivers a stopped status
    fixture.status = { isRunning: false }
    rerender(<ChartsRegime exchange="coinbase" pair="BTC-USDC" />)

    // Now older HTTP read resolves with isRunning: true
    await act(async () => {
      resolveHttpStatus()
    })

    // The socket event arrived after HTTP read started, so stopped status wins
    expect(await screen.findByText('No chart data available')).toBeTruthy()
    expect(screen.queryByText('Price chart')).toBeNull()
  })

  it('allows a newer HTTP read to overwrite an older socket event (reverse ordering)', async () => {
    let currentHttpStatus = { isRunning: false }
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], async url => {
      if (url.includes('/regime/status')) {
        return Response.json({ status: currentHttpStatus })
      }
      if (url.includes('/regime/config')) return Response.json({ config: {} })
      if (url.includes('/regime/fills/cycles')) return Response.json({ buyOrderCount: 0, sellOrderCount: 0, pnlPoints: [] })
      return Response.json({ candles: [] })
    })

    fixture.status = { isRunning: false }
    render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" />)
    expect(await screen.findByText('No chart data available')).toBeTruthy()

    // Server transitions to running, Refresh runs
    currentHttpStatus = { isRunning: true }
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    })

    expect(await screen.findByText('Price chart')).toBeTruthy()
  })
})

describe('ChartsRegime silent engine status expiration', () => {
  it('hides empty live charts within STATUS_STALE_MS and probes status', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let statusCalls = 0
    let releaseProbe
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], async url => {
      if (url.includes('/regime/status')) {
        statusCalls++
        if (statusCalls > 1) {
          return new Promise(resolve => { releaseProbe = resolve })
        }
        return Response.json({ status: { isRunning: true, market: { lastPrice: 50000 } } })
      }
      return Response.json({ config: {}, buyOrderCount: 0, sellOrderCount: 0, pnlPoints: [], candles: [] })
    })

    render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" />)
    expect(await screen.findByText('Price chart')).toBeTruthy()
    expect(statusCalls).toBe(1)

    // Advance to STATUS_STALE_MS
    await act(async () => {
      vi.advanceTimersByTime(STATUS_STALE_MS)
    })

    // Stopped presenting healthy running fund while probe is in flight
    expect(screen.queryByText('Price chart')).toBeNull()
    expect(screen.getByText('No chart data available')).toBeTruthy()
    expect(statusCalls).toBe(2)

    // Probe resolves with running status -> recovers
    await act(async () => {
      releaseProbe(Response.json({ status: { isRunning: true, market: { lastPrice: 50000 } } }))
    })
    expect(await screen.findByText('Price chart')).toBeTruthy()
  })

  it('a stopped status keeps the empty-chart state', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let statusCalls = 0
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], async url => {
      if (url.includes('/regime/status')) {
        statusCalls++
        if (statusCalls > 1) {
          // Probe returns stopped status
          return Response.json({ status: { isRunning: false, health: { mode: 'STOPPED' } } })
        }
        return Response.json({ status: { isRunning: true, market: { lastPrice: 50000 } } })
      }
      return Response.json({ config: {}, buyOrderCount: 0, sellOrderCount: 0, pnlPoints: [], candles: [] })
    })

    render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" />)
    expect(await screen.findByText('Price chart')).toBeTruthy()

    await act(async () => {
      vi.advanceTimersByTime(STATUS_STALE_MS)
    })

    expect(screen.queryByText('Price chart')).toBeNull()
    expect(screen.getByText('No chart data available')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('failed probe retains last snapshot with stale label and inline Retry', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let statusCalls = 0
    let failProbe = true
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], async url => {
      if (url.includes('/regime/status')) {
        statusCalls++
        if (statusCalls > 1 && failProbe) {
          return Response.json({ error: 'Gateway timeout' }, { status: 504 })
        }
        return Response.json({ status: { isRunning: true, market: { lastPrice: 50000 } } })
      }
      return Response.json({ config: {}, buyOrderCount: 5, sellOrderCount: 2, pnlPoints: [], candles: [] })
    })

    render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" />)
    expect(await screen.findByText('Price chart')).toBeTruthy()
    expect(screen.getByText('Current Price:').nextElementSibling.textContent).toContain('50,000')

    await act(async () => {
      vi.advanceTimersByTime(STATUS_STALE_MS)
    })

    // Shows probe failed alert with Retry
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Status probe failed')
    expect(alert.textContent).toContain('stale')
    expect(screen.getByText('Current Price:').nextElementSibling.textContent).toContain('50,000')

    // Retry inline
    failProbe = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await act(async () => {
      vi.advanceTimersByTime(100)
    })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('Price chart')).toBeTruthy()
  })

  it('fresh socket events recover the fund without remounting', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let statusCalls = 0
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], async url => {
      if (url.includes('/regime/status')) {
        statusCalls++
        if (statusCalls > 1) {
          return Response.json({ error: 'Gateway timeout' }, { status: 504 })
        }
        return Response.json({ status: { isRunning: true, market: { lastPrice: 50000 } } })
      }
      return Response.json({ config: {}, buyOrderCount: 0, sellOrderCount: 0, pnlPoints: [], candles: [] })
    })

    const { rerender } = render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" />)
    expect(await screen.findByText('Price chart')).toBeTruthy()

    await act(async () => {
      vi.advanceTimersByTime(STATUS_STALE_MS)
    })
    expect(await screen.findByRole('alert')).toBeTruthy()

    // Fresh socket event arrives
    fixture.status = { isRunning: true, market: { lastPrice: 51000 } }
    rerender(<ChartsRegime exchange="coinbase" pair="BTC-USDC" />)

    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('Price chart')).toBeTruthy()
  })

  it('stopped snapshots do not repeatedly probe', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let statusCalls = 0
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], async url => {
      if (url.includes('/regime/status')) {
        statusCalls++
        return Response.json({ status: { isRunning: false, health: { mode: 'STOPPED' } } })
      }
      return Response.json({ config: {}, buyOrderCount: 0, sellOrderCount: 0, pnlPoints: [], candles: [] })
    })

    const { unmount } = render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" />)
    expect(await screen.findByText('No chart data available')).toBeTruthy()
    expect(statusCalls).toBe(1)

    // Stopped fund does not probe after 2 * STATUS_STALE_MS
    await act(async () => {
      vi.advanceTimersByTime(STATUS_STALE_MS * 2)
    })
    expect(statusCalls).toBe(1)

    // Unmount releases without errors
    unmount()
    await act(async () => {
      vi.advanceTimersByTime(STATUS_STALE_MS)
    })
    expect(statusCalls).toBe(1)
  })

  it('unmounting a running fund cancels the active freshness watchdog', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let statusCalls = 0
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
    ], async url => {
      if (url.includes('/regime/status')) {
        statusCalls++
        return Response.json({ status: { isRunning: true, market: { lastPrice: 50000 } } })
      }
      return Response.json({ config: {}, buyOrderCount: 0, sellOrderCount: 0, pnlPoints: [], candles: [] })
    })
    const { unmount } = render(<ChartsRegime exchange="coinbase" pair="BTC-USDC" />)
    expect(await screen.findByText('Price chart')).toBeTruthy()
    expect(statusCalls).toBe(1)
    unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(STATUS_STALE_MS * 2) })
    expect(statusCalls).toBe(1)
  })
})
