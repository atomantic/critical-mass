import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen, waitFor, within, cleanup as unmountRendered } from '@testing-library/react'
import RegimeDashboard from '../src/components/RegimeDashboard'
import useRegimeDashboardData from '../src/components/regime/useRegimeDashboardData'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

const fixture = vi.hoisted(() => ({ status: null, addToast: vi.fn(), setStatus: vi.fn(), initializeFromCache: vi.fn() }))
vi.mock('../src/utils/productId.mjs', () => ({ getBaseCurrency: () => 'BTC', getQuoteCurrency: () => 'USDC' }))
vi.mock('../src/components/ui/Toast', () => ({ useToast: () => ({ addToast: fixture.addToast }) }))
vi.mock('../src/hooks/useChartDataBuffer', () => ({ useChartDataBuffer: () => ({ priceHistory: [], atrHistory: [], regimeHistory: [], initializeFromCache: fixture.initializeFromCache }) }))
// Canvas/WebGL/chart engines are separately covered by the browser smoke harness.
vi.mock('../src/components/charts/RegimePriceChart', () => ({ default: () => <div>Price chart</div> }))
vi.mock('../src/components/charts/VolatilityChart', () => ({ default: () => <div>Volatility chart</div> }))
vi.mock('../src/components/charts/RegimeTimeline', () => ({ default: () => <div>Regime timeline</div> }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({ default: () => <div>Celestial visualization</div> }))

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
  socket = fakeRealtime({ shared: true, startConnected: true })
  fixture.status = runningStatus()
  mockApi([
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/state?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
    'POST /api/coinbase/regime/reconcile-placement-intent?pair=BTC-USDC',
    'PUT /api/coinbase/regime/config?pair=BTC-USDC',
  ], async (url) => {
    if (url.includes('/regime/config')) return { config }
    if (url.includes('/regime/status')) return { status: fixture.status }
    if (url.includes('/regime/fills')) return { detailFills: [], fillCount: 0, fillCycleGroups: [] }
    if (url.includes('/presets/')) return { presets }
    return {}
  })
})
afterEach(() => { vi.clearAllMocks() })

