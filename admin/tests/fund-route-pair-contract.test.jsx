import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import App from '../src/App'
import { BrowserRouter } from '../src/lib/router'
import { pairQuery } from '../src/utils/api'

vi.mock('../src/lib/realtime', () => ({
  getRealtimeClient: () => ({
    connected: false,
    on() {},
    off() {},
    emit() {},
    subscribe() {},
    unsubscribe() {},
  }),
}))

vi.mock('@react-three/fiber', async (importOriginal) => ({
  ...await importOriginal(),
  Canvas: () => null,
}))

const regimePair = 'BTC-USDC'
const dcaPair = 'ETH-USDC'
const root = '/api/coinbase'
const funds = [
  { name: 'coinbase', pair: regimePair, productId: regimePair, strategy: 'regime', enabled: true },
  { name: 'coinbase', pair: dcaPair, productId: dcaPair, strategy: 'dca', enabled: true },
]
const fundPaths = /^\/(?:config|state|status|summary|candles|sync|trade|resume-pending-buy|consolidate|reconcile-placement-intent|retry-failed-sell|backtest\/run|optimizer\/[^/]+|regime\/.+)$/
const status = { isRunning: false, lifecycle: { lifecycle: 'active' } }
const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => data })
const requests = []
const pairErrors = []
let selectedPair

beforeEach(() => {
  requests.length = 0
  pairErrors.length = 0
  selectedPair = null
  vi.stubGlobal('fetch', vi.fn(async (input, options) => {
    const url = new URL(input, window.location.origin)
    const { pathname } = url
    const path = pathname.slice(root.length)
    const pair = url.searchParams.get('pair')
    if (pathname === '/api/exchanges') return reply({ exchanges: funds, simpleDcaEnabled: true })
    if (pathname === '/api/presets/aggressiveness') return reply({ presets: {} })
    if (pathname === '/api/notifications/config') return reply({ telegram: {}, rateLimitMs: 5000, quietHours: { enabled: false }, events: {} })
    if (pathname === '/api/notifications/stats') return reply(null)
    if (pathname === '/api/updown/status') return reply({ running: false, priceSource: 'coinbase' })
    if (!pathname.startsWith(`${root}/`)) return reply({})
    requests.push({ path, pair, method: options?.method ?? 'GET' })
    if (fundPaths.test(path) && (
      url.searchParams.getAll('pair').length !== 1 ||
      (selectedPair ? pair !== selectedPair : !funds.some(fund => fund.pair === pair))
    )) {
      pairErrors.push(url.pathname + url.search)
      return reply({ success: false, error: 'Invalid fund pair' }, 400)
    }

    const config = { productId: pair, dcaStrategy: 'fixed', totalAllocation: 1000, regime: {} }
    if (path === '/summary') return reply({ config, state: { orders: [] }, stats: {}, transactions: [] })
    if (path === '/config' || path === '/regime/config') return reply({ config })
    if (path === '/regime/status') return reply({ status })
    if (path === '/regime/fills/cycles') return reply({ detailFills: [], buyCount: 0, sellCount: 0, pnlPoints: [] })
    if (path === '/regime/fills') return reply({ fills: [], pageInfo: { page: 0, totalPages: 1 }, summary: {}, cycleIds: [] })
    if (path === '/regime/manual-trades') return reply({ trades: [] })
    if (path === '/regime/chart-data') return reply({ data: {} })
    if (path === '/state' || path === '/regime/open-orders') return reply({ orders: [] })
    if (path === '/status') return reply({ currentPrice: 100 })
    if (path === '/backtest/run' || path === '/optimizer/run') return reply({ success: false, error: 'Fixture does not run simulations' }, 400)
    return reply({ success: true })
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  expect(pairErrors).toEqual([])
})

function mount(path) {
  window.history.replaceState({}, '', path)
  render(<BrowserRouter><App /></BrowserRouter>)
}

it.each([
  ['/', 'Funds'],
  ['/notifications', 'Telegram Notifications'],
  ['/backups', 'Backups'],
  ['/systems', 'Celestial Body Showcase'],
  ['/ai', 'AI Providers'],
  ['/updown/analysis', 'Scorecard Analysis'],
  ['/updown', 'UpDown BTC Perp Longs'],
  ['/sentinel', 'News Sentinel'],
  ['/arbitrage', 'Arbitrage Monitor'],
  ['/gateway', 'Gateway access'],
  ['/gateway/logs', 'Gateway Logs'],
])('renders one shared page heading at %s', async (url, title) => {
  mount(url)
  const heading = await screen.findByRole('heading', { level: 1, name: title })
  expect(screen.getAllByRole('heading', { level: 1 })).toEqual([heading])
  expect(heading.classList.contains('text-2xl')).toBe(true)
})

it('requires a nonempty pair when building a fund query', () => {
  expect(() => pairQuery(undefined)).toThrow('pair is required')
  expect(() => pairQuery('')).toThrow('pair is required')
  expect(pairQuery('CRO_USD')).toBe('?pair=CRO_USD')
})

it('reads each configured fund explicitly from Overview', async () => {
  mount('/')
  await screen.findByRole('heading', { name: 'Funds' })
  await waitFor(() => {
    expect(requests.filter(request => request.path === '/regime/status').map(request => request.pair).sort())
      .toEqual([regimePair, dcaPair].sort())
  })
})

it.each([
  [regimePair, '', 'Regime Engine is not running', '/regime/config'],
  [regimePair, '/config', 'Bot Configuration', '/summary'],
  [regimePair, '/transactions', 'Open Orders', '/regime/fills'],
  [regimePair, '/charts', 'No chart data available', '/candles'],
  [regimePair, '/cost-basis', 'Cycle-Based Cost Breakdown', '/regime/fills/cycles'],
  [dcaPair, '', 'Fund Assets', '/status'],
  [dcaPair, '/config', 'Bot Configuration', '/summary'],
  [dcaPair, '/transactions', 'No transactions found', '/summary'],
  [dcaPair, '/charts', 'Price History with Buy/Sell Targets & Cost Basis', '/summary'],
  [dcaPair, '/cost-basis', /no cost basis data available/i, '/status'],
  [dcaPair, '/backtest', 'Backtest Configuration', '/backtest/run', /run backtest/i],
  [dcaPair, '/optimizer', 'DCA Parameter Optimizer', '/optimizer/run', /run \d+ tests/i],
  [dcaPair, '/keys', 'Coinbase Advanced Trade API', '/keys'],
  [dcaPair, '/logs', 'Tail:'],
])('opens %s%s with the selected fund', async (pair, tab, visible, endpoint, action) => {
  selectedPair = pair
  mount(`/coinbase/${pair}${tab}`)
  await screen.findByText(visible, {}, { timeout: 5000 })
  const headings = screen.getAllByRole('heading', { level: 1 })
  expect(headings).toHaveLength(1)
  expect(headings[0].classList.contains('text-2xl')).toBe(true)
  if (action) fireEvent.click(await screen.findByRole('button', { name: action }))
  if (endpoint) {
    await waitFor(() => expect(requests).toContainEqual({
      path: endpoint, pair: endpoint === '/keys' ? null : pair, method: action ? 'POST' : 'GET',
    }))
  }
})
