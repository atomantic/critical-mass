import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import App from '../src/App'
import { BrowserRouter } from '../src/lib/router'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

vi.mock('../src/hooks/useTradeEvents', () => ({ useTradeEvents: () => {} }))
vi.mock('../src/hooks/useRealtimeConnection', () => ({ useRealtimeConnection: () => true }))
vi.mock('../src/components/sentinel/AlertBanner', () => ({ default: () => null }))
vi.mock('../src/components/LegacyDcaBanner', () => ({ default: () => null }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({ default: () => null }))
vi.mock('../src/components/charts/RegimePriceChart', () => ({ default: () => null }))
vi.mock('../src/components/charts/VolatilityChart', () => ({ default: () => null }))
vi.mock('../src/components/charts/RegimeTimeline', () => ({ default: () => null }))

beforeEach(() => {
  fakeRealtime({ shared: true, startConnected: true })
})

const config = { productId: 'BTC-USDC', maxCycleBuys: 3, kFactor: 0.6, tpMinPercent: 1, tpMaxPercent: 2, aggressiveness: 'conservative' }
const checkedAt = Date.UTC(2026, 11, 2, 8, 30)
const ledgerGapCoverage = {
  checkedAt,
  hasLedgerGap: true,
  ledger: { net: 0.4285, inBodies: 0.4143, reserves: 0.0081, unmodelled: 0.0142, untrackedSold: 0 },
}

const baseStatus = (overrides = {}) => ({
  isRunning: true,
  isDryRun: false,
  entryMode: 'ladder',
  lifecycle: { lifecycle: 'active' },
  market: { lastPrice: 94000, atr1m: 120, atr5m: 220, vwap: 93800, vwapDistance: 0.2, realizedVol: 1, volBaseline: 0.5 },
  position: { cycleBuys: 2, totalAsset: 0.42, totalCostBasis: 39000, avgCostBasis: 92857, realizedPnL: 1240.5, realizedAssetPnL: 0.0081 },
  apy: { realizedReturn: 1240.5, reservesValue: 761.4, priceUnknown: false },
  regime: { mode: 'HARVEST', since: 1 },
  health: { mode: 'ACTIVE' },
  risk: {},
  pendingOrders: [],
  placementIntents: [],
  config,
  ...overrides,
})

function emptyPagedFills() {
  return {
    revision: 'r1',
    fills: [],
    cycleIds: [],
    summary: { totalBuys: 0, totalSells: 0, totalAssetBought: 0, totalBtcSold: 0, totalFees: 0, totalPnL: 0, totalHoldbackBtc: 0, totalHoldbackValue: 0 },
    pageInfo: { page: 0, pageCount: 1, total: 0, start: 0, end: 0, hasPrev: false, hasNext: false },
  }
}

function setupShellMocks({ statusRef, manualTradesRef, cyclesFillsRef, pagedFillsRef, extraRoutes = {}, handler } = {}) {
  const routes = [
    'GET /api/exchanges',
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/state?pair=BTC-USDC',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
    ...Object.keys(extraRoutes),
  ]
  return mockApi(routes, async (url, init) => {
    if (handler) {
      const custom = await handler(url, init)
      if (custom !== undefined) return custom
    }
    const key = `${init?.method || 'GET'} ${new URL(url, 'http://localhost').pathname}${new URL(url, 'http://localhost').search}`
    if (extraRoutes[key]) {
      return typeof extraRoutes[key] === 'function' ? extraRoutes[key](url, init) : extraRoutes[key]
    }
    if (url === '/api/exchanges') {
      return { exchanges: [{ name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC' }] }
    }
    if (url.includes('/regime/config')) return { config }
    if (url.includes('/regime/status')) {
      if (statusRef.error) return Response.json({ error: 'Engine offline' }, { status: 503 })
      return { status: statusRef.current }
    }
    if (url.includes('/regime/fills/cycles')) {
      return cyclesFillsRef?.current ?? { detailFills: [], fillCount: 0, fillCycleGroups: [] }
    }
    if (url.includes('/regime/fills')) {
      return pagedFillsRef?.current ?? emptyPagedFills()
    }
    if (url.includes('/regime/manual-trades')) {
      return manualTradesRef?.current ?? { success: true, trades: [], scanStartDate: '2026-12-01T00:00:00Z' }
    }
    if (url.includes('/presets/')) return { presets: {} }
    return {}
  })
}

describe('Unified ledger health and reconciliation shell', () => {
  it('shows the unified attention banner and sub-nav badge on Dashboard when manual trades have tp_pending or needsAttention', async () => {
    window.history.replaceState({}, '', '/coinbase/BTC-USDC')
    const statusRef = { current: baseStatus() }
    const manualTradesRef = {
      current: {
        success: true,
        trades: [
          { id: 'mt-1', tradeType: 'buy_first', status: 'tp_pending', buyOrderId: 'b-1', buyPrice: 92000, buySize: 0.01 },
          { id: 'mt-2', tradeType: 'sell_first', status: 'buy_pending', sellOrderId: 's-2', sellPrice: 95000, sellSize: 0.01 },
        ],
        scanStartDate: '2026-12-01T00:00:00Z',
      },
    }
    setupShellMocks({ statusRef, manualTradesRef })

    render(<BrowserRouter><App /></BrowserRouter>)

    const banner = (await screen.findByText('2 manual trades need attention.')).closest('[role="status"]')
    expect(within(banner).getByText('Manual trades need attention')).toBeTruthy()
    expect(within(banner).getByRole('button', { name: 'Reconcile Ledger' })).toBeTruthy()

    const subNav = screen.getByRole('navigation', { name: 'Fund views' })
    const trigger = within(subNav).getByRole('button', { name: /Reconcile Ledger/ })
    expect(within(trigger).getByText('2')).toBeTruthy()
  })

  it('shows the same unified ledger gap and own-missing-fills banner on Transactions with a working Reconcile Ledger action', async () => {
    window.history.replaceState({}, '', '/coinbase/BTC-USDC/transactions')
    const statusRef = {
      current: baseStatus({
        positionCoverage: ledgerGapCoverage,
        fillDrift: {
          checkedAt,
          fills: 1,
          orders: 1,
          own: { fills: 1, orders: 1, netAsset: 0.01, usd: 940, orderIds: ['ord-miss-1'] },
        },
      }),
    }
    setupShellMocks({ statusRef })

    render(<BrowserRouter><App /></BrowserRouter>)

    await screen.findByRole('group', { name: 'Filter transactions by side' })
    const banner = (await screen.findByText(/Position ledger gap/)).closest('[role="status"]')
    expect(banner.textContent).toContain('ord-miss-1')

    fireEvent.click(within(banner).getByRole('button', { name: 'Reconcile Ledger' }))
    expect(await screen.findByRole('dialog', { name: 'Reconcile Ledger' })).toBeTruthy()
    expect(screen.getAllByRole('dialog', { name: 'Reconcile Ledger' })).toHaveLength(1)
  })

  it('does not duplicate /manual-trades polling or drawer mounts when switching between Dashboard and Transactions', async () => {
    window.history.replaceState({}, '', '/coinbase/BTC-USDC')
    const statusRef = { current: baseStatus({ positionCoverage: ledgerGapCoverage }) }
    setupShellMocks({ statusRef })

    render(<BrowserRouter><App /></BrowserRouter>)
    await screen.findByText(/Position ledger gap/)

    const manualTradesReads = () => fetch.mock.calls.filter(([url]) => String(url).includes('/regime/manual-trades')).length
    await waitFor(() => expect(manualTradesReads()).toBe(1))

    // Navigate to Transactions for the same fund
    const subNav = screen.getByRole('navigation', { name: 'Fund views' })
    fireEvent.click(within(subNav).getByRole('link', { name: 'Transactions' }))
    await screen.findByRole('group', { name: 'Filter transactions by side' })
    expect(window.location.pathname).toBe('/coinbase/BTC-USDC/transactions')

    // Still the same single shell manual-trades read (no duplicate poll on route switch)
    expect(manualTradesReads()).toBe(1)

    // Navigating back to Dashboard keeps the single shell polling intact
    fireEvent.click(within(subNav).getByRole('link', { name: 'Dashboard' }))
    await waitFor(() => expect(window.location.pathname).toBe('/coinbase/BTC-USDC'))
    expect(manualTradesReads()).toBe(1)

    // Opening Reconcile Ledger mounts exactly one drawer
    fireEvent.click(within(subNav).getByRole('button', { name: /Reconcile Ledger/ }))
    expect(await screen.findAllByRole('dialog', { name: 'Reconcile Ledger' })).toHaveLength(1)
  })

  it('hides Reconcile Ledger trigger and ledger gap banner when the engine is unreachable', async () => {
    window.history.replaceState({}, '', '/coinbase/BTC-USDC/transactions')
    const statusRef = { current: baseStatus({ positionCoverage: ledgerGapCoverage }), error: true }
    setupShellMocks({ statusRef })

    render(<BrowserRouter><App /></BrowserRouter>)
    await screen.findByRole('group', { name: 'Filter transactions by side' })

    expect(screen.queryByRole('button', { name: /Reconcile Ledger/ })).toBeNull()
    expect(screen.queryByText(/Position ledger gap/)).toBeNull()
    expect(fetch.mock.calls.some(([url]) => String(url).includes('/regime/manual-trades'))).toBe(false)
  })

  it('refreshes banner state and active Transactions fills after completing a manual trade import in the shared drawer', async () => {
    window.history.replaceState({}, '', '/coinbase/BTC-USDC/transactions')
    const statusRef = { current: baseStatus({ positionCoverage: ledgerGapCoverage }) }
    const manualTradesRef = {
      current: {
        success: true,
        trades: [],
        scanStartDate: '2026-12-01T00:00:00Z',
      },
    }
    const pagedFillsRef = { current: emptyPagedFills() }

    setupShellMocks({
      statusRef,
      manualTradesRef,
      pagedFillsRef,
      extraRoutes: {
        'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100&revision=r1': () => pagedFillsRef.current,
        'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USDC': {
          success: true,
          pending: false,
          unaccountedOrders: [{
            orderId: 'order-manual-1',
            side: 'buy',
            totalBtc: 0.01,
            avgPrice: 94000,
            totalUsdc: 940,
            time: '2026-12-01T12:00:00Z',
          }],
        },
        'POST /api/coinbase/regime/manual-trade-buy?pair=BTC-USDC': () => {
          statusRef.current = baseStatus({
            positionCoverage: { checkedAt, hasLedgerGap: false, ledger: { ...ledgerGapCoverage.ledger, unmodelled: 0 } },
          })
          pagedFillsRef.current = {
            ...emptyPagedFills(),
            revision: 'r2',
            fills: [{
              tradeId: 'imported-fill-1',
              timestamp: '2026-12-01T12:00:00.000Z',
              cycleId: 'manual-cycle-1',
              side: 'buy',
              size: 0.01,
              price: 94000,
              quoteAmount: 940,
              fee: 0,
              holdbackAsset: null,
              pnl: null,
            }],
            pageInfo: { page: 0, pageCount: 1, total: 1, start: 1, end: 1, hasPrev: false, hasNext: false },
          }
          return { success: true }
        },
      },
    })

    render(<BrowserRouter><App /></BrowserRouter>)

    await screen.findByText(/Position ledger gap/)
    const fillsReads = () => fetch.mock.calls.filter(([url]) => String(url).includes('/regime/fills?')).length
    await waitFor(() => expect(fillsReads()).toBeGreaterThanOrEqual(1))

    const subNav = screen.getByRole('navigation', { name: 'Fund views' })
    fireEvent.click(within(subNav).getByRole('button', { name: /Reconcile Ledger/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Reconcile Ledger' })

    fireEvent.click(within(dialog).getByRole('button', { name: 'Fetch' }))
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Import' }))
    const readsBeforeImport = fillsReads()
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Import & Create Body' }))

    await waitFor(() => expect(screen.queryByText(/Position ledger gap/)).toBeNull())
    await waitFor(() => expect(fillsReads()).toBeGreaterThan(readsBeforeImport))
    expect(await screen.findByText('manual-cycle-1')).toBeTruthy()
  })

  it('renders a working View all in Transactions link in FilledOrdersSection when fills are truncated', async () => {
    window.history.replaceState({}, '', '/coinbase/BTC-USDC?tab=orders')
    const statusRef = { current: baseStatus() }
    const cyclesFillsRef = {
      current: {
        detailFills: [{
          tradeId: 't-1',
          timestamp: '2026-12-05T12:00:00.000Z',
          cycleId: 'cycle-1',
          side: 'buy',
          size: 0.01,
          price: 94000,
          quoteAmount: 940,
          fee: 0,
        }],
        fillCount: 250,
        detailsTruncated: true,
        fillCycleGroups: [],
      },
    }
    setupShellMocks({ statusRef, cyclesFillsRef })

    render(<BrowserRouter><App /></BrowserRouter>)

    await screen.findByRole('heading', { name: 'Filled Orders' })
    const link = await screen.findByRole('link', { name: 'View all in Transactions' })
    expect(link.getAttribute('href')).toBe('/coinbase/BTC-USDC/transactions')

    fireEvent.click(link)
    await waitFor(() => expect(window.location.pathname).toBe('/coinbase/BTC-USDC/transactions'))
    await screen.findByRole('group', { name: 'Filter transactions by side' })
  })
})
