import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { renderWithToasts } from './renderWithToasts'
import { BrowserRouter } from '../src/lib/router'
import App from '../src/App'
import ManualTrades from '../src/components/manual-trades/ManualTrades'
import FillRecalculation from '../src/components/regime/FillRecalculation'
import ReconcileLedgerDrawer from '../src/components/regime/ReconcileLedgerDrawer'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

vi.mock('../src/hooks/useTradeEvents', () => ({ useTradeEvents: () => {} }))
vi.mock('../src/hooks/useRealtimeConnection', () => ({ useRealtimeConnection: () => true }))
vi.mock('../src/components/sentinel/AlertBanner', () => ({ default: () => null }))
vi.mock('../src/components/LegacyDcaBanner', () => ({ default: () => null }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({ default: () => null }))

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

function mockShellApi({ statusRef, routes = {}, handler } = {}) {
  const defaultRoutes = [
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
    if (url === '/api/exchanges') {
      return { exchanges: [{ name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC' }] }
    }
    if (url.includes('/regime/config')) return { config }
    if (url.includes('/regime/status')) return { status: statusRef.current }
    if (url.includes('/regime/fills/cycles')) return { detailFills: [], fillCount: 0, fillCycleGroups: [] }
    if (url.includes('/regime/fills')) {
      return {
        revision: 'r1',
        fills: [],
        cycleIds: [],
        summary: { totalBuys: 0, totalSells: 0, totalAssetBought: 0, totalBtcSold: 0, totalFees: 0, totalPnL: 0, totalHoldbackBtc: 0, totalHoldbackValue: 0 },
        pageInfo: { page: 0, pageCount: 1, total: 0, start: 0, end: 0, hasPrev: false, hasNext: false },
      }
    }
    if (url.includes('/regime/manual-trades')) return { success: true, trades: [], scanStartDate: '2026-12-01T00:00:00Z' }
    if (url.includes('/presets/')) return { presets: {} }
    return {}
  })
}

describe('ReconcileLedgerDrawer integration', () => {
  it('opens from PositionCoverageBanner with ManualTrades expanded and FillRecalculation visible, and clears banner after Apply Changes', async () => {
    window.history.replaceState(null, '', '/coinbase/BTC-USDC')
    const statusRef = {
      current: baseStatus({
        positionCoverage: ledgerGapCoverage,
        fillDrift: { checkedAt, fills: 2, orders: 2 },
      }),
    }
    mockShellApi({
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

    render(<BrowserRouter><App /></BrowserRouter>)

    const banner = (await screen.findByText(/Position ledger gap/)).closest('[role="alert"]')
    fireEvent.click(within(banner).getByRole('button', { name: 'Reconcile Ledger' }))

    const dialog = await screen.findByRole('dialog', { name: 'Reconcile Ledger' })
    // The date comes from the tracked-trades response, which can land after the drawer opens.
    await waitFor(() => expect(within(dialog).getByLabelText('Start Date').value).toBe('2026-12-01'))
    expect(within(dialog).getByRole('button', { name: 'Recalculate from Fills' })).toBeTruthy()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }))
    const applyButton = await within(dialog).findByRole('button', { name: 'Apply Changes' })
    fireEvent.click(applyButton)

    await waitFor(() => expect(screen.queryByText(/Position ledger gap/)).toBeNull())
  })

  it('hosts a single Reconcile Ledger button in the fund sub-nav and removes the standalone button from FilledOrdersSection', async () => {
    window.history.replaceState(null, '', '/coinbase/BTC-USDC?tab=orders')
    const statusRef = { current: baseStatus({ isDryRun: false }) }
    mockShellApi({ statusRef })

    render(<BrowserRouter><App /></BrowserRouter>)

    await screen.findByRole('heading', { name: 'Filled Orders' })
    expect(screen.queryByText('Maintenance')).toBeNull()

    const filledCard = screen.getByRole('heading', { name: 'Filled Orders' }).closest('.bg-gray-800')
    expect(within(filledCard).queryByRole('button', { name: /Reconcile Ledger/ })).toBeNull()

    const subNav = screen.getByRole('navigation', { name: 'Fund views' })
    fireEvent.click(within(subNav).getByRole('button', { name: /Reconcile Ledger/ }))
    expect(await screen.findByRole('dialog', { name: 'Reconcile Ledger' })).toBeTruthy()
  })

  it('hides the ledger gap banner in dry-run mode while retaining the manual-only Reconcile Ledger drawer', async () => {
    window.history.replaceState(null, '', '/coinbase/BTC-USDC?tab=orders')
    const dryRunStatus = {
      current: baseStatus({
        isDryRun: true,
        positionCoverage: ledgerGapCoverage,
        dryRun: { filledOrders: [] },
      }),
    }
    mockShellApi({ statusRef: dryRunStatus })
    render(<BrowserRouter><App /></BrowserRouter>)
    await screen.findByRole('heading', { name: 'Filled Orders' })
    expect(screen.queryByText(/Position ledger gap/)).toBeNull()

    const subNav = screen.getByRole('navigation', { name: 'Fund views' })
    fireEvent.click(within(subNav).getByRole('button', { name: /Reconcile Ledger/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Reconcile Ledger' })
    expect(within(dialog).getByLabelText('Start Date')).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: 'Recalculate from Fills' })).toBeNull()
  })

  it('shows the unified banner and sub-nav Reconcile Ledger attention badge on TransactionsRegime without duplicate inline controls', async () => {
    window.history.replaceState(null, '', '/coinbase/BTC-USDC/transactions')
    const statusRef = { current: baseStatus({ isDryRun: false }) }
    mockShellApi({
      statusRef,
      routes: {
        'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC': {
          success: true,
          trades: [{ id: 't-1', tradeType: 'sell_first', status: 'buy_pending', sellOrderId: 's-1', sellPrice: 95000, sellSize: 0.01 }],
          scanStartDate: '2026-12-01T00:00:00Z',
        },
      },
    })

    render(<BrowserRouter><App /></BrowserRouter>)

    await screen.findByRole('group', { name: 'Filter transactions by side' })
    const banner = (await screen.findByText('1 manual trade needs attention.')).closest('[role="alert"]')
    expect(within(banner).getByText('Manual trades need attention')).toBeTruthy()

    const subNav = screen.getByRole('navigation', { name: 'Fund views' })
    const trigger = within(subNav).getByRole('button', { name: /Reconcile Ledger/ })
    expect(within(trigger).getByText('1')).toBeTruthy()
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
    const recalcPending = Promise.withResolvers()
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

describe('ReconcileLedgerDrawer cross-operation lock and preview invalidation', () => {
  const sampleOrder = {
    orderId: 'order-buy-9999',
    side: 'buy',
    totalBtc: 0.01,
    avgPrice: 95000,
    totalUsdc: 950,
    time: '2026-12-01T12:00:00Z',
  }

  const previewResponse = (cyclesAfter = 15) => ({
    success: true,
    applied: false,
    orphansFixed: 1,
    changes: {
      cyclesCompleted: { before: 14, after: cyclesAfter },
      realizedPnL: { before: 1240.5, after: 1300 },
      realizedAssetPnL: { before: 0.0081, after: 0.009 },
      cycleBuys: { before: 3, after: 2 },
    },
    cycleDetails: [],
  })

  it('keeps overlapping dismissals busy until every order request settles', async () => {
    const pending = new Map([
      ['order-buy-9999', Promise.withResolvers()],
      ['order-buy-8888', Promise.withResolvers()],
    ])
    mockApi([
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USDC',
      'POST /api/coinbase/regime/dismiss-fills?pair=BTC-USDC',
    ], async (url, init) => {
      if (url.includes('/manual-trades')) return { success: true, trades: [], scanStartDate: '2026-12-01T00:00:00Z' }
      if (url.includes('/unaccounted-fills')) return { success: true, pending: false, unaccountedOrders: [sampleOrder, { ...sampleOrder, orderId: 'order-buy-8888' }] }
      if (url.includes('/dismiss-fills')) {
        const [orderId] = JSON.parse(init.body).orderIds
        return pending.get(orderId).promise
      }
      return { success: true }
    })

    const onClose = vi.fn()
    renderWithToasts(
      <ReconcileLedgerDrawer open onClose={onClose} exchange="coinbase" pair="BTC-USDC" asset="BTC" quoteCurrency="USDC" />,
    )
    const dialog = await screen.findByRole('dialog', { name: 'Reconcile Ledger' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Fetch' }))
    const dismissButtons = await within(dialog).findAllByRole('button', { name: /^Dismiss(ing)? (SELL|BUY) order / })
    fireEvent.click(dismissButtons[0])
    fireEvent.click(dismissButtons[0])
    fireEvent.click(dismissButtons[1])
    await waitFor(() => expect(within(dialog).getAllByRole('button', { name: /^Dismissing / })).toHaveLength(2))
    expect(within(dialog).getByRole('button', { name: 'Close' }).disabled).toBe(true)
    expect(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }).disabled).toBe(true)

    await act(async () => pending.get('order-buy-9999').resolve(Response.json({ success: true })))
    await waitFor(() => {
      expect(within(dialog).getAllByRole('button', { name: /^Dismissing / })).toHaveLength(1)
      expect(within(dialog).getByRole('button', { name: 'Close' }).disabled).toBe(true)
      expect(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }).disabled).toBe(true)
    })
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => pending.get('order-buy-8888').resolve(Response.json({ success: true })))
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Close' }).disabled).toBe(false)
      expect(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }).disabled).toBe(false)
    })
  })

  it('releases the restore lock before the automatic unaccounted-fills scan', async () => {
    const restorePending = Promise.withResolvers()
    mockApi([
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USDC',
      'POST /api/coinbase/regime/undismiss-fills?pair=BTC-USDC',
    ], async (url) => {
      if (url.includes('/manual-trades')) {
        return { success: true, trades: [], dismissedOrderIds: ['order-dismissed-1111', 'order-dismissed-2222'], scanStartDate: '2026-12-01T00:00:00Z' }
      }
      if (url.includes('/undismiss-fills')) return restorePending.promise
      if (url.includes('/unaccounted-fills')) return { success: true, pending: true, jobId: 'long-scan' }
      return { success: true }
    })

    const onClose = vi.fn()
    renderWithToasts(
      <ReconcileLedgerDrawer open onClose={onClose} exchange="coinbase" pair="BTC-USDC" asset="BTC" quoteCurrency="USDC" />,
    )
    const dialog = await screen.findByRole('dialog', { name: 'Reconcile Ledger' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Dismissed (2)' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore order order-dismissed-1111' }))
    expect(within(dialog).getByRole('button', { name: 'Close' }).disabled).toBe(true)

    await act(async () => restorePending.resolve(Response.json({ success: true, restored: 1 })))
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Fetching...' })).toBeTruthy())
    expect(within(dialog).getByRole('button', { name: 'Close' }).disabled).toBe(false)
    expect(within(dialog).getByRole('button', { name: 'Restore order order-dismissed-2222' }).disabled).toBe(false)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('disables sibling manual write actions during recalculation and disables recalculation during manual import', async () => {
    const recalcPending = Promise.withResolvers()
    const importPending = Promise.withResolvers()
    const api = mockApi([
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USDC',
      'POST /api/coinbase/regime/recalculate?pair=BTC-USDC',
      'POST /api/coinbase/regime/manual-trade-buy?pair=BTC-USDC',
    ], async (url, init) => {
      if (url.includes('/manual-trades')) {
        return { success: true, trades: [], dismissedOrderIds: ['order-dismissed-1'], scanStartDate: '2026-12-01T00:00:00Z' }
      }
      if (url.includes('/unaccounted-fills')) {
        return { success: true, pending: false, unaccountedOrders: [sampleOrder] }
      }
      if (url.includes('/recalculate')) return recalcPending.promise
      if (url.includes('/manual-trade-buy')) return importPending.promise
      return { success: true }
    })

    renderWithToasts(
      <ReconcileLedgerDrawer
        open
        onClose={() => {}}
        exchange="coinbase"
        pair="BTC-USDC"
        asset="BTC"
        quoteCurrency="USDC"
      />,
    )

    const dialog = await screen.findByRole('dialog', { name: 'Reconcile Ledger' })
    await waitFor(() => expect(within(dialog).getByLabelText('Start Date').value).toBe('2026-12-01'))

    // Fetch unaccounted fills and open the import panel
    fireEvent.click(within(dialog).getByRole('button', { name: 'Fetch' }))
    const importRowBtn = await within(dialog).findByRole('button', { name: /^Import (SELL|BUY) order / })
    fireEvent.click(importRowBtn)
    const submitImportBtn = await within(dialog).findByRole('button', { name: 'Import & Create Body' })
    expect(submitImportBtn.disabled).toBe(false)

    // Start recalculate preview — sibling manual write controls must be locked
    fireEvent.click(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }))
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: /^Import (SELL|BUY) order / }).disabled).toBe(true)
      expect(within(dialog).getByRole('button', { name: /^Dismiss(ing)? (SELL|BUY) order / }).disabled).toBe(true)
      expect(within(dialog).getByRole('button', { name: 'Import & Create Body' }).disabled).toBe(true)
    })

    // Resolve preview — manual write controls unlock
    await act(async () => {
      recalcPending.resolve(Response.json(previewResponse(15)))
    })
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Apply Changes' })).toBeTruthy()
      expect(within(dialog).getByRole('button', { name: 'Import & Create Body' }).disabled).toBe(false)
    })

    // Start manual import — old preview is invalidated immediately and Recalculate button is locked while import runs
    fireEvent.click(within(dialog).getByRole('button', { name: 'Import & Create Body' }))
    await waitFor(() => {
      expect(within(dialog).queryByRole('button', { name: 'Apply Changes' })).toBeNull()
      expect(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }).disabled).toBe(true)
    })

    const recalcCallsBefore = api.calls.filter(c => c.url.includes('/recalculate')).length
    fireEvent.click(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }))
    expect(api.calls.filter(c => c.url.includes('/recalculate')).length).toBe(recalcCallsBefore)

    // Settle import — Recalculate unlocks so user can run a fresh preview
    await act(async () => {
      importPending.resolve(Response.json({ success: true }))
    })
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }).disabled).toBe(false)
    })
  })

  it('invalidates a displayed preview on manual import, dismiss, or recovery and requires a fresh preview before apply', async () => {
    let previewCount = 0
    const applyBodies = []
    mockApi([
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USDC',
      'POST /api/coinbase/regime/dismiss-fills?pair=BTC-USDC',
      'POST /api/coinbase/regime/manual-trade/t-rec/retry?pair=BTC-USDC',
      'POST /api/coinbase/regime/recalculate?pair=BTC-USDC',
    ], async (url, init) => {
      if (url.includes('/manual-trades')) {
        return {
          success: true,
          trades: [{
            id: 't-rec',
            tradeType: 'sell_first',
            status: 'sell_recorded',
            sellOrderId: 'sell-1',
            sellPrice: 96000,
            sellSize: 0.01,
          }],
          scanStartDate: '2026-12-01T00:00:00Z',
        }
      }
      if (url.includes('/unaccounted-fills')) {
        return { success: true, pending: false, unaccountedOrders: [sampleOrder] }
      }
      if (url.includes('/dismiss-fills')) return { success: true }
      if (url.includes('/retry')) return { success: true, placed: true, trade: { id: 't-rec', buyOrderId: 'buy-rec-1' } }
      if (url.includes('/recalculate')) {
        const body = JSON.parse(init.body)
        if (body.apply) {
          applyBodies.push(body)
          return { ...previewResponse(17), applied: true }
        }
        previewCount += 1
        return previewResponse(14 + previewCount)
      }
      return { success: true }
    })

    renderWithToasts(
      <ReconcileLedgerDrawer
        open
        onClose={() => {}}
        exchange="coinbase"
        pair="BTC-USDC"
        asset="BTC"
        quoteCurrency="USDC"
      />,
    )

    const dialog = await screen.findByRole('dialog', { name: 'Reconcile Ledger' })
    await waitFor(() => expect(within(dialog).getByLabelText('Start Date').value).toBe('2026-12-01'))

    // Fetch unaccounted fills, then preview recalculation
    fireEvent.click(within(dialog).getByRole('button', { name: 'Fetch' }))
    await within(dialog).findByRole('button', { name: /^Dismiss(ing)? (SELL|BUY) order / })

    fireEvent.click(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }))
    await within(dialog).findByRole('button', { name: 'Apply Changes' })
    await waitFor(() => expect(within(dialog).getByRole('button', { name: /^Dismiss(ing)? (SELL|BUY) order / }).disabled).toBe(false))

    // Dismissing a fill invalidates the displayed preview
    fireEvent.click(within(dialog).getByRole('button', { name: /^Dismiss(ing)? (SELL|BUY) order / }))
    await waitFor(() => {
      expect(within(dialog).queryByRole('button', { name: 'Apply Changes' })).toBeNull()
      expect(within(dialog).getByText(/Manual trade changes invalidated the previous preview/)).toBeTruthy()
      expect(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }).disabled).toBe(false)
    })

    // Fresh preview #2
    fireEvent.click(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }))
    await within(dialog).findByRole('button', { name: 'Apply Changes' })
    await waitFor(() => expect(within(dialog).getByRole('button', { name: /^Retry recovery/ }).disabled).toBe(false))

    // Recovering a tracked trade also invalidates the displayed preview
    fireEvent.click(within(dialog).getByRole('button', { name: /^Retry recovery/ }))
    const priceInput = await within(dialog).findByLabelText(/Recovery Buy Limit Price/)
    fireEvent.change(priceInput, { target: { value: '91000' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Place Recovery Buy' }))
    await waitFor(() => {
      expect(within(dialog).queryByRole('button', { name: 'Apply Changes' })).toBeNull()
      expect(within(dialog).getByText(/Manual trade changes invalidated the previous preview/)).toBeTruthy()
      expect(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }).disabled).toBe(false)
    })

    // Fresh preview #3 enables Apply Changes again
    fireEvent.click(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }))
    const freshApply = await within(dialog).findByRole('button', { name: 'Apply Changes' })
    expect(within(dialog).queryByText(/Manual trade changes invalidated the previous preview/)).toBeNull()

    fireEvent.click(freshApply)
    await waitFor(() => expect(applyBodies).toHaveLength(1))
    expect(previewCount).toBe(3)
  })

  it('discards a delayed preview response when invalidated by a manual mutation mid-flight', async () => {
    const delayedPreview = Promise.withResolvers()
    let callCount = 0
    mockApi([
      'POST /api/coinbase/regime/recalculate?pair=BTC-USDC',
    ], async (url, init) => {
      callCount += 1
      if (callCount === 1) return delayedPreview.promise
      return previewResponse(18)
    })

    const { rerender } = renderWithToasts(
      <FillRecalculation
        asset="BTC"
        exchange="coinbase"
        pairQuery="?pair=BTC-USDC"
        quoteCurrency="USDC"
        invalidationKey={0}
      />,
    )

    // Start preview #1 (remains pending)
    fireEvent.click(screen.getByRole('button', { name: 'Recalculate from Fills' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Calculating...' })).toBeTruthy())

    // Simulate a manual mutation occurring while preview #1 is still in flight
    rerender(
      <FillRecalculation
        asset="BTC"
        exchange="coinbase"
        pairQuery="?pair=BTC-USDC"
        quoteCurrency="USDC"
        invalidationKey={1}
      />,
    )

    // Delayed preview #1 resolves — stale diff must be discarded and Apply Changes must not appear
    await act(async () => {
      delayedPreview.resolve(Response.json(previewResponse(15)))
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Recalculate from Fills' })).toBeTruthy()
    })
    expect(screen.queryByRole('button', { name: 'Apply Changes' })).toBeNull()
    expect(screen.getByText(/Manual trade changes invalidated the previous preview/)).toBeTruthy()

    // Running a fresh preview now displays the updated diff and Apply Changes
    fireEvent.click(screen.getByRole('button', { name: 'Recalculate from Fills' }))
    expect(await screen.findByRole('button', { name: 'Apply Changes' })).toBeTruthy()
    expect(screen.getByText('18')).toBeTruthy()
  })

  it('blocks Apply Changes in the same turn when batched right after Dismiss while preview is visible', async () => {
    const dismissPending = Promise.withResolvers()
    let applyDispatches = 0
    let dismissDispatches = 0
    mockApi([
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USDC',
      'POST /api/coinbase/regime/dismiss-fills?pair=BTC-USDC',
      'POST /api/coinbase/regime/recalculate?pair=BTC-USDC',
    ], async (url, init) => {
      if (url.includes('/manual-trades')) {
        return { success: true, trades: [], scanStartDate: '2026-12-01T00:00:00Z' }
      }
      if (url.includes('/unaccounted-fills')) {
        return { success: true, pending: false, unaccountedOrders: [sampleOrder] }
      }
      if (url.includes('/dismiss-fills')) {
        dismissDispatches += 1
        return dismissPending.promise
      }
      if (url.includes('/recalculate')) {
        const body = JSON.parse(init.body)
        if (body.apply) {
          applyDispatches += 1
          return { ...previewResponse(16), applied: true }
        }
        return previewResponse(15)
      }
      return { success: true }
    })

    renderWithToasts(
      <ReconcileLedgerDrawer
        open
        onClose={() => {}}
        exchange="coinbase"
        pair="BTC-USDC"
        asset="BTC"
        quoteCurrency="USDC"
      />,
    )

    const dialog = await screen.findByRole('dialog', { name: 'Reconcile Ledger' })
    await waitFor(() => expect(within(dialog).getByLabelText('Start Date').value).toBe('2026-12-01'))

    fireEvent.click(within(dialog).getByRole('button', { name: 'Fetch' }))
    const dismissBtn = await within(dialog).findByRole('button', { name: /^Dismiss(ing)? (SELL|BUY) order / })

    fireEvent.click(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }))
    const applyBtn = await within(dialog).findByRole('button', { name: 'Apply Changes' })
    await waitFor(() => expect(dismissBtn.disabled).toBe(false))

    // Batched same-turn clicks: Dismiss then Apply before any React effect flushes
    act(() => {
      dismissBtn.click()
      applyBtn.click()
    })

    expect(dismissDispatches).toBe(1)
    expect(applyDispatches).toBe(0)
    await waitFor(() => {
      expect(within(dialog).queryByRole('button', { name: 'Apply Changes' })).toBeNull()
      expect(within(dialog).getByText(/Manual trade changes invalidated the previous preview/)).toBeTruthy()
    })

    // Settle Dismiss — lock releases in finally so a fresh preview + apply succeeds
    await act(async () => {
      dismissPending.resolve(Response.json({ success: true }))
    })
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }).disabled).toBe(false)
    })

    fireEvent.click(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }))
    const freshApply = await within(dialog).findByRole('button', { name: 'Apply Changes' })
    fireEvent.click(freshApply)
    await waitFor(() => expect(applyDispatches).toBe(1))
  })

  it('blocks Dismiss in the same turn when batched right after Apply Changes', async () => {
    const applyPending = Promise.withResolvers()
    let applyDispatches = 0
    let dismissDispatches = 0
    mockApi([
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USDC',
      'POST /api/coinbase/regime/dismiss-fills?pair=BTC-USDC',
      'POST /api/coinbase/regime/recalculate?pair=BTC-USDC',
    ], async (url, init) => {
      if (url.includes('/manual-trades')) {
        return { success: true, trades: [], scanStartDate: '2026-12-01T00:00:00Z' }
      }
      if (url.includes('/unaccounted-fills')) {
        return { success: true, pending: false, unaccountedOrders: [sampleOrder] }
      }
      if (url.includes('/dismiss-fills')) {
        dismissDispatches += 1
        return { success: true }
      }
      if (url.includes('/recalculate')) {
        const body = JSON.parse(init.body)
        if (body.apply) {
          applyDispatches += 1
          return applyPending.promise
        }
        return previewResponse(15)
      }
      return { success: true }
    })

    renderWithToasts(
      <ReconcileLedgerDrawer
        open
        onClose={() => {}}
        exchange="coinbase"
        pair="BTC-USDC"
        asset="BTC"
        quoteCurrency="USDC"
      />,
    )

    const dialog = await screen.findByRole('dialog', { name: 'Reconcile Ledger' })
    await waitFor(() => expect(within(dialog).getByLabelText('Start Date').value).toBe('2026-12-01'))

    fireEvent.click(within(dialog).getByRole('button', { name: 'Fetch' }))
    const dismissBtn = await within(dialog).findByRole('button', { name: /^Dismiss(ing)? (SELL|BUY) order / })

    fireEvent.click(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }))
    const applyBtn = await within(dialog).findByRole('button', { name: 'Apply Changes' })
    await waitFor(() => expect(dismissBtn.disabled).toBe(false))

    // Batched same-turn clicks: Apply Changes then Dismiss before any React effect flushes
    act(() => {
      applyBtn.click()
      dismissBtn.click()
    })

    expect(applyDispatches).toBe(1)
    expect(dismissDispatches).toBe(0)
    expect(within(dialog).queryByText(/Manual trade changes invalidated the previous preview/)).toBeNull()

    // Settle Apply — lock releases in finally so subsequent Dismiss works
    await act(async () => {
      applyPending.resolve(Response.json({ ...previewResponse(15), applied: true }))
    })
    await waitFor(() => expect(dismissBtn.disabled).toBe(false))

    fireEvent.click(dismissBtn)
    await waitFor(() => expect(dismissDispatches).toBe(1))
  })

  it('blocks manual import in the same turn when batched right after Apply Changes', async () => {
    const applyPending = Promise.withResolvers()
    let applyDispatches = 0
    let importDispatches = 0
    mockApi([
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USDC',
      'POST /api/coinbase/regime/manual-trade-buy?pair=BTC-USDC',
      'POST /api/coinbase/regime/recalculate?pair=BTC-USDC',
    ], async (url, init) => {
      if (url.includes('/manual-trades')) {
        return { success: true, trades: [], scanStartDate: '2026-12-01T00:00:00Z' }
      }
      if (url.includes('/unaccounted-fills')) {
        return { success: true, pending: false, unaccountedOrders: [sampleOrder] }
      }
      if (url.includes('/manual-trade-buy')) {
        importDispatches += 1
        return { success: true }
      }
      if (url.includes('/recalculate')) {
        const body = JSON.parse(init.body)
        if (body.apply) {
          applyDispatches += 1
          return applyPending.promise
        }
        return previewResponse(15)
      }
      return { success: true }
    })

    renderWithToasts(
      <ReconcileLedgerDrawer
        open
        onClose={() => {}}
        exchange="coinbase"
        pair="BTC-USDC"
        asset="BTC"
        quoteCurrency="USDC"
      />,
    )

    const dialog = await screen.findByRole('dialog', { name: 'Reconcile Ledger' })
    await waitFor(() => expect(within(dialog).getByLabelText('Start Date').value).toBe('2026-12-01'))

    fireEvent.click(within(dialog).getByRole('button', { name: 'Fetch' }))
    const importRowBtn = await within(dialog).findByRole('button', { name: /^Import (SELL|BUY) order / })
    fireEvent.click(importRowBtn)
    const submitImportBtn = await within(dialog).findByRole('button', { name: 'Import & Create Body' })

    fireEvent.click(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }))
    const applyBtn = await within(dialog).findByRole('button', { name: 'Apply Changes' })
    await waitFor(() => expect(submitImportBtn.disabled).toBe(false))

    // Batched same-turn clicks: Apply Changes then Import before any React effect flushes
    act(() => {
      applyBtn.click()
      submitImportBtn.click()
    })

    expect(applyDispatches).toBe(1)
    expect(importDispatches).toBe(0)

    // Settle Apply — lock releases in finally so subsequent manual import works
    await act(async () => {
      applyPending.resolve(Response.json({ ...previewResponse(15), applied: true }))
    })
    await waitFor(() => expect(submitImportBtn.disabled).toBe(false))

    fireEvent.click(submitImportBtn)
    await waitFor(() => expect(importDispatches).toBe(1))
  })

  it('formats exchange names using canonical exchangeStyles with trimming and Exchange fallback', async () => {
    mockApi({
      'GET /api/  cryptocom  /regime/manual-trades?pair=BTC-USDC': { success: true, trades: [] },
      'GET /api/   /regime/manual-trades?pair=BTC-USDC': { success: true, trades: [] },
    })

    const { rerender } = renderWithToasts(
      <ReconcileLedgerDrawer
        open
        onClose={() => {}}
        exchange="  cryptocom  "
        pair="BTC-USDC"
        asset="BTC"
        quoteCurrency="USDC"
        isDryRun
      />,
    )
    const dialog = await screen.findByRole('dialog', { name: 'Reconcile Ledger' })
    expect(within(dialog).getByText('Crypto.com / BTC-USDC')).toBeTruthy()

    rerender(
      <ReconcileLedgerDrawer
        open
        onClose={() => {}}
        exchange="   "
        pair="BTC-USDC"
        asset="BTC"
        quoteCurrency="USDC"
        isDryRun
      />,
    )
    expect(within(dialog).getByText('Exchange / BTC-USDC')).toBeTruthy()
  })
})

