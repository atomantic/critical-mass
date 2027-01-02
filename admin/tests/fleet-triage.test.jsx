import React, { useCallback, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import Overview from '../src/components/Overview'
import { FLEET_PREFS_STORAGE_KEY } from '../src/utils/fleetTriage.mjs'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

let socket
beforeEach(() => {
  localStorage.clear()
  window.history.replaceState({}, '', '/')
  socket = fakeRealtime({ shared: true, startConnected: true })
})
afterEach(() => {
  localStorage.clear()
  window.history.replaceState({}, '', '/')
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

vi.mock('../src/lib/router', () => ({
  Link: ({ to, children, ...props }) => <a href={to} {...props}>{children}</a>,
}))
vi.mock('../src/lib/routerContext', async (importOriginal) => ({
  ...await importOriginal(),
  useNavigate: () => vi.fn(),
}))
vi.mock('../src/components/AddFundModal', () => ({ default: () => null }))
vi.mock('../src/components/ClosedFundCard', () => ({ default: () => null }))
vi.mock('../src/components/icons', () => ({ ExternalLink: () => null, Pause: () => null, Play: () => null }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({
  default: ({ celestial }) => (
    <div data-testid="celestial-visualization" data-bodies={celestial.bodies.length} />
  ),
}))

const FLEET = [
  { name: 'coinbase', pair: 'BTC-USDC' },
  { name: 'gemini', pair: 'BTCUSD' },
  { name: 'coinbase', pair: 'ETH-USDC' },
  { name: 'cryptocom', pair: 'SOL_USD' },
  { name: 'cryptocom', pair: 'CRO_USD' },
]

function makeStatus({
  isRunning = true,
  healthMode = 'ACTIVE',
  regimeMode = 'HARVEST',
  deployed = 1000,
  unrealized = 50,
  realized = 100,
  totalReturn = 150,
  estimatedApy = 25,
  cyclesCompleted = 10,
  capitalCapReached = false,
  hasLedgerGap = false,
  withCelestial = true,
} = {}) {
  return {
    isRunning,
    health: { mode: healthMode },
    regime: { mode: regimeMode },
    entryGate: capitalCapReached ? { capitalCapReached: true } : {},
    positionCoverage: { hasLedgerGap },
    position: {
      totalAsset: 1,
      totalCostBasis: deployed,
      unrealizedPnL: unrealized,
      realizedPnL: realized,
      cyclesCompleted,
    },
    market: { lastPrice: 100 },
    apy: {
      deployedInPosition: deployed,
      availableCapital: 200,
      capitalBasis: deployed + 200,
      realizedReturn: realized,
      totalReturn,
      estimatedApy,
      elapsedDays: 35,
      projectionReady: true,
    },
    celestial: withCelestial
      ? { bodiesActive: 1, bodies: [{ id: 'sun-1', tier: 'sun', costBasis: deployed }] }
      : { bodiesActive: 0, bodies: [] },
  }
}

function setupFleetApi({ croOffline = true } = {}) {
  const reply = vi.fn(async (url) => {
    if (url.includes('/coinbase/') && url.includes('BTC-USDC')) {
      return Response.json({
        status: makeStatus({
          deployed: 18400,
          unrealized: 642.1,
          realized: 1890.5,
          totalReturn: 2532.6,
          estimatedApy: 34.2,
          cyclesCompleted: 48,
        }),
      })
    }
    if (url.includes('/gemini/') && url.includes('BTCUSD')) {
      return Response.json({
        status: makeStatus({
          regimeMode: 'CAUTION',
          deployed: 12000,
          unrealized: -185.4,
          realized: 1120.0,
          totalReturn: 934.6,
          estimatedApy: 22.8,
          cyclesCompleted: 31,
          capitalCapReached: true,
        }),
      })
    }
    if (url.includes('/coinbase/') && url.includes('ETH-USDC')) {
      return Response.json({
        status: makeStatus({
          deployed: 9500,
          unrealized: 310.2,
          realized: 615.8,
          totalReturn: 926.0,
          estimatedApy: 26.4,
          cyclesCompleted: 27,
        }),
      })
    }
    if (url.includes('/cryptocom/') && url.includes('SOL_USD')) {
      return Response.json({
        status: makeStatus({
          healthMode: 'SAFE',
          regimeMode: 'TREND',
          deployed: 6200,
          unrealized: -412.0,
          realized: 520.0,
          totalReturn: 108.0,
          estimatedApy: 8.1,
          cyclesCompleted: 19,
          hasLedgerGap: true,
        }),
      })
    }
    if (url.includes('/cryptocom/') && url.includes('CRO_USD')) {
      if (croOffline) return Response.json({}, { status: 503 })
      return Response.json({
        status: makeStatus({
          deployed: 500,
          unrealized: 10,
          realized: 20,
          totalReturn: 30,
          estimatedApy: 10,
          cyclesCompleted: 3,
        }),
      })
    }
    return Response.json({})
  })

  mockApi([
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/gemini/regime/status?pair=BTCUSD',
    'GET /api/coinbase/regime/status?pair=ETH-USDC',
    'GET /api/cryptocom/regime/status?pair=SOL_USD',
    'GET /api/cryptocom/regime/status?pair=CRO_USD',
  ], reply)

  return reply
}

function OverviewHost({ initial = FLEET, refresh }) {
  const [funds, setFunds] = useState(initial)
  const refreshFunds = useCallback(async () => {
    const next = refresh ? await refresh() : initial
    setFunds(next)
    return next
  }, [initial, refresh])
  return <Overview funds={funds} fundsLoaded refreshFunds={refreshFunds} />
}

describe('Fleet triage toolbar and card/table view switcher', () => {
  it('filters active funds by triage chips and exchange with accurate live counts', async () => {
    setupFleetApi()
    render(<OverviewHost />)

    // Wait for all 5 statuses to settle (4 loaded + 1 unavailable)
    await screen.findByText('Status unavailable')
    await screen.findByText('Buys blocked: capital cap')
    await screen.findByText('Ledger gap')

    const toolbar = screen.getByRole('region', { name: 'Fleet triage controls' })
    const filtersGroup = within(toolbar).getByRole('group', { name: 'Fund status filters' })

    // All (5), Attention (3: BTCUSD blocked, SOL_USD safe+gap, CRO_USD unavailable),
    // Degraded (2: SOL_USD safe, CRO_USD unavailable),
    // Blocked buys (2: BTCUSD capital cap + SOL_USD Safe mode via deriveEntryBlock),
    // Ledger gaps (1: SOL_USD)
    expect(within(filtersGroup).getByRole('button', { name: /All\s*\(5\)/ })).toBeTruthy()
    expect(within(filtersGroup).getByRole('button', { name: /Attention\s*\(3\)/ })).toBeTruthy()
    expect(within(filtersGroup).getByRole('button', { name: /Degraded\s*\(2\)/ })).toBeTruthy()
    expect(within(filtersGroup).getByRole('button', { name: /Blocked buys\s*\(2\)/ })).toBeTruthy()
    expect(within(filtersGroup).getByRole('button', { name: /Ledger gaps\s*\(1\)/ })).toBeTruthy()

    // Click Attention -> narrows to BTCUSD, SOL_USD, CRO_USD
    fireEvent.click(within(filtersGroup).getByRole('button', { name: /Attention/ }))
    expect(screen.queryByRole('link', { name: /Coinbase.*BTC-USDC/i })).toBeNull()
    expect(screen.queryByRole('link', { name: /Coinbase.*ETH-USDC/i })).toBeNull()
    expect(screen.getByRole('link', { name: /Gemini.*BTCUSD/i })).toBeTruthy()
    expect(screen.getByRole('link', { name: /Crypto\.com.*SOL_USD/i })).toBeTruthy()
    expect(screen.getByRole('link', { name: /Crypto\.com.*CRO_USD/i })).toBeTruthy()

    // Click Degraded -> narrows to SOL_USD and CRO_USD (unavailable remains visible!)
    fireEvent.click(within(filtersGroup).getByRole('button', { name: /Degraded/ }))
    expect(screen.queryByRole('link', { name: /Gemini.*BTCUSD/i })).toBeNull()
    expect(screen.getByRole('link', { name: /Crypto\.com.*SOL_USD/i })).toBeTruthy()
    expect(screen.getByRole('link', { name: /Crypto\.com.*CRO_USD/i })).toBeTruthy()

    // Click Blocked buys -> narrows to BTCUSD (capital cap) and SOL_USD (Safe mode)
    fireEvent.click(within(filtersGroup).getByRole('button', { name: /Blocked buys/ }))
    expect(screen.getByRole('link', { name: /Gemini.*BTCUSD/i })).toBeTruthy()
    expect(screen.getByRole('link', { name: /Crypto\.com.*SOL_USD/i })).toBeTruthy()
    expect(screen.queryByRole('link', { name: /Crypto\.com.*CRO_USD/i })).toBeNull()

    // Click Ledger gaps -> narrows to SOL_USD
    fireEvent.click(within(filtersGroup).getByRole('button', { name: /Ledger gaps/ }))
    expect(screen.getByRole('link', { name: /Crypto\.com.*SOL_USD/i })).toBeTruthy()
    expect(screen.queryByRole('link', { name: /Gemini.*BTCUSD/i })).toBeNull()

    // Filter by Exchange = Coinbase while Ledger gaps is active -> 0 matches -> Empty state + Reset filters
    fireEvent.change(within(toolbar).getByLabelText('Filter by exchange'), { target: { value: 'coinbase' } })
    expect(within(filtersGroup).getByRole('button', { name: /All\s*\(2\)/ })).toBeTruthy()
    expect(within(filtersGroup).getByRole('button', { name: /Ledger gaps\s*\(0\)/ })).toBeTruthy()
    expect(screen.getByText('No funds match the active filters')).toBeTruthy()
    expect(screen.getByText('No active funds match the filters').getAttribute('role')).toBe('status')

    // Clicking Reset filters restores all 5 active funds
    fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }))
    expect(screen.queryByText('No funds match the active filters')).toBeNull()
    expect(screen.queryByText(/active funds (match|shown)/)).toBeNull()
    expect(within(filtersGroup).getByRole('button', { name: /All\s*\(5\)/ })).toBeTruthy()
    expect(screen.getByRole('link', { name: /Coinbase.*BTC-USDC/i })).toBeTruthy()
    expect(screen.getByRole('link', { name: /Crypto\.com.*CRO_USD/i })).toBeTruthy()
  })

  it('switches to Table mode, unmounts all CelestialVisualization canvases, and supports column header sorting', async () => {
    setupFleetApi()
    render(<OverviewHost />)

    // In default Cards mode, 4 active funds with bodies mount CelestialVisualization
    await waitFor(() => {
      expect(screen.getAllByTestId('celestial-visualization')).toHaveLength(4)
    })

    // Switch to Table mode via SegmentedControl
    const viewGroup = screen.getByRole('group', { name: 'View mode' })
    fireEvent.click(within(viewGroup).getByRole('button', { name: 'Table' }))

    // Zero CelestialVisualization instances should remain mounted
    expect(screen.queryAllByTestId('celestial-visualization')).toHaveLength(0)

    // Scrollable table region and 5 rows should render
    const tableRegion = screen.getByRole('region', { name: 'Active funds comparison table' })
    const rows = within(tableRegion).getAllByRole('row').slice(1)
    expect(rows).toHaveLength(5)

    // Sort by Total Return via column header (descending by default)
    fireEvent.click(within(tableRegion).getByRole('button', { name: /Total Return/i }))
    const sortedRowsDesc = within(tableRegion).getAllByRole('row').slice(1)
    expect(sortedRowsDesc[0].textContent).toContain('BTC-USDC')
    expect(sortedRowsDesc[1].textContent).toContain('BTCUSD')
    expect(sortedRowsDesc[2].textContent).toContain('ETH-USDC')
    expect(sortedRowsDesc[3].textContent).toContain('SOL_USD')
    expect(sortedRowsDesc[4].textContent).toContain('CRO_USD') // unavailable stays at bottom

    // Clicking Total Return again toggles to ascending (unavailable still at bottom)
    fireEvent.click(within(tableRegion).getByRole('button', { name: /Total Return/i }))
    const sortedRowsAsc = within(tableRegion).getAllByRole('row').slice(1)
    expect(sortedRowsAsc[0].textContent).toContain('SOL_USD')
    expect(sortedRowsAsc[3].textContent).toContain('BTC-USDC')
    expect(sortedRowsAsc[4].textContent).toContain('CRO_USD')

    // Verify unavailable row in Table mode has working Retry, Config, and Logs actions
    const croRow = sortedRowsAsc[4]
    expect(within(croRow).getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(within(croRow).getByRole('link', { name: 'Config' }).getAttribute('href')).toBe('/cryptocom/CRO_USD/config')
    expect(within(croRow).getByRole('link', { name: 'Logs' }).getAttribute('href')).toBe('/cryptocom/CRO_USD/logs')

    // Verify healthy row in Table mode has Dashboard (Fund link), Config, Transactions, and Logs links
    const btcRow = sortedRowsAsc[3]
    expect(within(btcRow).getByRole('link', { name: /Coinbase.*BTC-USDC/i }).getAttribute('href')).toBe('/coinbase/BTC-USDC')
    expect(within(btcRow).getByRole('link', { name: 'Config' }).getAttribute('href')).toBe('/coinbase/BTC-USDC/config')
    expect(within(btcRow).getByRole('link', { name: 'Transactions' }).getAttribute('href')).toBe('/coinbase/BTC-USDC/transactions')
    expect(within(btcRow).getByRole('link', { name: 'Logs' }).getAttribute('href')).toBe('/coinbase/BTC-USDC/logs')

    // Switch back to Cards mode -> CelestialVisualization remounts
    fireEvent.click(within(viewGroup).getByRole('button', { name: 'Cards' }))
    await waitFor(() => {
      expect(screen.getAllByTestId('celestial-visualization')).toHaveLength(4)
    })
  })

  it('renders actionable triage badges as deep links without nested anchors in Cards and Table views', async () => {
    setupFleetApi()
    const { container } = render(<OverviewHost />)
    await screen.findByText('Status unavailable')

    // Cards mode: no nested anchor tags
    expect(container.querySelectorAll('a a')).toHaveLength(0)

    const capLink = screen.getByRole('link', { name: 'Buys blocked: capital cap — Open Risk & Safety settings' })
    expect(capLink.getAttribute('href')).toBe('/gemini/BTCUSD/config?tab=risk')

    const safeLink = screen.getByRole('link', { name: 'Safe mode — Open Engine Logs' })
    expect(safeLink.getAttribute('href')).toBe('/cryptocom/SOL_USD/logs')

    const gapLink = screen.getByRole('link', { name: 'Ledger gap — Open ledger reconciliation' })
    expect(gapLink.getAttribute('href')).toBe('/cryptocom/SOL_USD?reconcile=1')

    const unavailableLink = screen.getByRole('link', { name: 'Status unavailable — Open Engine Logs' })
    expect(unavailableLink.getAttribute('href')).toBe('/cryptocom/CRO_USD/logs')

    // Non-actionable badges remain static spans
    for (const activeBadge of screen.getAllByText('Active')) {
      expect(activeBadge.tagName).toBe('SPAN')
    }
    for (const harvestBadge of screen.getAllByText('Harvest')) {
      expect(harvestBadge.tagName).toBe('SPAN')
    }

    // Switch to Table mode and verify the same deep links
    const viewGroup = screen.getByRole('group', { name: 'View mode' })
    fireEvent.click(within(viewGroup).getByRole('button', { name: 'Table' }))

    const table = await screen.findByRole('table')
    expect(table.querySelectorAll('a a')).toHaveLength(0)
    expect(within(table).getByRole('link', { name: 'Buys blocked: capital cap — Open Risk & Safety settings' }).getAttribute('href'))
      .toBe('/gemini/BTCUSD/config?tab=risk')
    expect(within(table).getByRole('link', { name: 'Safe mode — Open Engine Logs' }).getAttribute('href'))
      .toBe('/cryptocom/SOL_USD/logs')
    expect(within(table).getByRole('link', { name: 'Ledger gap — Open ledger reconciliation' }).getAttribute('href'))
      .toBe('/cryptocom/SOL_USD?reconcile=1')
    expect(within(table).getByRole('link', { name: 'Status unavailable — Open Engine Logs' }).getAttribute('href'))
      .toBe('/cryptocom/CRO_USD/logs')
  })

  it('sorts by Attention first, Estimated APY, Deployed Capital, Unrealized P&L, and Pair in Cards mode', async () => {
    setupFleetApi()
    render(<OverviewHost />)
    await screen.findByText('Status unavailable')

    const toolbar = screen.getByRole('region', { name: 'Fleet triage controls' })
    const sortSelect = within(toolbar).getByLabelText('Sort funds')

    const cardPairsInOrder = () => screen
      .getAllByRole('link')
      .map((link) => link.getAttribute('href'))
      .filter((href) => /^\/(coinbase|gemini|cryptocom)\/[^/?]+$/.test(href || ''))

    // Sort by Attention first (default desc): CRO_USD (unavailable=8), SOL_USD (safe=4 + gap=1 = 5), BTCUSD (blocked=2), then healthy
    fireEvent.change(sortSelect, { target: { value: 'attention' } })
    expect(cardPairsInOrder().slice(0, 3)).toEqual([
      '/cryptocom/CRO_USD',
      '/cryptocom/SOL_USD',
      '/gemini/BTCUSD',
    ])

    // Sort by Estimated APY (desc): BTC-USDC (34.2), ETH-USDC (26.4), BTCUSD (22.8), SOL_USD (8.1), CRO_USD (unavailable)
    fireEvent.change(sortSelect, { target: { value: 'estimatedApy' } })
    expect(cardPairsInOrder()).toEqual([
      '/coinbase/BTC-USDC',
      '/coinbase/ETH-USDC',
      '/gemini/BTCUSD',
      '/cryptocom/SOL_USD',
      '/cryptocom/CRO_USD',
    ])

    // Toggle sort direction to ascending
    fireEvent.click(within(toolbar).getByRole('button', { name: /Sort descending/i }))
    expect(cardPairsInOrder()).toEqual([
      '/cryptocom/SOL_USD',
      '/gemini/BTCUSD',
      '/coinbase/ETH-USDC',
      '/coinbase/BTC-USDC',
      '/cryptocom/CRO_USD',
    ])

    // Sort by Pair (default asc)
    fireEvent.change(sortSelect, { target: { value: 'pair' } })
    expect(cardPairsInOrder()).toEqual([
      '/coinbase/BTC-USDC',
      '/gemini/BTCUSD',
      '/cryptocom/CRO_USD',
      '/coinbase/ETH-USDC',
      '/cryptocom/SOL_USD',
    ])
  })

  it('exposes direct Config, Transactions, and Logs links plus inline engine controls in active FundCard footers', async () => {
    setupFleetApi()
    render(<OverviewHost initial={[FLEET[0]]} />)
    await screen.findByText('Cycles: 48')

    const card = screen.getByText('Cycles: 48').closest('.bg-gray-800')
    expect(within(card).getByRole('link', { name: 'Config' }).getAttribute('href')).toBe('/coinbase/BTC-USDC/config')
    expect(within(card).getByRole('link', { name: 'Transactions' }).getAttribute('href')).toBe('/coinbase/BTC-USDC/transactions')
    expect(within(card).getByRole('link', { name: 'Logs' }).getAttribute('href')).toBe('/coinbase/BTC-USDC/logs')
    expect(within(card).getByRole('button', { name: 'Stop' })).toBeTruthy()
  })

  it('filters both Cards view and Table view by pair, base asset, or quote currency and clears in one click', async () => {
    setupFleetApi()
    render(<OverviewHost />)
    await screen.findByText('Status unavailable')

    const toolbar = screen.getByRole('region', { name: 'Fleet triage controls' })
    const searchInput = within(toolbar).getByLabelText('Search funds by pair or asset')

    // Search by base asset "BTC" -> matches BTC-USDC and BTCUSD
    fireEvent.change(searchInput, { target: { value: 'btc' } })
    expect(screen.getByRole('link', { name: /Coinbase.*BTC-USDC/i })).toBeTruthy()
    expect(screen.getByRole('link', { name: /Gemini.*BTCUSD/i })).toBeTruthy()
    expect(screen.queryByRole('link', { name: /Coinbase.*ETH-USDC/i })).toBeNull()
    expect(screen.queryByRole('link', { name: /Crypto\.com.*SOL_USD/i })).toBeNull()

    // Switch to Table view -> search filter stays active
    const viewGroup = within(toolbar).getByRole('group', { name: 'View mode' })
    fireEvent.click(within(viewGroup).getByRole('button', { name: 'Table' }))
    const tableRegion = screen.getByRole('region', { name: 'Active funds comparison table' })
    expect(within(tableRegion).getAllByRole('row').slice(1)).toHaveLength(2)

    // Search by quote currency "USDC" -> matches BTC-USDC and ETH-USDC
    fireEvent.change(searchInput, { target: { value: 'USDC' } })
    const usdcRows = within(tableRegion).getAllByRole('row').slice(1)
    expect(usdcRows).toHaveLength(2)
    expect(usdcRows.map((r) => r.textContent).join(' ')).toContain('BTC-USDC')
    expect(usdcRows.map((r) => r.textContent).join(' ')).toContain('ETH-USDC')

    // Clear with one click -> restores all 5 rows
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Clear search' }))
    expect(searchInput.value).toBe('')
    expect(within(tableRegion).getAllByRole('row').slice(1)).toHaveLength(5)

    // Non-matching search -> EmptyState -> Reset filters clears search too
    fireEvent.change(searchInput, { target: { value: 'DOGE' } })
    expect(screen.getByText('No funds match the active filters')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }))
    expect(searchInput.value).toBe('')
    expect(screen.getByRole('region', { name: 'Active funds comparison table' })).toBeTruthy()
  })

  it('runs inline Start, Stop, and Reactivate actions with per-fund loading guard and error toasts in Cards and Table views', async () => {
    const { promise: stopPromise, resolve: resolveStop } = Promise.withResolvers()
    const postCalls = []

    const funds = [
      { name: 'coinbase', pair: 'BTC-USDC' },
      { name: 'gemini', pair: 'BTCUSD' },
      { name: 'cryptocom', pair: 'SOL_USD' },
    ]

    mockApi([
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/gemini/regime/status?pair=BTCUSD',
      'GET /api/cryptocom/regime/status?pair=SOL_USD',
      'POST /api/coinbase/regime/stop?pair=BTC-USDC',
      'POST /api/gemini/regime/start?pair=BTCUSD',
      'POST /api/cryptocom/regime/reopen?pair=SOL_USD',
    ], async (url, options) => {
      if (options?.method === 'POST') {
        postCalls.push(url)
        if (url.includes('/coinbase/regime/stop')) return stopPromise
        if (url.includes('/gemini/regime/start')) return Response.json({ error: 'Engine busy' }, { status: 500 })
        if (url.includes('/cryptocom/regime/reopen')) return Response.json({ success: true })
      }
      if (url.includes('BTC-USDC')) {
        return Response.json({ status: makeStatus({ isRunning: true, cyclesCompleted: 42 }) })
      }
      if (url.includes('BTCUSD')) {
        return Response.json({ status: makeStatus({ isRunning: false, healthMode: 'STOPPED', cyclesCompleted: 18 }) })
      }
      if (url.includes('SOL_USD')) {
        return Response.json({
          status: {
            ...makeStatus({ isRunning: true, cyclesCompleted: 27 }),
            lifecycle: { lifecycle: 'draining' },
          },
        })
      }
      return Response.json({})
    })

    const { ToastProvider } = await import('../src/components/ui/Toast')
    render(
      <ToastProvider>
        <OverviewHost initial={funds} />
      </ToastProvider>,
    )
    await screen.findByText('Cycles: 42')
    await screen.findByText('Cycles: 18')
    await screen.findByText('Cycles: 27')

    const btcCard = screen.getByText('Cycles: 42').closest('.bg-gray-800')
    const geminiCard = screen.getByText('Cycles: 18').closest('.bg-gray-800')
    const solCard = screen.getByText('Cycles: 27').closest('.bg-gray-800')

    // Click Stop on BTC-USDC -> button disables while in flight, preventing duplicate POSTs
    const btcStopBtn = within(btcCard).getByRole('button', { name: 'Stop' })
    fireEvent.click(btcStopBtn)
    expect(btcStopBtn.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(btcStopBtn)
    expect(postCalls.filter((u) => u.includes('/coinbase/regime/stop'))).toHaveLength(1)

    // Meanwhile Gemini Start stays enabled and surfaces an error toast on failure
    const geminiStartBtn = within(geminiCard).getByRole('button', { name: 'Start' })
    expect(geminiStartBtn.disabled).toBe(false)
    fireEvent.click(geminiStartBtn)
    await screen.findByText(/Failed to start regime engine \(gemini\/BTCUSD\)/)

    // Resolve BTC-USDC stop
    await act(async () => {
      resolveStop(Response.json({ success: true }))
      await stopPromise
    })

    // Switch to Table view and click Reactivate on draining SOL_USD row
    const viewGroup = screen.getByRole('group', { name: 'View mode' })
    fireEvent.click(within(viewGroup).getByRole('button', { name: 'Table' }))
    const tableRegion = screen.getByRole('region', { name: 'Active funds comparison table' })
    const solRow = within(tableRegion).getByText('SOL_USD').closest('tr')
    expect(within(solRow).getByRole('button', { name: 'Stop' })).toBeTruthy()
    fireEvent.click(within(solRow).getByRole('button', { name: 'Reactivate' }))
    await waitFor(() => {
      expect(postCalls.some((u) => u.includes('/cryptocom/regime/reopen?pair=SOL_USD'))).toBe(true)
    })
    await screen.findByText('Reactivated cryptocom/SOL_USD')
    expect(solCard).toBeTruthy()
  })

  it('sends the mode each card shows with engine actions and reloads the fund after a 409', async () => {
    const posts = {}
    let lifecycle = 'draining'
    mockApi([
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/gemini/regime/status?pair=BTCUSD',
      'GET /api/cryptocom/regime/status?pair=SOL_USD',
      'POST /api/coinbase/regime/stop?pair=BTC-USDC',
      'POST /api/gemini/regime/start?pair=BTCUSD',
      'POST /api/cryptocom/regime/reopen?pair=SOL_USD',
    ], async (url, options) => {
      if (options?.method === 'POST') {
        posts[url.split('/')[2]] = JSON.parse(options.body)
        if (url.includes('/cryptocom/')) {
          lifecycle = 'closed'
          return Response.json({ success: false, error: 'Fund lifecycle is closed' }, { status: 409 })
        }
        return Response.json({ success: true })
      }
      if (url.includes('SOL_USD')) {
        return Response.json({ status: {
          ...makeStatus({ isRunning: false, cyclesCompleted: 27 }), isDryRun: true, lifecycle: { lifecycle },
        } })
      }
      if (url.includes('BTCUSD')) {
        // No mode reported: the request must not claim one.
        return Response.json({ status: makeStatus({ isRunning: false, cyclesCompleted: 18 }) })
      }
      return Response.json({ status: { ...makeStatus({ cyclesCompleted: 42 }), isDryRun: false } })
    })
    const refresh = vi.fn(async () => [FLEET[0], FLEET[1], FLEET[3]])

    const { ToastProvider } = await import('../src/components/ui/Toast')
    render(
      <ToastProvider>
        <OverviewHost initial={[FLEET[0], FLEET[1], FLEET[3]]} refresh={refresh} />
      </ToastProvider>,
    )
    const card = async (cycles) => within((await screen.findByText(`Cycles: ${cycles}`)).closest('.bg-gray-800'))

    fireEvent.click((await card(42)).getByRole('button', { name: 'Stop' }))
    fireEvent.click((await card(18)).getByRole('button', { name: 'Start' }))
    const sol = await card(27)
    fireEvent.click(sol.getByRole('button', { name: 'Reactivate' }))

    expect(await screen.findByText(/Failed to reactivate fund \(cryptocom\/SOL_USD\)/)).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reactivate' })).toBeNull())
    expect(refresh).toHaveBeenCalled()
    expect(posts).toEqual({
      coinbase: { expectedDryRun: false },
      gemini: {},
      cryptocom: { expectedLifecycle: 'draining', expectedDryRun: true },
    })
  })

  it('persists view and filter preferences across remounts and preserves them during live socket ticks', async () => {
    setupFleetApi()
    const { unmount } = render(<OverviewHost />)
    await screen.findByText('Status unavailable')

    // Switch to Table mode + Attention filter + Deployed Capital sort
    const toolbar = screen.getByRole('region', { name: 'Fleet triage controls' })
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Table' }))
    fireEvent.click(within(toolbar).getByRole('button', { name: /Attention/ }))
    fireEvent.change(within(toolbar).getByLabelText('Sort funds'), { target: { value: 'deployedCapital' } })

    // Emit a live socket tick -> controls must NOT reset
    act(() => {
      socket.emit('regime:status', {
        exchange: 'coinbase',
        pair: 'BTC-USDC',
        status: makeStatus({ deployed: 18500, totalReturn: 2600 }),
      })
    })
    expect(screen.getByRole('region', { name: 'Active funds comparison table' })).toBeTruthy()
    expect(within(toolbar).getByRole('button', { name: /Attention/ }).getAttribute('aria-pressed')).toBe('true')

    // Verify localStorage saved the preferences
    const saved = JSON.parse(localStorage.getItem(FLEET_PREFS_STORAGE_KEY))
    expect(saved).toMatchObject({
      viewMode: 'table',
      triageFilter: 'attention',
      sortField: 'deployedCapital',
      sortDir: 'desc',
    })

    // Unmount and remount -> preferences restore
    unmount()
    render(<OverviewHost />)
    await screen.findByText('Status unavailable')
    expect(screen.getByRole('region', { name: 'Active funds comparison table' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Attention/ }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryAllByTestId('celestial-visualization')).toHaveLength(0)
  })

  it('collapses secondary filters into a compact mobile bar below 768px and tracks active filter count', async () => {
    const originalInnerWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 })
    try {
      setupFleetApi()
      render(<OverviewHost />)

      await screen.findByText('Status unavailable')
      await screen.findByText('Buys blocked: capital cap')

      const toolbar = screen.getByRole('region', { name: 'Fleet triage controls' })
      // Compact mobile bar shows Attention chip, Filters toggle, and Cards|Table switcher
      const attentionButton = within(toolbar).getByRole('button', { name: /Attention\s*\(3\)/ })
      const filtersToggle = within(toolbar).getByRole('button', { name: /Filters/ })
      expect(filtersToggle.getAttribute('aria-expanded')).toBe('false')
      const panelId = filtersToggle.getAttribute('aria-controls')
      expect(panelId).toBeTruthy()
      const panel = document.getElementById(panelId)
      expect(panel?.hidden).toBe(true)

      // Secondary filter controls are hidden until Filters is expanded
      expect(within(toolbar).queryByRole('group', { name: 'Fund status filters' })).toBeNull()
      expect(within(toolbar).queryByLabelText('Search funds by pair or asset')).toBeNull()
      expect(within(toolbar).queryByLabelText('Filter by exchange')).toBeNull()
      expect(within(toolbar).queryByLabelText('Sort funds')).toBeNull()
      expect(within(toolbar).queryByTestId('fleet-filters-badge')).toBeNull()

      // Cards | Table switcher remains directly accessible in the compact row
      expect(within(toolbar).getByRole('button', { name: 'Cards' })).toBeTruthy()
      expect(within(toolbar).getByRole('button', { name: 'Table' })).toBeTruthy()

      // Tapping Attention chip filters directly from the compact row and updates active count badge
      fireEvent.click(attentionButton)
      expect(attentionButton.getAttribute('aria-pressed')).toBe('true')
      expect(within(toolbar).getByTestId('fleet-filters-badge').textContent).toBe('1')
      expect(screen.queryByRole('link', { name: /Coinbase.*BTC-USDC/i })).toBeNull()

      // Tapping Filters expands all five filter control groups inline
      fireEvent.click(filtersToggle)
      expect(filtersToggle.getAttribute('aria-expanded')).toBe('true')
      expect(panel?.hidden).toBe(false)
      expect(within(toolbar).getByRole('group', { name: 'Fund status filters' })).toBeTruthy()
      expect(within(toolbar).getByLabelText('Search funds by pair or asset')).toBeTruthy()
      expect(within(toolbar).getByLabelText('Filter by exchange')).toBeTruthy()
      expect(within(toolbar).getByLabelText('Sort funds')).toBeTruthy()
      expect(within(toolbar).getByRole('button', { name: /Sort ascending/ })).toBeTruthy()

      // Applying exchange filter increments the badge count and persists after collapsing
      fireEvent.change(within(toolbar).getByLabelText('Filter by exchange'), { target: { value: 'gemini' } })
      expect(within(toolbar).getByTestId('fleet-filters-badge').textContent).toBe('2')

      fireEvent.click(filtersToggle)
      expect(filtersToggle.getAttribute('aria-expanded')).toBe('false')
      expect(within(toolbar).getByTestId('fleet-filters-badge').textContent).toBe('2')
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: originalInnerWidth })
      act(() => { window.dispatchEvent(new Event('resize')) })
    }
  })

  it('restores focus to the persistent Filters toggle when Reset filters runs with mobile Filters collapsed, while preserving search focus when expanded or on desktop', async () => {
    const originalInnerWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 })
    try {
      setupFleetApi()
      const { unmount } = render(<OverviewHost />)

      await screen.findByText('Status unavailable')
      await screen.findByText('Buys blocked: capital cap')

      const toolbar = screen.getByRole('region', { name: 'Fleet triage controls' })
      const filtersToggle = within(toolbar).getByRole('button', { name: /Filters/ })

      // 1) Mobile collapsed: expand Filters, make zero matches, collapse Filters, focus & activate Reset filters
      fireEvent.click(filtersToggle)
      const searchInput = within(toolbar).getByLabelText('Search funds by pair or asset')
      fireEvent.change(searchInput, { target: { value: 'DOGE' } })
      fireEvent.click(within(toolbar).getByRole('button', { name: 'Clear search' }))
      fireEvent.click(within(toolbar).getByRole('button', { name: /Ledger gaps/ }))
      fireEvent.change(within(toolbar).getByLabelText('Filter by exchange'), { target: { value: 'coinbase' } })
      expect(screen.getByText('No funds match the active filters')).toBeTruthy()

      fireEvent.click(filtersToggle)
      expect(filtersToggle.getAttribute('aria-expanded')).toBe('false')
      expect(within(toolbar).queryByLabelText('Search funds by pair or asset')).toBeNull()

      const resetButton = screen.getByRole('button', { name: 'Reset filters' })
      resetButton.focus()
      expect(document.activeElement).toBe(resetButton)
      fireEvent.click(resetButton)

      expect(screen.queryByText('No funds match the active filters')).toBeNull()
      expect(document.activeElement).toBe(filtersToggle)

      // 2) Mobile expanded: search input is mounted, so Reset filters restores focus to search input
      fireEvent.click(filtersToggle)
      const expandedSearch = within(toolbar).getByLabelText('Search funds by pair or asset')
      fireEvent.change(expandedSearch, { target: { value: 'NOPE' } })
      expect(screen.getByText('No funds match the active filters')).toBeTruthy()
      const expandedReset = screen.getByRole('button', { name: 'Reset filters' })
      expandedReset.focus()
      fireEvent.click(expandedReset)
      expect(document.activeElement).toBe(expandedSearch)

      unmount()

      // 3) Desktop: Reset filters restores focus to inline search input
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
      render(<OverviewHost />)
      await screen.findByText('Status unavailable')
      const desktopToolbar = screen.getByRole('region', { name: 'Fleet triage controls' })
      const desktopSearch = within(desktopToolbar).getByLabelText('Search funds by pair or asset')
      fireEvent.change(desktopSearch, { target: { value: 'NOPE' } })
      expect(screen.getByText('No funds match the active filters')).toBeTruthy()
      const desktopReset = screen.getByRole('button', { name: 'Reset filters' })
      desktopReset.focus()
      fireEvent.click(desktopReset)
      expect(document.activeElement).toBe(desktopSearch)
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: originalInnerWidth })
      act(() => { window.dispatchEvent(new Event('resize')) })
    }
  })
})

