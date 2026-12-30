import React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import App from '../src/App'
import OperatorLogin from '../src/components/OperatorLogin'
import { BrowserRouter } from '../src/lib/router'
import { preloadInitialRoute } from '../src/routeChunks'
import { mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'

// Route-level behaviour of the code-split shell: a shared loading announcement,
// chunk-failure recovery, and per-fund remounts of lazily loaded fund pages.
vi.mock('../src/hooks/useTradeEvents', () => ({ useTradeEvents: () => {} }))
vi.mock('../src/hooks/useRealtimeConnection', () => ({ useRealtimeConnection: () => true }))
beforeEach(() => { fakeRealtime({ shared: true, startConnected: true }) })
vi.mock('../src/components/sentinel/AlertBanner', () => ({ default: () => {
  if (mocks.alertBanner.mode === 'throw') throw new Error('alert banner crashed')
  return null
} }))
vi.mock('../src/components/LegacyDcaBanner', () => ({ default: () => null }))
const mocks = vi.hoisted(() => ({
  overview: { mode: 'ok' },
  alertBanner: { mode: 'ok' },
  regimeDashboard: { mode: 'ok' },
  mounts: [],
  loadLogViewer: vi.fn(),
  loadExchangeKeysPage: vi.fn(),
  loadKeysConfig: vi.fn(),
  exchangesFail: false,
}))
vi.mock('../src/components/LogViewer', () => {
  mocks.loadLogViewer()
  return { default: () => <div>Private gateway logs</div> }
})
vi.mock('../src/components/ExchangeKeysPage', () => {
  mocks.loadExchangeKeysPage()
  return { default: () => <div>Exchange keys page</div> }
})
vi.mock('../src/components/KeysConfig', () => {
  mocks.loadKeysConfig()
  return { default: () => <div>Keys config</div> }
})
vi.mock('../src/components/Overview', () => ({
  default: () => {
    if (mocks.overview.mode === 'throw') throw new Error('chunk failed')
    return <div>Overview page</div>
  },
}))
vi.mock('../src/components/RegimeDashboard', async () => {
  const { useEffect } = await import('react')
  function RegimeDashboard({ exchange, pair }) {
    // Mount-only on purpose: a remount, not a prop change, records a new entry.
    useEffect(() => { mocks.mounts.push(`${exchange}/${pair}`) }, []) // eslint-disable-line react-hooks/exhaustive-deps
    if (mocks.regimeDashboard.mode === 'throw') throw new Error('fund route crashed')
    return <div>Regime dashboard {exchange}/{pair}</div>
  }
  return { default: RegimeDashboard }
})

const response = (data) => Response.json(data)
const fund = (name, pair) => ({ name, pair, productId: pair })

beforeEach(() => {
  mocks.overview.mode = 'ok'
  mocks.alertBanner.mode = 'ok'
  mocks.regimeDashboard.mode = 'ok'
  mocks.exchangesFail = false
  mocks.mounts.length = 0
  mockApi([
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/regime/status?pair=ETH-USDC',
    'GET /api/coinbase/regime/manual-trades?pair=ETH-USDC',
    'GET /api/exchanges',
  ], (url) => {
    if (url === '/api/exchanges') {
      if (mocks.exchangesFail) return Promise.resolve(Response.json({}, { status: 503 }))
      return Promise.resolve(response({ exchanges: [fund('coinbase', 'BTC-USDC'), fund('coinbase', 'ETH-USDC')] }))
    }
    if (url.includes('/regime/status')) return Promise.resolve(response({ status: { isRunning: false, lifecycle: { lifecycle: 'active' } } }))
    if (url.includes('/regime/manual-trades')) return Promise.resolve(response({ success: true, trades: [] }))
    return Promise.resolve(response({}))
  })
})
afterEach(() => {
  window.history.replaceState({}, '', '/')
  vi.restoreAllMocks()
})

const mount = (path) => {
  window.history.replaceState({}, '', path)
  return render(<BrowserRouter><App /></BrowserRouter>)
}

it('announces route loading through a polite status region until the lazy page arrives', async () => {
  mount('/')
  const status = screen.getAllByRole('status').find(el => el.textContent === 'Loading...')
  expect(status?.getAttribute('aria-live')).toBe('polite')
  await screen.findByText('Overview page')
  expect(screen.queryByText('Loading...')).toBeNull()
})

it('starts fetching a known route while the session check gates its UI and data', async () => {
  window.history.replaceState({}, '', '/gateway/logs')
  const probe = Promise.withResolvers()
  mockApi(['GET /api/auth/session'], () => probe.promise)

  preloadInitialRoute(window.location.pathname)
  render(<OperatorLogin><BrowserRouter><App /></BrowserRouter></OperatorLogin>)
  await waitFor(() => expect(mocks.loadLogViewer).toHaveBeenCalledOnce())
  expect(screen.getByText('Checking operator session…')).toBeTruthy()
  expect(screen.queryByText('Private gateway logs')).toBeNull()
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/auth/session'])

  probe.resolve(response({ required: true, authenticated: false }))
  expect(await screen.findByRole('heading', { name: 'Operator sign-in' })).toBeTruthy()
})

it('preloads ExchangeKeysPage instead of KeysConfig for legacy per-fund keys URLs', async () => {
  preloadInitialRoute('/coinbase/BTC-USDC/keys')
  await waitFor(() => expect(mocks.loadExchangeKeysPage).toHaveBeenCalledOnce())
  expect(mocks.loadKeysConfig).not.toHaveBeenCalled()
})

it('recovers from a failed route with Try again in-place reset, logging, and a Reload page button', async () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.overview.mode = 'throw'
  const reload = vi.fn()
  const original = window.location
  Object.defineProperty(window, 'location', { configurable: true, value: { ...original, reload, pathname: original.pathname, href: original.href } })
  try {
    mount('/')
    await screen.findByText('This page could not be loaded.')
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('[RouteErrorBoundary] Route failed:'),
      expect.any(Error),
      expect.objectContaining({ componentStack: expect.any(String) }),
    )

    // Secondary Reload page button still triggers a full reload.
    fireEvent.click(screen.getByRole('button', { name: 'Reload page' }))
    expect(reload).toHaveBeenCalledTimes(1)

    // Primary Try again resets the boundary in place without reloading.
    mocks.overview.mode = 'ok'
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Overview page')).toBeTruthy()
    expect(reload).toHaveBeenCalledTimes(1)
  } finally {
    Object.defineProperty(window, 'location', { configurable: true, value: original })
  }
})

