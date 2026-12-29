import React from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import App from '../src/App'
import { BrowserRouter } from '../src/lib/router'
// Warm the real lazy route before testing its requests and rendered values.
import '../src/components/ConfigEditor'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

// The shell must read fund data only on fund routes, once the fund list names
// the fund. Global pages are stubbed: only the shell's own requests matter.
vi.mock('../src/hooks/useTradeEvents', () => ({ useTradeEvents: () => {} }))
vi.mock('../src/hooks/useRealtimeConnection', () => ({ useRealtimeConnection: () => true }))
let socket
beforeEach(() => { socket = fakeRealtime({ shared: true, startConnected: true }) })
vi.mock('../src/components/Overview', () => ({ default: () => <div>Overview page</div> }))
vi.mock('../src/components/NotificationsConfig', () => ({ default: () => <div>Notifications page</div> }))
vi.mock('../src/components/BackupRestore', () => ({ default: () => <div>Backups page</div> }))
vi.mock('../src/components/Systems', () => ({ default: () => <div>Systems page</div> }))
vi.mock('../src/components/RegimeDashboard', async () => {
  const { useFundStatus } = await import('../src/hooks/useFundStatus')
  function ObserveLoadedStatus({ exchange, pair }) {
    const { status } = useFundStatus(exchange, pair)
    return status && <span>Route status loaded</span>
  }

  return {
    default: function RegimeDashboardFixture({ exchange, pair }) {
      const [showStatus, setShowStatus] = React.useState(false)
      return (
        <div>
          Regime dashboard
          <button onClick={() => setShowStatus(true)}>Read initial route status</button>
          {showStatus && <ObserveLoadedStatus exchange={exchange} pair={pair} />}
        </div>
      )
    },
  }
})
vi.mock('../src/components/sentinel/AlertBanner', () => ({ default: () => null }))
vi.mock('../src/components/LegacyDcaBanner', () => ({ default: () => null }))

const response = (data, ok = true, status = ok ? 200 : 400) => jsonReply(data, status)
const regimeFund = (name, pair = 'BTC-USDC') => ({ name, pair, productId: pair })
let exchangesPayload
let urls

let replyToApi
beforeEach(() => {
  urls = []
  exchangesPayload = { exchanges: [regimeFund('coinbase')] }
  replyToApi = vi.fn((url) => {
      urls.push(url)
      if (url === '/api/exchanges') return Promise.resolve(response(exchangesPayload))
      if (url.includes('/regime/status')) return Promise.resolve(response({ status: { isRunning: false, isDryRun: false, lifecycle: { lifecycle: 'active' } } }))
      if (url.includes('/manual-trades')) return Promise.resolve(response({ success: true, trades: [] }))
      if (url.includes('/config?')) return Promise.resolve(response({ productId: 'BTC-USDC', regime: { enabled: true, baseSizeUsdc: 111 } }))
      return Promise.resolve(response({}))
    })
  mockApi([
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/config?pair=BTC-USDC',
    'GET /api/exchanges',
    'GET /api/presets/aggressiveness',
  ], replyToApi)
})

const mount = (path) => {
  window.history.replaceState({}, '', path)
  return render(<BrowserRouter><App /></BrowserRouter>)
}
const fundReads = () => urls.filter(url => url.includes('/config?') || url.includes('/regime/status'))
const exchangeReads = () => urls.filter(url => url === '/api/exchanges')
const settle = async () => {
  await waitFor(() => expect(exchangeReads().length).toBeGreaterThan(0))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
}

for (const [path, text] of [['/', 'Overview page'], ['/backups', 'Backups page'], ['/notifications', 'Notifications page'], ['/systems', 'Systems page']]) {
  it(`${path} reads no fund data and shows no fund banner or sub-nav`, async () => {
    mount(path)
    await screen.findByText(text)
    await settle()
    expect(fundReads()).toEqual([])
    expect(screen.queryByRole('navigation', { name: 'Fund views' })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Start', exact: true })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Close Fund' })).toBeNull()
  })
}

for (const path of ['/', '/backups', '/notifications', '/systems']) {
  it(`${path} with zero funds configured shows no error banner`, async () => {
    exchangesPayload = { exchanges: [] }
    mount(path)
    await settle()
    expect(fundReads()).toEqual([])
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/Could not load/)).toBeNull()
    expect(screen.queryByRole('navigation', { name: 'Fund views' })).toBeNull()
  })
}

it('does not render global pages behind a pending fund request', async () => {
  // A fund read that never settles must not hold a global page.
  replyToApi.mockImplementation((url) => {
    urls.push(url)
    if (url === '/api/exchanges') return Promise.resolve(response(exchangesPayload))
    return new Promise(() => {})
  })
  mount('/backups')
  expect(await screen.findByText('Backups page')).toBeTruthy()
})

