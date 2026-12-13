import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import RegimeDashboard from '../src/components/RegimeDashboard'
import { shareStructure } from '../src/utils/structuralShare.mjs'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

// Render counters: the real leaf components are kept (including their real
// React.memo comparison); only the inner render function is wrapped to count.
const renders = vi.hoisted(() => ({ filled: 0, volatility: 0, timeline: 0, priceChart: 0, openOrders: 0, config: 0, lastPrice: null }))
const store = vi.hoisted(() => ({ status: null, socket: null }))

async function counted(path, key, { passthrough = false, onProps } = {}) {
  const actual = await vi.importActual(path)
  const Real = actual.default
  const Inner = Real.type ?? Real
  const Counted = (props) => { renders[key] += 1; onProps?.(props); return passthrough ? Inner(props) : null }
  return { ...actual, default: Real.type ? React.memo(Counted, Real.compare) : Counted }
}

const stableHistory = vi.hoisted(() => ({ priceHistory: [], atrHistory: [], regimeHistory: [], initializeFromCache: () => {} }))
vi.mock('../src/hooks/useChartDataBuffer', () => ({ useChartDataBuffer: () => stableHistory }))
vi.mock('../src/components/charts/VolatilityChart', () => counted('../src/components/charts/VolatilityChart', 'volatility'))
vi.mock('../src/components/charts/RegimeTimeline', () => counted('../src/components/charts/RegimeTimeline', 'timeline'))
vi.mock('../src/components/charts/RegimePriceChart', () => counted('../src/components/charts/RegimePriceChart', 'priceChart', { onProps: p => { renders.lastPrice = p.currentPrice } }))
vi.mock('../src/components/regime/FilledOrdersSection', () => counted('../src/components/regime/FilledOrdersSection', 'filled', { passthrough: true }))
vi.mock('../src/components/regime/OpenOrdersTable', () => counted('../src/components/regime/OpenOrdersTable', 'openOrders', { passthrough: true }))
vi.mock('../src/components/regime/ConfigurationSummary', () => counted('../src/components/regime/ConfigurationSummary', 'config', { passthrough: true }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({ default: () => null }))

const config = { productId: 'BTC-USDC', maxCycleBuys: 3, kFactor: 0.6, tpMinPercent: 1, tpMaxPercent: 2, aggressiveness: 'conservative' }
const aggregates = {
  detailFills: [], fillCount: 5, cycleCount: 1, sellOrderCount: 1, latestCycleId: 'cycle-1',
  totalPnl: 90, totalHoldback: 0.1, detailsTruncated: true,
  cycles: [{ cycleId: 'cycle-1', entryCount: 4, exitCount: 1 }],
  fillCycleGroups: [{ cycleId: 'cycle-1', sellCount: 1, buyCount: 1, totalSize: 5, totalPnl: 90, totalHoldback: 0.1, minTs: 1, maxTs: 2 }],
  fillCycleCount: 1,
}
const statusAt = (lastPrice, totalAsset = 0.1) => ({
  isRunning: true, entryMode: 'ladder', lifecycle: { lifecycle: 'active' },
  market: { lastPrice, atr1m: 123, atr5m: 234, vwap: 59900, vwapDistance: 0.5, realizedVol: 1, volBaseline: 0.5 },
  position: { cycleBuys: 1, totalAsset, totalCostBasis: 5000, avgCostBasis: 50000, realizedPnL: 90, realizedAssetPnL: 0.1 },
  apy: { realizedReturn: 90, reservesValue: lastPrice / 10, priceUnknown: false },
  regime: { mode: 'HARVEST', since: 1 }, health: { mode: 'ACTIVE' }, risk: {},
  pendingOrders: [{ orderId: 'tp-1', type: 'take_profit', side: 'sell', size: 0.01, price: 61000, timestamp: 1, status: 'open' }],
  placementIntents: [], config,
})
// A socket push deserialises brand-new objects every time.
const push = (status) => act(() => {
  store.status = JSON.parse(JSON.stringify(status))
  store.socket.emit('regime:status', { exchange: 'coinbase', pair: 'BTC-USDC', status: store.status })
})
let api
const snapshot = () => ({ ...renders })

beforeEach(() => {
  store.socket = fakeRealtime({ shared: true, startConnected: true })
  Object.assign(renders, { filled: 0, volatility: 0, timeline: 0, priceChart: 0, openOrders: 0, config: 0, lastPrice: null })
  store.status = JSON.parse(JSON.stringify(statusAt(60000)))
  api = mockApi([
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
  ], async (url) => {
    if (url.includes('/regime/config')) return { config }
    if (url.includes('/regime/status')) return { status: store.status }
    if (url.includes('/regime/fills')) return aggregates
    if (url.includes('/presets/')) return { presets: {} }
    return {}
  })
})

describe('shareStructure', () => {
  it('reuses unchanged subtrees and replaces changed ones', () => {
    const a = { x: { n: 1 }, list: [{ id: 1 }, { id: 2 }], p: 1 }
    const b = shareStructure(a, JSON.parse(JSON.stringify({ ...a, p: 2 })))
    expect(b).not.toBe(a)
    expect(b.x).toBe(a.x)
    expect(b.list).toBe(a.list)
    expect(shareStructure(a, JSON.parse(JSON.stringify(a)))).toBe(a)
  })
})

describe('RegimeDashboard render counts on 1s status pushes', () => {
  async function settle() {
    render(<RegimeDashboard exchange="coinbase" pair="BTC-USDC" />)
    // The first status arrives over the socket, like every later 1s push (it also
    // outranks the HTTP read, whose parsed objects jsdom keeps in another realm).
    await push(statusAt(60000))
    await screen.findByText(/1 sell across 1 cycle/)
    // Every setup read must have been issued (none for legacy state: the fund is
    // running), then let their commits flush.
    await vi.waitFor(() => expect(api.calls).toHaveLength(6), { timeout: 10000 })
    await act(async () => { for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0)) })
  }

  it('opening a fund issues a single fills/cycles request, not a second one when the first status lands', async () => {
    await settle()
    // The fill-refresh debounce is 1.5s; wait past it so a duplicate would be issued.
    await act(async () => { await new Promise(r => setTimeout(r, 1700)) })
    const fillsCalls = api.calls.filter(call => new URL(call.url).pathname.endsWith('/regime/fills/cycles'))
    expect(fillsCalls).toHaveLength(1)
  })

  it('a price-only push during the fills refresh delay still lets the refresh fire', async () => {
    await settle()
    const fillsCount = () => api.calls.filter(call => new URL(call.url).pathname.endsWith('/regime/fills/cycles')).length
    const baseline = fillsCount()

    // A fill changes the marker (cycleBuys), scheduling a refresh 1.5s out.
    const filled = statusAt(60000)
    filled.position = { ...filled.position, cycleBuys: 2 }
    await push(filled)
    // A price-only push lands inside that delay and must not cancel the refresh.
    await push({ ...statusAt(61000), position: filled.position })

    await act(async () => { await new Promise(r => setTimeout(r, 1700)) })
    expect(fillsCount()).toBe(baseline + 1)
  })

  it('a price-only push re-renders neither the fills table, nor the other charts, orders or config, yet price still updates', async () => {
    await settle()
    const before = snapshot()
    const totalsBefore = screen.getByText(/1 sell across 1 cycle/).parentElement.textContent
    expect(renders.lastPrice).toBe(60000)

    await push(statusAt(61000))

    const after = snapshot()
    expect(after.filled).toBe(before.filled)
    expect(after.volatility).toBe(before.volatility)
    expect(after.timeline).toBe(before.timeline)
    expect(after.openOrders).toBe(before.openOrders)
    expect(after.config).toBe(before.config)
    // Live price still flows: the price chart gets it, the header shows it, and the
    // mark-to-market grand total (a context consumer) updates without the table rendering.
    expect(after.priceChart).toBe(before.priceChart + 1)
    expect(renders.lastPrice).toBe(61000)
    expect(document.body.textContent).toContain('61,000')
    expect(screen.getByText(/1 sell across 1 cycle/).parentElement.textContent).not.toBe(totalsBefore)
  })

  it('a live price push between buffer flushes does not re-render the price chart once history exists', async () => {
    const now = Date.now()
    stableHistory.priceHistory = [{ timestamp: now - 5000, price: 60000 }, { timestamp: now, price: 60100 }]
    stableHistory.atrHistory = [{ timestamp: now, atr1m: 123, atr5m: 234, realizedVol: 1, volBaseline: 0.5 }]
    try {
      await settle()
      const before = snapshot()

      await push(statusAt(62000))

      expect(snapshot().priceChart).toBe(before.priceChart)
    } finally {
      stableHistory.priceHistory = []
      stableHistory.atrHistory = []
    }
  })

  it('a position-only push updates the position but still skips the fills table and charts', async () => {
    await settle()
    const before = snapshot()
    const textBefore = document.body.textContent

    await push(statusAt(60000, 0.25))

    expect(document.body.textContent).not.toBe(textBefore)
    expect(document.body.textContent).toContain('0.25')
    const after = snapshot()
    expect(after.filled).toBe(before.filled)
    expect(after.volatility).toBe(before.volatility)
    expect(after.timeline).toBe(before.timeline)
    expect(after.priceChart).toBe(before.priceChart)
    expect(after.config).toBe(before.config)
  })

  it('an identical push is a no-op for every memoised leaf', async () => {
    await settle()
    const before = snapshot()
    await push(statusAt(60000))
    expect(snapshot()).toEqual(before)
  })
})
