import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithToasts } from './renderWithToasts'
import { BrowserRouter } from '../src/lib/router'
import RegimeDashboard from '../src/components/RegimeDashboard'
import TransactionsRegime from '../src/components/TransactionsRegime'
import ManualTrades from '../src/components/manual-trades/ManualTrades'
import ReconcileLedgerDrawer from '../src/components/regime/ReconcileLedgerDrawer'
import { mockApi } from './fixtures/vitestApi'
import { deferred } from './fixtures/deferred'

vi.mock('../src/components/celestial/CelestialVisualization', () => ({ default: () => null }))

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

function mockDashboardApi({ statusRef, routes = {}, handler } = {}) {
  const defaultRoutes = [
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/state?pair=BTC-USDC',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
    ...Object.keys(routes),
  ]
  return mockApi(defaultRoutes, async (url, init) => {
    const key = `${init?.method || 'GET'} ${new URL(url, 'http://localhost').pathname}${new URL(url, 'http://localhost').search}`
    if (handler) {
      const custom = await handler(url, init, key)
      if (custom !== undefined) return custom
    }
    if (routes[key]) {
      return typeof routes[key] === 'function' ? routes[key](url, init) : routes[key]
    }
    if (url.includes('/regime/config')) return { config }
    if (url.includes('/regime/status')) return { status: statusRef.current }
    if (url.includes('/regime/fills')) return { detailFills: [], fillCount: 0, fillCycleGroups: [] }
    if (url.includes('/regime/manual-trades')) return { success: true, trades: [], scanStartDate: '2026-12-01T00:00:00Z' }
    if (url.includes('/presets/')) return { presets: {} }
    return {}
  })
}