describe('funds whose automatic start failed (#3735)', () => {
  const stopped = startup => ({ ...makeStatus({ isRunning: false, healthMode: 'STOPPED' }), ...(startup ? { startup } : {}) })
  const fleet = [FLEET[0], FLEET[1], FLEET[2], FLEET[3], FLEET[4]]

  function setup() {
    mockApi([
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/gemini/regime/status?pair=BTCUSD',
      'GET /api/coinbase/regime/status?pair=ETH-USDC',
      'GET /api/cryptocom/regime/status?pair=SOL_USD',
      'GET /api/cryptocom/regime/status?pair=CRO_USD',
    ], async (url) => {
      if (url.includes('BTC-USDC')) return Response.json({ status: makeStatus() })
      if (url.includes('BTCUSD')) return Response.json({ status: stopped({ state: 'retrying', error: 'fetch failed', nextRetryAt: 1 }) })
      if (url.includes('ETH-USDC')) return Response.json({ status: stopped() })
      if (url.includes('SOL_USD')) return Response.json({ status: stopped({ state: 'blocked', error: 'API keys not configured', nextRetryAt: null }) })
      return Response.json({ success: false, status: null, error: 'unreadable', startup: { state: 'blocked', error: 'Saved state is unreadable', nextRetryAt: null } }, { status: 503 })
    })
  }

  it('badges them, counts them as degraded and ranks them first', async () => {
    setup()
    render(<OverviewHost initial={fleet} />)
    await screen.findByText('Start failed, retrying')
    await waitFor(() => expect(screen.getAllByText('Start blocked')).toHaveLength(2))
    // The unreadable fund has no card metrics, so its card gives the reason.
    expect(screen.getByText('Saved state is unreadable')).toBeTruthy()
    expect(screen.queryByText('Status unavailable')).toBeNull()

    const toolbar = screen.getByRole('region', { name: 'Fleet triage controls' })
    const filters = within(toolbar).getByRole('group', { name: 'Fund status filters' })
    expect(within(filters).getByRole('button', { name: /Degraded\s*\(3\)/ })).toBeTruthy()
    expect(within(filters).getByRole('button', { name: /Attention\s*\(3\)/ })).toBeTruthy()

    fireEvent.click(within(toolbar).getByRole('button', { name: 'Table' }))
    expect(screen.getAllByText('Start blocked')).toHaveLength(2)
    expect(screen.getByText('Saved state is unreadable')).toBeTruthy()
    expect(screen.getByText('Start failed, retrying')).toBeTruthy()

    fireEvent.change(within(toolbar).getByLabelText(/Sort/, { selector: 'select' }), { target: { value: 'attention' } })
    const order = screen.getAllByRole('link', { name: /USD/ }).map(link => link.textContent)
    const position = pair => order.findIndex(text => text.includes(`/${pair}`))
    expect(position('SOL_USD')).toBeLessThan(position('BTCUSD'))
    expect(position('CRO_USD')).toBeLessThan(position('BTCUSD'))
    expect(position('BTCUSD')).toBeLessThan(position('BTC-USDC'))
  })

  it('replaces the badge when a pushed stopped status changes the start state', async () => {
    setup()
    render(<OverviewHost initial={fleet} />)
    await screen.findByText('Start failed, retrying')
    act(() => {
      socket.emit('regime:status', { exchange: 'gemini', pair: 'BTCUSD', status: stopped({ state: 'blocked', error: 'x', nextRetryAt: null }) })
    })
    await waitFor(() => expect(screen.queryByText('Start failed, retrying')).toBeNull())
    expect(screen.getAllByText('Start blocked')).toHaveLength(3)
  })
})
