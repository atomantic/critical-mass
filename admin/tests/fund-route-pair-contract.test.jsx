import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import App from '../src/App'
import { BrowserRouter } from '../src/lib/router'
import { pairQuery } from '../src/utils/api'
import { jsonReply, mockApi, scorecardRoute } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

beforeEach(() => { fakeRealtime({ shared: true, startConnected: true }) })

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
const reply = (data, status = 200) => jsonReply(data, status)
const requests = []
const pairErrors = []
let selectedPair

beforeEach(() => {
  requests.length = 0
  pairErrors.length = 0
  selectedPair = null
  mockApi([
    'GET /api/arbitrage/alerts?limit=200',
    'GET /api/arbitrage/snapshot',
    'GET /api/arbitrage/status',
    'GET /api/auth/session',
    'GET /api/backups',
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/config?pair=BTC-USDC',
    'GET /api/coinbase/keys',
    'GET /api/coinbase/optimizer/cache?pair=ETH-USDC',
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/regime/open-orders?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=ETH-USDC',
    'GET /api/coinbase/state?pair=BTC-USDC',
    'GET /api/coinbase/status?pair=ETH-USDC',
    'GET /api/coinbase/summary?pair=BTC-USDC',
    'GET /api/coinbase/summary?pair=ETH-USDC',
    'GET /api/exchanges',
    'GET /api/notifications/config',
    'GET /api/notifications/stats',
    'GET /api/presets/aggressiveness',
    'GET /api/providers',
    'GET /api/sentinel/alerts',
    'GET /api/sentinel/status',
    scorecardRoute(7),
    'GET /api/updown/status',
    'GET /api/updown/config',
    'GET /api/updown/signals',
    'GET /api/updown/trades',
    'GET /api/btc-feed/seconds?seconds=300',
    'GET /api/updown/candles',
    'GET /api/updown/providers',
    'GET /api/updown/up-dip',
    'POST /api/coinbase/backtest/run?pair=ETH-USDC',
    'POST /api/coinbase/optimizer/run?pair=ETH-USDC',
  ], async (input, options) => {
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
  })
})

afterEach(() => {
  expect(pairErrors).toEqual([])
})

async function mount(path) {
  window.history.replaceState({}, '', path)
  await act(async () => { render(<BrowserRouter><App /></BrowserRouter>) })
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
  await mount(url)
  const heading = await screen.findByRole('heading', { level: 1, name: title }, { timeout: 10000 })
  expect(screen.getAllByRole('heading', { level: 1 })).toEqual([heading])
  expect(heading.classList.contains('text-2xl')).toBe(true)
})

it('requires a nonempty pair when building a fund query', () => {
  expect(() => pairQuery(undefined)).toThrow('pair is required')
  expect(() => pairQuery('')).toThrow('pair is required')
  expect(pairQuery('CRO_USD')).toBe('?pair=CRO_USD')
})

it('reads each configured fund explicitly from Overview', async () => {
  await mount('/')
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
  // A regime fund has no Charts tab: old links open the Dashboard, which backfills candles.
  [regimePair, '/charts', 'Regime Engine is not running', '/candles', undefined, `/coinbase/${regimePair}`],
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
])('opens %s%s with the selected fund', async (pair, tab, visible, endpoint, action, landsAt) => {
  selectedPair = pair
  await mount(`/coinbase/${pair}${tab}`)
  if (landsAt) await waitFor(() => expect(window.location.pathname).toBe(landsAt))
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
