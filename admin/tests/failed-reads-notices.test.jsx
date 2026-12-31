import AggressivenessPresets from '../src/components/AggressivenessPresets'
import React from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent, renderHook, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import TransactionsRegime from '../src/components/TransactionsRegime'
import { BannerStackProvider, BannerStackSlot } from '../src/components/ui/BannerStack'
import AggressivenessControl from '../src/components/regime/AggressivenessControl'
import RegimeDashboard from '../src/components/RegimeDashboard'
import useRegimeDashboardData from '../src/components/regime/useRegimeDashboardData'
import { BrowserRouter } from '../src/lib/router'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

beforeEach(() => { fakeRealtime({ shared: true, startConnected: true }) })


const ok = body => Response.json(body)
const fail = status => jsonReply({}, status)
const PRESETS = { conservative: { kFactor: 1 }, moderate: { kFactor: 2 }, aggressive: { kFactor: 3 }, 'ultra-aggressive': { kFactor: 4 } }

const fillsBody = {
  revision: 'r1', fills: [], cycleIds: [],
  summary: { totalBuys: 0, totalSells: 0, totalAssetBought: 0, totalBtcSold: 0, totalFees: 0, totalPnL: 0, totalHoldbackBtc: 0, totalHoldbackValue: 0 },
  pageInfo: { page: 0, pageCount: 1, total: 0, start: 0, end: 0, hasPrev: false, hasNext: false },
}

function stubTransactions({ statusDown } = {}) {
  const state = { statusDown }
  mockApi([
    'GET /api/coinbase/regime/fills?pair=BTC-USD&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/fills?pair=SOL-USD&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USD',
    'GET /api/coinbase/regime/manual-trades?pair=SOL-USD',
    'GET /api/coinbase/regime/status?pair=BTC-USD',
    'GET /api/coinbase/regime/status?pair=SOL-USD',
  ], async url => {
    url = String(url)
    if (url.includes('/regime/fills')) return ok(fillsBody)
    if (url.includes('/regime/status')) return state.statusDown
      ? jsonReply({ error: 'Saved regime state is corrupt; repair it before restarting' }, 400)
      : ok({ status: { isDryRun: true, pendingOrders: [] } })
    if (url.includes('/manual-trades')) return ok({ success: true, trades: [] })
  })
  return state
}

it('transactions shows the unreachable banner for a failed status read and recovers on Retry', async () => {
  const state = stubTransactions({ statusDown: true })
  render(<TransactionsRegime exchange="coinbase" pair="BTC-USD" />)
  expect(await screen.findByText('Engine Unreachable')).toBeTruthy()
  expect(screen.queryByText(/Open orders unavailable/)).toBeNull()
  expect(screen.queryByText(/Viewing dry-run simulated transactions/)).toBeNull()
  expect(screen.queryByRole('heading', { name: 'Open Orders' })).toBeNull()
  state.statusDown = false
  fireEvent.click(screen.getByRole('button', { name: 'Retry status', exact: true }))
  expect(await screen.findByText(/Viewing dry-run simulated transactions/)).toBeTruthy()
  expect(screen.queryByText('Engine Unreachable')).toBeNull()
  expect(screen.queryByRole('heading', { name: 'Open Orders' })).toBeNull()
})

it('transactions treats a 2xx status with an unreadable body as unavailable without failing fills', async () => {
  mockApi([
    'GET /api/coinbase/regime/fills?pair=BTC-USD&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USD',
    'GET /api/coinbase/regime/status?pair=BTC-USD',
  ], async url => {
    url = String(url)
    if (url.includes('/regime/fills')) return ok(fillsBody)
    if (url.includes('/regime/status')) return new Response('Invalid JSON')
    if (url.includes('/manual-trades')) return ok({ success: true, trades: [] })
  })
  render(<TransactionsRegime exchange="coinbase" pair="BTC-USD" />)
  expect(await screen.findByText('Engine Unreachable')).toBeTruthy()
  expect(screen.queryByText(/Transactions unavailable/)).toBeNull()
  expect(screen.queryByText(/Open orders unavailable/)).toBeNull()
})