async function renderDashboard() {
  render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
  await screen.findByRole('heading', { name: 'Risk Limits' })
}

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
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/state?pair=BTC-USDC',
      'GET /api/presets/aggressiveness',
    ], (url) => {
      const key = Object.keys(bodies).find(k => url.includes(k.includes('/') || k === 'chart-data' || k === 'presets' ? `/${k}` : `/regime/${k}`))
      const respond = () => Response.json(bodies[key] ?? {})
      if (!pending.includes(key)) return Promise.resolve(respond())
      return new Promise(resolve => { gates[key] = () => resolve(respond()) })
    })
    return gates
  }

  it('hides the size optimizer panel when the engine reports it disabled', async () => {
    fixture.status.sizeOptimizer.enabled = false
    await renderDashboard()
    expect(screen.queryByRole('heading', { name: 'Size Auto-Management' })).toBeNull()
  })

  it('paints status and config before fills, chart history and presets resolve', async () => {
    const gates = deferredFetch(['fills/cycles', 'chart-data', 'presets'])
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    await screen.findByRole('heading', { name: 'Risk Limits' })
    expect(screen.queryByText('Loading regime engine status...')).toBeNull()
    expect(screen.getByRole('heading', { name: 'Position' })).toBeTruthy()
    // Pending reads show placeholders, never "no fills" or a total.
    expect(screen.getByText('Loading fills…')).toBeTruthy()
    expect(screen.getByText('Loading open orders…')).toBeTruthy()
    expect(screen.getByText('Loading price history...')).toBeTruthy()
    expect(screen.getByText('Loading presets…')).toBeTruthy()
    expect(screen.queryByText('No filled orders yet')).toBeNull()
    expect(screen.queryByText('No open orders')).toBeNull()
    expect(screen.queryByText(/across \d+ cycles?/)).toBeNull()

    await act(async () => { gates['fills/cycles']() })
    await waitFor(() => expect(screen.queryByText('Loading fills…')).toBeNull())
    expect(screen.getByText('No filled orders yet')).toBeTruthy()
    expect(screen.queryByText('Loading open orders…')).toBeNull()
    expect(screen.getByText('Loading price history...')).toBeTruthy()

    await act(async () => { gates['chart-data'](); gates.presets() })
    await waitFor(() => expect(screen.queryByText('Loading price history...')).toBeNull())
    expect(screen.getByText('Price chart')).toBeTruthy()
    await waitFor(() => expect(screen.queryByText('Loading presets…')).toBeNull())
  })

  it('keeps the loading screen until status and config settle', async () => {
    fixture.status = null
    const gates = deferredFetch(['status', 'config'])
    const view = render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    expect(screen.getByText('Loading regime engine status...')).toBeTruthy()
    await act(async () => { gates.config() })
    expect(screen.getByText('Loading regime engine status...')).toBeTruthy()
    await act(async () => { gates.status() })
    await screen.findByRole('heading', { name: 'Risk Limits' })
    view.unmount()
  })

  it('lets a socket status snapshot satisfy the gate before the HTTP status read returns', async () => {
    const gates = deferredFetch(['status', 'fills/cycles'])
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    act(() => socket.emit('regime:status', { exchange: 'coinbase', pair: 'BTC-USDC', status: fixture.status }))
    await screen.findByRole('heading', { name: 'Risk Limits' })
    expect(screen.getByText('Loading fills…')).toBeTruthy()
    await act(async () => { gates.status(); gates['fills/cycles']() })
  })

  it('shows a fills error notice, not a loading state, when the first fills read fails', async () => {
    mockApi([
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/state?pair=BTC-USDC',
      'GET /api/presets/aggressiveness',
    ], async (url) => url.includes('/regime/fills')
      ? Response.json({}, { status: 500 })
      : Response.json(url.includes('/regime/config') ? { config } : url.includes('/regime/status') ? { status: fixture.status } : url.includes('/presets/') ? { presets } : {}))
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    await screen.findByText(/Fills unavailable/)
    expect(screen.queryByText('Loading fills…')).toBeNull()
  })
})

describe('RegimeDashboard position ledger coverage', () => {
  const checkedAt = Date.UTC(2026, 11, 2, 8, 30)
  const ledger = { net: 0.75, inBodies: 0.875, reserves: 0.125, unmodelled: -0.25, untrackedSold: 0.25 }

  it('shows actionable sweep details and unaccounted fills', async () => {
    fixture.status.positionCoverage = { checkedAt, hasLedgerGap: true, ledger }
    fixture.status.fillDrift = { fills: 2 }
    await renderDashboard()

    const warning = screen.getByText('Position ledger gap (-0.25 BTC unmodelled)').closest('[role="status"]')
    expect(warning.textContent).toContain('Ledger net 0.75 BTC · In bodies 0.875 BTC · Reserves 0.125 BTC · Untracked sells 0.25 BTC')
    expect(warning.querySelector('time').dateTime).toBe(new Date(checkedAt).toISOString())
    expect(warning.textContent).toContain('2 unaccounted exchange fills. Check Manual Trades and preview Recalculate from Fills.')
  })

  it('omits zero sell and fill counts while showing a ledger gap', async () => {
    fixture.status.positionCoverage = { checkedAt, hasLedgerGap: true, ledger: { ...ledger, untrackedSold: 0 } }
    fixture.status.fillDrift = { fills: 0 }
    await renderDashboard()

    expect(screen.getByText(/Position ledger gap/)).toBeTruthy()
    expect(screen.queryByText(/Untracked sells|unaccounted exchange fill/)).toBeNull()
  })

  it.each([undefined, null, { ledger }, { hasLedgerGap: false, ledger: { ...ledger, unmodelled: 0.00001 } }])(
    'stays quiet with unaccounted fills and coverage %j',
    async (coverage) => {
      fixture.status.positionCoverage = coverage
      fixture.status.fillDrift = { fills: 2 }
      await renderDashboard()

      expect(screen.queryByText(/Position ledger gap|unaccounted exchange fill/)).toBeNull()
    },
  )
})

