import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen, waitFor, within, cleanup as unmountRendered } from '@testing-library/react'
import RegimeDashboard from '../src/components/RegimeDashboard'
import ConfigurationSummary from '../src/components/regime/ConfigurationSummary'
import PositionCoverageBanner from '../src/components/regime/PositionCoverageBanner'
import BuysPausedBanner from '../src/components/regime/BuysPausedBanner'
import AuthDeniedBanner from '../src/components/regime/AuthDeniedBanner'
import ReconcileLedgerDrawer from '../src/components/regime/ReconcileLedgerDrawer'
import { FundLedgerHealthContext } from '../src/components/shell/FundLedgerHealthContext'
import useRegimeDashboardData from '../src/components/regime/useRegimeDashboardData'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

const fixture = vi.hoisted(() => ({ status: null, setStatus: vi.fn(), initializeFromCache: vi.fn(), livePrices: [], failingPanel: null, suspendCelestial: null }))
vi.mock('../src/hooks/useChartDataBuffer', () => ({ useChartDataBuffer: () => ({ priceHistory: fixture.livePrices, atrHistory: [], regimeHistory: [], initializeFromCache: fixture.initializeFromCache }) }))
// The dashboard renders outside a Router; keep the real router exports and stub only <Link>.
vi.mock('../src/lib/router', async (importOriginal) => ({
  ...(await importOriginal()),
  Link: ({ children, to, ...props }) => <a href={to} {...props}>{children}</a>,
}))
// Canvas/WebGL/chart engines are separately covered by the browser smoke harness.
vi.mock('../src/components/charts/RegimePriceChart', () => ({ default: () => {
  if (fixture.failingPanel === 'Price chart') throw new Error('Invalid candle data')
  return <div>Price chart</div>
} }))
vi.mock('../src/components/charts/VolatilityChart', () => ({ default: () => <div>Volatility chart</div> }))
vi.mock('../src/components/charts/RegimeTimeline', () => ({ default: () => <div>Regime timeline</div> }))
// Stands in for clicking a body in the 3D scene: one button per body calls onBodySelect.
vi.mock('../src/components/celestial/CelestialVisualization', () => ({ default: ({ celestial, onBodySelect, compact }) => {
  if (fixture.suspendCelestial) throw fixture.suspendCelestial
  if (fixture.failingPanel === 'Celestial visualization') throw new Error('Invalid orbit data')
  return (
    <div data-testid="celestial-visualization" data-compact={String(Boolean(compact))}>
      Celestial visualization
      {onBodySelect && celestial?.bodies?.map(body => (
        <button key={body.id} type="button" onClick={() => onBodySelect(body)}>Select {body.id}</button>
      ))}
    </div>
  )
} }))

function runningStatus() {
  return {
    isRunning: true, entryMode: 'ladder', lifecycle: { lifecycle: 'active' },
    market: { lastPrice: 60000, atr1m: 123, atr5m: 234, vwap: 59900, vwapDistance: 0.5, realizedVol: 1, volBaseline: 0.5 },
    position: { cycleBuys: 3, totalAsset: 0.1, totalCostBasis: 5000, avgCostBasis: 50000, ladderActive: true, lastEntryTime: Date.now() - 5000 },
    regime: { mode: 'HARVEST', since: Date.now() }, health: { mode: 'ACTIVE' },
    risk: { currentDrawdownPercent: 2, isDrawdownPaused: true },
    celestial: { bodiesActive: 2, bodies: [{ id: 'body-1' }, { id: 'body-2' }] },
    ladder: { active: true, pendingOrders: 1, committedUsdc: 250 },
    pendingOrders: [{ orderId: 'ladder-1', type: 'ladder', side: 'buy', size: 0.01, price: 59000, timestamp: Date.now() }],
    placementIntents: [{ id: 'intent-1', needsAttention: true, status: 'unresolved', action: 'entry', side: 'buy', size: 0.01, price: 59000, clientOrderId: 'client-1', createdAt: Date.now(), recoveryHint: 'Check exchange order' }],
    macro: { mode: 'ACCUMULATION', score: 70, emas: { h21: 61000, h50: 62000, h200: 63000, d20: 64000 } },
    fillTimeStats: { count: 5, avgMs: 1200, p50Ms: 1000, p90Ms: 2000, minMs: 500, maxMs: 2500, staleRate: 5 },
    effectiveStaleMs: 10000,
    tpOptimizer: { enabled: true, currentConfig: { tpMinPercent: 1, tpMaxPercent: 2, holdbackRatio: 0.5 } },
    sizeOptimizer: { enabled: true, currentConfig: {} },
  }
}
const config = { productId: 'BTC-USDC', maxCycleBuys: 3, macroEnabled: true, baseSizeUsdc: 100, kFactor: 0.6, minIntervalMs: 60000, maxIntervalMs: 3600000, tpMinPercent: 1, tpMaxPercent: 2, cautionScale: 0.5, trendScale: 0, aggressiveness: 'conservative' }
const presets = { conservative: { kFactor: 0.6 }, moderate: { kFactor: 0.8 }, aggressive: { kFactor: 1 }, maximum: { kFactor: 1.2 } }

// jsdom has no native modal top layer; expose the dialog while exercising its real component.

let socket
beforeEach(() => {
  window.history.replaceState(null, '', '/')
  socket = fakeRealtime({ shared: true, startConnected: true })
  fixture.status = runningStatus()
  mockApi([
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/state?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
    'POST /api/coinbase/regime/reconcile-placement-intent?pair=BTC-USDC',
    'POST /api/coinbase/regime/reset-cycle?pair=BTC-USDC',
    'PUT /api/coinbase/config?pair=BTC-USDC',
  ], async (url, options) => {
    if (options?.method === 'PUT') return { success: true, applied: true, config: { regime: config } }
    if (url.includes('/regime/reset-cycle')) return { success: true, message: 'Buying re-enabled' }
    if (url.includes('/regime/config')) return { config }
    if (url.includes('/regime/status')) return { status: fixture.status }
    if (url.includes('/regime/fills')) return { detailFills: [], fillCount: 0, fillCycleGroups: [] }
    if (url.includes('/candles')) return { candles: [] }
    if (url.includes('/presets/')) return { presets }
    return {}
  })
})
afterEach(() => {
  vi.clearAllMocks()
  fixture.livePrices = []
  fixture.failingPanel = null
  fixture.suspendCelestial = null
})

async function renderDashboard() {
  render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
  await screen.findByRole('heading', { name: 'Position' })
}
const openTab = name => fireEvent.click(screen.getByRole('tab', { name }))

describe('RegimeDashboard panel errors', () => {
  it.each([
    ['Price chart', 'Invalid candle data', 'Celestial visualization'],
    ['Celestial visualization', 'Invalid orbit data', 'Price chart'],
  ])('keeps trading controls mounted when the %s throws', async (panel, message, healthyPanel) => {
    const dashboard = <RegimeDashboard exchange="coinbase" pair="BTC-USDC" />
    const { rerender } = render(dashboard, { onCaughtError: () => {} })
    await screen.findByText(panel)
    const position = screen.getByRole('heading', { name: 'Position', exact: true })
    const openOrders = screen.getByRole('heading', { name: 'Open Orders' })
    const viewOrdersBtn = screen.getByRole('button', { name: /View Orders & Execution/i })

    fixture.failingPanel = panel
    rerender(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)

    const heading = await screen.findByRole('heading', { name: `${panel} unavailable` })
    const alert = heading.closest('[role="alert"]')
    expect(alert).toBeTruthy()
    expect(within(alert).queryByText(message)).toBeNull()
    fireEvent.click(within(alert).getByRole('button', { name: 'Technical details' }))
    expect(within(alert).getByText(message)).toBeTruthy()
    expect(await screen.findByText(healthyPanel)).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Position', exact: true })).toBe(position)
    expect(screen.getByRole('heading', { name: 'Open Orders' })).toBe(openOrders)
    expect(screen.getByRole('button', { name: /View Orders & Execution/i })).toBe(viewOrdersBtn)
  })

  it('keeps the primary CelestialVisualization in full-quality (non-compact) mode', async () => {
    await renderDashboard()
    expect(screen.getByTestId('celestial-visualization').dataset.compact).toBe('false')
  })

  it('renders full CelestialLoadingShell while CelestialVisualization chunk is suspended', async () => {
    const { promise: celestialPromise, resolve: resolveCelestial } = Promise.withResolvers()
    fixture.suspendCelestial = celestialPromise

    await renderDashboard()
    const shell = screen.getByTestId('celestial-loading-shell')
    expect(shell.dataset.compact).toBe('false')
    expect(within(shell).getByTestId('celestial-loading-frame').style.aspectRatio.replace(/\s+/g, '')).toBe('16/10')

    await act(async () => {
      fixture.suspendCelestial = null
      resolveCelestial()
      await Promise.resolve()
    })

    expect(await screen.findByTestId('celestial-visualization')).toBeTruthy()
  })
})