it('transactions uses the fund pair when a separate product ID is unavailable', async () => {
  mockApi([
    'GET /api/coinbase/regime/fills?pair=SOL-USD&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/manual-trades?pair=SOL-USD',
    'GET /api/coinbase/regime/status?pair=SOL-USD',
  ], async url => {
    url = String(url)
    if (url.includes('/regime/fills')) return ok({
      ...fillsBody,
      fills: [{ tradeId: 't1', orderId: 'o1', side: 'buy', size: 1, price: 150, quoteAmount: 150, fee: 0.1, holdbackAsset: null, pnl: null, timestamp: 1700000000000 }],
      summary: { ...fillsBody.summary, totalBuys: 1, totalAssetBought: 1 },
      pageInfo: { page: 0, pageCount: 1, total: 1, start: 1, end: 1, hasPrev: false, hasNext: false },
    })
    if (url.includes('/regime/status')) return ok({ status: { isDryRun: true, pendingOrders: [] } })
    if (url.includes('/manual-trades')) return ok({ success: true, trades: [] })
  })
  render(<TransactionsRegime exchange="coinbase" pair="SOL-USD" />)
  await screen.findByRole('group', { name: 'Filter transactions by side' })
  expect(document.body.textContent).toContain('SOL')
  expect(document.body.textContent).not.toContain('BTC')
})

it('transactions registers its dry-run StatusAlert banner into BannerStackSlot when inside BannerStackProvider', async () => {
  stubTransactions({ statusDown: false })
  render(
    <BannerStackProvider>
      <div data-testid="banner-slot">
        <BannerStackSlot />
      </div>
      <div data-testid="page-body">
        <TransactionsRegime exchange="coinbase" pair="BTC-USD" />
      </div>
    </BannerStackProvider>,
  )
  const slot = screen.getByTestId('banner-slot')
  await waitFor(() => {
    expect(slot.textContent).toContain('Viewing dry-run simulated transactions')
  })
  expect(screen.getByTestId('page-body').textContent).not.toContain('Viewing dry-run simulated transactions')
})

it('regime dashboard presets failure leaves presets null until retry() reloads them', async () => {
  let down = true
  let presetRequests = 0
  mockApi([
    'GET /api/coinbase/regime/chart-data?pair=BTC-USD',
    'GET /api/coinbase/candles?pair=BTC-USD&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/config?pair=BTC-USD',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USD',
    'GET /api/coinbase/regime/status?pair=BTC-USD',
    'GET /api/presets/aggressiveness',
  ], async url => {
    url = String(url)
    if (url.includes('/presets/aggressiveness')) {
      presetRequests += 1
      return down ? fail(500) : ok({ presets: PRESETS })
    }
    return ok({ status: {}, config: {}, detailFills: [] })
  })
  const { result } = renderHook(() => useRegimeDashboardData('coinbase', 'BTC-USD', '?pair=BTC-USD'))
  await waitFor(() => {
    expect(result.current.loading).toBe(false)
    expect(result.current.chartLoading).toBe(false)
    expect(presetRequests).toBe(1)
  })
  expect(result.current.presets).toBeNull()
  expect(result.current.presetsError).toBe('Presets unavailable: the server encountered an internal error. Try again or check the engine logs.')
  down = false
  await act(async () => { await result.current.retryPresets() })
  await waitFor(() => expect(result.current.presets).toEqual(PRESETS))
  expect(result.current.presetsError).toBeNull()
  expect(presetRequests).toBe(2)
})

