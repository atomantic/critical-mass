import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import App from '../src/App'
import { BrowserRouter } from '../src/lib/router'
import { mockApi } from './fixtures/vitestApi'
import { getRealtimeClient } from '../src/lib/realtime'
import { fakeRealtime } from './fixtures/fakeRealtime'

vi.mock('../src/hooks/useTradeEvents', () => ({ useTradeEvents: () => {} }))
vi.mock('../src/hooks/useRealtimeConnection', () => ({ useRealtimeConnection: () => true }))
let socket
beforeEach(() => { socket = fakeRealtime({ shared: true, startConnected: true }) })

vi.mock('../src/components/sentinel/AlertBanner', () => ({ default: () => null }))
vi.mock('../src/components/LegacyDcaBanner', () => ({ default: () => null }))
vi.mock('../src/components/arbitrage/Dashboard', () => ({ default: () => <h1>Arbitrage dashboard</h1> }))
vi.mock('../src/components/celestial/CelestialVisualization', () => ({ default: () => null }))
vi.mock('../src/components/RegimeDashboard', () => ({ default: () => <h1>Regime dashboard</h1> }))
vi.mock('../src/components/ConfigEditor', () => ({
  default: ({ exchange, pair }) => <h1>Config for {exchange}/{pair}</h1>,
}))


const response = data => Response.json(data)
const geminiFund = { name: 'gemini', pair: 'BTCUSD', productId: 'BTCUSD' }
const mount = path => {
  window.history.replaceState({}, '', path)
  return render(<BrowserRouter><App /></BrowserRouter>)
}

it('shows fund health toasts across routes and releases the listener on unmount', async () => {
  mockApi([
    'GET /api/exchanges',
    'GET /api/gemini/regime/status?pair=BTCUSD',
    'GET /api/gemini/regime/manual-trades?pair=BTCUSD',
  ], async url => response(url === '/api/exchanges'
    ? { exchanges: [geminiFund] }
    : url.includes('/regime/manual-trades')
      ? { success: true, trades: [] }
      : { config: { productId: 'BTCUSD' }, status: { isRunning: false } }))
  const { unmount } = mount('/gemini/BTCUSD/config')
  await screen.findByRole('heading', { name: 'Config for gemini/BTCUSD' })
  const health = { exchange: 'coinbase', pair: 'ETH-USD' }

  act(() => socket.emit('regime:health', { ...health, mode: 'SAFE', reason: 'IPC request timeout (coinbase)' }))
  const warning = screen.getByText('[coinbase/ETH-USD] Safe mode active — new entries paused').closest('[role="alert"]')
  expect(warning.classList.contains('bg-yellow-900/90')).toBe(true)
  expect(within(warning).getByText(/Coinbase engine did not respond in time/)).toBeTruthy()
  expect(warning.textContent).not.toContain('IPC request timeout')

  fireEvent.click(screen.getByRole('link', { name: 'Arbitrage', exact: true }))
  await screen.findByRole('heading', { name: 'Arbitrage dashboard' })
  expect(getRealtimeClient().listeners('regime:health').length).toBe(1)

  act(() => {
    socket.emit('regime:health', { ...health, mode: 'AUTH_DENIED', reason: 'IP outside the allowlist' })
    socket.emit('regime:health', { ...health, mode: 'ACTIVE', reason: null })
  })
  const error = screen.getByText('[coinbase/ETH-USD] API key denied — trading paused').closest('[role="alert"]')
  expect(error.classList.contains('bg-red-900/90')).toBe(true)
  expect(within(error).getByText('IP outside the allowlist')).toBeTruthy()
  const success = screen.getByText('[coinbase/ETH-USD] Trading health restored').closest('[role="alert"]')
  expect(success.classList.contains('bg-green-900/90')).toBe(true)

  unmount()
  expect(getRealtimeClient().listeners('regime:health').length).toBe(0)
})

it('stays on a direct Arbitrage visit after the fund list arrives', async () => {
  let release
  const pending = new Promise(resolve => { release = resolve })
  mockApi(['GET /api/exchanges'], () => pending)
  mount('/arbitrage')
  await screen.findByRole('heading', { name: 'Arbitrage dashboard' })
  await act(async () => release(response({ exchanges: [geminiFund] })))
  expect(window.location.pathname).toBe('/arbitrage')
  expect(screen.queryByRole('navigation', { name: 'Fund views' })).toBeNull()
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/exchanges'])
})

