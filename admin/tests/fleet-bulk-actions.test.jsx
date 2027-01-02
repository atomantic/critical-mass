import React, { useCallback, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import Overview from '../src/components/Overview'
import { ToastProvider } from '../src/components/ui/Toast'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

beforeEach(() => {
  localStorage.clear()
  window.history.replaceState({}, '', '/')
  fakeRealtime({ shared: true, startConnected: true })
})

afterEach(() => {
  localStorage.clear()
  window.history.replaceState({}, '', '/')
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
vi.mock('../src/components/icons', () => ({ ExternalLink: () => null }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({
  default: ({ celestial }) => (
    <div data-testid="celestial-visualization" data-bodies={celestial.bodies.length} />
  ),
}))

const MIXED_FLEET = [
  { name: 'coinbase', pair: 'BTC-USDC' },
  { name: 'coinbase', pair: 'ETH-USDC' },
  { name: 'coinbase', pair: 'SOL-USDC' },
  { name: 'gemini', pair: 'BTCUSD' },
  { name: 'cryptocom', pair: 'CRO_USD' },
  { name: 'coinbase', pair: 'LINK-USDC' },
  { name: 'gemini', pair: 'ETHUSD' },
]

function makeStatus({
  isRunning = true,
  isDryRun = false,
  lifecycle = 'active',
  engineDown = false,
  healthMode = 'ACTIVE',
  regimeMode = 'HARVEST',
  cyclesCompleted = 12,
  realized = 100,
} = {}) {
  return {
    isRunning,
    isDryRun,
    engineDown,
    lifecycle: { lifecycle },
    health: { mode: engineDown ? 'ENGINE_DOWN' : healthMode },
    regime: { mode: regimeMode },
    position: {
      totalAsset: 1,
      totalCostBasis: 1000,
      unrealizedPnL: 50,
      realizedPnL: realized,
      cyclesCompleted,
    },
    market: { lastPrice: 100 },
    apy: {
      deployedInPosition: 1000,
      availableCapital: 200,
      capitalBasis: 1200,
      realizedReturn: realized,
      totalReturn: realized + 50,
      estimatedApy: 20,
      elapsedDays: 30,
      projectionReady: true,
    },
    celestial: { bodiesActive: 0, bodies: [] },
  }
}

function setupFleetStatuses({ onBulk, croEngineDown = false } = {}) {
  const bulkRequests = []
  const statusMap = {
    'coinbase::BTC-USDC': makeStatus({ isRunning: true, isDryRun: false, cyclesCompleted: 42 }),
    'coinbase::ETH-USDC': makeStatus({ isRunning: true, isDryRun: true, lifecycle: 'draining', cyclesCompleted: 29 }),
    'coinbase::SOL-USDC': makeStatus({ isRunning: false, isDryRun: false, healthMode: 'STOPPED', cyclesCompleted: 18 }),
    'gemini::BTCUSD': makeStatus({ isRunning: false, isDryRun: true, healthMode: 'STOPPED', cyclesCompleted: 15 }),
    'coinbase::LINK-USDC': makeStatus({ isRunning: false, lifecycle: 'closed', cyclesCompleted: 14, realized: 184.2 }),
    'gemini::ETHUSD': makeStatus({ isRunning: false, lifecycle: 'closed', cyclesCompleted: 9, realized: 75.0 }),
  }

  const api = mockApi([
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=ETH-USDC',
    'GET /api/coinbase/regime/status?pair=SOL-USDC',
    'GET /api/gemini/regime/status?pair=BTCUSD',
    'GET /api/cryptocom/regime/status?pair=CRO_USD',
    'GET /api/coinbase/regime/status?pair=LINK-USDC',
    'GET /api/gemini/regime/status?pair=ETHUSD',
    'POST /api/regime/bulk',
  ], async (url, options) => {
    if (options?.method === 'POST' && url.includes('/api/regime/bulk')) {
      const body = JSON.parse(options.body)
      bulkRequests.push(body)
      if (onBulk) return onBulk(body, statusMap)
      return Response.json({
        success: true,
        action: body.action,
        results: body.targets.map((t) => ({ exchange: t.exchange, pair: t.pair, success: true })),
        summary: { total: body.targets.length, succeeded: body.targets.length, failed: 0 },
      })
    }
    if (url.includes('/cryptocom/') && url.includes('CRO_USD')) {
      if (croEngineDown) {
        return Response.json({ status: makeStatus({ isRunning: false, engineDown: true }), engineDown: true })
      }
      return Response.json({}, { status: 503 })
    }
    for (const [key, status] of Object.entries(statusMap)) {
      const [exchange, pair] = key.split('::')
      if (url.includes(`/${exchange}/`) && url.includes(`pair=${pair}`)) {
        return Response.json({ status })
      }
    }
    return Response.json({})
  })

  return { bulkRequests, statusMap, api }
}

function OverviewHost({ initial = MIXED_FLEET, onRefresh }) {
  const [funds] = useState(initial)
  const refreshFunds = useCallback(async () => {
    onRefresh?.()
    return funds
  }, [funds, onRefresh])
  return (
    <ToastProvider>
      <Overview funds={funds} fundsLoaded refreshFunds={refreshFunds} />
    </ToastProvider>
  )
}

describe('Fleet bulk selection, action bar, confirmation dialog, and filtered closed funds', () => {
  it('supports multi-select in Cards and Table views, disables unavailable/engineDown checkboxes, and clears hidden selections when filters change', async () => {
    setupFleetStatuses({ croEngineDown: false })
    render(<OverviewHost />)

    await screen.findByText('Status unavailable')
    await screen.findByText('Cycles: 42')

    // Bulk bar is hidden when nothing is selected
    expect(screen.queryByRole('region', { name: 'Bulk fund actions' })).toBeNull()

    // Unavailable fund checkbox is disabled in Cards view with plain-language reason
    const croCheckbox = screen.getByLabelText('Select Crypto.com CRO_USD')
    expect(croCheckbox.disabled).toBe(true)
    expect(croCheckbox.getAttribute('title')).toBe('Selection unavailable while engine is offline')
    const croReasonId = croCheckbox.getAttribute('aria-describedby')
    expect(croReasonId).toBeTruthy()
    expect(document.getElementById(croReasonId)?.textContent).toBe('Selection unavailable while engine is offline')

    // Select BTC-USDC (running) and SOL-USDC (stopped) in Cards view
    fireEvent.click(screen.getByLabelText('Select Coinbase BTC-USDC'))
    fireEvent.click(screen.getByLabelText('Select Coinbase SOL-USDC'))

    const bulkBar = screen.getByRole('region', { name: 'Bulk fund actions' })
    expect(within(bulkBar).getByText('2 selected')).toBeTruthy()
    expect(within(bulkBar).getByRole('button', { name: 'Select all visible (4)' })).toBeTruthy()
    expect(within(bulkBar).getByRole('button', { name: 'Stop (1)' }).disabled).toBe(false)
    expect(within(bulkBar).getByRole('button', { name: 'Start (1)' }).disabled).toBe(false)
    expect(within(bulkBar).getByRole('button', { name: 'Reactivate (0)' }).disabled).toBe(true)

    // Switch to Table view -> selection persists and header checkbox is indeterminate
    const toolbar = screen.getByRole('region', { name: 'Fleet triage controls' })
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Table' }))

    const selectAllHeader = screen.getByLabelText('Select all visible funds')
    expect(selectAllHeader.checked).toBe(false)
    expect(selectAllHeader.indeterminate).toBe(true)
    const tableCroCheckbox = screen.getByLabelText('Select Crypto.com CRO_USD')
    expect(tableCroCheckbox.disabled).toBe(true)
    expect(tableCroCheckbox.getAttribute('title')).toBe('Selection unavailable while engine is offline')
    const tableCroReasonId = tableCroCheckbox.getAttribute('aria-describedby')
    expect(tableCroReasonId).toBeTruthy()
    expect(document.getElementById(tableCroReasonId)?.textContent).toBe('Selection unavailable while engine is offline')

    // Clicking Select all visible selects all 4 selectable funds
    fireEvent.click(within(bulkBar).getByRole('button', { name: 'Select all visible (4)' }))
    expect(within(bulkBar).getByText('4 selected')).toBeTruthy()
    expect(selectAllHeader.checked).toBe(true)
    expect(selectAllHeader.indeterminate).toBe(false)
    expect(within(bulkBar).getByRole('button', { name: 'Stop (2)' }).disabled).toBe(false)
    expect(within(bulkBar).getByRole('button', { name: 'Start (2)' }).disabled).toBe(false)
    expect(within(bulkBar).getByRole('button', { name: 'Reactivate (1)' }).disabled).toBe(false)

    // Filtering by exchange = Coinbase prunes hidden Gemini BTCUSD from selection
    fireEvent.change(within(toolbar).getByLabelText('Filter by exchange'), { target: { value: 'coinbase' } })
    await waitFor(() => {
      expect(within(bulkBar).getByText('3 selected')).toBeTruthy()
    })
    expect(within(bulkBar).getByRole('button', { name: 'Select all visible (3)' })).toBeTruthy()
    expect(within(bulkBar).getByRole('button', { name: 'Stop (2)' })).toBeTruthy()
    expect(within(bulkBar).getByRole('button', { name: 'Start (1)' })).toBeTruthy()

    // Clear removes all selections and hides bulk bar
    fireEvent.click(within(bulkBar).getByRole('button', { name: 'Clear' }))
    expect(screen.queryByRole('region', { name: 'Bulk fund actions' })).toBeNull()
  })

  it('disables selection checkbox when a fund has engineDown status', async () => {
    setupFleetStatuses({ croEngineDown: true })
    render(<OverviewHost />)

    await screen.findByText('Cycles: 42')
    const croCheckbox = screen.getByLabelText('Select Crypto.com CRO_USD')
    expect(croCheckbox.disabled).toBe(true)
  })

  it('requires confirmation listing affected and skipped funds, sends one POST /api/regime/bulk, reconciles states, and shows inline partial-failure banner', async () => {
    const { promise: bulkDeferred, resolve: resolveBulk } = Promise.withResolvers()
    const { bulkRequests } = setupFleetStatuses({
      onBulk: async (body, statusMap) => {
        statusMap['coinbase::BTC-USDC'] = makeStatus({ isRunning: false, healthMode: 'STOPPED', cyclesCompleted: 42 })
        return bulkDeferred
      },
    })

    render(<OverviewHost />)
    await screen.findByText('Cycles: 42')

    // Switch to Table view, select BTC-USDC (running), ETH-USDC (running, draining), and SOL-USDC (stopped)
    const toolbar = screen.getByRole('region', { name: 'Fleet triage controls' })
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Table' }))

    fireEvent.click(screen.getByLabelText('Select Coinbase BTC-USDC'))
    fireEvent.click(screen.getByLabelText('Select Coinbase ETH-USDC'))
    fireEvent.click(screen.getByLabelText('Select Coinbase SOL-USDC'))

    const bulkBar = screen.getByRole('region', { name: 'Bulk fund actions' })
    fireEvent.click(within(bulkBar).getByRole('button', { name: 'Stop (2)' }))

    // Confirmation dialog lists both running funds with Live / Dry-Run distinction and notes skipped stopped fund
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Stop 2 funds?')).toBeTruthy()
    expect(within(dialog).getByText(/Affected funds \(2\)/)).toBeTruthy()
    expect(within(dialog).getByText('1 Live · 1 Dry-Run')).toBeTruthy()
    expect(within(dialog).getByText('Coinbase / BTC-USDC')).toBeTruthy()
    expect(within(dialog).getByText('Coinbase / ETH-USDC')).toBeTruthy()
    expect(within(dialog).getByText('Live')).toBeTruthy()
    expect(within(dialog).getByText('Dry-Run')).toBeTruthy()
    expect(within(dialog).getByText(/Skipped \(1 ineligible fund\)/)).toBeTruthy()
    expect(within(dialog).getByText(/Coinbase \/ SOL-USDC \(already stopped\)/)).toBeTruthy()

    // Confirm sends one POST /api/regime/bulk with only the 2 eligible targets
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop 2 funds' }))
    expect(bulkRequests).toHaveLength(1)
    expect(bulkRequests[0]).toEqual({
      action: 'stop',
      targets: [
        { exchange: 'coinbase', pair: 'BTC-USDC', expectedDryRun: false },
        { exchange: 'coinbase', pair: 'ETH-USDC', expectedDryRun: true },
      ],
    })

    // Resolve with partial failure (BTC-USDC succeeded, ETH-USDC failed)
    await act(async () => {
      resolveBulk(Response.json({
        success: false,
        action: 'stop',
        results: [
          { exchange: 'coinbase', pair: 'BTC-USDC', success: true, status: { isRunning: false } },
          { exchange: 'coinbase', pair: 'ETH-USDC', success: false, statusCode: 503, error: 'Engine unavailable: IPC request timeout: regime:stop (coinbase)' },
        ],
        summary: { total: 2, succeeded: 1, failed: 1 },
      }))
      await bulkDeferred
    })

    // Inline partial failure summary banner renders with per-fund error detail
    const alert = await screen.findByRole('alert', { name: 'Bulk action summary' })
    expect(alert.textContent).toContain('Stopped 1 of 2 funds (1 failed)')
    expect(alert.textContent).toContain('Coinbase / ETH-USDC:')
    expect(alert.textContent).toContain('did not respond in time')
    expect(alert.textContent).toMatch(/refresh status before retrying/)
    expect(alert.textContent).not.toContain('IPC request timeout')

    // Succeeded fund (BTC-USDC) was deselected; ETH-USDC and skipped SOL-USDC remain selected
    expect(screen.getByLabelText('Select Coinbase BTC-USDC').checked).toBe(false)
    expect(screen.getByLabelText('Select Coinbase ETH-USDC').checked).toBe(true)

    // Dismissing the banner clears it
    fireEvent.click(within(alert).getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('alert', { name: 'Bulk action summary' })).toBeNull()
  })

  it('filters Closed Funds consistently with exchangeFilter and searchQuery', async () => {
    setupFleetStatuses()
    render(<OverviewHost />)

    // Unfiltered: both closed funds (Coinbase/LINK-USDC and Gemini/ETHUSD) are visible
    await screen.findByText('LINK-USDC')
    expect(screen.getByText('ETHUSD')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Closed Funds' })).toBeTruthy()

    const toolbar = screen.getByRole('region', { name: 'Fleet triage controls' })

    // Filter by Coinbase -> only Coinbase/LINK-USDC stays visible in Closed Funds
    fireEvent.change(within(toolbar).getByLabelText('Filter by exchange'), { target: { value: 'coinbase' } })
    expect(screen.getByRole('heading', { name: 'Closed Funds (1 matching Coinbase)' })).toBeTruthy()
    expect(screen.getByText('LINK-USDC')).toBeTruthy()
    expect(screen.queryByText('ETHUSD')).toBeNull()

    // Search "BTC" while exchange is All -> hides both LINK-USDC and ETHUSD closed funds
    fireEvent.change(within(toolbar).getByLabelText('Filter by exchange'), { target: { value: 'all' } })
    fireEvent.change(within(toolbar).getByLabelText('Search funds by pair or asset'), { target: { value: 'BTC' } })
    expect(screen.queryByText('LINK-USDC')).toBeNull()
    expect(screen.queryByText('ETHUSD')).toBeNull()
    expect(screen.queryByRole('heading', { name: /Closed Funds/ })).toBeNull()

    // Search "ETH" -> shows only Gemini/ETHUSD in Closed Funds
    fireEvent.change(within(toolbar).getByLabelText('Search funds by pair or asset'), { target: { value: 'ETH' } })
    expect(screen.getByRole('heading', { name: 'Closed Funds (1 matching "ETH")' })).toBeTruthy()
    expect(screen.getByText('ETHUSD')).toBeTruthy()
    expect(screen.queryByText('LINK-USDC')).toBeNull()
  })

  it('prevents selecting stale or probeFailed funds and prunes them if a probe fails after selection', async () => {
    const rt = fakeRealtime({ shared: true, startConnected: true })
    let failBtcProbe = false
    const statusMap = {
      'coinbase::BTC-USDC': makeStatus({ isRunning: true, isDryRun: false, cyclesCompleted: 42 }),
      'coinbase::SOL-USDC': makeStatus({ isRunning: false, isDryRun: true, healthMode: 'STOPPED', cyclesCompleted: 18 }),
    }
    mockApi([
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=SOL-USDC',
    ], async (url) => {
      if (url.includes('pair=BTC-USDC')) {
        if (failBtcProbe) return Response.json({ error: 'Engine timeout' }, { status: 503 })
        return Response.json({ status: statusMap['coinbase::BTC-USDC'] })
      }
      return Response.json({ status: statusMap['coinbase::SOL-USDC'] })
    })

    const twoFunds = [
      { name: 'coinbase', pair: 'BTC-USDC' },
      { name: 'coinbase', pair: 'SOL-USDC' },
    ]
    render(<OverviewHost initial={twoFunds} />)
    await screen.findByText('Cycles: 42')

    const btcCheckbox = screen.getByLabelText('Select Coinbase BTC-USDC')
    expect(btcCheckbox.disabled).toBe(false)
    fireEvent.click(btcCheckbox)
    expect(btcCheckbox.checked).toBe(true)

    // Trigger a failed reconnect probe on BTC-USDC -> retains last snapshot with probeFailed + stale
    failBtcProbe = true
    await act(async () => {
      rt.reconnect()
    })

    await waitFor(() => {
      expect(screen.getByLabelText('Select Coinbase BTC-USDC').disabled).toBe(true)
    })
    expect(screen.getByLabelText('Select Coinbase BTC-USDC').checked).toBe(false)
    expect(screen.queryByRole('region', { name: 'Bulk fund actions' })).toBeNull()
  })

  it('freezes confirmed keys while dialog is open, revalidates changed targets, and sends expectedLifecycle=draining on reactivate', async () => {
    const rt = fakeRealtime({ shared: true, startConnected: true })
    const { bulkRequests, statusMap } = setupFleetStatuses()
    statusMap['coinbase::BTC-USDC'] = makeStatus({ isRunning: true, isDryRun: false, lifecycle: 'draining', cyclesCompleted: 42 })
    statusMap['coinbase::ETH-USDC'] = makeStatus({ isRunning: true, isDryRun: true, lifecycle: 'draining', cyclesCompleted: 29 })
    statusMap['coinbase::SOL-USDC'] = makeStatus({ isRunning: false, isDryRun: false, lifecycle: 'active', healthMode: 'STOPPED', cyclesCompleted: 18 })

    render(<OverviewHost />)
    await screen.findByText('Cycles: 42')

    // Select both draining funds (BTC-USDC Live, ETH-USDC Dry-Run) and active SOL-USDC (skipped)
    fireEvent.click(screen.getByLabelText('Select Coinbase BTC-USDC'))
    fireEvent.click(screen.getByLabelText('Select Coinbase ETH-USDC'))
    fireEvent.click(screen.getByLabelText('Select Coinbase SOL-USDC'))

    const bulkBar = screen.getByRole('region', { name: 'Bulk fund actions' })
    fireEvent.click(within(bulkBar).getByRole('button', { name: 'Reactivate (2)' }))

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Reactivate 2 funds?')).toBeTruthy()
    expect(within(dialog).getByText('1 Live · 1 Dry-Run')).toBeTruthy()

    // While confirmation is open:
    // 1) Confirmed ETH-USDC auto-closes -> must be invalidated and NOT sent
    // 2) Skipped SOL-USDC becomes draining -> must NOT sneak into frozen confirmed targets
    await act(async () => {
      rt.emit('regime:status', {
        exchange: 'coinbase',
        pair: 'ETH-USDC',
        status: makeStatus({ isRunning: false, isDryRun: true, lifecycle: 'closed', healthMode: 'STOPPED', cyclesCompleted: 29 }),
      })
      rt.emit('regime:status', {
        exchange: 'coinbase',
        pair: 'SOL-USDC',
        status: makeStatus({ isRunning: true, isDryRun: false, lifecycle: 'draining', healthMode: 'ACTIVE', cyclesCompleted: 18 }),
      })
    })

    // Dialog updates to show only 1 ready fund (BTC-USDC) and flags ETH-USDC as changed
    await waitFor(() => {
      expect(within(dialog).getByText('Reactivate 1 fund?')).toBeTruthy()
    })
    expect(within(dialog).getByText(/Changed since opening \(1 fund\)/)).toBeTruthy()
    expect(within(dialog).getByText(/Coinbase \/ ETH-USDC \(closed\)/)).toBeTruthy()

    // Confirming sends ONLY frozen still-eligible BTC-USDC with expectedLifecycle: 'draining'
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reactivate 1 fund' }))
    await waitFor(() => {
      expect(bulkRequests).toHaveLength(1)
    })
    expect(bulkRequests[0]).toEqual({
      action: 'reopen',
      expectedLifecycle: 'draining',
      targets: [{ exchange: 'coinbase', pair: 'BTC-USDC', expectedDryRun: false }],
    })
  })
})

describe('Bulk stop per-target failure messages and card reloads', () => {
  // Stops BTC-USDC and ETH-USDC in one bulk request. BTC-USDC gets `btcFailure`
  // (or succeeds when it is null); ETH-USDC always succeeds.
  async function runBulkStopWithBtcOutcome(btcFailure) {
    const onRefresh = vi.fn()
    const baseline = {}
    const countBtcStatus = () => setup.api.calls.filter(c => c.url.includes('pair=BTC-USDC')).length
    const setup = setupFleetStatuses({
      onBulk: async () => {
        baseline.refresh = onRefresh.mock.calls.length
        baseline.reloads = countBtcStatus()
        const btc = btcFailure
          ? { exchange: 'coinbase', pair: 'BTC-USDC', success: false, ...btcFailure }
          : { exchange: 'coinbase', pair: 'BTC-USDC', success: true, status: { isRunning: false } }
        const failed = btcFailure ? 1 : 0
        return Response.json({
          success: failed === 0,
          action: 'stop',
          results: [btc, { exchange: 'coinbase', pair: 'ETH-USDC', success: true, status: { isRunning: false } }],
          summary: { total: 2, succeeded: 2 - failed, failed },
        })
      },
    })

    render(<OverviewHost onRefresh={onRefresh} />)
    await screen.findByText('Cycles: 42')
    fireEvent.click(within(screen.getByRole('region', { name: 'Fleet triage controls' })).getByRole('button', { name: 'Table' }))
    fireEvent.click(screen.getByLabelText('Select Coinbase BTC-USDC'))
    fireEvent.click(screen.getByLabelText('Select Coinbase ETH-USDC'))
    fireEvent.click(within(screen.getByRole('region', { name: 'Bulk fund actions' })).getByRole('button', { name: 'Stop (2)' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop 2 funds' }))

    const alert = await screen.findByRole('alert', { name: 'Bulk action summary' })
    return {
      alert,
      onRefresh,
      refreshDelta: () => onRefresh.mock.calls.length - baseline.refresh,
      btcReloadDelta: () => countBtcStatus() - baseline.reloads,
    }
  }

  const REFRESH_WARNING = /refresh status before retrying/

  it.each([
    ['503 IPC timeout', { statusCode: 503, error: 'Engine unavailable: IPC request timeout: regime:stop (coinbase)' }],
    ['500 handler error', { statusCode: 500, error: 'Engine error: boom' }],
  ])('translates a %s and adds the refresh-before-retry warning to the banner and toast', async (_label, failure) => {
    const { alert, refreshDelta, btcReloadDelta } = await runBulkStopWithBtcOutcome(failure)

    expect(alert.textContent).toMatch(REFRESH_WARNING)
    expect(alert.textContent).not.toContain('IPC request timeout: regime:stop')
    expect(screen.getAllByText(REFRESH_WARNING)).toHaveLength(2)
    await waitFor(() => expect(btcReloadDelta()).toBeGreaterThan(0))
    expect(refreshDelta()).toBe(0)
  })

  it('translates the raw IPC transport string instead of showing it verbatim', async () => {
    const { alert } = await runBulkStopWithBtcOutcome({ statusCode: 503, error: 'Engine unavailable: IPC request timeout: regime:stop (coinbase)' })

    expect(alert.textContent).not.toContain('IPC request timeout')
    expect(alert.textContent).toContain('did not respond in time')
    expect(alert.textContent).toMatch(REFRESH_WARNING)
  })

  it.each([
    ['409 stale mode or lifecycle', { statusCode: 409, error: 'Fund state changed since it was loaded' }],
    ['400 bad request', { statusCode: 400, error: 'Duplicate target fund in batch request' }],
  ])('does not add the ambiguous-5xx warning for a %s', async (_label, failure) => {
    const { alert, btcReloadDelta } = await runBulkStopWithBtcOutcome(failure)

    expect(alert.textContent).toContain(failure.error)
    expect(alert.textContent).not.toMatch(REFRESH_WARNING)
    expect(screen.queryAllByText(REFRESH_WARNING)).toHaveLength(0)
    await waitFor(() => expect(btcReloadDelta()).toBeGreaterThan(0))
  })

  it('refreshes the fleet exactly once for a 409 failure', async () => {
    const { refreshDelta } = await runBulkStopWithBtcOutcome({ statusCode: 409, error: 'Fund state changed since it was loaded' })
    expect(refreshDelta()).toBe(1)
  })

  it('does not refresh the fleet for a 503-only failure', async () => {
    const { refreshDelta } = await runBulkStopWithBtcOutcome({ statusCode: 503, error: 'Engine unavailable: IPC request timeout' })
    expect(refreshDelta()).toBe(0)
  })

  it('reloads the status snapshot of a failed target even when no status was returned', async () => {
    const { btcReloadDelta } = await runBulkStopWithBtcOutcome({ error: 'Engine rejected the request' })
    await waitFor(() => expect(btcReloadDelta()).toBeGreaterThan(0))
  })
})

describe('bulk Stop for funds with a pending automatic start (#3735)', () => {
  const stopped = startup => ({ ...makeStatus({ isRunning: false, healthMode: 'STOPPED' }), ...(startup ? { startup } : {}) })
  const fleet = [MIXED_FLEET[0], MIXED_FLEET[1], MIXED_FLEET[2]]

  function setup() {
    const rt = fakeRealtime({ shared: true, startConnected: true })
    const statusMap = {
      'BTC-USDC': stopped({ state: 'retrying', error: 'fetch failed', nextRetryAt: 1 }),
      'ETH-USDC': stopped({ state: 'blocked', error: 'API keys not configured', nextRetryAt: null }),
      'SOL-USDC': stopped(),
    }
    const bulkRequests = []
    mockApi([
      ...Object.keys(statusMap).map(pair => `GET /api/coinbase/regime/status?pair=${pair}`),
      'POST /api/regime/bulk',
    ], async (url, options) => {
      if (options?.method !== 'POST') return Response.json({ status: statusMap[new URL(url, 'http://localhost').searchParams.get('pair')] })
      const body = JSON.parse(options.body)
      bulkRequests.push(body)
      for (const t of body.targets) statusMap[t.pair] = stopped()
      return Response.json({
        success: true, action: body.action,
        results: body.targets.map(t => ({ ...t, success: true })),
        summary: { total: body.targets.length, succeeded: body.targets.length, failed: 0 },
      })
    })
    const push = (pair, status) => act(() => { rt.emit('regime:status', { exchange: 'coinbase', pair, status }) })
    return { bulkRequests, statusMap, push }
  }

  const selectAll = async () => {
    await screen.findByText('Start failed, retrying')
    await screen.findByText('Start blocked')
    for (const pair of ['BTC-USDC', 'ETH-USDC', 'SOL-USDC']) fireEvent.click(screen.getByLabelText(`Select Coinbase ${pair}`))
    return screen.getByRole('region', { name: 'Bulk fund actions' })
  }

  it('offers Stop on the card and in the bulk bar, and keeps Start available', async () => {
    const { bulkRequests } = setup()
    render(<OverviewHost initial={fleet} />)
    const bulkBar = await selectAll()
    expect(screen.getAllByRole('button', { name: 'Stop', exact: true })).toHaveLength(2)
    expect(within(bulkBar).getByRole('button', { name: 'Start (3)' })).toBeTruthy()

    fireEvent.click(within(bulkBar).getByRole('button', { name: 'Stop (2)' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Start failed, retrying')).toBeTruthy()
    expect(within(dialog).getByText('Start blocked')).toBeTruthy()
    expect(within(dialog).getByText(/Coinbase \/ SOL-USDC \(already stopped\)/)).toBeTruthy()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop 2 funds' }))
    expect(bulkRequests[0].targets.map(t => t.pair)).toEqual(['BTC-USDC', 'ETH-USDC'])
    await waitFor(() => expect(screen.queryByText('Start blocked')).toBeNull())
    expect(screen.queryByText('Start failed, retrying')).toBeNull()
  })

  it('accepts a fund that changes state while the dialog is open', async () => {
    const { bulkRequests, push } = setup()
    render(<OverviewHost initial={fleet} />)
    const bulkBar = await selectAll()
    fireEvent.click(within(bulkBar).getByRole('button', { name: 'Stop (2)' }))

    push('BTC-USDC', stopped({ state: 'blocked', error: 'refused', nextRetryAt: null }))
    push('ETH-USDC', makeStatus({ isRunning: true }))
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop 2 funds' }))
    expect(bulkRequests[0].targets.map(t => t.pair)).toEqual(['BTC-USDC', 'ETH-USDC'])
  })

  it('drops a fund whose pending start was cancelled while the dialog is open', async () => {
    const { bulkRequests, push } = setup()
    render(<OverviewHost initial={fleet} />)
    const bulkBar = await selectAll()
    fireEvent.click(within(bulkBar).getByRole('button', { name: 'Stop (2)' }))

    push('BTC-USDC', stopped({ state: 'stopped', error: null, nextRetryAt: null }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Stop 1 fund' }))
    expect(bulkRequests[0].targets.map(t => t.pair)).toEqual(['ETH-USDC'])
  })
})