it('regime dashboard exposes chartError/retryChart, retries failed chart and candle reads, and preserves readSnapshot HTTP/server error details', async () => {
  let chartDown = true
  let candlesDown = true
  let configDown = true
  let fillsDown = true
  let chartRequests = 0
  let candleRequests = 0
  mockApi([
    'GET /api/coinbase/regime/chart-data?pair=BTC-USD',
    'GET /api/coinbase/candles?pair=BTC-USD&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/config?pair=BTC-USD',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USD',
    'GET /api/coinbase/regime/status?pair=BTC-USD',
    'GET /api/presets/aggressiveness',
  ], async url => {
    url = String(url)
    if (url.includes('/regime/chart-data')) {
      chartRequests += 1
      return chartDown ? jsonReply({ error: 'Chart cache unavailable' }, 503) : ok({ data: { priceHistory: [], atrHistory: [], regimeHistory: [] } })
    }
    if (url.includes('/candles')) {
      candleRequests += 1
      return candlesDown ? fail(502) : ok({ candles: [] })
    }
    if (url.includes('/regime/config')) {
      return configDown ? jsonReply({ error: 'Config store locked' }, 503) : ok({ config: {} })
    }
    if (url.includes('/regime/fills/cycles')) {
      return fillsDown ? fail(500) : ok({ detailFills: [] })
    }
    if (url.includes('/presets/aggressiveness')) return ok({ presets: PRESETS })
    return ok({ status: {} })
  })

  const { result } = renderHook(() => useRegimeDashboardData('coinbase', 'BTC-USD', '?pair=BTC-USD'))
  await waitFor(() => {
    expect(result.current.loading).toBe(false)
    expect(result.current.chartLoading).toBe(false)
  })

  expect(result.current.chartError).toBe('Chart cache unavailable')
  expect(result.current.error).toContain('Configuration request failed (Config store locked)')
  expect(result.current.error).toContain('Fills request failed (The server encountered an internal error. Try again or check the engine logs.)')
  expect(chartRequests).toBe(1)
  expect(candleRequests).toBe(1)

  // retryChart reloads both chart-data and failed candles
  chartDown = false
  await act(async () => { await result.current.retryChart() })
  await waitFor(() => expect(result.current.chartError).toBeNull())
  expect(chartRequests).toBe(2)
  expect(candleRequests).toBe(2)

  // retry() reloads remaining failed candles, config, and fills
  candlesDown = false
  configDown = false
  fillsDown = false
  await act(async () => { await result.current.retry() })
  await waitFor(() => expect(result.current.error).toBe(''))
  expect(candleRequests).toBe(3)
})

it('regime dashboard exposes candleError and retryCandles on candle-only failure and distinguishes valid empty candles from malformed HTTP-OK payloads', async () => {
  let candleMode = 'http-error'
  let chartRequests = 0
  let candleRequests = 0
  mockApi([
    'GET /api/coinbase/regime/chart-data?pair=BTC-USD',
    'GET /api/coinbase/candles?pair=BTC-USD&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/config?pair=BTC-USD',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USD',
    'GET /api/coinbase/regime/status?pair=BTC-USD',
    'GET /api/presets/aggressiveness',
  ], async url => {
    url = String(url)
    if (url.includes('/regime/chart-data')) {
      chartRequests += 1
      return ok({ data: { priceHistory: [], atrHistory: [], regimeHistory: [] } })
    }
    if (url.includes('/candles')) {
      candleRequests += 1
      if (candleMode === 'http-error') return fail(502)
      if (candleMode === 'malformed') return ok({})
      return ok({ candles: [] })
    }
    if (url.includes('/presets/aggressiveness')) return ok({ presets: PRESETS })
    return ok({ status: {}, config: {}, detailFills: [] })
  })

  const { result } = renderHook(() => useRegimeDashboardData('coinbase', 'BTC-USD', '?pair=BTC-USD'))
  await waitFor(() => {
    expect(result.current.loading).toBe(false)
    expect(result.current.chartLoading).toBe(false)
    expect(result.current.candleError).toBeTruthy()
  })
  expect(result.current.chartError).toBeNull()
  expect(chartRequests).toBe(1)
  expect(candleRequests).toBe(1)

  // Malformed HTTP-OK body (missing candles array) must remain an error, not a valid empty response
  candleMode = 'malformed'
  await act(async () => { await result.current.retryCandles() })
  await waitFor(() => expect(result.current.candleError).toBe('Candle history unavailable: invalid response.'))
  expect(result.current.chartError).toBeNull()
  expect(chartRequests).toBe(1)
  expect(candleRequests).toBe(2)

  // Valid empty HTTP-OK body ({ candles: [] }) clears candleError cleanly
  candleMode = 'empty'
  await act(async () => { await result.current.retryCandles() })
  await waitFor(() => expect(result.current.candleError).toBeNull())
  expect(result.current.priceHistory).toEqual([])
  expect(chartRequests).toBe(1)
  expect(candleRequests).toBe(3)
})