describe('RegimeDashboard progressive paint', () => {
  function deferredFetch(pending) {
    const gates = {}
    const bodies = {
      config: { config }, status: { status: runningStatus() },
      'fills/cycles': { detailFills: [], fillCount: 0, fillCycleGroups: [] },
      'chart-data': {}, presets: { presets },
    }
    mockApi([
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/state?pair=BTC-USDC',
      'GET /api/presets/aggressiveness',
    ], (url) => {
      const key = Object.keys(bodies).find(k => url.includes(k.includes('/') || k === 'chart-data' || k === 'presets' ? `/${k}` : `/regime/${k}`))
      const respond = () => Response.json(bodies[key] ?? {})
      if (!pending.includes(key)) return Promise.resolve(respond())
      const { promise, resolve } = Promise.withResolvers()
      gates[key] = () => resolve(respond())
      return promise
    })
    return gates
  }

  it('hides the size optimizer panel when the engine reports it disabled', async () => {
    fixture.status.sizeOptimizer.enabled = false
    await renderDashboard()
    openTab(/Analytics & Risk/)
    expect(screen.queryByRole('heading', { name: 'Size Auto-Management' })).toBeNull()
  })

  it('paints status and config before fills, chart history and presets resolve', async () => {
    const gates = deferredFetch(['fills/cycles', 'chart-data', 'presets'])
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    await screen.findByRole('heading', { name: 'Position' })
    expect(screen.queryByText('Loading regime engine status...')).toBeNull()
    expect(screen.getByRole('heading', { name: 'Position' })).toBeTruthy()
    // Pending reads show placeholders on Overview and Orders & Execution.
    expect(screen.getByText('Loading price history...')).toBeTruthy()
    expect(screen.queryByText('No open orders')).toBeNull()
    expect(screen.queryByText(/across \d+ cycles?/)).toBeNull()

    openTab(/Orders & Execution/)
    expect(screen.getByText('Loading open orders…')).toBeTruthy()
    expect(screen.getByText('Loading fills…')).toBeTruthy()
    expect(screen.queryByText('No filled orders yet')).toBeNull()

    await act(async () => { gates['fills/cycles']() })
    await waitFor(() => expect(screen.queryByText('Loading fills…')).toBeNull())
    expect(screen.getByText('No filled orders yet')).toBeTruthy()
    expect(screen.queryByText('Loading open orders…')).toBeNull()

    openTab(/Overview/)
    expect(screen.getByText('Loading price history...')).toBeTruthy()

    await act(async () => { gates['chart-data'](); gates.presets() })
    await waitFor(() => expect(screen.queryByText('Loading price history...')).toBeNull())
    expect(screen.getByText('Price chart')).toBeTruthy()
  })

  it('keeps the loading screen until status and config settle', async () => {
    fixture.status = null
    const gates = deferredFetch(['status', 'config'])
    const view = render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    expect(screen.getByText('Loading regime engine status...')).toBeTruthy()
    await act(async () => { gates.config() })
    expect(screen.getByText('Loading regime engine status...')).toBeTruthy()
    await act(async () => { gates.status() })
    await screen.findByRole('heading', { name: 'Position' })
    view.unmount()
  })

  it('lets a socket status snapshot satisfy the gate before the HTTP status read returns', async () => {
    const gates = deferredFetch(['status', 'fills/cycles'])
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    act(() => socket.emit('regime:status', { exchange: 'coinbase', pair: 'BTC-USDC', status: fixture.status }))
    await screen.findByRole('heading', { name: 'Position' })
    openTab(/Orders & Execution/)
    expect(screen.getByText('Loading fills…')).toBeTruthy()
    await act(async () => { gates.status(); gates['fills/cycles']() })
  })

  it('shows a fills error notice, not a loading state, when the first fills read fails', async () => {
    mockApi([
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/state?pair=BTC-USDC',
      'GET /api/presets/aggressiveness',
    ], async (url) => url.includes('/regime/fills')
      ? Response.json({}, { status: 500 })
      : Response.json(url.includes('/regime/config') ? { config } : url.includes('/regime/status') ? { status: fixture.status } : url.includes('/presets/') ? { presets } : {}))
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    await screen.findByRole('heading', { name: 'Position' })
    openTab(/Orders & Execution/)
    await screen.findByText(/Fills unavailable/)
    expect(screen.queryByText('Loading fills…')).toBeNull()
  })
})

