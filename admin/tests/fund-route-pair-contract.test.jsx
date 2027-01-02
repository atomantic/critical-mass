import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import App from '../src/App'
import { BrowserRouter } from '../src/lib/router'
import { pairQuery } from '../src/utils/api'
import { jsonReply, mockApi, scorecardRoute } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

// The Simple DCA banner has its own tests (legacy-dca-notice.test.jsx).
vi.mock('../src/components/LegacyDcaBanner', () => ({ default: () => null }))

beforeEach(() => { fakeRealtime({ shared: true, startConnected: true }) })

vi.mock('@react-three/fiber', async (importOriginal) => ({
  ...await importOriginal(),
  Canvas: () => null,
}))

const regimePair = 'BTC-USDC'
const otherPair = 'ETH-USDC'
const root = '/api/coinbase'
const funds = [
  { name: 'coinbase', pair: regimePair, productId: regimePair, enabled: true },
  { name: 'coinbase', pair: otherPair, productId: otherPair, enabled: true },
]
const fundPaths = /^\/(?:config|state|candles|regime\/.+)$/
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
    'GET /api/arbitrage/alerts?limit=500',
    'GET /api/arbitrage/snapshot',
    'GET /api/arbitrage/status',
    'GET /api/auth/session',
    'GET /api/backups',
    'GET /api/coinbase/candles?pair=BTC-USDC&granularity=ONE_MINUTE&limit=60',
    'GET /api/coinbase/config?pair=BTC-USDC',
    'GET /api/coinbase/keys',
    'GET /api/gemini/keys',
    'GET /api/cryptocom/keys',
    'GET /api/coinbase/regime/chart-data?pair=BTC-USDC',
    'GET /api/coinbase/regime/config?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills/cycles?pair=BTC-USDC',
    'GET /api/coinbase/regime/fills?pair=BTC-USDC&paged=true&page=0&pageSize=100&side=all&cycle=all&sortField=timestamp&sortDir=desc&cycleOptionsPaged=true&cycleSearch=&cycleLimit=100',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=ETH-USDC',
    'GET /api/coinbase/state?pair=BTC-USDC',
    'GET /api/exchanges',
    'GET /api/notifications/config',
    'GET /api/notifications/stats',
    'GET /api/presets/aggressiveness',
    'GET /api/providers',
    'GET /api/sentinel/alerts?limit=50',
    'GET /api/sentinel/status',
    scorecardRoute(7),
    scorecardRoute(30),
    'GET /api/updown/status',
    'GET /api/updown/config',
    'GET /api/updown/trades?order=desc&limit=50&offset=0',
    'GET /api/btc-feed/seconds?seconds=300',
    'GET /api/updown/candles?tf=1m',
    'GET /api/updown/candles?tf=5m',
    'GET /api/updown/providers',
    'GET /api/updown/up-dip',
  ], async (input, options) => {
    const url = new URL(input, window.location.origin)
    const { pathname } = url
    const path = pathname.slice(root.length)
    const pair = url.searchParams.get('pair')
    if (pathname === '/api/exchanges') return reply({ exchanges: funds })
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

    const config = { productId: pair, regime: {} }
    if (path === '/config') return reply(config)
    if (path === '/regime/config') return reply({ config })
    if (path === '/regime/status') return reply({ status })
    if (path === '/regime/fills/cycles') return reply({ detailFills: [], buyCount: 0, sellCount: 0, pnlPoints: [] })
    if (path === '/regime/fills') return reply({ fills: [], pageInfo: { page: 0, totalPages: 1 }, summary: {}, cycleIds: [] })
    if (path === '/regime/manual-trades') return reply({ trades: [] })
    if (path === '/regime/chart-data') return reply({ data: {} })
    if (path === '/state') return reply({ orders: [] })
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
  ['/keys', 'Exchange Keys'],
  ['/presets', 'Aggressiveness Presets'],
  ['/notifications', 'Telegram Notifications'],
  ['/backups', 'Backups'],
  ['/systems', 'Celestial Body Showcase'],
  ['/ai', 'AI Providers'],
  ['/updown/analysis', 'UpDown BTC Perp Longs'],
  ['/updown', 'UpDown BTC Perp Longs'],
  ['/sentinel', 'News Sentinel'],
  ['/arbitrage', 'Arbitrage Monitor'],
  ['/gateway', 'Gateway access'],
  ['/gateway/logs', 'Gateway Logs'],
])('renders one shared page heading at %s', async (url, title) => {
  await mount(url)
  const heading = await screen.findByRole('heading', { level: 1, name: title })
  expect(screen.getAllByRole('heading', { level: 1 })).toEqual([heading])
  expect(heading.classList.contains('text-2xl')).toBe(true)
  // PageHeader sets the title in an effect, which can run after the heading appears.
  await waitFor(() => expect(document.title).toBe(`${title} - Critical Mass Admin`))
})

it('links the Systems showcase from the top navigation', async () => {
  await mount('/')
  const links = await screen.findAllByRole('link', { name: 'Systems' })
  expect(links.length).toBeGreaterThan(0)
  for (const link of links) expect(link.getAttribute('href')).toBe('/systems')
})

it('redirects /updown/analysis to /updown?tab=analysis and forwards any range query parameter', async () => {
  await mount('/updown/analysis?range=30d')
  const analysisTab = await screen.findByRole('tab', { name: 'Analysis' })
  expect(window.location.pathname).toBe('/updown')
  expect(window.location.search).toBe('?tab=analysis&range=30d')
  expect(analysisTab.getAttribute('aria-selected')).toBe('true')
  expect(await screen.findByRole('button', { name: '30d', pressed: true })).toBeTruthy()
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
      .toEqual([regimePair, otherPair].sort())
  })
})

it.each([
  [regimePair, '', 'Regime Engine is not running', '/regime/config'],
  [regimePair, '/config', 'Bot Configuration', '/config'],
  [regimePair, '/transactions', 'Reconcile Ledger', '/regime/fills'],
  // There are no Charts or Cost Basis tabs: old links open the Dashboard.
  [regimePair, '/charts', 'Regime Engine is not running', '/candles', undefined, `/coinbase/${regimePair}`],
  [regimePair, '/cost-basis', 'Regime Engine is not running', '/regime/fills/cycles', undefined, `/coinbase/${regimePair}`],
  [regimePair, '/keys', 'Coinbase Advanced Trade API', '/keys'],
  [regimePair, '/logs', 'Lines:'],
])('opens %s%s with the selected fund', async (pair, tab, visible, endpoint, action, landsAt) => {
  selectedPair = pair
  await mount(`/coinbase/${pair}${tab}`)
  if (landsAt) await waitFor(() => expect(window.location.pathname).toBe(landsAt))
  await screen.findByText(visible)
  const headings = screen.getAllByRole('heading', { level: 1 })
  expect(headings).toHaveLength(1)
  expect(headings[0].classList.contains('text-2xl')).toBe(true)
  if (tab === '/transactions') {
    expect(requests.filter(({ path }) => path === '/config')).toEqual([])
  }
  if (action) fireEvent.click(await screen.findByRole('button', { name: action }))
  if (endpoint) {
    await waitFor(() => expect(requests).toContainEqual({
      path: endpoint, pair: endpoint === '/keys' ? null : pair, method: action ? 'POST' : 'GET',
    }))
  }
})