it('RegimeDashboard exposes candle-only failure to the price chart without failing the volatility chart, and recovers on Retry', async () => {
  window.history.replaceState(null, '', '/')
  let candlesDown = true
  let candleRequests = 0
  let chartRequests = 0
  mockApi([
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/state?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
  ], async url => {
    url = String(url)
    if (url.includes('/regime/chart-data')) {
      chartRequests += 1
      return ok({ data: { priceHistory: [], atrHistory: [], regimeHistory: [] } })
    }
    if (url.includes('/candles')) {
      candleRequests += 1
      return candlesDown
        ? jsonReply({ error: 'Candle feed unavailable' }, 502)
        : ok({ candles: [] })
    }
    if (url.includes('/regime/config')) return ok({ config: { productId: 'BTC-USDC', kFactor: 0.6 } })
    if (url.includes('/regime/fills/cycles')) return ok({ detailFills: [] })
    if (url.includes('/presets/aggressiveness')) return ok({ presets: PRESETS })
    if (url.includes('/state')) return ok({})
    return ok({
      status: {
        isRunning: true,
        market: { lastPrice: 60000, atr1m: 120 },
        position: { totalAsset: 0.1, totalCostBasis: 6000, avgCostBasis: 60000, cycleBuys: 1 },
        regime: { mode: 'HARVEST', since: Date.now() },
        health: { mode: 'ACTIVE' },
      },
    })
  })

  const { container } = render(
    <BrowserRouter>
      <RegimeDashboard exchange="coinbase" pair="BTC-USDC" />
    </BrowserRouter>,
  )

  // Overview price chart shows inline error + Retry instead of "Collecting price data..."
  await waitFor(() => expect(container.querySelector('[data-chart-error]')).not.toBeNull())
  expect(container.querySelector('[data-chart-error]').textContent).toContain('Candle feed unavailable')
  expect(container.textContent).not.toContain('Collecting price data...')

  // Analytics volatility chart does NOT show an error for a candle-only failure
  fireEvent.click(screen.getByRole('tab', { name: 'Analytics & Risk' }))
  await waitFor(() => expect(screen.getByText('Collecting volatility data...')).toBeTruthy())
  expect(container.querySelector('[data-chart-error]')).toBeNull()
  expect(container.querySelector('[data-chart-warning]')).toBeNull()

  // Switch back to Overview and click Retry to reload candles only
  fireEvent.click(screen.getByRole('tab', { name: 'Overview' }))
  await waitFor(() => expect(container.querySelector('[data-chart-error]')).not.toBeNull())
  candlesDown = false
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(container.querySelector('[data-chart-error]')).toBeNull())
  expect(screen.getByText('Collecting price data...')).toBeTruthy()
  expect(candleRequests).toBe(2)
  expect(chartRequests).toBe(1)
})

it('aggressiveness control shows Presets unavailable with Retry', () => {
  const retry = vi.fn()
  render(<AggressivenessControl config={{}} exchange="coinbase" pairQuery="" onConfigUpdate={vi.fn()} presets={null} presetsError="Presets unavailable (HTTP 500)" retryPresets={retry} />)
  expect(screen.getByRole('alert').textContent).toContain('Presets unavailable')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(retry).toHaveBeenCalled()
})

it('global presets shows Presets unavailable for a failed read and shows the editor after Retry', async () => {
  let down = true
  mockApi(['GET /api/presets/aggressiveness'], async url => String(url).includes('/presets/aggressiveness')
    ? (down ? fail(500) : ok({ presets: PRESETS })) : ok({}))
  render(<AggressivenessPresets />)
  expect((await screen.findByText(/Presets unavailable/))).toBeTruthy()
  expect(screen.queryByText('These presets are shared across all regime funds.')).toBeNull()
  down = false
  const alert = screen.getByText(/Presets unavailable/).closest('[role="alert"]')
  fireEvent.click(alert.querySelector('button'))
  expect(await screen.findByText('These presets are shared across all regime funds.')).toBeTruthy()
  expect(screen.queryByText(/Presets unavailable/)).toBeNull()
})