describe('ReconcileLedgerDrawer integration', () => {
  it('opens from PositionCoverageBanner with ManualTrades expanded and FillRecalculation visible, and clears banner after Apply Changes', async () => {
    window.history.replaceState(null, '', '/')
    const statusRef = {
      current: baseStatus({
        positionCoverage: ledgerGapCoverage,
        fillDrift: { checkedAt, fills: 2, orders: 2 },
      }),
    }
    mockDashboardApi({
      statusRef,
      routes: {
        'POST /api/coinbase/regime/recalculate?pair=BTC-USDC': () => ({}),
      },
      handler: async (url, init) => {
        if (init?.method === 'POST' && url.includes('/regime/recalculate')) {
          const body = JSON.parse(init.body)
          if (body.apply) {
            statusRef.current = baseStatus({
              positionCoverage: { checkedAt, hasLedgerGap: false, ledger: { ...ledgerGapCoverage.ledger, unmodelled: 0 } },
              fillDrift: { checkedAt, fills: 0, orders: 0 },
            })
          }
          return {
            success: true,
            applied: body.apply,
            orphansFixed: 2,
            changes: {
              cyclesCompleted: { before: 14, after: 15 },
              realizedPnL: { before: 1240.5, after: 1318.2 },
              realizedAssetPnL: { before: 0.0081, after: 0.0094 },
              cycleBuys: { before: 4, after: 2 },
            },
            cycleDetails: [],
          }
        }
        return undefined
      },
    })

    renderWithToasts(
      <BrowserRouter>
        <RegimeDashboard exchange="coinbase" pair="BTC-USDC" />
      </BrowserRouter>,
    )

    const banner = (await screen.findByText(/Position ledger gap/)).closest('[role="status"]')
    fireEvent.click(within(banner).getByRole('button', { name: 'Reconcile Ledger' }))

    const dialog = await screen.findByRole('dialog', { name: 'Reconcile Ledger' })
    expect(within(dialog).getByLabelText('Start Date').value).toBe('2026-12-01')
    expect(within(dialog).getByRole('button', { name: 'Recalculate from Fills' })).toBeTruthy()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }))
    const applyButton = await within(dialog).findByRole('button', { name: 'Apply Changes' })
    fireEvent.click(applyButton)

    await waitFor(() => expect(screen.queryByText(/Position ledger gap/)).toBeNull())
  })

  it('replaces the Maintenance section on Orders & Execution with a Reconcile Ledger button in FilledOrdersSection (hidden in dry-run)', async () => {
    window.history.replaceState(null, '', '/?tab=orders')
    const statusRef = { current: baseStatus({ isDryRun: false }) }
    mockDashboardApi({ statusRef })

    renderWithToasts(
      <BrowserRouter>
        <RegimeDashboard exchange="coinbase" pair="BTC-USDC" />
      </BrowserRouter>,
    )

    await screen.findByRole('heading', { name: 'Filled Orders' })
    expect(screen.queryByText('Maintenance')).toBeNull()

    const filledCard = screen.getByRole('heading', { name: 'Filled Orders' }).closest('.bg-gray-800')
    fireEvent.click(within(filledCard).getByRole('button', { name: 'Reconcile Ledger' }))
    expect(await screen.findByRole('dialog', { name: 'Reconcile Ledger' })).toBeTruthy()
  })

  it('hides the Reconcile Ledger button in FilledOrdersSection in dry-run mode', async () => {
    window.history.replaceState(null, '', '/?tab=orders')
    const dryRunStatus = { current: baseStatus({ isDryRun: true, dryRun: { filledOrders: [] } }) }
    mockDashboardApi({ statusRef: dryRunStatus })
    renderWithToasts(
      <BrowserRouter>
        <RegimeDashboard exchange="coinbase" pair="BTC-USDC" />
      </BrowserRouter>,
    )
    await screen.findByRole('heading', { name: 'Filled Orders' })
    const dryFilledCard = screen.getByRole('heading', { name: 'Filled Orders' }).closest('.bg-gray-800')
    expect(within(dryFilledCard).queryByRole('button', { name: 'Reconcile Ledger' })).toBeNull()
  })

  it('replaces inline ManualTrades on TransactionsRegime with header Reconcile Ledger button and attention indicator', async () => {
    mockApi({
      'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100': {
        revision: 'r1',
        fills: [],
        cycleIds: [],
        summary: { totalBuys: 0, totalSells: 0, totalAssetBought: 0, totalBtcSold: 0, totalFees: 0, totalPnL: 0, totalHoldbackBtc: 0, totalHoldbackValue: 0 },
        pageInfo: { page: 0, pageCount: 1, total: 0, start: 0, end: 0, hasPrev: false, hasNext: false },
      },
      'GET /api/coinbase/regime/status?pair=BTC-USDC': { status: { isRunning: true, isDryRun: false } },
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC': {
        success: true,
        trades: [{ id: 't-1', tradeType: 'sell_first', status: 'buy_pending', sellOrderId: 's-1', sellPrice: 95000, sellSize: 0.01 }],
        scanStartDate: '2026-12-01T00:00:00Z',
      },
    })

    renderWithToasts(<TransactionsRegime exchange="coinbase" pair="BTC-USDC" />)

    const trigger = await screen.findByRole('button', { name: /Reconcile Ledger/ })
    expect(within(trigger).getByText('Manual trades need attention')).toBeTruthy()
    // Inline ManualTrades card is not mounted
    expect(document.getElementById('manual-trades-content')).toBeNull()

    fireEvent.click(trigger)
    const dialog = await screen.findByRole('dialog', { name: 'Reconcile Ledger' })
    expect(within(dialog).getByLabelText('Start Date').value).toBe('2026-12-01')
    expect(within(dialog).getByRole('button', { name: 'Recalculate from Fills' })).toBeTruthy()
  })

  it('hides FillRecalculation inside the drawer when isDryRun is true', async () => {
    mockApi({
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC': { success: true, trades: [] },
    })
    renderWithToasts(
      <ReconcileLedgerDrawer
        open
        onClose={() => {}}
        exchange="coinbase"
        pair="BTC-USDC"
        asset="BTC"
        quoteCurrency="USDC"
        isDryRun
      />,
    )
    const dialog = await screen.findByRole('dialog', { name: 'Reconcile Ledger' })
    expect(within(dialog).getByLabelText('Start Date')).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: 'Recalculate from Fills' })).toBeNull()
  })

  it('closes on Escape and backdrop click when idle, and blocks close while recalculate is in flight', async () => {
    const recalcPending = deferred()
    const onClose = vi.fn()
    mockApi([
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'POST /api/coinbase/regime/recalculate?pair=BTC-USDC',
    ], async (url, init) => {
      if (init?.method === 'POST') return recalcPending.promise
      return { success: true, trades: [] }
    })

    const { rerender } = renderWithToasts(
      <ReconcileLedgerDrawer
        open
        onClose={onClose}
        exchange="coinbase"
        pair="BTC-USDC"
        asset="BTC"
        quoteCurrency="USDC"
      />,
    )

    const dialog = await screen.findByRole('dialog', { name: 'Reconcile Ledger' })

    // Start a recalculate request so drawer is busy
    fireEvent.click(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }))
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Close' }).disabled).toBe(true))

    // Escape (cancel event) and backdrop click must be blocked while busy
    const cancelEvent = new Event('cancel', { cancelable: true })
    dialog.dispatchEvent(cancelEvent)
    expect(cancelEvent.defaultPrevented).toBe(true)
    fireEvent.click(dialog)
    expect(onClose).not.toHaveBeenCalled()

    // Settle request — now backdrop click closes the drawer
    await act(async () => {
      recalcPending.resolve(Response.json({ success: true, orphansFixed: 0, changes: {}, cycleDetails: [] }))
    })
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Close' }).disabled).toBe(false))

    fireEvent.click(dialog)
    expect(onClose).toHaveBeenCalledTimes(1)

    // Re-open and test Escape when idle
    onClose.mockClear()
    rerender(
      <ReconcileLedgerDrawer
        open={false}
        onClose={onClose}
        exchange="coinbase"
        pair="BTC-USDC"
        asset="BTC"
        quoteCurrency="USDC"
      />,
    )
    rerender(
      <ReconcileLedgerDrawer
        open
        onClose={onClose}
        exchange="coinbase"
        pair="BTC-USDC"
        asset="BTC"
        quoteCurrency="USDC"
      />,
    )
    const reopened = await screen.findByRole('dialog', { name: 'Reconcile Ledger' })
    const idleCancel = new Event('cancel', { cancelable: true })
    reopened.dispatchEvent(idleCancel)
    expect(idleCancel.defaultPrevented).toBe(false)
  })
})

