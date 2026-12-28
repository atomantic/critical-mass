import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import RegimeDashboard from '../src/components/RegimeDashboard'
import LegacyDcaBanner from '../src/components/LegacyDcaBanner'
import LegacyDcaPanel from '../src/components/regime/LegacyDcaPanel'
import PlacementIntentsPanel from '../src/components/regime/PlacementIntentsPanel'
import { BrowserRouter } from '../src/lib/router'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

// Stable references: the dashboard's effects depend on them.
const chartBuffer = vi.hoisted(() => ({ priceHistory: [], atrHistory: [], regimeHistory: [], initializeFromCache: () => {} }))
vi.mock('../src/hooks/useChartDataBuffer', () => ({ useChartDataBuffer: () => chartBuffer }))
// Canvas/WebGL/chart engines are separately covered by the browser smoke harness.
vi.mock('../src/components/charts/RegimePriceChart', () => ({ default: () => <div>Price chart</div> }))
vi.mock('../src/components/charts/VolatilityChart', () => ({ default: () => <div>Volatility chart</div> }))
vi.mock('../src/components/charts/RegimeTimeline', () => ({ default: () => <div>Regime timeline</div> }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({ default: () => <div>Celestial visualization</div> }))

let socket
beforeEach(() => { socket = fakeRealtime({ shared: true, startConnected: true }) })
afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

const config = { productId: 'BTC-USDC', maxCycleBuys: 3, baseSizeUsdc: 100, kFactor: 0.6, tpMinPercent: 1, tpMaxPercent: 2, aggressiveness: 'conservative' }

// A stopped fund that already has a regime position, so the empty state is not shown.
const stoppedWithPosition = () => ({
  isRunning: false, lifecycle: { lifecycle: 'active' },
  market: { lastPrice: 60000, atr1m: 123, atr5m: 234 },
  position: { cycleBuys: 1, totalAsset: 0.1, totalCostBasis: 5000, avgCostBasis: 50000 },
  regime: { mode: 'HARVEST', since: Date.now() }, health: { mode: 'ACTIVE' },
  celestial: { bodiesActive: 1, bodies: [{ id: 'body-1' }] },
  pendingOrders: [], placementIntents: [],
})
const stoppedEmpty = () => ({ isRunning: false, lifecycle: { lifecycle: 'active' }, market: {}, position: {} })

function serveDashboard({ status, dcaState }) {
  const posted = []
  mockApi([
    'GET /api/coinbase/keys',
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/state?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
    'POST /api/coinbase/regime/convert-dca?pair=BTC-USDC',
  ], async (url, options) => {
    if (options?.method === 'POST') {
      posted.push(JSON.parse(options.body))
      return { pending: 1, filled: 0, skipped: 0, totalBaseQty: 0.001, totalCostBasis: 100, pendingBaseQty: 0.001, pendingCostBasis: 100, sellOrderIds: [], merge: true, existingBodies: 1, existingAsset: 0.1, existingCostBasis: 5000 }
    }
    if (url.includes('/regime/config')) return { config }
    if (url.includes('/regime/status')) return { status }
    if (url.includes('/regime/fills')) return { detailFills: [], fillCount: 0, fillCycleGroups: [] }
    if (url.includes('/presets/')) return { presets: {} }
    if (url.includes('/api/coinbase/state')) return dcaState
    return {}
  })
  render(<BrowserRouter><RegimeDashboard exchange="coinbase" pair="BTC-USDC" /></BrowserRouter>)
  return posted
}

const panel = () => screen.findByRole('region', { name: 'Simple DCA records need converting' })

describe('fund dashboard Convert DCA panel (engine stopped)', () => {
  it('offers Convert DCA on a fund with a regime position and only awaiting-sell records', async () => {
    serveDashboard({ status: stoppedWithPosition(), dcaState: { orders: [{ status: 'awaiting_sell' }, { status: 'migrated_to_regime' }] } })
    const region = await panel()
    expect(within(region).getByText(/This fund still holds 1 order record\./)).toBeTruthy()
    expect(within(region).getByRole('button', { name: 'Convert DCA' })).toBeTruthy()
    expect(screen.queryByText('Regime Engine is not running')).toBeNull()
  })

  it('offers Convert DCA on an empty fund with only filled records', async () => {
    serveDashboard({ status: stoppedEmpty(), dcaState: { orders: [{ status: 'filled' }, { status: 'filled' }] } })
    const region = await panel()
    expect(screen.getByText('Regime Engine is not running')).toBeTruthy()
    expect(within(region).getByText(/2 order records/)).toBeTruthy()
    expect(within(region).getByRole('button', { name: 'Convert DCA' })).toBeTruthy()
  })

  it('says Convert DCA will refuse while a Simple DCA buy awaits fill recovery', async () => {
    serveDashboard({ status: stoppedEmpty(), dcaState: { orders: [], pendingDcaBuy: { orderId: 'b' }, fibActiveSellOrderId: 's' } })
    const region = await panel()
    expect(within(region).getByText(/1 open sell, 1 buy awaiting fill recovery/)).toBeTruthy()
    expect(within(region).getByText('A Simple DCA buy is still awaiting fill recovery, so Convert DCA will refuse until it is resolved. See "Simple DCA was removed" in the README.')).toBeTruthy()
  })

  it('does not render once every order is converted or consolidated', async () => {
    serveDashboard({ status: stoppedWithPosition(), dcaState: { orders: [{ status: 'migrated_to_regime' }, { status: 'consolidated' }, { status: 'pending', consolidatedInto: 'x' }] } })
    await screen.findByRole('heading', { name: 'Position' })
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).includes('/api/coinbase/state'))).toBe(true))
    await act(async () => {})
    expect(screen.queryByRole('region', { name: 'Simple DCA records need converting' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Convert DCA' })).toBeNull()
  })

  it('stays hidden while the engine state is unknown or running', () => {
    const dcaState = { orders: [{ status: 'awaiting_sell' }] }
    const { rerender } = render(<LegacyDcaPanel isRunning={undefined} dcaState={dcaState} dcaStateError={null} retryDcaState={vi.fn()} handlePreviewConvert={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Convert DCA' })).toBeNull()
    rerender(<LegacyDcaPanel isRunning dcaState={dcaState} dcaStateError="boom" retryDcaState={vi.fn()} handlePreviewConvert={vi.fn()} />)
    expect(screen.queryByRole('region', { name: 'Simple DCA records need converting' })).toBeNull()
  })

  it('posts the merge preview to convert-dca, as before', async () => {
    const posted = serveDashboard({ status: stoppedWithPosition(), dcaState: { orders: [{ status: 'awaiting_sell' }] } })
    fireEvent.click(within(await panel()).getByRole('button', { name: 'Convert DCA' }))
    await waitFor(() => expect(posted).toEqual([{ preview: true, merge: true }]))
  })
})

it('a resolved placement tells the app banner to re-read its inventory', async () => {
  mockApi({ 'POST /api/coinbase/regime/reconcile-placement-intent?pair=BTC-USDC': { success: true, message: 'Discarded' } })
  const changed = vi.fn()
  window.addEventListener('legacy-dca:changed', changed)
  try {
    const intent = { id: 'intent-1', needsAttention: true, status: 'unresolved', action: 'dca_buy', side: 'buy', sizeUsdc: 100, createdAt: Date.now(), recoveryHint: 'Check the exchange' }
    render(<PlacementIntentsPanel placementIntents={[intent]} asset="BTC" exchange="coinbase" pairQuery="?pair=BTC-USDC" addToast={vi.fn()} fetchStatus={vi.fn()} fetchFills={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /Discard/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Discard intent' }))
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1))
  } finally {
    window.removeEventListener('legacy-dca:changed', changed)
  }
})

describe('app Simple DCA banner', () => {
  const renderBanner = () => render(<BrowserRouter><LegacyDcaBanner /></BrowserRouter>)

  it('lists one row per affected fund, each linking to its dashboard', async () => {
    mockApi({
      'GET /api/legacy-dca': { success: true, funds: [
        { exchange: 'coinbase', pair: 'BTC-USDC', orders: 4, sells: 1, pendingBuy: 1, placements: 2 },
        { exchange: 'gemini', pair: 'ETHUSD', unreadable: true },
      ] },
    })
    renderBanner()
    const region = await screen.findByRole('region', { name: 'Simple DCA records need converting' })
    const rows = within(region).getAllByRole('listitem')
    expect(rows.map(row => row.textContent)).toEqual([
      'coinbase/BTC-USDC: 4 order records, 1 open sell, 1 buy awaiting fill recovery, 2 unresolved placements',
      'gemini/ETHUSD: its Simple DCA state could not be read',
    ])
    expect(within(region).getByRole('link', { name: 'coinbase/BTC-USDC' }).getAttribute('href')).toBe('/coinbase/BTC-USDC')
    expect(within(region).getByRole('link', { name: 'gemini/ETHUSD' }).getAttribute('href')).toBe('/gemini/ETHUSD')
    expect(within(region).getByText("Simple DCA no longer trades these records. Check each fund's open orders on the exchange, stop the fund, then use Convert DCA on its dashboard.")).toBeTruthy()
  })

  it.each([
    ['an empty list', () => ({ success: true, funds: [] })],
    ['a failed read', () => jsonReply({ success: false, error: 'boom' }, 500)],
  ])('renders nothing for %s', async (_label, reply) => {
    const api = mockApi({ 'GET /api/legacy-dca': reply })
    renderBanner()
    await waitFor(() => expect(api.fetch).toHaveBeenCalled())
    await act(async () => {})
    expect(screen.queryByRole('region', { name: 'Simple DCA records need converting' })).toBeNull()
  })

  it('says when global.simpleDcaEnabled is still set, with or without affected funds', async () => {
    const flagLine = 'global.simpleDcaEnabled is still set in data/config.json. It no longer does anything. Once every fund is converted, stop the stack, then set it to false in data/config.json.'
    let funds = []
    mockApi({ 'GET /api/legacy-dca': () => Response.json({ success: true, funds, simpleDcaEnabled: true }) })
    renderBanner()
    const region = await screen.findByRole('region', { name: 'Simple DCA was removed' })
    expect(within(region).getByText((_, el) => el?.tagName === 'P' && el.textContent === flagLine)).toBeTruthy()
    expect(within(region).queryByRole('listitem')).toBeNull()

    funds = [{ exchange: 'coinbase', pair: 'BTC-USDC', orders: 1, sells: 0, pendingBuy: 0, placements: 0 }]
    act(() => { window.dispatchEvent(new Event('legacy-dca:changed')) })
    const withFunds = await screen.findByRole('region', { name: 'Simple DCA records need converting' })
    expect(within(withFunds).getAllByRole('listitem')).toHaveLength(1)
    expect(within(withFunds).getByText((_, el) => el?.tagName === 'P' && el.textContent === flagLine)).toBeTruthy()
  })

  it('does not re-read the inventory on trade activity', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const funds = [{ exchange: 'coinbase', pair: 'BTC-USDC', orders: 0, sells: 0, pendingBuy: 0, placements: 1 }]
    const api = mockApi({ 'GET /api/legacy-dca': () => Response.json({ success: true, funds }) })
    renderBanner()
    expect(await screen.findByRole('link', { name: 'coinbase/BTC-USDC' })).toBeTruthy()
    await act(async () => {
      socket.emit('trade:event', { exchange: 'coinbase', pair: 'BTC-USDC' })
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(api.fetch).toHaveBeenCalledTimes(1)
  })

  it('re-reads the inventory after a conversion and retains the result on navigation', async () => {
    let funds = [{ exchange: 'coinbase', pair: 'BTC-USDC', orders: 1, sells: 0, pendingBuy: 0, placements: 0 }]
    const api = mockApi({ 'GET /api/legacy-dca': () => Response.json({ success: true, funds }) })
    renderBanner()
    expect(await screen.findByRole('link', { name: 'coinbase/BTC-USDC' })).toBeTruthy()

    funds = []
    act(() => { window.dispatchEvent(new Event('legacy-dca:changed')) })
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Simple DCA records need converting' })).toBeNull())
    expect(api.fetch).toHaveBeenCalledTimes(2)

    funds = [{ exchange: 'gemini', pair: 'ETHUSD', orders: 0, sells: 1, pendingBuy: 0, placements: 0 }]
    await act(async () => {
      window.history.pushState(null, '', '/gemini/ETHUSD')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(screen.queryByRole('link', { name: 'gemini/ETHUSD' })).toBeNull()
    expect(api.fetch).toHaveBeenCalledTimes(2)
    window.history.replaceState(null, '', '/')
  })
})