describe('PositionCoverageBanner ledger coverage and attention states', () => {
  const checkedAt = Date.UTC(2026, 11, 2, 8, 30)
  const ledger = { net: 0.75, inBodies: 0.875, reserves: 0.125, unmodelled: -0.25, untrackedSold: 0.25 }

  it('shows actionable sweep details and unaccounted fills', () => {
    render(
      <PositionCoverageBanner
        coverage={{ checkedAt, hasLedgerGap: true, ledger }}
        fillDrift={{ fills: 2 }}
        asset="BTC"
        onReconcile={() => {}}
      />,
    )

    const warning = screen.getByText('Position ledger gap (-0.25 BTC unmodelled)').closest('[role="alert"]')
    expect(warning.textContent).toContain('Ledger net 0.75 BTC · In bodies 0.875 BTC · Reserves 0.125 BTC · Untracked sells 0.25 BTC')
    expect(warning.querySelector('time').dateTime).toBe(new Date(checkedAt).toISOString())
    expect(warning.textContent).toContain('2 unaccounted exchange fills')
    expect(within(warning).getByRole('button', { name: 'Reconcile Ledger' })).toBeTruthy()
  })

  it('omits zero sell and fill counts while showing a ledger gap', () => {
    render(
      <PositionCoverageBanner
        coverage={{ checkedAt, hasLedgerGap: true, ledger: { ...ledger, untrackedSold: 0 } }}
        fillDrift={{ fills: 0 }}
        asset="BTC"
        onReconcile={() => {}}
      />,
    )

    expect(screen.getByText(/Position ledger gap/)).toBeTruthy()
    expect(screen.queryByText(/Untracked sells|unaccounted exchange fill/)).toBeNull()
  })

  it('shows the fund\'s own missing fills without a ledger gap, naming the orders and linking Reconcile Ledger', () => {
    render(
      <PositionCoverageBanner
        coverage={{ checkedAt, hasLedgerGap: false, ledger: { ...ledger, unmodelled: 0 } }}
        fillDrift={{
          checkedAt, fills: 3, orders: 3, own: { fills: 2, orders: 2, netAsset: 0.02, usd: 50, orderIds: ['ord-aaa', 'ord-bbb'] }, unknownOrders: 0,
        }}
        asset="BTC"
        onReconcile={() => {}}
      />,
    )

    const banner = screen.getByText('Fills missing from the ledger').closest('[role="alert"]')
    expect(banner.textContent).toContain("2 of this fund's own orders have fills missing from the ledger")
    expect(banner.textContent).toContain('ord-aaa, ord-bbb')
    expect(within(banner).getByRole('button', { name: 'Reconcile Ledger' })).toBeTruthy()
    expect(screen.queryByText(/Position ledger gap/)).toBeNull()
  })

  it('says when the listed own order ids are only part of the total', () => {
    render(
      <PositionCoverageBanner
        coverage={{ checkedAt, hasLedgerGap: false, ledger }}
        fillDrift={{ checkedAt, fills: 30, orders: 30, own: { fills: 30, orders: 30, netAsset: 0.3, usd: 750, orderIds: ['ord-1', 'ord-2'] }, unknownOrders: 0 }}
        asset="BTC"
        onReconcile={() => {}}
      />,
    )

    const banner = screen.getByText('Fills missing from the ledger').closest('[role="alert"]')
    expect(banner.textContent).toContain("30 of this fund's own orders have fills missing from the ledger (showing 2): ord-1, ord-2")
    expect(within(banner).getByRole('button', { name: 'Reconcile Ledger' })).toBeTruthy()
  })

  it('stays quiet for foreign-only drift', () => {
    render(
      <PositionCoverageBanner
        coverage={{ checkedAt, hasLedgerGap: false, ledger }}
        fillDrift={{
          checkedAt, fills: 3, orders: 3, own: { fills: 0, orders: 0, netAsset: 0, usd: 0, orderIds: [] }, unknownOrders: 1,
        }}
        asset="BTC"
        onReconcile={() => {}}
      />,
    )

    expect(screen.queryByText(/missing from the ledger/)).toBeNull()
  })

  it('adds the own-order line to the ledger gap banner', () => {
    render(
      <PositionCoverageBanner
        coverage={{ checkedAt, hasLedgerGap: true, ledger }}
        fillDrift={{ checkedAt, fills: 1, orders: 1, own: { fills: 1, orders: 1, netAsset: 0.01, usd: 25, orderIds: ['ord-only'] }, unknownOrders: 0 }}
        asset="BTC"
        onReconcile={() => {}}
      />,
    )

    const banner = screen.getByText('Position ledger gap (-0.25 BTC unmodelled)').closest('[role="alert"]')
    expect(banner.textContent).toContain("1 of this fund's own order has fills missing from the ledger: ord-only")
  })

  it('shows manual trades attention when pending manual trades exist without a ledger gap', () => {
    render(
      <PositionCoverageBanner
        coverage={{ checkedAt, hasLedgerGap: false, ledger: { ...ledger, unmodelled: 0 } }}
        fillDrift={{ fills: 0 }}
        manualTradesAttentionCount={2}
        asset="BTC"
        onReconcile={() => {}}
      />,
    )

    const banner = screen.getByText('Manual trades need attention').closest('[role="alert"]')
    expect(banner.textContent).toContain('2 manual trades need attention.')
    expect(within(banner).getByRole('button', { name: 'Reconcile Ledger' })).toBeTruthy()
  })

  it.each([undefined, null, { ledger }, { hasLedgerGap: false, ledger: { ...ledger, unmodelled: 0.00001 } }])(
    'stays quiet with unaccounted fills and coverage %j',
    (coverage) => {
      render(
        <PositionCoverageBanner
          coverage={coverage}
          fillDrift={{ fills: 2 }}
          asset="BTC"
          onReconcile={() => {}}
        />,
      )

      expect(screen.queryByText(/Position ledger gap|unaccounted exchange fill/)).toBeNull()
    },
  )
})

