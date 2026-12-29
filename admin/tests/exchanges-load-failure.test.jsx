import React from 'react'
import { beforeEach, expect, it as baseIt, vi } from 'vitest'
const it = (name, fn) => baseIt(name, fn, 30000)
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import App from '../src/App'
import { BrowserRouter } from '../src/lib/router'
import { jsonReply, mockApi } from './fixtures/vitestApi'

// The Simple DCA banner has its own tests (legacy-dca-notice.test.jsx).
vi.mock('../src/components/LegacyDcaBanner', () => ({ default: () => null }))

vi.mock('../src/hooks/useTradeEvents', () => ({ useTradeEvents: () => {} }))
vi.mock('../src/hooks/useRealtimeConnection', () => ({ useRealtimeConnection: () => false }))


const response = (data, ok = true, status = ok ? 200 : 502) => jsonReply(data, status)
const fund = (name) => ({ name, pair: 'BTC-USDC', productId: 'BTC-USDC' })
let exchangesHandler, created

beforeEach(() => {
  window.history.replaceState({}, '', '/coinbase/BTC-USDC/config')
  created = false
  mockApi([
    'GET /api/coinbase/keys',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
    'GET /api/coinbase/config?pair=BTC-USDC',
    'GET /api/exchanges',
    'GET /api/presets/aggressiveness',
    'GET /api/sentinel/status',
    'POST /api/coinbase/funds',
  ], (url, options) => {
    if (url === '/api/exchanges') return Promise.resolve(exchangesHandler())
    if (url === '/api/presets/aggressiveness') return Promise.resolve(response({ presets: { moderate: { kFactor: 0.65, minIntervalMs: 120000 } } }))
    if (options?.method === 'POST' && url === '/api/coinbase/funds') { created = true; return Promise.resolve(response({ success: true })) }
    if (url.includes('/regime/status')) return Promise.resolve(response({ status: { isRunning: false, isDryRun: false, lifecycle: { lifecycle: 'active' } } }))
    if (url.includes('/regime/manual-trades')) return Promise.resolve(response({ success: true, trades: [] }))
    return Promise.resolve(response({ productId: 'BTC-USDC', regime: { enabled: true } }))
  })
})

const mount = () => render(<BrowserRouter><App /></BrowserRouter>)

it('shows Could not load funds with Retry, no Start/Stop or tabs, and recovers on Retry', async () => {
  let down = true
  exchangesHandler = () => down ? response({}, false, 502) : response({ exchanges: [fund('coinbase')] })
  mount()
  const alert = await screen.findByText(/Could not load funds/)
  expect(alert.textContent).toContain('502')
  for (const name of ['Start', 'Stop', 'Reopen']) expect(screen.queryByRole('button', { name, exact: true })).toBeNull()
  expect(screen.queryByRole('link', { name: 'Config' })).toBeNull()
  expect(document.querySelector('.exchange-selector')).toBeNull()

  down = false
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(document.querySelector('.exchange-selector')).toBeTruthy())
  expect(screen.queryByText(/Could not load funds/)).toBeNull()
  expect(await screen.findByRole('button', { name: 'Start', exact: true })).toBeTruthy()
})

it('treats a network rejection as a load failure instead of an unhandled rejection', async () => {
  exchangesHandler = () => { throw new Error('socket hang up') }
  const unhandled = vi.fn()
  process.on('unhandledRejection', unhandled)
  try {
    mount()
    expect((await screen.findByText(/Could not load funds/)).textContent).toContain('socket hang up')
  } finally {
    process.off('unhandledRejection', unhandled)
  }
  expect(unhandled).not.toHaveBeenCalled()
})

it('fund created but list refresh fails: success toast, refresh warning, modal closed', async () => {
  let refreshDown = false
  exchangesHandler = () => refreshDown ? response({}, false, 502) : response({ exchanges: [fund('coinbase')] })
  mount()
  await screen.findByRole('button', { name: 'Start', exact: true })
  fireEvent.click(document.querySelector('.exchange-selector > button'))
  fireEvent.click(screen.getByRole('button', { name: /Add Fund/ }))
  fireEvent.change(await screen.findByLabelText(/pair/i), { target: { value: 'ETH-USDC' } })
  fireEvent.change(screen.getByLabelText(/initial capital/i), { target: { value: '100' } })
  refreshDown = true
  const createButton = screen.getByRole('button', { name: 'Create Fund' })
  await waitFor(() => expect(createButton.disabled).toBe(false))
  fireEvent.click(createButton)
  expect(await screen.findByText(/Fund created: coinbase\/ETH-USDC/)).toBeTruthy()
  expect(await screen.findByText('Fund list not refreshed')).toBeTruthy()
  expect(created).toBe(true)
  expect(window.location.pathname).toBe('/coinbase/BTC-USDC/config')
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add Fund' })).toBeNull())
})