describe('RegimeDashboard behavior pin', () => {
  it('shows the resting entry timeout and falls back to the effective global timeout', async () => {
    await renderDashboard()
    expect(screen.getByText(/Timeout: 10\.0s/)).toBeTruthy()

    unmountRendered()
    await act(async () => {}) // let the unmounted fund's status entry go before reading anew
    fixture.status = { ...fixture.status, pendingEntryStaleMs: 600000 }
    await renderDashboard()
    expect(screen.getByText(/Timeout: 600\.0s/)).toBeTruthy()
    expect(screen.getByText('(resting entry)')).toBeTruthy()
  })

  it('renders the running fund sections, bodies, open ladder and blocking placement', async () => {
    await renderDashboard()
    for (const heading of ['Volatility', 'TP Auto-Management', 'Size Auto-Management', 'Fill Time Stats (7d)', 'Risk Limits', 'Position', 'Macro Regime', 'Configuration Summary', 'Open Orders', 'Unresolved Placements (1)']) {
      expect(screen.getByRole('heading', { name: heading })).toBeTruthy()
    }
    for (const value of ['Entry Status', 'HARVEST', 'LADDER', '1 order ($250)', 'Check exchange order', 'New buys paused — cycle buy-limit reached (3/3)', '$123.00', '1.2s', '2 active / 0 completed']) {
      expect(screen.getAllByText(value, { exact: false }).length).toBeGreaterThan(0)
    }
    const collapseAll = screen.getByRole('button', { name: 'Collapse All (2)' })
    expect(collapseAll.className).toContain('min-h-11')
    expect(collapseAll.parentElement.className).toContain('flex-wrap')
    expect(screen.getByRole('button', { name: 'Reset cycle & resume buying' })).toBeTruthy()
  })

  it('confirms a placement adoption before dispatch and preserves its fund payload', async () => {
    await renderDashboard()
    fireEvent.click(screen.getByRole('button', { name: 'Adopt', exact: true }))
    const dialog = screen.getByRole('dialog')
    expect(fetch.mock.calls.some(([url]) => url.includes('reconcile-placement-intent'))).toBe(false)
    fireEvent.click(within(dialog).getByRole('button', { name: /adopt/i }))
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.includes('reconcile-placement-intent'))).toBe(true))
    const [url, options] = fetch.mock.calls.find(([url]) => url.includes('reconcile-placement-intent'))
    expect(url).toBe('/api/coinbase/regime/reconcile-placement-intent?pair=BTC-USDC')
    expect(JSON.parse(options.body)).toEqual({ intentId: 'intent-1', action: 'adopt' })
  })

  it('previews aggressiveness without writing until Apply', async () => {
    await renderDashboard()
    fireEvent.click(screen.getByRole('button', { name: /Moderate/ }))
    expect(fetch.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: /Apply Moderate/ }))
    await waitFor(() => expect(fetch.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(true))
    const [, options] = fetch.mock.calls.find(([, options]) => options?.method === 'PUT')
    expect(JSON.parse(options.body)).toEqual({ aggressiveness: 'moderate', kFactor: 0.8 })
  })

  it('keeps the reset-cycle action hidden for a draining fund', async () => {
    fixture.status.lifecycle.lifecycle = 'draining'
    await renderDashboard()
    expect(screen.getByText(/New buys paused/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Reset cycle & resume buying' })).toBeNull()
  })

  it('renders the long-term bias breakdown and its advisory apply action', async () => {
    fixture.status.macro.longTermBias = {
      ready: true, suggestedLevel: 'moderate', score: 0.7, sampleSize: 90,
      cache: { health: 'full', coveragePct: 100, lookbackDays: 90 },
      components: { percentile: { weight: 0.6, score: 0.8 }, drawdown: { weight: 0.3, score: 0.5, drawdownPct: 10 }, zscore: { weight: 0.1, score: 0.4, zscore: -1 } },
    }
    await renderDashboard()
    expect(screen.getByRole('heading', { name: 'Long-Term Bias' })).toBeTruthy()
    expect(screen.getByText('Percentile of range (60%)')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Apply Suggested (Moderate)' }))
    await waitFor(() => expect(fetch.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(true))
    const [, options] = fetch.mock.calls.find(([, options]) => options?.method === 'PUT')
    expect(JSON.parse(options.body)).toEqual({ aggressiveness: 'moderate', kFactor: 0.8 })
  })

  it('renders historical dry-run analytics without live placement intents', async () => {
    fixture.status.isDryRun = true
    fixture.status.dryRun = { optimalTpAnalytics: { cycleCount: 2, avgOptimalTpPct: 1.5, avgActualTpPct: 1, avgMissedProfitPct: 0.5, avgTimeToMaxMs: 5000, recommendedTpRange: { min: 1, max: 2, median: 1.5 } } }
    await renderDashboard()
    expect(screen.getByRole('heading', { name: 'Optimal TP Analysis' })).toBeTruthy()
    expect(screen.getByText('Avg Optimal TP')).toBeTruthy()
    expect(screen.getByText('Recommended TP Range')).toBeTruthy()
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
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(fetch.mock.calls.slice(initialCount).map(([url]) => url)).toEqual([
      '/api/coinbase/regime/status?pair=BTC-USDC',
      '/api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    ])
    expect(screen.getByText('No filled orders yet')).toBeTruthy()
  })

  it('reports rejected status and configuration reads independently', async () => {
    const goodFetch = fetch
    fixture.status = null
    mockApi([
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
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
    expect(banner.textContent).toContain('Status request failed')
    expect(banner.textContent).toContain('Configuration request failed')
    expect(screen.queryByText(/Regime Engine is not running/)).toBeNull()
  })

  it('retains last good snapshots, marks stale and reports fills failure to callers', async () => {
    fixture.status = null
    const snapshot = runningStatus()
    const fills = [{ orderId: 'buy-1', side: 'buy', size: 0.01, price: 50000 }]
    let failing = false
    mockApi([
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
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
    expect(result.current.status).toMatchObject({ isRunning: false, engineDown: true, market: { ...snapshot.market, stale: true }, position: snapshot.position })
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
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/state?pair=BTC-USDC',
      'GET /api/presets/aggressiveness',
      'POST /api/coinbase/regime/recalculate?pair=BTC-USDC',
    ], async (url, init) => {
      if (init?.method === 'POST') return { success: true, orphansFixed: 2, changes: {}, cycleDetails: [] }
      if (url.includes('/regime/config')) return { config }
      if (url.includes('/regime/status')) return { status: fixture.status }
      if (url.includes('/regime/fills')) return { detailFills: [], fillCount: 0, fillCycleGroups: [] }
      if (url.includes('/presets/')) return { presets }
      return {}
    })
    await renderDashboard()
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
      'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
      'GET /api/coinbase/regime/config?pair=BTC-USDC',
      'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
      'GET /api/coinbase/regime/status?pair=BTC-USDC',
      'GET /api/coinbase/state?pair=BTC-USDC',
      'GET /api/presets/aggressiveness',
      'POST /api/coinbase/regime/recalculate?pair=BTC-USDC',
    ], async (url, init) => {
      if (init?.method === 'POST') {
        return {
          success: true, applied: false, orphansFixed: 0,
          changes: { realizedPnL: { before: 0, after: 12.5 } },
          cycleDetails: [{ cycleId: 'cycle-1', buys: 2, sells: 1, pnl: 12.5, holdbackAsset: 0.0005 }],
        }
      }
      if (url.includes('/regime/config')) return { config }
      if (url.includes('/regime/status')) return { status: fixture.status }
      if (url.includes('/regime/fills')) return { detailFills: [], fillCount: 0, fillCycleGroups: [] }
      if (url.includes('/presets/')) return { presets }
      return {}
    })
    await renderDashboard()

    fireEvent.click(screen.getByRole('button', { name: 'Recalculate from Fills' }))
    await screen.findByRole('button', { name: 'Apply Changes' })

    const row = screen.getByText(/#1 - 2 buys/)
    expect(row.textContent).toContain('P&L: $12.50')
    expect(row.textContent).toContain('holdback: 0.00050000')
  })
})