it('waits for a configured pair before redirecting a legacy exchange URL', async () => {
  let release
  const pending = new Promise(resolve => { release = resolve })
  mockApi([
    'GET /api/exchanges',
    'GET /api/gemini/regime/status?pair=BTCUSD',
    'GET /api/gemini/regime/manual-trades?pair=BTCUSD',
  ], url => url === '/api/exchanges'
    ? pending
    : Promise.resolve(response(url.includes('/regime/manual-trades')
      ? { success: true, trades: [] }
      : { status: { isRunning: false } })))
  mount('/gemini')
  expect(screen.getByText('Loading...').textContent).toBe('Loading...')
  expect(window.location.pathname).toBe('/gemini')
  await act(async () => release(response({ exchanges: [geminiFund] })))
  await screen.findByRole('heading', { name: 'Regime dashboard' })
  expect(window.location.pathname).toBe('/gemini/BTCUSD')
})

it('opens the regime views for a fund whose config still carries a Simple DCA enabled flag, and sends old Charts links to its dashboard', async () => {
  const dcaFund = { name: 'gemini', pair: 'BTCUSD', productId: 'BTCUSD', enabled: true }
  mockApi([
    'GET /api/exchanges',
    'GET /api/gemini/regime/status?pair=BTCUSD',
    'GET /api/gemini/regime/manual-trades?pair=BTCUSD',
  ], async url => response(url === '/api/exchanges'
    ? { exchanges: [dcaFund] }
    : url.includes('/regime/manual-trades')
      ? { success: true, trades: [] }
      : { status: { isRunning: false, lifecycle: { lifecycle: 'active' } } }))
  mount('/gemini/BTCUSD/charts')
  await waitFor(() => expect(window.location.pathname).toBe('/gemini/BTCUSD'))
  await screen.findByRole('heading', { name: 'Regime dashboard' })
  const tabs = screen.getByRole('navigation', { name: 'Fund views' })
  const tabNames = ['Dashboard', 'Transactions', 'Config', 'API Keys', 'Logs']
  expect(within(tabs).getAllByRole('link').map(link => link.textContent).filter(name => tabNames.includes(name) || name === 'Charts' || name === 'Cost Basis'))
    .toEqual(tabNames)
  expect(fetch.mock.calls.some(([url]) => String(url).includes('/config?'))).toBe(false)
})

it('sends unmatched routes to Overview without selecting a fallback fund', async () => {
  mockApi(['GET /api/exchanges'], async () => response({ exchanges: [] }))
  mount('/unknown/path/to/panel')
  await waitFor(() => expect(window.location.pathname).toBe('/'))
  expect(screen.queryByRole('navigation', { name: 'Fund views' })).toBeNull()
})

it('creates a fund from Overview and waits for the shell list before opening the fund dashboard', async () => {
  let created = false
  let release
  const pending = new Promise(resolve => { release = resolve })
  mockApi([
    'GET /api/exchanges',
    'GET /api/gemini/keys',
    'GET /api/presets/aggressiveness',
    'GET /api/gemini/regime/status?pair=BTCUSD',
    'GET /api/gemini/regime/manual-trades?pair=BTCUSD',
    'GET /api/gemini/regime/status?pair=ETHUSD',
    'GET /api/gemini/regime/manual-trades?pair=ETHUSD',
    'POST /api/gemini/funds',
  ], async (url, options) => {
    if (url === '/api/exchanges') return created ? pending : response({ exchanges: [geminiFund] })
    if (url === '/api/gemini/keys') return response({ configured: true })
    if (url === '/api/presets/aggressiveness') return response({ presets: { moderate: { kFactor: 0.65, minIntervalMs: 120000 } } })
    if (url.includes('/regime/manual-trades')) return response({ success: true, trades: [] })
    if (url === '/api/gemini/funds' && options?.method === 'POST') {
      created = true
      return response({ success: true })
    }
    return response({ config: { productId: 'ETHUSD' }, status: { isRunning: false } })
  })
  mount('/')
  fireEvent.click(await screen.findByRole('button', { name: '+ Add Fund' }))
  const dialog = screen.getByRole('dialog', { name: 'Add Fund' })
  fireEvent.change(within(dialog).getByLabelText('Pair'), { target: { value: 'ETHUSD' } })
  const createButton = within(dialog).getByRole('button', { name: 'Create Fund' })
  await waitFor(() => expect(createButton.disabled).toBe(false))
  fireEvent.click(createButton)
  await waitFor(() => expect(created).toBe(true))
  expect(window.location.pathname).toBe('/')
  await act(async () => release(response({ exchanges: [geminiFund, { ...geminiFund, pair: 'ETHUSD', productId: 'ETHUSD' }] })))
  await screen.findByRole('heading', { name: 'Regime dashboard' })
  expect(window.location.pathname).toBe('/gemini/ETHUSD')
  expect(screen.queryByText(/No configured fund matches/)).toBeNull()
})