describe('RegimeDashboard behavior pin', () => {
  it('shows the resting entry timeout and falls back to the effective global timeout', async () => {
    await renderDashboard()
    openTab(/Analytics & Risk/)
    expect(screen.getByText(/Timeout: 10\.0s/)).toBeTruthy()

    unmountRendered()
    window.history.replaceState(null, '', '/')
    await act(async () => {}) // let the unmounted fund's status entry go before reading anew
    fixture.status = { ...fixture.status, pendingEntryStaleMs: 600000 }
    await renderDashboard()
    openTab(/Analytics & Risk/)
    expect(screen.getByText(/Timeout: 600\.0s/)).toBeTruthy()
    expect(screen.getByText('(resting entry)')).toBeTruthy()
  })

  it('shows the minimum buy and daily buy lines from the status entry gate', async () => {
    fixture.status.entryGate = {
      minimumBuy: { dueAt: Date.now() - 1, shortfallUsdc: 58, hold: null },
      dailyBuy: { heldUsdc: 1900, limitUsdc: 5000, reached: false },
    }
    await renderDashboard()
    expect(screen.getByText('Minimum buy: $58 due now')).toBeTruthy()
    expect(screen.getByText('Bought in 24h, unsold: $1,900 of $5,000')).toBeTruthy()
  })

  it('keeps cancellation available for live rungs when entry mode returns to reactive', async () => {
    fixture.status.entryMode = 'reactive'
    await renderDashboard()
    openTab(/Orders & Execution/)
    expect(screen.getByRole('button', { name: /Cancel Ladder/ })).toBeTruthy()
  })

  it('renders the running fund sections across Overview, Orders & Execution, and Analytics & Risk tabs', async () => {
    await renderDashboard()
    for (const heading of ['Position', 'Configuration Summary', 'Open Orders']) {
      expect(screen.getByRole('heading', { name: heading })).toBeTruthy()
    }
    for (const value of ['Entry Status', 'HARVEST', 'LADDER', '1 order ($250.00)', 'New buys paused — cycle buy-limit reached (3/3)', '2 active / 0 completed']) {
      expect(screen.getAllByText(value, { exact: false }).length).toBeGreaterThan(0)
    }
    // Overview shows compact Open Orders summary strip instead of duplicating the full table
    // (runningStatus has 2 uncovered celestial bodies and no status:'open' orders).
    expect(screen.getByText('2 bodies without a sell order')).toBeTruthy()
    expect(screen.queryByText('No open orders')).toBeNull()
    expect(screen.queryByText('1 open order')).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'Filter open orders by ID' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Reset cycle & resume buying' })).toBeTruthy()

    // Clicking the compact summary strip button opens Orders & Execution
    fireEvent.click(screen.getByRole('button', { name: /View Orders & Execution/i }))
    const collapseAll = screen.getByRole('button', { name: 'Collapse All (2)' })
    expect(collapseAll.className).toContain('min-h-11')
    expect(collapseAll.parentElement.className).toContain('flex-wrap')
    expect(screen.getByRole('heading', { name: 'Unresolved Placements (1)' })).toBeTruthy()
    expect(screen.getByText('Check exchange order', { exact: false })).toBeTruthy()

    openTab(/Analytics & Risk/)
    for (const heading of ['Volatility', 'TP Auto-Management', 'Size Auto-Management', 'Fill Time Stats (7d)', 'Risk Limits', 'Macro Regime']) {
      expect(screen.getByRole('heading', { name: heading })).toBeTruthy()
    }
    for (const value of ['$123.00', '1.2s']) {
      expect(screen.getAllByText(value, { exact: false }).length).toBeGreaterThan(0)
    }
  })

  // Issue #3080: clicking a celestial body filters Open Orders to its take-profit.
  it('filters Open Orders to a clicked body\'s take-profit and opens Orders & Execution', async () => {
    fixture.status.celestial = {
      bodiesActive: 2,
      bodies: [
        { id: 'body-1', tier: 'moon', tpOrderId: 'tp-order-aaa', tpPrice: 61000, avgPrice: 59000, assetQty: 0.01, costBasis: 590 },
        { id: 'body-2', tier: 'satellite', tpOrderId: 'tp-order-bbb', tpPrice: 62000, avgPrice: 60000, assetQty: 0.01, costBasis: 600 },
      ],
    }
    fixture.status.pendingOrders = [
      ...fixture.status.pendingOrders,
      { orderId: 'tp-order-aaa', type: 'body_tp', side: 'sell', status: 'open', size: 0.009, price: 61000, bodyId: 'body-1' },
      { orderId: 'tp-order-bbb', type: 'body_tp', side: 'sell', status: 'open', size: 0.009, price: 62000, bodyId: 'body-2' },
    ]
    await renderDashboard()

    fireEvent.click(screen.getByRole('button', { name: 'Select body-1' }))
    const filter = screen.getByRole('textbox', { name: 'Filter open orders by ID' })
    expect(filter.value).toBe('tp-order-aaa')
    expect(screen.getByText('tp-order-aaa')).toBeTruthy()
    expect(screen.queryByText('tp-order-bbb')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Clear order ID filter' }))
    expect(filter.value).toBe('')
    expect(screen.getByText('tp-order-bbb')).toBeTruthy()
  })

  it('renders a top-level drawdown pause banner across all tabs with Resume modal and Risk settings link', async () => {
    await renderDashboard()

    // Visible on Overview tab above WorkspaceTabs
    expect(screen.getByText(/Drawdown pause active — new buys halted/)).toBeTruthy()
    const riskLinks = screen.getAllByRole('link', { name: 'Risk settings' })
    expect(riskLinks.length).toBeGreaterThanOrEqual(2) // DrawdownPausedBanner + ConfigurationSummary
    for (const link of riskLinks) {
      expect(link.getAttribute('href')).toBe('/coinbase/BTC-USDC/config?tab=risk')
    }

    // Clicking Resume opens the confirmation dialog (never window.confirm)
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
    expect(screen.getByRole('dialog', { name: 'Resume from Drawdown Pause' })).toBeTruthy()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))

    // Still visible on Orders & Execution and Analytics & Risk tabs
    openTab(/Orders & Execution/)
    expect(screen.getByText(/Drawdown pause active — new buys halted/)).toBeTruthy()

    openTab(/Analytics & Risk/)
    expect(screen.getByText(/Drawdown pause active — new buys halted/)).toBeTruthy()
    const riskPanel = screen.getByRole('heading', { name: 'Risk Limits' }).closest('.bg-gray-800')
    expect(within(riskPanel).getByRole('link', { name: 'Risk settings' }).getAttribute('href')).toBe('/coinbase/BTC-USDC/config?tab=risk')
  })

  it('confirms a placement adoption before dispatch and preserves its fund payload', async () => {
    await renderDashboard()
    openTab(/Orders & Execution/)
    fireEvent.click(screen.getByRole('button', { name: 'Adopt', exact: true }))
    const dialog = screen.getByRole('dialog')
    expect(fetch.mock.calls.some(([url]) => url.includes('reconcile-placement-intent'))).toBe(false)
    fireEvent.click(within(dialog).getByRole('button', { name: /adopt/i }))
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.includes('reconcile-placement-intent'))).toBe(true))
    const [url, options] = fetch.mock.calls.find(([url]) => url.includes('reconcile-placement-intent'))
    expect(url).toBe('/api/coinbase/regime/reconcile-placement-intent?pair=BTC-USDC')
    expect(JSON.parse(options.body)).toEqual({ intentId: 'intent-1', action: 'adopt' })
  })

  it('renders ConfigurationSummary as a read-only summary linking to the fund config route', async () => {
    await renderDashboard()
    expect(screen.getByRole('heading', { name: 'Configuration Summary' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Edit configuration' }).getAttribute('href')).toBe('/coinbase/BTC-USDC/config')
    expect(screen.queryByRole('button', { name: /Apply Moderate/ })).toBeNull()
  })

  it('resumes buying from the buys-paused banner with one POST and no confirmation dialog', async () => {
    await renderDashboard()
    fireEvent.click(screen.getByRole('button', { name: 'Reset cycle & resume buying' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.includes('/regime/reset-cycle'))).toBe(true))
    const posts = fetch.mock.calls.filter(([url, options]) => url.includes('/regime/reset-cycle') && options?.method === 'POST')
    expect(posts).toHaveLength(1)
  })

  it('keeps the reset-cycle action hidden for a draining fund', async () => {
    fixture.status.lifecycle.lifecycle = 'draining'
    await renderDashboard()
    expect(screen.getByText(/New buys paused/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Reset cycle & resume buying' })).toBeNull()
  })

  it('renders the recommendation panel with the depression breakdown and its apply action', async () => {
    fixture.status.aggressiveness = {
      active: true, inactiveReason: null, currentLevel: 'conservative', used: 0.3, autoFollow: false, lastError: null,
      pacing: { enabled: false, multiplier: 1, ladderShare: 1 }, advisory: null,
      recommendation: { level: 'moderate', reason: 'Moderate: 2 of 3 long-term trend signals are up', votes: { priceAbove200: true, sma50Above200: true, sma200Rising: false }, distancePct: 4.2 },
    }
    fixture.status.macro.longTermBias = {
      ready: true, score: 0.7, sampleSize: 90,
      cache: { health: 'full', coveragePct: 100, lookbackDays: 90 },
      components: { percentile: { weight: 0.6, score: 0.8 }, drawdown: { weight: 0.3, score: 0.5, drawdownPct: 10 }, zscore: { weight: 0.1, score: 0.4, zscore: -1 } },
    }
    await renderDashboard()
    openTab(/Analytics & Risk/)
    expect(screen.getByRole('heading', { name: /Recommended Aggressiveness/ })).toBeTruthy()
    expect(screen.getByText('Percentile of range (60%)')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Apply Suggested (Moderate)' }))
    await waitFor(() => expect(fetch.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(true))
    const [, options] = fetch.mock.calls.find(([, options]) => options?.method === 'PUT')
    expect(JSON.parse(options.body)).toEqual({ regime: { aggressiveness: 'moderate', kFactor: 0.8 } })
  })

  it('renders a dry-run dashboard without live placement intents', async () => {
    fixture.status.isDryRun = true
    await renderDashboard()
    openTab(/Orders & Execution/)
    expect(screen.queryByRole('heading', { name: 'Optimal TP Analysis' })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Unresolved Placements (1)' })).toBeNull()
  })
})


describe('RegimeDashboard failed reads', () => {
  it('shows 504 errors instead of stopped/empty claims and retries only failed reads', async () => {
    const goodFetch = fetch
    fixture.status = null
    let failing = true
    mockApi([
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/state?pair=BTC-USDC',
      'GET /api/presets/aggressiveness',
    ], async (...args) => {
      if (failing && /regime\/(status|fills)/.test(args[0])) return new Response(null, { status: 504 })
      return goodFetch(...args)
    })
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.getByText('Fills unavailable.')).toBeTruthy()
    expect(screen.queryByText(/Regime Engine is not running/)).toBeNull()
    expect(screen.queryByText('No filled orders yet')).toBeNull()
    const initialCount = fetch.mock.calls.length
    fixture.status = runningStatus()
    failing = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry', exact: true }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry', exact: true })).toBeNull())
    expect(fetch.mock.calls.slice(initialCount).map(([url]) => url)).toEqual([
      '/api/coinbase/regime/status?pair=BTC-USDC',
      '/api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    ])
    openTab(/Orders & Execution/)
    expect(screen.getByText('No filled orders yet')).toBeTruthy()
  })

  it('reports rejected status and configuration reads independently', async () => {
    const goodFetch = fetch
    fixture.status = null
    mockApi([
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/state?pair=BTC-USDC',
      'GET /api/presets/aggressiveness',
    ], async (...args) => {
      if (/regime\/(status|config)/.test(args[0])) throw new Error('offline')
      return goodFetch(...args)
    })
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    const banner = await screen.findByRole('alert')
    expect(banner.textContent).toContain('offline')
    expect(banner.textContent).toContain('Configuration request failed')
    expect(screen.queryByText(/Regime Engine is not running/)).toBeNull()
  })

  it('retries failed configuration and fills reads until they succeed, then clears the error', async () => {
    const goodFetch = fetch
    let failing = true
    const reads = { config: 0, fills: 0 }
    mockApi([
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/state?pair=BTC-USDC',
      'GET /api/presets/aggressiveness',
    ], async (...args) => {
      const name = /regime\/(config|fills)/.exec(args[0])?.[1]
      if (name) reads[name] += 1
      if (name && failing) throw new Error('offline')
      return goodFetch(...args)
    })
    vi.useFakeTimers()
    try {
      const { result } = renderHook(() => useRegimeDashboardData('coinbase', 'BTC-USDC', '?pair=BTC-USDC'))
      await act(() => vi.advanceTimersByTimeAsync(1_000))
      expect(result.current.error).toBe('Configuration request failed. Fills request failed')
      expect(reads).toEqual({ config: 1, fills: 1 })

      await act(() => vi.advanceTimersByTimeAsync(15_000))
      expect(reads).toEqual({ config: 2, fills: 2 })
      expect(result.current.error).toBe('Configuration request failed. Fills request failed')

      failing = false
      await act(() => vi.advanceTimersByTimeAsync(15_000))
      expect(result.current.error).toBe('')
      await act(() => vi.advanceTimersByTimeAsync(60_000))
      expect(reads).toEqual({ config: 3, fills: 3 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('refreshes fills conditionally after accepting a full snapshot for the fund', async () => {
    const first = { revision: 'ledger+1/2', detailFills: [{ orderId: 'buy-1' }] }
    const changed = { revision: 'ledger-2', detailFills: [{ orderId: 'buy-2' }] }
    const switched = { revision: 'ledger-3', detailFills: [] }
    let reply = new Response(null, { status: 504 })
    const { fetch } = mockApi({
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC': {},
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60': {},
      'GET /api/coinbase/regime/config?pair=BTC-USDC': { config },
      'GET /api/coinbase/regime/status?pair=BTC-USDC': {},
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC': first,
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC&revision=ledger%2B1%2F2': () => reply,
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC&revision=ledger-2': { unchanged: true, revision: changed.revision },
      'GET /api/coinbase/regime/chart-data?pair=ETH-USDC': {},
      'GET /api/coinbase/candles?pair=ETH-USDC&granularity=ONE_MINUTE&limit=60': {},
      'GET /api/coinbase/regime/config?pair=ETH-USDC': { config },
      'GET /api/coinbase/regime/status?pair=ETH-USDC': {},
      'GET /api/coinbase/regime/fills/cycles?pair=ETH-USDC': switched,
      'GET /api/presets/aggressiveness': { presets },
    })
    const { result, rerender } = renderHook(
      ({ pair }) => useRegimeDashboardData('coinbase', pair, `?pair=${pair}`),
      { initialProps: { pair: 'BTC-USDC' } },
    )
    await waitFor(() => expect(result.current.fillAggregates).toEqual(first))
    const { fillAggregates, liveFills } = result.current

    await act(async () => { expect(await result.current.fetchFills()).toBe(false) })
    expect(result.current.fillsUnavailable).toBe(true)
    reply = { unchanged: true, revision: first.revision }
    await act(async () => { expect(await result.current.fetchFills()).toBe(true) })
    expect(result.current.fillsLoading).toBe(false)
    expect(result.current.fillsUnavailable).toBe(false)
    expect(result.current.fillAggregates).toBe(fillAggregates)
    expect(result.current.liveFills).toBe(liveFills)

    reply = changed
    await act(async () => { expect(await result.current.fetchFills()).toBe(true) })
    expect(result.current.fillAggregates).toEqual(changed)
    expect(result.current.liveFills).toEqual(changed.detailFills)
    await act(async () => { expect(await result.current.fetchFills()).toBe(true) })
    expect(fetch.mock.calls.at(-1)[0]).toBe('/api/coinbase/regime/fills/cycles?pair=BTC-USDC&revision=ledger-2')

    rerender({ pair: 'ETH-USDC' })
    await waitFor(() => expect(result.current.fillAggregates).toEqual(switched))
    expect(result.current.liveFills).toEqual(switched.detailFills)
  })

  it('retains last good snapshots, marks stale and reports fills failure to callers', async () => {
    fixture.status = null
    const snapshot = runningStatus()
    const fills = [{ orderId: 'buy-1', side: 'buy', size: 0.01, price: 50000 }]
    let failing = false
    mockApi([
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/presets/aggressiveness',
    ], async url => {
      if (failing) return new Response(null, { status: 504 })
      return Response.json(url.includes('/status') ? { status: snapshot }
        : url.includes('/config') ? { config } : url.includes('/fills') ? { detailFills: fills, fillCount: fills.length, fillCycleGroups: [] } : {})
    })
    const { result } = renderHook(() => useRegimeDashboardData('coinbase', 'BTC-USDC', '?pair=BTC-USDC'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    failing = true
    let fillsSuccess
    await act(async () => {
      await Promise.all([result.current.fetchStatus(), result.current.fetchConfig()])
      fillsSuccess = await result.current.fetchFills()
    })
    expect(fillsSuccess).toBe(false)
    expect(result.current.status).toMatchObject({ isRunning: true, market: { ...snapshot.market, stale: true }, position: snapshot.position })
    expect(result.current.config).toEqual(config)
    expect(result.current.liveFills).toEqual(fills)
    expect(result.current.fillAggregates.detailFills).toEqual(fills)
    expect(result.current.fillAggregates.fillCount).toBe(1)
    expect(result.current.stale).toBe(true)
    expect(result.current.fillsUnavailable).toBe(true)
    failing = false
    await act(async () => { await result.current.retry() })
    expect(result.current.error).toBe('')
    expect(result.current.stale).toBe(false)
  })
})

describe('RegimeDashboard recalculate apply', () => {
  it('re-reads fills after Apply even when the fill marker is unchanged', async () => {
    mockApi([
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/state?pair=BTC-USDC',
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'GET /api/presets/aggressiveness',
      'POST /api/coinbase/regime/recalculate?pair=BTC-USDC',
    ], async (url, init) => {
      if (init?.method === 'POST') return { success: true, orphansFixed: 2, changes: {}, cycleDetails: [] }
      if (url.includes('/regime/config')) return { config }
      if (url.includes('/regime/status')) return { status: fixture.status }
      if (url.includes('/regime/fills')) return { detailFills: [], fillCount: 0, fillCycleGroups: [] }
      if (url.includes('/regime/manual-trades')) return { success: true, trades: [] }
      if (url.includes('/presets/')) return { presets }
      return {}
    })
    const listeners = new Set()
    const contextValue = {
      registerFillsRefresh: (fn) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    }
    render(
      <FundLedgerHealthContext value={contextValue}>
        <RegimeDashboard exchange="coinbase" pair="BTC-USDC" />
        <ReconcileLedgerDrawer
          open
          onClose={() => {}}
          exchange="coinbase"
          pair="BTC-USDC"
          asset="BTC"
          quoteCurrency="USDC"
          fetchFills={() => { listeners.forEach(fn => fn()) }}
        />
      </FundLedgerHealthContext>,
    )
    await screen.findByRole('heading', { name: 'Position' })
    openTab(/Orders & Execution/)
    const fillReads = () => fetch.mock.calls.filter(([url]) => String(url).includes('/regime/fills/cycles')).length

    fireEvent.click(screen.getByRole('button', { name: 'Recalculate from Fills' }))
    const apply = await screen.findByRole('button', { name: 'Apply Changes' })
    const readsBeforeApply = fillReads()
    fireEvent.click(apply)
    await waitFor(() => expect(fillReads()).toBeGreaterThan(readsBeforeApply))
  })
})

describe('RegimeDashboard recalculate preview rows (issue #2603)', () => {
  it('shows a body-owned cycle with its buys and non-zero P&L', async () => {
    mockApi([
      'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
      'POST /api/coinbase/regime/recalculate?pair=BTC-USDC',
    ], async (url, init) => {
      if (init?.method === 'POST') {
        return {
          success: true, applied: false, orphansFixed: 0,
          changes: { realizedPnL: { before: 0, after: 12.5 } },
          cycleDetails: [{ cycleId: 'cycle-1', buys: 2, sells: 1, pnl: 12.5, holdbackAsset: 0.0005 }],
        }
      }
      if (url.includes('/regime/manual-trades')) return { success: true, trades: [] }
      return {}
    })
    render(
      <ReconcileLedgerDrawer
        open
        onClose={() => {}}
        exchange="coinbase"
        pair="BTC-USDC"
        asset="BTC"
        quoteCurrency="USDC"
      />,
    )

    fireEvent.click(await screen.findByRole('button', { name: 'Recalculate from Fills' }))
    await screen.findByRole('button', { name: 'Apply Changes' })

    const row = screen.getByText(/#1 - 2 buys/)
    expect(row.textContent).toContain('P&L: $12.50')
    expect(row.textContent).toContain('holdback: 0.00050000')
  })
})

describe('RegimeDashboard cumulative P&L card', () => {
  const routes = [
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/state?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
  ]
  const serve = (fills) => mockApi(routes, async (url) => {
    if (url.includes('/regime/fills')) return typeof fills === 'function' ? fills() : Response.json(fills)
    return Response.json(url.includes('/regime/config') ? { config } : url.includes('/regime/status') ? { status: fixture.status } : url.includes('/presets/') ? { presets } : {})
  })
  const card = () => screen.getByRole('heading', { name: 'Cumulative P&L' }).closest('.bg-gray-800')

  it('plots the server pnlPoints for a live fund with the entries caption and truncation note', async () => {
    serve({
      detailFills: [], fillCount: 0, fillCycleGroups: [], buyOrderCount: 7, sellOrderCount: 2, pnlPointsTruncated: true,
      pnlPoints: [{ timestamp: 1_700_000_000_000, pnl: 12.5, cumulative: 12.5 }, { timestamp: 1_700_000_600_000, pnl: 30, cumulative: 42.5 }],
    })
    await renderDashboard()
    openTab(/Analytics & Risk/)
    await waitFor(() => expect(within(card()).getByText('7 entries · 2 TPs filled')).toBeTruthy())
    expect(within(card()).getByText('Chart samples historical sells; cumulative total includes every sell.')).toBeTruthy()
    expect(within(card()).getByRole('img', { name: /Cumulative P&L line chart, 2 points/ })).toBeTruthy()
    expect(within(card()).getByText('Total: $42.50')).toBeTruthy()
  })

  it('derives a dry-run fund from the simulated fills and counts distinct orders per side', async () => {
    fixture.status.isDryRun = true
    fixture.status.dryRun = {
      filledOrders: [
        { orderId: 'b1', side: 'buy', timestamp: 1000 },
        { orderId: 'b1', side: 'buy', timestamp: 1001 },
        { orderId: 'b2', side: 'buy', timestamp: 1100 },
        { orderId: 's1', side: 'sell', timestamp: 2000, pnl: 4 },
        { orderId: 'b3', side: 'buy', timestamp: 3000 },
        { orderId: 's2', side: 'sell', timestamp: 4000, pnl: -1.5 },
      ],
    }
    serve({ detailFills: [], fillCount: 0, fillCycleGroups: [], buyOrderCount: 99, sellOrderCount: 99, pnlPoints: [], pnlPointsTruncated: true })
    await renderDashboard()
    openTab(/Analytics & Risk/)
    expect(within(card()).getByText('3 entries · 2 TPs filled')).toBeTruthy()
    expect(within(card()).getByRole('img', { name: /Cumulative P&L line chart, 2 points/ })).toBeTruthy()
    expect(within(card()).getByText('Total: $2.50')).toBeTruthy()
    expect(within(card()).queryByText(/Chart samples historical sells/)).toBeNull()
  })

  it('shows a placeholder during the first fills read, then an unavailable line when it fails', async () => {
    let fail
    serve(() => {
      const { promise, resolve } = Promise.withResolvers()
      fail = () => resolve(Response.json({}, { status: 500 }))
      return promise
    })
    await renderDashboard()
    openTab(/Analytics & Risk/)
    expect(screen.getByText('Loading cumulative P&L...')).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Cumulative P&L' })).toBeNull()
    await act(async () => { fail() })
    await waitFor(() => expect(within(card()).getByText('Cumulative P&L unavailable.')).toBeTruthy())
    expect(within(card()).queryByRole('img')).toBeNull()
    expect(within(card()).queryByText(/entries/)).toBeNull()
  })

  it('renders the ATR for a sub-dollar pair with its magnitude precision', async () => {
    fixture.status.market = { ...fixture.status.market, lastPrice: 0.0859, atr1m: 0.00234 }
    await renderDashboard()
    openTab(/Analytics & Risk/)
    expect(screen.getAllByText('$0.00234').length).toBeGreaterThan(0)
  })
})

describe('RegimeDashboard candle backfill', () => {
  const candlesRoute = 'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60'
  const serveCandles = (candles) => mockApi([
    'GET /api/coinbase/keys',
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    candlesRoute,
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/state?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
  ], async (url) => {
    if (url.includes('/candles')) return typeof candles === 'function' ? candles() : Response.json({ candles })
    return Response.json(url.includes('/regime/config') ? { config } : url.includes('/regime/status') ? { status: fixture.status } : url.includes('/regime/fills') ? { detailFills: [] } : url.includes('/presets/') ? { presets } : {})
  })
  const candle = (timestamp, close) => ({ timestamp, open: String(close), high: String(close + 1), low: String(close - 1), close: String(close) })

  it('prepends only candles older than the live buffer and keeps the series sorted', async () => {
    fixture.livePrices = [{ timestamp: 3000, price: 30 }, { timestamp: 4000, price: 40 }]
    // Newest first, as the exchange returns them; 3500 overlaps the live window.
    serveCandles([candle(3500, 35), candle(2000, 20), candle(1000, 10)])
    const { result } = renderHook(() => useRegimeDashboardData('coinbase', 'BTC-USDC', '?pair=BTC-USDC'))
    await waitFor(() => expect(result.current.priceHistory.map(point => point.timestamp)).toEqual([1000, 2000, 3000, 4000]))
    expect(result.current.priceHistory.map(point => point.price)).toEqual([10, 20, 30, 40])
  })

  it('backfills a stopped fund with no live points from candles alone', async () => {
    serveCandles([candle(2000, 20), candle(1000, 10)])
    const { result } = renderHook(() => useRegimeDashboardData('coinbase', 'BTC-USDC', '?pair=BTC-USDC'))
    await waitFor(() => expect(result.current.priceHistory.map(point => point.price)).toEqual([10, 20]))
  })

  it('ignores a failed or hanging candle read without holding back chartLoading', async () => {
    fixture.livePrices = [{ timestamp: 3000, price: 30 }]
    serveCandles(() => new Promise(() => {}))
    const { result } = renderHook(() => useRegimeDashboardData('coinbase', 'BTC-USDC', '?pair=BTC-USDC'))
    await waitFor(() => expect(result.current.chartLoading).toBe(false))
    expect(result.current.priceHistory).toBe(fixture.livePrices)
    expect(result.current.error).toBe('')
  })

  it('shows the candle history under the empty state of a stopped fund with no price or position', async () => {
    fixture.status = { isRunning: false, lifecycle: { lifecycle: 'active' }, market: {}, position: {} }
    serveCandles([candle(2000, 20), candle(1000, 10)])
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    expect(await screen.findByText('Regime Engine is not running')).toBeTruthy()
    expect(await screen.findByText('Price chart')).toBeTruthy()
  })

  it('keeps the empty state chart-free when there is no candle history', async () => {
    fixture.status = { isRunning: false, lifecycle: { lifecycle: 'active' }, market: {}, position: {} }
    serveCandles(() => Response.json({}, { status: 500 }))
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    expect(await screen.findByText('Regime Engine is not running')).toBeTruthy()
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).includes('/candles'))).toBe(true))
    expect(screen.queryByText('Price chart')).toBeNull()
  })

  it('shows no banner when the candle read fails', async () => {
    fixture.status.risk = { ...fixture.status.risk, isDrawdownPaused: false }
    fixture.status.position = { ...fixture.status.position, cycleBuys: 0 }
    serveCandles(() => Response.json({}, { status: 500 }))
    await renderDashboard()
    await waitFor(() => expect(screen.queryByText('Loading price history...')).toBeNull())
    expect(screen.queryByText(/Price history unavailable/)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('ConfigurationSummary formatting guards', () => {
  it('renders em-dash instead of NaNs/NaNm when intervals are missing and omits $ for non-USD quote pairs', () => {
    render(<ConfigurationSummary config={{ baseSizeUsdc: 50, kFactor: 0.6, entryOffsetBps: 5, cautionScale: 0.5, trendScale: 0, maxCycleBuys: 3 }} quoteCurrency="EUR" />)
    expect(document.body.textContent).not.toContain('NaN')
    expect(screen.getByText('50 EUR')).toBeTruthy()
    expect(screen.queryByText('$50')).toBeNull()
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(3)
  })
})

describe('RegimeDashboard LivePriceTicker initial load', () => {
  it('does not flash ▲ on initial fund load and only shows direction after a real price move', async () => {
    await renderDashboard()
    expect(screen.queryByText('▲')).toBeNull()
    expect(screen.queryByText('▼')).toBeNull()

    act(() => {
      socket.emit('regime:status', {
        exchange: 'coinbase',
        pair: 'BTC-USDC',
        status: { ...fixture.status, market: { ...fixture.status.market, lastPrice: 60500 } },
      })
    })
    expect(await screen.findByText('▲')).toBeTruthy()
  })
})

describe('RegimeDashboard EmptyRegimeState setup checklist', () => {
  const serveEmptyFund = ({ isDryRun = false, keysReply = () => Response.json({ configured: false }) } = {}) => {
    fixture.status = { isRunning: false, isDryRun, lifecycle: { lifecycle: 'active' }, market: {}, position: {} }
    mockApi([
      'GET /api/coinbase/keys',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/state?pair=BTC-USDC',
      'GET /api/presets/aggressiveness',
    ], async (url) => {
      if (url === '/api/coinbase/keys') return keysReply()
      if (url.includes('/regime/config')) return Response.json({ config })
      if (url.includes('/regime/status')) return Response.json({ status: fixture.status })
      if (url.includes('/regime/fills')) return Response.json({ detailFills: [], fillCount: 0, fillCycleGroups: [] })
      if (url.includes('/presets/')) return Response.json({ presets })
      return Response.json({})
    })
  }

  it('shows key status, Exchange Keys and Config return links, and an inline Start button for dry-run funds', async () => {
    const onStart = vi.fn()
    serveEmptyFund({ isDryRun: true, keysReply: () => Response.json({ configured: true }) })
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" onStart={onStart} />)

    const checklist = await screen.findByRole('region', { name: 'Fund setup checklist' })
    expect(within(checklist).getByText('Regime Engine is not running')).toBeTruthy()
    expect(within(checklist).getByText(/Dry-run mode is enabled.*Press Start below/)).toBeTruthy()
    expect(await within(checklist).findByText('Configured')).toBeTruthy()
    expect(within(checklist).getByRole('link', { name: 'Exchange Keys' }).getAttribute('href')).toBe('/keys/coinbase?returnTo=%2Fcoinbase%2FBTC-USDC&setup=1')
    expect(within(checklist).getByRole('link', { name: 'Config' }).getAttribute('href')).toBe('/coinbase/BTC-USDC/config?returnTo=%2Fcoinbase%2FBTC-USDC&setup=1')

    fireEvent.click(within(checklist).getByRole('button', { name: 'Start' }))
    expect(onStart).toHaveBeenCalledTimes(1)
  })

  it('says a dry-run fund needs API keys before it can start', async () => {
    serveEmptyFund({ isDryRun: true })
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" onStart={vi.fn()} />)

    const checklist = await screen.findByRole('region', { name: 'Fund setup checklist' })
    expect(await within(checklist).findByText('Not configured')).toBeTruthy()
    expect(within(checklist).getByText('Add coinbase API keys before starting this fund, including in dry-run mode.')).toBeTruthy()
  })

  it('degrades gracefully when GET /api/:exchange/keys fails and still shows Exchange Keys and Start', async () => {
    const onStart = vi.fn()
    serveEmptyFund({ isDryRun: false, keysReply: () => Response.json({ error: 'boom' }, { status: 500 }) })
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" onStart={onStart} />)

    const checklist = await screen.findByRole('region', { name: 'Fund setup checklist' })
    expect(await within(checklist).findByText('Status unavailable')).toBeTruthy()
    expect(within(checklist).getByRole('link', { name: 'Exchange Keys' }).getAttribute('href')).toBe('/keys/coinbase?returnTo=%2Fcoinbase%2FBTC-USDC&setup=1')
    expect(within(checklist).getByRole('link', { name: 'Config' }).getAttribute('href')).toBe('/coinbase/BTC-USDC/config?returnTo=%2Fcoinbase%2FBTC-USDC&setup=1')

    fireEvent.click(within(checklist).getByRole('button', { name: 'Start' }))
    expect(onStart).toHaveBeenCalledTimes(1)
  })

  it('keeps EmptyRegimeState visible when live market.lastPrice arrives and lets operators toggle live market view', async () => {
    serveEmptyFund({ isDryRun: true, keysReply: () => Response.json({ configured: true }) })
    fixture.status = {
      isRunning: false,
      isDryRun: true,
      lifecycle: { lifecycle: 'active' },
      market: { lastPrice: 95250 },
      position: {},
    }
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" onStart={vi.fn()} />)

    const checklist = await screen.findByRole('region', { name: 'Fund setup checklist' })
    expect(within(checklist).getByText('Regime Engine is not running')).toBeTruthy()

    // Dismissing reveals live market dashboard with a way back to the checklist
    fireEvent.click(within(checklist).getByRole('button', { name: 'Inspect live market data' }))
    expect(screen.queryByRole('region', { name: 'Fund setup checklist' })).toBeNull()
    expect(await screen.findByRole('heading', { name: 'Position' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Show setup checklist' }))
    expect(await screen.findByRole('region', { name: 'Fund setup checklist' })).toBeTruthy()
  })
})

describe('RegimeDashboard open-orders search filter UX', () => {
  it('shows EmptyState on zero matches, supports inline and EmptyState clear buttons, and resets on tab switch', async () => {
    const pendingOrder = {
      orderId: 'entry-order-123',
      type: 'entry',
      status: 'open',
      size: 0.01,
      price: 50000,
      placedAt: Date.now() - 60_000,
    }
    const status = {
      isRunning: true,
      isDryRun: true,
      market: { lastPrice: 51000, atr1m: 100 },
      position: { totalAsset: 0.01, totalCostBasis: 500, realizedPnL: 0, anchorPrice: 50000 },
      regime: { mode: 'HARVEST' },
      health: { mode: 'ACTIVE' },
      dryRunState: {
        pendingOrders: [pendingOrder],
        filledOrders: [],
      },
      pendingOrders: [pendingOrder],
      celestial: { bodies: [] },
      apy: { deployedInPosition: 500, availableCapital: 4500, realizedReturn: 0, totalReturn: 0 },
    }
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/state?pair=BTC-USDC',
      'GET /api/presets/aggressiveness',
    ], async (url) => {
      if (url.includes('/regime/config')) return Response.json({ config: { productId: 'BTC-USDC', dryRun: true } })
      if (url.includes('/regime/status')) return Response.json({ status })
      if (url.includes('/regime/fills')) return Response.json({ detailFills: [], fillCount: 0, fillCycleGroups: [] })
      if (url.includes('/presets/')) return Response.json({ presets: {} })
      return Response.json({})
    })

    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    await screen.findByRole('heading', { name: 'Position' })
    fireEvent.click(screen.getByRole('tab', { name: 'Orders & Execution' }))
    const searchInput = await screen.findByLabelText('Filter open orders by ID')
    expect(screen.getByText('entry-order-123')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Clear order ID filter' })).toBeNull()

    // Non-matching search shows EmptyState and inline clear button
    fireEvent.change(searchInput, { target: { value: 'missing-id' } })
    expect(screen.getByText('No open orders matching "missing-id"')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Clear order ID filter' })).toBeTruthy()

    // Clear filter button in EmptyState restores the order
    fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }))
    expect(searchInput.value).toBe('')
    expect(screen.getByText('entry-order-123')).toBeTruthy()

    // Inline clear button clears the search input
    fireEvent.change(searchInput, { target: { value: 'missing-again' } })
    fireEvent.click(screen.getByRole('button', { name: 'Clear order ID filter' }))
    expect(searchInput.value).toBe('')

    // Switching away to Overview and back to Orders & Execution resets openSearchId
    fireEvent.change(searchInput, { target: { value: 'stale-query' } })
    expect(screen.getByText('No open orders matching "stale-query"')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Overview' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Orders & Execution' }))
    const ordersSearchInput = await screen.findByLabelText('Filter open orders by ID')
    expect(ordersSearchInput.value).toBe('')
    expect(screen.getByText('entry-order-123')).toBeTruthy()
  })

  it('surfaces uncovered celestial body warning on Overview and ignores non-open orders in OpenOrdersSummaryStrip', async () => {
    const cancelledOrder = {
      orderId: 'cancelled-tp-1',
      type: 'take_profit',
      side: 'sell',
      status: 'cancelled',
      price: 52000,
      size: 0.01,
      placedAt: Date.now() - 60_000,
    }
    const uncoveredBody = {
      id: 'body-uncovered-99887766',
      tier: 'moon',
      emoji: '🌙',
      tpOrderId: null,
      tpPrice: 0,
      assetQty: 0.02,
      costBasis: 1000,
      avgPrice: 50000,
    }
    const status = {
      isRunning: true,
      isDryRun: false,
      market: { lastPrice: 51000, atr1m: 100 },
      position: { totalAsset: 0.02, totalCostBasis: 1000, realizedPnL: 0, anchorPrice: 50000 },
      regime: { mode: 'HARVEST' },
      health: { mode: 'ACTIVE' },
      pendingOrders: [cancelledOrder],
      celestial: { bodies: [uncoveredBody] },
      apy: { deployedInPosition: 1000, availableCapital: 4000, realizedReturn: 0, totalReturn: 0 },
    }
    mockApi([
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/presets/aggressiveness',
    ], async (url) => {
      if (url.includes('/regime/config')) return Response.json({ config: { productId: 'BTC-USDC', dryRun: false } })
      if (url.includes('/regime/status')) return Response.json({ status })
      if (url.includes('/regime/fills')) return Response.json({ detailFills: [], fillCount: 0, fillCycleGroups: [] })
      if (url.includes('/presets/')) return Response.json({ presets: {} })
      return Response.json({})
    })

    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    await screen.findByRole('heading', { name: 'Position' })

    // Overview strip must surface the uncovered body warning and must not report
    // 'No open orders' or count the cancelled order / uncovered body as open orders.
    const summaryStrip = screen.getByRole('heading', { name: 'Open Orders' }).parentElement.parentElement
    expect(within(summaryStrip).getByText('1 body without a sell order')).toBeTruthy()
    expect(within(summaryStrip).queryByText('No open orders')).toBeNull()
    expect(within(summaryStrip).queryByText(/open order/)).toBeNull()
    expect(within(summaryStrip).queryByText(/\(.*(?:sell|entry|entries).*\)/)).toBeNull()

    // Clicking View Orders & Execution opens the full table with the uncovered body row.
    fireEvent.click(screen.getByRole('button', { name: /View Orders & Execution/i }))
    expect(screen.getByText('Body 99887766')).toBeTruthy()
    expect(screen.getByText('No sell order')).toBeTruthy()
  })
})

describe('RegimeDashboard body buy rows (#3448)', () => {
  const body = { id: 'body-1', tpOrderId: 'tp-1', tier: 'moon', tpPrice: 61000, costBasis: 500, avgPrice: 50000, buyOrderCount: 2 }
  const row = orderId => ({ orderId, price: 50000, assetQty: 0.005, sizeUsdc: 250, filledAt: 1_700_000_000_000 })

  function serveBodies(readBuys) {
    fixture.status.celestial = { bodiesActive: 1, bodies: [body] }
    fixture.status.pendingOrders = [{ orderId: 'tp-1', type: 'body_tp', side: 'sell', status: 'open', size: 0.009, price: 61000 }]
    const buys = vi.fn(readBuys)
    mockApi([
      'GET /api/coinbase/regime/body-buys?pair=BTC-USDC',
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/state?pair=BTC-USDC',
      'GET /api/presets/aggressiveness',
    ], async (url) => {
      if (url.includes('/regime/body-buys')) return buys()
      if (url.includes('/regime/config')) return { config }
      if (url.includes('/regime/status')) return { status: fixture.status }
      if (url.includes('/regime/fills')) return { detailFills: [], fillCount: 0, fillCycleGroups: [] }
      return url.includes('/presets/') ? { presets } : {}
    })
    return buys
  }
  const push = async (changes = {}) => {
    fixture.status = { ...fixture.status, ...changes }
    await act(async () => { socket.emit('regime:status', { exchange: 'coinbase', pair: 'BTC-USDC', status: fixture.status }) })
  }

  it('reads them only on Orders & Execution, and again only when a body changes', async () => {
    let rows = [row('buy-a'), row('buy-b')]
    const buys = serveBodies(() => ({ bodyBuys: { 'body-1': rows } }))
    await renderDashboard()
    await push({ market: { ...fixture.status.market, lastPrice: 60001 } })
    expect(buys).not.toHaveBeenCalled()

    openTab(/Orders & Execution/)
    fireEvent.click(await screen.findByRole('button', { name: 'Buy details for open order tp-1' }))
    expect(await screen.findByText('buy-b')).toBeTruthy()
    for (const lastPrice of [60002, 60003, 60004]) await push({ market: { ...fixture.status.market, lastPrice } })
    expect(buys).toHaveBeenCalledTimes(1)

    rows = [...rows, row('buy-c')]
    await push({ celestial: { bodiesActive: 1, bodies: [{ ...body, buyOrderCount: 3, costBasis: 750 }] } })
    expect(await screen.findByText('buy-c')).toBeTruthy()
    expect(buys).toHaveBeenCalledTimes(2)
  })

  it('keeps the orders table and counts when the read fails, and retries', async () => {
    let fail = true
    serveBodies(() => fail
      ? Response.json({ error: 'engine busy' }, { status: 500 })
      : { bodyBuys: { 'body-1': [row('buy-a'), row('buy-b')] } })
    await renderDashboard()
    openTab(/Orders & Execution/)
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(screen.getByText('(2 buys)')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Buy details for open order tp-1' }))
    expect(screen.getByText('Buy rows are not loaded yet.')).toBeTruthy()

    fail = false
    fireEvent.click(retry)
    expect(await screen.findByText('buy-a')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })
})

it.each([
  ['Reset cycle & resume buying', 'Resetting…', (busy, onAction) => <BuysPausedBanner buysPaused isRunning cycleBuys={3} maxCycleBuys={3} resettingCycle={busy} onResetCycle={onAction} />],
  ['Resume', 'Resuming…', (busy, onAction) => <AuthDeniedBanner health={{ mode: 'AUTH_DENIED' }} resumingAuth={busy} handleResumeFromAuthDenied={onAction} />],
])('%s stays focused and inert while its request runs (#3727)', (label, pending, ui) => {
  const onAction = vi.fn()
  const view = render(ui(false, onAction))
  const action = screen.getByRole('button', { name: label })
  action.focus()
  view.rerender(ui(true, onAction))
  expect(screen.getByRole('button', { name: pending })).toBe(action)
  expect(action.disabled).toBe(false)
  expect(action.getAttribute('aria-disabled')).toBe('true')
  fireEvent.click(action)
  expect(onAction).not.toHaveBeenCalled()
  view.rerender(ui(false, onAction))
  expect(document.activeElement).toBe(action)
})