describe('ReconcileLedgerDrawer inline feedback banner', () => {
  const sampleOrder = {
    orderId: 'order-buy-9999',
    side: 'buy',
    totalBtc: 0.01,
    avgPrice: 95000,
    totalUsdc: 950,
    time: '2026-12-01T12:00:00Z',
  }

  const previewResponse = {
    success: true,
    applied: false,
    orphansFixed: 2,
    changes: {
      cyclesCompleted: { before: 14, after: 15 },
      realizedPnL: { before: 1240.5, after: 1318.2 },
      realizedAssetPnL: { before: 0.0081, after: 0.0094 },
      cycleBuys: { before: 4, after: 2 },
    },
    cycleDetails: [],
  }

  it('renders recalculation preview error, apply error, and apply confirmation inline inside the drawer without global toasts', async () => {
    let recalcCall = 0
    const onClose = vi.fn()
    mockApi([
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'POST /api/coinbase/regime/recalculate?pair=BTC-USDC',
    ], async (url, init) => {
      if (url.includes('/manual-trades')) return { success: true, trades: [], scanStartDate: '2026-12-01T00:00:00Z' }
      if (url.includes('/recalculate')) {
        recalcCall += 1
        const body = JSON.parse(init.body)
        if (recalcCall === 1) {
          return Response.json({ success: false, error: 'Exchange API rate limit exceeded' }, { status: 429 })
        }
        if (!body.apply) return previewResponse
        if (recalcCall === 3) {
          return Response.json({ success: false, error: 'Ledger write conflict' }, { status: 409 })
        }
        return { ...previewResponse, applied: true }
      }
      return { success: true }
    })

    renderWithToasts(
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
    expect(dialog.className).toContain('ml-auto')
    expect(dialog.className).toContain('h-dvh')
    const toastStack = within(dialog).getByTestId('toast-stack')

    // 1. Preview error appears in the portaled toast stack inside the drawer with fund attribution, and no pinned banner
    fireEvent.click(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }))
    const previewAlert = await within(toastStack).findByRole('alert')
    expect(previewAlert.textContent).toContain('Recalculate failed — Coinbase / BTC-USDC')
    expect(previewAlert.textContent).toContain('Exchange API rate limit exceeded')
    expect(within(dialog).queryByTestId('reconcile-drawer-feedback')).toBeNull()

    // Dismissing the toast via click removes it without closing the drawer
    fireEvent.click(within(previewAlert).getByRole('button', { name: 'Dismiss notification' }))
    expect(within(toastStack).queryByRole('alert')).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Reconcile Ledger' })).toBe(dialog)

    // 2. Preview succeeds, then Apply fails -> portaled error toast with fund attribution, no pinned banner
    fireEvent.click(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }))
    const applyBtn = await within(dialog).findByRole('button', { name: 'Apply Changes' })
    fireEvent.click(applyBtn)
    const applyAlert = await within(toastStack).findByRole('alert')
    expect(applyAlert.textContent).toContain('Recalculate failed — Coinbase / BTC-USDC')
    expect(applyAlert.textContent).toContain('Ledger write conflict')
    expect(within(dialog).queryByTestId('reconcile-drawer-feedback')).toBeNull()

    // 3. Re-trying Apply directly without manually dismissing the previous error supersedes
    // the sticky failure toast, closes preview, and emits only the portaled success toast
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply Changes' }))
    await waitFor(() => {
      expect(within(dialog).queryByRole('button', { name: 'Apply Changes' })).toBeNull()
    })
    const remainingAlerts = await within(toastStack).findAllByRole('alert')
    expect(remainingAlerts).toHaveLength(1)
    const successToast = remainingAlerts[0]
    expect(successToast.textContent).toContain('Coinbase / BTC-USDC')
    expect(successToast.textContent).toContain('Ledger updated from recalculated fills.')
    expect(successToast.textContent).not.toContain('Ledger write conflict')
    expect(within(dialog).queryByTestId('reconcile-drawer-feedback')).toBeNull()

    // Dismissing via keyboard-focused button removes the toast without closing the drawer
    const dismissBtn = within(successToast).getByRole('button', { name: 'Dismiss notification' })
    dismissBtn.focus()
    expect(document.activeElement).toBe(dismissBtn)
    fireEvent.click(dismissBtn)
    expect(within(toastStack).queryByRole('alert')).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('routes dismiss errors, import failures, and restore warnings/confirmations to portaled toasts inside the drawer', async () => {
    let restoreCalls = 0
    mockApi([
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USDC',
      'POST /api/coinbase/regime/dismiss-fills?pair=BTC-USDC',
      'POST /api/coinbase/regime/manual-trade-buy?pair=BTC-USDC',
      'POST /api/coinbase/regime/undismiss-fills?pair=BTC-USDC',
    ], async (url) => {
      if (url.includes('/manual-trades')) {
        return {
          success: true,
          trades: [],
          dismissedOrderIds: ['order-dismissed-1111'],
          scanStartDate: '2026-12-01T00:00:00Z',
        }
      }
      if (url.includes('/unaccounted-fills')) {
        return { success: true, pending: false, unaccountedOrders: [sampleOrder] }
      }
      if (url.includes('/dismiss-fills')) {
        return Response.json({ success: false, error: 'Dismiss rejected by engine' }, { status: 500 })
      }
      if (url.includes('/manual-trade-buy')) {
        return Response.json({ success: false, error: 'Order already accounted for' }, { status: 409 })
      }
      if (url.includes('/undismiss-fills')) {
        restoreCalls += 1
        return restoreCalls === 1
          ? { success: true, restored: 0 }
          : { success: true, restored: 1 }
      }
      return { success: true }
    })

    renderWithToasts(
      <ReconcileLedgerDrawer
        open
        onClose={() => {}}
        exchange="coinbase"
        pair="BTC-USDC"
        asset="BTC"
        quoteCurrency="USDC"
      />,
    )

    const dialog = await screen.findByRole('dialog', { name: 'Reconcile Ledger' })
    const toastStack = within(dialog).getByTestId('toast-stack')
    await waitFor(() => expect(within(dialog).getByLabelText('Start Date').value).toBe('2026-12-01'))

    // Fetch unaccounted fills
    fireEvent.click(within(dialog).getByRole('button', { name: 'Fetch' }))
    const dismissBtn = await within(dialog).findByRole('button', { name: /^Dismiss(ing)? (SELL|BUY) order / })

    // 1. Dismiss error -> portaled toast, no pinned drawer banner
    fireEvent.click(dismissBtn)
    await waitFor(() => {
      expect(toastStack.textContent).toContain('Could not dismiss order order-bu...')
      expect(toastStack.textContent).toContain('Dismiss rejected by engine')
    })
    expect(within(dialog).queryByTestId('reconcile-drawer-feedback')).toBeNull()

    // 2. Import error -> portaled toast, no pinned drawer banner
    fireEvent.click(within(dialog).getByRole('button', { name: /^Import (SELL|BUY) order / }))
    const submitImportBtn = await within(dialog).findByRole('button', { name: 'Import & Create Body' })
    fireEvent.click(submitImportBtn)
    await waitFor(() => {
      expect(toastStack.textContent).toContain('Order already accounted for')
    })
    expect(within(dialog).queryByTestId('reconcile-drawer-feedback')).toBeNull()

    // 3. Restore warning (restored === 0) -> portaled toast, no pinned drawer banner
    fireEvent.click(within(dialog).getByRole('button', { name: 'Dismissed (1)' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore order order-dismissed-1111' }))
    await waitFor(() => {
      expect(toastStack.textContent).toContain('belongs to a tracked trade and was not restored')
    })
    expect(within(dialog).queryByTestId('reconcile-drawer-feedback')).toBeNull()

    // 4. Restore confirmation (restored === 1) -> supersedes prior restore warning for that order
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restore order order-dismissed-1111' }))
    await waitFor(() => {
      expect(toastStack.textContent).toContain('Coinbase / BTC-USDC')
      expect(toastStack.textContent).toContain('Restored order order-di...')
      expect(toastStack.textContent).not.toContain('belongs to a tracked trade and was not restored')
    })
    // Unrelated unresolved failures from dismiss and import remain in the toast stack
    expect(toastStack.textContent).toContain('Dismiss rejected by engine')
    expect(toastStack.textContent).toContain('Order already accounted for')
    expect(within(dialog).queryByTestId('reconcile-drawer-feedback')).toBeNull()
  })

  it('supersedes only the retried operation toast without clearing unrelated failures and keeps fund context across drawers', async () => {
    vi.useFakeTimers()
    try {
      let coinbaseRecalcCall = 0
      mockApi([
        'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
        'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USDC',
        'POST /api/coinbase/regime/dismiss-fills?pair=BTC-USDC',
        'POST /api/coinbase/regime/recalculate?pair=BTC-USDC',
        'GET /api/kraken/regime/manual-trades?pair=ETH-USD',
        'POST /api/kraken/regime/recalculate?pair=ETH-USD',
      ], async (url, init) => {
        if (url.includes('/manual-trades')) {
          return { success: true, trades: [], scanStartDate: '2026-12-01T00:00:00Z' }
        }
        if (url.includes('/unaccounted-fills')) {
          return { success: true, pending: false, unaccountedOrders: [sampleOrder] }
        }
        if (url.includes('/dismiss-fills')) {
          return Response.json({ success: false, error: 'Dismiss rejected by engine' }, { status: 500 })
        }
        if (url.includes('/api/coinbase/regime/recalculate')) {
          coinbaseRecalcCall += 1
          const body = JSON.parse(init.body)
          if (!body.apply) return previewResponse
          if (coinbaseRecalcCall === 2) {
            return Response.json({ success: false, error: 'Ledger write conflict' }, { status: 409 })
          }
          return { ...previewResponse, applied: true }
        }
        if (url.includes('/api/kraken/regime/recalculate')) {
          return previewResponse
        }
        return { success: true }
      })

      const { rerender } = renderWithToasts(
        <ReconcileLedgerDrawer
          open
          onClose={() => {}}
          exchange="coinbase"
          pair="BTC-USDC"
          asset="BTC"
          quoteCurrency="USDC"
        />,
      )

      const flushMicrotasks = async () => {
        for (let i = 0; i < 6; i += 1) {
          await Promise.resolve()
        }
      }

      await act(flushMicrotasks)
      const dialog = screen.getByRole('dialog', { name: 'Reconcile Ledger' })
      const toastStack = within(dialog).getByTestId('toast-stack')

      // Trigger an unrelated manual-trades dismiss error (sticky, attributed to Coinbase / BTC-USDC)
      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Fetch' }))
        await flushMicrotasks()
      })
      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', { name: /^Dismiss(ing)? (SELL|BUY) order / }))
        await flushMicrotasks()
      })
      expect(toastStack.textContent).toContain('Coinbase / BTC-USDC')
      expect(toastStack.textContent).toContain('Dismiss rejected by engine')

      // Preview succeeds, then first Apply fails with 'Ledger write conflict'
      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Recalculate from Fills' }))
        await flushMicrotasks()
      })
      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Apply Changes' }))
        await flushMicrotasks()
      })
      expect(toastStack.textContent).toContain('Recalculate failed — Coinbase / BTC-USDC')
      expect(toastStack.textContent).toContain('Ledger write conflict')
      expect(within(toastStack).getAllByRole('alert')).toHaveLength(2)

      // Retry Apply directly without manually dismissing the Apply error -> succeeds, closes preview,
      // supersedes only the Apply error, and keeps the unrelated Dismiss error intact.
      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', { name: 'Apply Changes' }))
        await flushMicrotasks()
      })
      expect(within(dialog).queryByRole('button', { name: 'Apply Changes' })).toBeNull()
      expect(toastStack.textContent).toContain('Ledger updated from recalculated fills.')
      expect(toastStack.textContent).not.toContain('Ledger write conflict')
      expect(toastStack.textContent).toContain('Dismiss rejected by engine')

      // After 5s, the success toast auto-dismisses; no stale Apply error remains, while the
      // unresolved Dismiss error stays with its Coinbase / BTC-USDC fund attribution.
      act(() => {
        vi.advanceTimersByTime(5000)
      })
      expect(toastStack.textContent).not.toContain('Ledger updated from recalculated fills.')
      expect(toastStack.textContent).not.toContain('Ledger write conflict')
      expect(toastStack.textContent).toContain('Coinbase / BTC-USDC')
      expect(toastStack.textContent).toContain('Dismiss rejected by engine')

      // Opening another fund's drawer retains the unresolved Coinbase / BTC-USDC failure with
      // clear fund attribution, and running Recalculate on Kraken / ETH-USD does not clear it.
      rerender(
        <ReconcileLedgerDrawer
          open
          onClose={() => {}}
          exchange="kraken"
          pair="ETH-USD"
          asset="ETH"
          quoteCurrency="USD"
        />,
      )
      await act(flushMicrotasks)
      const krakenDialog = screen.getByRole('dialog', { name: 'Reconcile Ledger' })
      const krakenToastStack = within(krakenDialog).getByTestId('toast-stack')
      await act(async () => {
        fireEvent.click(within(krakenDialog).getByRole('button', { name: 'Recalculate from Fills' }))
        await flushMicrotasks()
      })
      expect(krakenToastStack.textContent).toContain('Coinbase / BTC-USDC')
      expect(krakenToastStack.textContent).toContain('Dismiss rejected by engine')
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves global useNotify() toasts when ManualTrades renders standalone outside the drawer', async () => {
    mockApi([
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'POST /api/coinbase/regime/unaccounted-fills?pair=BTC-USDC',
      'POST /api/coinbase/regime/dismiss-fills?pair=BTC-USDC',
      'POST /api/coinbase/regime/manual-trade-buy?pair=BTC-USDC',
      'POST /api/coinbase/regime/undismiss-fills?pair=BTC-USDC',
    ], async (url) => {
      if (url.includes('/manual-trades')) {
        return {
          success: true,
          trades: [],
          dismissedOrderIds: ['order-dismissed-2222'],
          scanStartDate: '2026-12-01T00:00:00Z',
        }
      }
      if (url.includes('/unaccounted-fills')) {
        return { success: true, pending: false, unaccountedOrders: [sampleOrder] }
      }
      if (url.includes('/dismiss-fills')) {
        return Response.json({ success: false, error: 'Standalone dismiss error' }, { status: 500 })
      }
      if (url.includes('/manual-trade-buy')) {
        return Response.json({ success: false, error: 'Standalone import error' }, { status: 500 })
      }
      if (url.includes('/undismiss-fills')) {
        return { success: true, restored: 0 }
      }
      return { success: true }
    })

    renderWithToasts(<ManualTrades exchange="coinbase" pair="BTC-USDC" defaultExpanded />)
    await waitFor(() => expect(screen.getByLabelText('Start Date').value).toBe('2026-12-01'))

    // Dismiss failure goes to global toast stack
    fireEvent.click(screen.getByRole('button', { name: 'Fetch' }))
    const dismissBtn = await screen.findByRole('button', { name: /^Dismiss(ing)? (SELL|BUY) order / })
    fireEvent.click(dismissBtn)
    await waitFor(() => {
      expect(screen.getByTestId('toast-stack').textContent).toContain('Standalone dismiss error')
    })

    // Import failure goes to global toast stack
    fireEvent.click(screen.getByRole('button', { name: /^Import (SELL|BUY) order / }))
    const submitImportBtn = await screen.findByRole('button', { name: 'Import & Create Body' })
    fireEvent.click(submitImportBtn)
    await waitFor(() => {
      expect(screen.getByTestId('toast-stack').textContent).toContain('Standalone import error')
    })

    // Restore warning goes to global toast stack
    fireEvent.click(screen.getByRole('button', { name: 'Dismissed (1)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Restore order order-dismissed-2222' }))
    await waitFor(() => {
      expect(screen.getByTestId('toast-stack').textContent).toContain('belongs to a tracked trade and was not restored')
    })
  })
})