it('catches shell component crashes in ShellErrorBoundary and recovers via Try again', async () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.alertBanner.mode = 'throw'
  mount('/')
  expect(await screen.findByText('Critical Mass hit an unexpected error.')).toBeTruthy()
  expect(screen.getByRole('alert')).toBeTruthy()
  expect(consoleError).toHaveBeenCalledWith(
    expect.stringContaining('[ShellErrorBoundary] Application shell failed:'),
    expect.any(Error),
    expect.objectContaining({ componentStack: expect.any(String) }),
  )

  mocks.alertBanner.mode = 'ok'
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(await screen.findByText('Overview page')).toBeTruthy()
})

it('renders the route error title inside RetryBanner without a duplicate PageHeader on fund routes', async () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.regimeDashboard.mode = 'throw'
  mount('/coinbase/BTC-USDC')

  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('This page could not be loaded.')
  expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['Fund Dashboard'])
  expect(screen.queryByRole('heading', { name: 'This page could not be loaded.' })).toBeNull()
  expect(consoleError).toHaveBeenCalledWith(
    expect.stringContaining('[RouteErrorBoundary] Route failed:'),
    expect.any(Error),
    expect.objectContaining({ componentStack: expect.any(String) }),
  )

  mocks.regimeDashboard.mode = 'ok'
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  expect(await screen.findByText('Regime dashboard coinbase/BTC-USDC')).toBeTruthy()
})

it('renders a RetryBanner inside main when funds fail to load on a fund route and recovers on Retry fund list', async () => {
  mocks.exchangesFail = true
  mount('/coinbase/BTC-USDC')
  const main = screen.getByRole('main')
  const retryButton = await screen.findByRole('button', { name: 'Retry fund list' })
  expect(main.contains(retryButton)).toBe(true)
  expect(main.textContent).toContain('Gateway returned 503')

  mocks.exchangesFail = false
  fireEvent.click(retryButton)
  expect(await screen.findByText('Regime dashboard coinbase/BTC-USDC')).toBeTruthy()
})

it('remounts the fund page when the fund changes', async () => {
  mount('/coinbase/BTC-USDC')
  await screen.findByText('Regime dashboard coinbase/BTC-USDC')
  expect(document.title).toBe('Fund Dashboard - coinbase/BTC-USDC - Critical Mass Admin')
  window.history.pushState({}, '', '/coinbase/ETH-USDC')
  await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')) })
  await screen.findByText('Regime dashboard coinbase/ETH-USDC')
  expect(document.title).toBe('Fund Dashboard - coinbase/ETH-USDC - Critical Mass Admin')
  await waitFor(() => expect(mocks.mounts).toEqual(['coinbase/BTC-USDC', 'coinbase/ETH-USDC']))
})