it('reads nothing for a fund the list does not name and says so', async () => {
  mount('/coinbase/ETH-USDC')
  await screen.findByText(/No configured fund matches/)
  await settle()
  expect(fundReads()).toEqual([])
  expect(screen.queryByText('Regime dashboard')).toBeNull()
})

it('reads nothing on a fund route until the fund list has loaded', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  replyToApi.mockImplementation((url) => {
    urls.push(url)
    if (url === '/api/exchanges') return gate.then(() => response(exchangesPayload))
    return Promise.resolve(response({ status: { isRunning: false, lifecycle: { lifecycle: 'active' } }, config: {} }))
  })
  mount('/coinbase/BTC-USDC')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  expect(fundReads()).toEqual([])
  await act(async () => release())
  await screen.findByText('Regime dashboard')
  await waitFor(() => expect(urls.some(url => url.includes('/regime/status'))).toBe(true))
})

it('reads fund config only on its own tab without reloading the fund list', async () => {
  mount('/coinbase/BTC-USDC')
  await screen.findByText('Regime dashboard')
  await screen.findByRole('button', { name: 'Start', exact: true })
  expect(urls.some(url => url.includes('/config?'))).toBe(false)
  // A pushed event for the fund must not trigger config reads off the Config tab.
  await act(async () => socket.emit('trade:event', { exchange: 'coinbase', pair: 'BTC-USDC' }))
  expect(urls.some(url => url.includes('/config?'))).toBe(false)

  fireEvent.click(screen.getByRole('link', { name: 'Config' }))
  // Include the first lazy Config import on a busy test worker.
  await screen.findByDisplayValue('111', {}, { timeout: 5000 })
  expect(urls.filter(url => url.includes('/config?'))).toEqual(['/api/coinbase/config?pair=BTC-USDC'])
  expect(exchangeReads()).toHaveLength(1)
})

it('drops fund banners, sub-nav and status when navigating from a fund to a global page', async () => {
  const error = 'Status service unavailable'
  replyToApi.mockImplementation((url) => {
    urls.push(url)
    if (url === '/api/exchanges') return Promise.resolve(response(exchangesPayload))
    if (url.includes('/regime/status')) return Promise.resolve(response({ error }, false, 502))
    return Promise.resolve(response({}))
  })
  mount('/coinbase/BTC-USDC')
  await screen.findByText('Coinbase engine connection issue')
  expect(screen.getByRole('navigation', { name: 'Fund views' })).toBeTruthy()
  fireEvent.click(screen.getAllByRole('link', { name: 'Backups' })[0])
  await screen.findByText('Backups page')
  expect(screen.queryByText('Coinbase engine connection issue')).toBeNull()
  expect(screen.queryByRole('navigation', { name: 'Fund views' })).toBeNull()
})

it('discards a status read that was in flight when the operator left the fund for a global page', async () => {
  let resolveStatus
  replyToApi.mockImplementation((url) => {
    urls.push(url)
    if (url === '/api/exchanges') return Promise.resolve(response(exchangesPayload))
    if (url.includes('/regime/status')) return new Promise(resolve => { resolveStatus = () => resolve(response({ status: { isRunning: true, lifecycle: { lifecycle: 'active' } } })) })
    return Promise.resolve(response({}))
  })
  mount('/coinbase/BTC-USDC')
  await waitFor(() => expect(resolveStatus).toBeTypeOf('function'))
  fireEvent.click(screen.getAllByRole('link', { name: 'Backups' })[0])
  await screen.findByText('Backups page')
  await act(async () => resolveStatus())
  // Back on the fund, the fresh read (not the stale one) decides the header.
  replyToApi.mockImplementation((url) => {
    urls.push(url)
    if (url === '/api/exchanges') return Promise.resolve(response(exchangesPayload))
    if (url.includes('/regime/status')) return Promise.resolve(response({ status: { isRunning: false, lifecycle: { lifecycle: 'active' } } }))
    return Promise.resolve(response({}))
  })
  fireEvent.click(screen.getAllByRole('link', { name: 'Funds' })[0])
  await screen.findByText('Overview page')
  window.history.pushState({}, '', '/coinbase/BTC-USDC')
  await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')) })
  expect(await screen.findByRole('button', { name: 'Start', exact: true })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Stop', exact: true })).toBeNull()
})

it('shares one status read when the route subscribes after the shell', async () => {
  mount('/coinbase/BTC-USDC')
  await screen.findByRole('button', { name: 'Start', exact: true })
  fireEvent.click(await screen.findByRole('button', { name: 'Read initial route status' }))
  await screen.findByText('Route status loaded')
  expect(fundReads()).toEqual(['/api/coinbase/regime/status?pair=BTC-USDC'])
})