describe('ManualTrades restore auto-refetch', () => {
  it('automatically re-runs unaccounted fills scan after restoring a dismissed order when startDate is set', async () => {
    const restoredOrder = {
      orderId: 'order-abc-1234',
      side: 'buy',
      totalBtc: 0.0085,
      avgPrice: 94210,
      totalUsdc: 800.79,
      time: '2026-12-01T12:00:00Z',
    }
    const api = mockApi({
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC': {
        success: true,
        trades: [],
        dismissedOrderIds: ['order-abc-1234'],
        scanStartDate: '2026-12-01T00:00:00Z',
      },
      'POST /api/coinbase/regime/undismiss-fills?pair=BTC-USDC': { success: true, restored: 1 },
      'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USDC': {
        success: true,
        pending: false,
        unaccountedOrders: [restoredOrder],
      },
    })

    await act(async () => {
      renderWithToasts(<ManualTrades pair="BTC-USDC" defaultExpanded />)
    })

    fireEvent.click(screen.getByRole('button', { name: 'Dismissed (1)' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Restore order order-abc-1234' }))
    })

    expect(api.calls.some(c => c.method === 'POST' && c.url.includes('/unaccounted-fills'))).toBe(true)
    const table = await screen.findByRole('table', { name: 'Unaccounted Exchange Fills' })
    expect(within(table).getByText('order-ab...')).toBeTruthy()
    expect(screen.queryByText(/Fetch again to list it/)).toBeNull()
  })
})
