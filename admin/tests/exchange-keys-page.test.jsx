import React from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import App from '../src/App'
import ConfigEditor from '../src/components/ConfigEditor'
import ExchangeKeysPage from '../src/components/ExchangeKeysPage'
import { BrowserRouter } from '../src/lib/router'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { renderWithToasts } from './renderWithToasts'

vi.mock('../src/hooks/useTradeEvents', () => ({ useTradeEvents: () => {} }))
vi.mock('../src/hooks/useRealtimeConnection', () => ({ useRealtimeConnection: () => true }))
vi.mock('../src/components/sentinel/AlertBanner', () => ({ default: () => null }))
vi.mock('../src/components/LegacyDcaBanner', () => ({ default: () => null }))
vi.mock('../src/components/RegimeDashboard', () => ({
  default: ({ exchange, pair }) => <div>Dashboard for {exchange}/{pair}</div>,
}))

beforeEach(() => {
  fakeRealtime({ shared: true, startConnected: true })
  window.history.replaceState({}, '', '/')
})

it('lets an operator with zero funds open /keys, inspect all three exchange statuses, switch exchanges, and save keys', async () => {
  const keyState = { coinbase: false, gemini: true, cryptocom: false }
  mockApi([
    'GET /api/exchanges',
    'GET /api/coinbase/keys',
    'GET /api/gemini/keys',
    'GET /api/cryptocom/keys',
    'PUT /api/cryptocom/keys',
  ], async (url, options) => {
    if (url === '/api/exchanges') return jsonReply({ exchanges: [] })
    if (options?.method === 'PUT' && url === '/api/cryptocom/keys') {
      keyState.cryptocom = true
      return jsonReply({ success: true })
    }
    const exchange = url.split('/')[2]
    return jsonReply({ configured: Boolean(keyState[exchange]), fields: {} })
  })

  window.history.replaceState({}, '', '/keys')
  render(<BrowserRouter><App /></BrowserRouter>)

  expect(await screen.findByRole('heading', { level: 1, name: 'Exchange Keys' })).toBeTruthy()
  const switcher = screen.getByRole('navigation', { name: 'Exchanges' })
  await waitFor(() => {
    expect(within(switcher).getByRole('link', { name: /Coinbase/ }).textContent).toContain('Not configured')
    expect(within(switcher).getByRole('link', { name: /Gemini/ }).textContent).toContain('Configured')
    expect(within(switcher).getByRole('link', { name: /Crypto\.com/ }).textContent).toContain('Not configured')
  })

  // Switch to Crypto.com and save credentials with zero funds configured
  fireEvent.click(within(switcher).getByRole('link', { name: /Crypto\.com/ }))
  expect(await screen.findByRole('heading', { level: 2, name: 'Crypto.com API' })).toBeTruthy()
  expect(window.location.pathname).toBe('/keys/cryptocom')
  expect(screen.getByText('These keys will be shared by all Crypto.com funds you create.')).toBeTruthy()

  fireEvent.change(screen.getByLabelText(/API Key/), { target: { value: 'crypto-key' } })
  fireEvent.change(screen.getByLabelText(/API Secret/), { target: { value: 'crypto-secret' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Keys' }))

  await waitFor(() => {
    const updatedSwitcher = screen.getByRole('navigation', { name: 'Exchanges' })
    expect(within(updatedSwitcher).getByRole('link', { name: /Crypto\.com/ }).textContent).toContain('Configured')
  })
})

it('renders exchange API keys inline within the fund workspace without redirecting or showing setup copy, and refreshes funds on save/delete', async () => {
  let coinbaseConfigured = false
  let exchangesCalls = 0
  mockApi([
    'GET /api/exchanges',
    'GET /api/coinbase/keys',
    'PUT /api/coinbase/keys',
    'DELETE /api/coinbase/keys',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
  ], async (url, options) => {
    if (url === '/api/exchanges') {
      exchangesCalls += 1
      return jsonReply({ exchanges: [{ name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC' }] })
    }
    if (options?.method === 'PUT' && url === '/api/coinbase/keys') {
      coinbaseConfigured = true
      return jsonReply({ success: true })
    }
    if (options?.method === 'DELETE' && url === '/api/coinbase/keys') {
      coinbaseConfigured = false
      return jsonReply({ success: true })
    }
    if (url === '/api/coinbase/keys') return jsonReply({ configured: coinbaseConfigured, fields: {} })
    if (url.includes('/regime/manual-trades')) return jsonReply({ success: true, trades: [] })
    return jsonReply({ status: { isRunning: false } })
  })

  window.history.replaceState({}, '', '/coinbase/BTC-USDC/keys')
  render(<BrowserRouter><App /></BrowserRouter>)

  // Stays on /:exchange/:pair/keys with API Keys heading and FundSubNav mounted
  expect(await screen.findByRole('heading', { level: 1, name: 'API Keys' })).toBeTruthy()
  expect(window.location.pathname).toBe('/coinbase/BTC-USDC/keys')

  // Top nav highlights Funds (not Exchange Keys)
  const sectionsNav = screen.getByRole('navigation', { name: 'Sections' })
  expect(within(sectionsNav).getByRole('link', { name: 'Funds' }).getAttribute('aria-current')).toBe('page')
  expect(within(sectionsNav).getByRole('link', { name: 'Exchange Keys' }).getAttribute('aria-current')).toBeNull()

  // FundSubNav stays mounted with API Keys active
  const fundNav = screen.getByRole('navigation', { name: 'Fund views' })
  expect(within(fundNav).getByRole('link', { name: 'API Keys' }).getAttribute('aria-current')).toBe('page')

  // Never shows Setting up banner on routine fund API Keys visits
  expect(screen.queryByRole('region', { name: 'Fund setup return' })).toBeNull()
  expect(screen.queryByText(/Setting up/i)).toBeNull()

  // Compact shared-scope notice names the exchange and links to /keys/:exchange
  const scopeNotice = await screen.findByRole('region', { name: 'Exchange API key scope' })
  expect(scopeNotice.textContent).toContain('Shared across Coinbase funds')
  expect(scopeNotice.textContent).toContain('BTC-USDC')
  expect(within(scopeNotice).getByRole('link', { name: /Manage all exchanges/ }).getAttribute('href')).toBe('/keys/coinbase')

  // KeysConfig renders inline and refreshes fund list on save and delete
  expect(await screen.findByRole('heading', { level: 2, name: 'Coinbase Advanced Trade API' })).toBeTruthy()
  const initialExchangesCalls = exchangesCalls

  fireEvent.change(await screen.findByLabelText(/API Key Name/), { target: { value: 'organizations/org/apiKeys/key' } })
  fireEvent.change(screen.getByLabelText(/Private Key/), { target: { value: '-----BEGIN EC PRIVATE KEY-----\nabc\n-----END EC PRIVATE KEY-----' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Keys' }))
  await waitFor(() => expect(exchangesCalls).toBe(initialExchangesCalls + 1))

  fireEvent.click(await screen.findByRole('button', { name: 'Delete Keys' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Delete Coinbase keys' }))
  await waitFor(() => expect(exchangesCalls).toBe(initialExchangesCalls + 2))
})

it('shows SetupReturnBanner on /keys/:exchange when arriving from EmptyRegimeState setup link and returns to fund setup after saving', async () => {
  let coinbaseConfigured = false
  mockApi([
    'GET /api/exchanges',
    'GET /api/coinbase/keys',
    'GET /api/gemini/keys',
    'GET /api/cryptocom/keys',
    'PUT /api/coinbase/keys',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
  ], async (url, options) => {
    if (url === '/api/exchanges') return jsonReply({ exchanges: [{ name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC' }] })
    if (options?.method === 'PUT' && url === '/api/coinbase/keys') {
      coinbaseConfigured = true
      return jsonReply({ success: true })
    }
    if (url === '/api/coinbase/keys') return jsonReply({ configured: coinbaseConfigured, fields: {} })
    if (url.endsWith('/keys')) return jsonReply({ configured: false, fields: {} })
    if (url.includes('/regime/manual-trades')) return jsonReply({ success: true, trades: [] })
    return jsonReply({ status: { isRunning: false } })
  })

  window.history.replaceState({}, '', '/keys/coinbase?returnTo=%2Fcoinbase%2FBTC-USDC&setup=1')
  render(<BrowserRouter><App /></BrowserRouter>)

  const returnBanner = await screen.findByRole('region', { name: 'Fund setup return' })
  expect(returnBanner.textContent).toContain('Setting up Coinbase / BTC-USDC')

  fireEvent.change(await screen.findByLabelText(/API Key Name/), { target: { value: 'organizations/org/apiKeys/key' } })
  fireEvent.change(screen.getByLabelText(/Private Key/), { target: { value: '-----BEGIN EC PRIVATE KEY-----\nabc\n-----END EC PRIVATE KEY-----' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Keys' }))

  await waitFor(() => expect(returnBanner.textContent).toContain('Saved — ready to finish Coinbase / BTC-USDC'))

  fireEvent.click(within(returnBanner).getByRole('link', { name: 'Return to BTC-USDC setup' }))
  expect(await screen.findByText('Dashboard for coinbase/BTC-USDC')).toBeTruthy()
  expect(window.location.pathname).toBe('/coinbase/BTC-USDC')
})

it('shows the Return to fund setup bar on ConfigEditor when arriving from fund setup', async () => {
  mockApi([
    'GET /api/coinbase/config?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
  ], async (url) => {
    if (url.includes('/presets/')) return jsonReply({ presets: {} })
    return jsonReply({ productId: 'BTC-USDC', dryRun: true, regime: {} })
  })

  window.history.replaceState({}, '', '/coinbase/BTC-USDC/config?returnTo=%2Fcoinbase%2FBTC-USDC&setup=1')
  renderWithToasts(
    <BrowserRouter>
      <ConfigEditor exchange="coinbase" pair="BTC-USDC" engineRunning={false} />
    </BrowserRouter>,
  )

  const returnBanner = await screen.findByRole('region', { name: 'Fund setup return' })
  expect(returnBanner.textContent).toContain('Setting up Coinbase / BTC-USDC')
  expect(within(returnBanner).getByRole('link', { name: 'Return to BTC-USDC setup' }).getAttribute('href')).toBe('/coinbase/BTC-USDC')
})

it('preserves AddFundModal draft across Exchange Keys setup, updates banner after saving, and restores the modal on return', async () => {
  let coinbaseConfigured = false
  mockApi([
    'GET /api/exchanges',
    'GET /api/coinbase/keys',
    'GET /api/gemini/keys',
    'GET /api/cryptocom/keys',
    'PUT /api/coinbase/keys',
    'GET /api/presets/aggressiveness',
  ], async (url, options) => {
    if (url === '/api/exchanges') return jsonReply({ exchanges: [] })
    if (url === '/api/presets/aggressiveness') {
      return jsonReply({
        presets: {
          conservative: { kFactor: 0.8, minIntervalMs: 180000 },
          moderate: { kFactor: 0.65, minIntervalMs: 120000 },
          aggressive: { kFactor: 0.5, minIntervalMs: 90000 },
          maximum: { kFactor: 0.3, minIntervalMs: 60000 },
        },
      })
    }
    if (options?.method === 'PUT' && url === '/api/coinbase/keys') {
      coinbaseConfigured = true
      return jsonReply({ success: true })
    }
    if (url === '/api/coinbase/keys') return jsonReply({ configured: coinbaseConfigured, fields: {} })
    return jsonReply({ configured: false, fields: {} })
  })

  window.history.replaceState({}, '', '/')
  render(<BrowserRouter><App /></BrowserRouter>)

  // Open AddFundModal from Overview and fill in draft values
  fireEvent.click(await screen.findByRole('button', { name: '+ Add Fund' }))
  const dialog = await screen.findByRole('dialog', { name: 'Add Fund' })
  expect(await within(dialog).findByText('Not configured')).toBeTruthy()
  fireEvent.change(within(dialog).getByLabelText('Pair'), { target: { value: 'SOL-USDC' } })
  fireEvent.change(within(dialog).getByLabelText('Initial Capital (quote currency)'), { target: { value: '4200' } })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Aggressive' }))
  fireEvent.click(within(dialog).getByLabelText(/Start in dry-run mode/))

  // Click Configure keys -> navigates directly to /keys/coinbase with return banner
  fireEvent.click(within(dialog).getByRole('link', { name: 'Configure keys' }))
  expect(screen.queryByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeNull()
  await waitFor(() => expect(window.location.pathname).toBe('/keys/coinbase'))
  const returnBanner = await screen.findByRole('region', { name: 'Fund setup return' })
  expect(returnBanner.textContent).toContain('Setting up Coinbase / SOL-USDC')

  // Save keys -> banner updates to Saved state
  fireEvent.change(await screen.findByLabelText(/API Key Name/), { target: { value: 'organizations/org/apiKeys/key' } })
  fireEvent.change(screen.getByLabelText(/Private Key/), { target: { value: '-----BEGIN EC PRIVATE KEY-----\nabc\n-----END EC PRIVATE KEY-----' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Keys' }))
  await waitFor(() => expect(returnBanner.textContent).toContain('Saved — ready to finish Coinbase / SOL-USDC'))

  // Click Return to fund setup -> restores origin route, reopens AddFundModal with draft values and Configured badge
  fireEvent.click(within(returnBanner).getByRole('link', { name: 'Return to fund setup' }))
  const restoredDialog = await screen.findByRole('dialog', { name: 'Add Fund' })
  expect(window.location.pathname).toBe('/')
  expect(window.location.search).toBe('')
  expect(within(restoredDialog).getByLabelText('Exchange').value).toBe('coinbase')
  expect(within(restoredDialog).getByLabelText('Pair').value).toBe('SOL-USDC')
  expect(within(restoredDialog).getByLabelText('Initial Capital (quote currency)').value).toBe('4200')
  expect(within(restoredDialog).getByLabelText(/Start in dry-run mode/).checked).toBe(false)
  expect(within(restoredDialog).getByRole('button', { name: 'Aggressive' }).getAttribute('aria-pressed')).toBe('true')
  expect(await within(restoredDialog).findByText('Configured')).toBeTruthy()
})

it('rejects external, traversal, or non-setup returnTo parameters', async () => {
  const { parseSetupReturn, buildExchangeKeysPath } = await import('../src/utils/setupReturn.mjs')
  expect(parseSetupReturn('?returnTo=https%3A%2F%2Fevil.example&resume=add-fund')).toBeNull()
  expect(parseSetupReturn('?returnTo=%2F%2Fevil.example&resume=add-fund')).toBeNull()
  expect(parseSetupReturn('?returnTo=%2F..%2Fsecret&resume=add-fund')).toBeNull()
  expect(parseSetupReturn('?returnTo=%2Ffoo%3Fbar%3D1&resume=add-fund')).toBeNull()
  expect(parseSetupReturn('?returnTo=%2Fcoinbase%2FBTC-USDC')).toBeNull()
  expect(parseSetupReturn('?returnTo=%2Fcoinbase%2FBTC-USDC&setup=1')).toEqual({
    mode: 'fund',
    path: '/coinbase/BTC-USDC',
    exchange: 'coinbase',
    pair: 'BTC-USDC',
  })
  expect(parseSetupReturn('?returnTo=%2F&resume=add-fund')).toEqual({
    mode: 'add-fund',
    path: '/?resume=add-fund',
    returnTo: '/',
    resume: 'add-fund',
  })
  expect(buildExchangeKeysPath('coinbase', { returnTo: '//evil.example', resume: 'add-fund' })).toBe('/keys/coinbase')
  expect(buildExchangeKeysPath('coinbase', { exchange: 'coinbase', pair: 'BTC-USDC' })).toBe('/keys/coinbase')
  expect(buildExchangeKeysPath('coinbase', { exchange: 'coinbase', pair: 'BTC-USDC', fromSetup: true })).toBe('/keys/coinbase?returnTo=%2Fcoinbase%2FBTC-USDC&setup=1')
})

it('does not open AddFundModal on ?resume=add-fund when draft is missing, malformed, or belongs to a different origin', async () => {
  const { clearAddFundDraft, saveAddFundDraft, loadAddFundDraft } = await import('../src/utils/addFundDraft.mjs')
  clearAddFundDraft()
  mockApi([
    'GET /api/exchanges',
    'GET /api/coinbase/keys',
    'GET /api/gemini/keys',
    'GET /api/cryptocom/keys',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/presets/aggressiveness',
  ], async (url) => {
    if (url === '/api/exchanges') {
      return jsonReply({ exchanges: [{ name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC' }] })
    }
    if (url === '/api/presets/aggressiveness') {
      return jsonReply({
        presets: {
          conservative: { kFactor: 0.8, minIntervalMs: 180000 },
          moderate: { kFactor: 0.65, minIntervalMs: 120000 },
          aggressive: { kFactor: 0.5, minIntervalMs: 90000 },
          maximum: { kFactor: 0.3, minIntervalMs: 60000 },
        },
      })
    }
    if (url.endsWith('/keys')) return jsonReply({ configured: true, fields: {} })
    return jsonReply({ status: { isRunning: false } })
  })

  // 1. Missing draft on /?resume=add-fund strips query param and never opens a default modal
  window.history.replaceState({}, '', '/?resume=add-fund')
  const first = render(<BrowserRouter><App /></BrowserRouter>)
  await waitFor(() => expect(window.location.search).toBe(''))
  expect(screen.queryByRole('dialog', { name: 'Add Fund' })).toBeNull()
  first.unmount()

  // 2. Malformed/stale draft on /?resume=add-fund is cleared and never opens a default modal
  sessionStorage.setItem('critical-mass:add-fund-draft', JSON.stringify({ exchange: 'coinbase' }))
  window.history.replaceState({}, '', '/?resume=add-fund')
  const second = render(<BrowserRouter><App /></BrowserRouter>)
  await waitFor(() => expect(window.location.search).toBe(''))
  expect(screen.queryByRole('dialog', { name: 'Add Fund' })).toBeNull()
  expect(sessionStorage.getItem('critical-mass:add-fund-draft')).toBeNull()
  second.unmount()

  // 3. Valid draft for /coinbase/BTC-USDC is NOT consumed on /?resume=add-fund,
  //    and IS consumed once on /coinbase/BTC-USDC?resume=add-fund
  expect(saveAddFundDraft({
    exchange: 'coinbase',
    pair: 'SOL-USDC',
    totalAllocation: '2100',
    dryRun: false,
    preset: 'aggressive',
    returnTo: '/coinbase/BTC-USDC',
  })).toBe(true)

  window.history.replaceState({}, '', '/?resume=add-fund')
  const third = render(<BrowserRouter><App /></BrowserRouter>)
  await waitFor(() => expect(window.location.search).toBe(''))
  expect(screen.queryByRole('dialog', { name: 'Add Fund' })).toBeNull()
  expect(loadAddFundDraft({ expectedReturnTo: '/coinbase/BTC-USDC' })?.pair).toBe('SOL-USDC')
  third.unmount()

  window.history.replaceState({}, '', '/coinbase/BTC-USDC?resume=add-fund')
  const fourth = render(<BrowserRouter><App /></BrowserRouter>)
  const restoredDialog = await screen.findByRole('dialog', { name: 'Add Fund' })
  expect(window.location.search).toBe('')
  expect(within(restoredDialog).getByLabelText('Pair').value).toBe('SOL-USDC')
  expect(within(restoredDialog).getByLabelText('Initial Capital (quote currency)').value).toBe('2100')
  expect(loadAddFundDraft()).toBeNull()
  fourth.unmount()

  // 4. ExchangeKeysPage hides SetupReturnBanner when ?resume=add-fund has no matching draft
  window.history.replaceState({}, '', '/keys/coinbase?returnTo=%2F&resume=add-fund')
  const fifth = render(<BrowserRouter><App /></BrowserRouter>)
  expect(await screen.findByRole('heading', { level: 1, name: 'Exchange Keys' })).toBeTruthy()
  expect(screen.queryByRole('region', { name: 'Fund setup return' })).toBeNull()
  fifth.unmount()
})

it('cancels in-flight key status requests cleanly under StrictMode and unmount without unhandled AbortError rejections', async () => {
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)

  try {
    mockApi([
      'GET /api/coinbase/keys',
      'GET /api/gemini/keys',
      'GET /api/cryptocom/keys',
    ], (_url, options) => new Promise((_resolve, reject) => {
      const abortErr = new DOMException('signal is aborted without reason', 'AbortError')
      if (options?.signal?.aborted) {
        reject(abortErr)
        return
      }
      options?.signal?.addEventListener('abort', () => reject(abortErr), { once: true })
    }))

    window.history.replaceState({}, '', '/keys/coinbase')
    const { unmount } = renderWithToasts(
      <React.StrictMode>
        <BrowserRouter>
          <ExchangeKeysPage funds={[]} />
        </BrowserRouter>
      </React.StrictMode>,
    )

    unmount()
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(unhandled).toEqual([])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

it('records Unavailable status when an exchange key status request fails with a server error', async () => {
  mockApi([
    'GET /api/coinbase/keys',
    'GET /api/gemini/keys',
    'GET /api/cryptocom/keys',
  ], async (url) => {
    if (url === '/api/gemini/keys') return jsonReply({ error: 'Key store offline' }, 503)
    return jsonReply({ configured: true, fields: {} })
  })

  window.history.replaceState({}, '', '/keys/coinbase')
  renderWithToasts(
    <BrowserRouter>
      <ExchangeKeysPage funds={[]} />
    </BrowserRouter>,
  )

  const switcher = screen.getByRole('navigation', { name: 'Exchanges' })
  await waitFor(() => {
    expect(within(switcher).getByRole('link', { name: /Coinbase/ }).textContent).toContain('Configured')
    expect(within(switcher).getByRole('link', { name: /Gemini/ }).textContent).toContain('Unavailable')
    expect(within(switcher).getByRole('link', { name: /Crypto\.com/ }).textContent).toContain('Configured')
  })
})

it('marks only the selected exchange link as current and drops the forced-colors bottom border from the others (#3602)', async () => {
  mockApi([
    'GET /api/coinbase/keys',
    'GET /api/gemini/keys',
    'GET /api/cryptocom/keys',
  ], async () => jsonReply({ configured: false, fields: {} }))

  window.history.replaceState({}, '', '/keys/gemini')
  renderWithToasts(
    <BrowserRouter>
      <ExchangeKeysPage funds={[]} />
    </BrowserRouter>,
  )

  const switcher = screen.getByRole('navigation', { name: 'Exchanges' })
  const selected = within(switcher).getByRole('link', { name: /Gemini/ })
  const unselected = [within(switcher).getByRole('link', { name: /Coinbase/ }), within(switcher).getByRole('link', { name: /Crypto\.com/ })]
  expect(selected.getAttribute('aria-current')).toBe('page')
  expect(selected.className).not.toContain('forced-colors:border-b-0')
  for (const link of unselected) {
    expect(link.getAttribute('aria-current')).toBeNull()
    expect(link.className).toContain('forced-colors:border-b-0')
    expect(link.className).toContain('forced-colors:pb-[calc(0.625rem+2px)]')
  }
})

// Setup-return banner: only the return target's own key changes may flip it to "Saved" or back (#3665).
function renderSetupReturnFlow(initialConfigured) {
  const keyState = { ...initialConfigured }
  const requests = []
  mockApi([
    'GET /api/exchanges',
    'GET /api/coinbase/keys',
    'GET /api/gemini/keys',
    'GET /api/cryptocom/keys',
    'PUT /api/coinbase/keys',
    'PUT /api/gemini/keys',
    'DELETE /api/coinbase/keys',
    'GET /api/coinbase/regime/status?pair=BTC-USDC',
    'GET /api/coinbase/regime/manual-trades?pair=BTC-USDC',
  ], async (url, options) => {
    if (url === '/api/exchanges') return jsonReply({ exchanges: [{ name: 'coinbase', pair: 'BTC-USDC', productId: 'BTC-USDC' }] })
    const method = options?.method || 'GET'
    if (method !== 'GET') requests.push(`${method} ${url}`)
    const exchange = url.split('/')[2]
    if (method === 'PUT' && url.endsWith('/keys')) {
      keyState[exchange] = true
      return jsonReply({ success: true })
    }
    if (method === 'DELETE' && url.endsWith('/keys')) {
      keyState[exchange] = false
      return jsonReply({ success: true })
    }
    if (url.endsWith('/keys')) return jsonReply({ configured: Boolean(keyState[exchange]), fields: {} })
    if (url.includes('/regime/manual-trades')) return jsonReply({ success: true, trades: [] })
    return jsonReply({ status: { isRunning: false } })
  })
  window.history.replaceState({}, '', '/keys/coinbase?returnTo=%2Fcoinbase%2FBTC-USDC&setup=1')
  render(<BrowserRouter><App /></BrowserRouter>)
  return { requests }
}

async function saveCoinbaseKeys(returnBanner) {
  fireEvent.change(await screen.findByLabelText(/API Key Name/), { target: { value: 'organizations/org/apiKeys/key' } })
  fireEvent.change(screen.getByLabelText(/Private Key/), { target: { value: '-----BEGIN EC PRIVATE KEY-----\nabc\n-----END EC PRIVATE KEY-----' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Keys' }))
  await waitFor(() => expect(returnBanner.textContent).toContain('Saved — ready to finish Coinbase / BTC-USDC'))
}

it('does not turn the setup return banner green when the target exchange keys are deleted (#3665)', async () => {
  renderSetupReturnFlow({ coinbase: true })
  const returnBanner = await screen.findByRole('region', { name: 'Fund setup return' })
  expect(returnBanner.textContent).toContain('Setting up Coinbase / BTC-USDC')

  fireEvent.click(await screen.findByRole('button', { name: 'Delete Keys' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Delete Coinbase keys' }))

  await waitFor(() => expect(screen.getByText('API keys deleted successfully!')).toBeTruthy())
  await waitFor(() => expect(within(screen.getByRole('navigation', { name: 'Exchanges' })).getByRole('link', { name: /Coinbase/ }).textContent).toContain('Not configured'))
  expect(returnBanner.textContent).toContain('Setting up Coinbase / BTC-USDC')
  expect(returnBanner.textContent).not.toContain('Saved')
})

it('does not turn the setup return banner green when keys are saved on a different exchange tab (#3665)', async () => {
  const { requests } = renderSetupReturnFlow({})
  const returnBanner = await screen.findByRole('region', { name: 'Fund setup return' })
  expect(returnBanner.textContent).toContain('Setting up Coinbase / BTC-USDC')

  fireEvent.click(within(screen.getByRole('navigation', { name: 'Exchanges' })).getByRole('link', { name: /Gemini/ }))
  expect(await screen.findByRole('heading', { level: 2, name: 'Gemini API' })).toBeTruthy()
  fireEvent.change(screen.getByLabelText(/API Key$/), { target: { value: 'account-key' } })
  fireEvent.change(screen.getByLabelText(/API Secret/), { target: { value: 'gemini-secret' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Keys' }))

  await waitFor(() => expect(requests).toContain('PUT /api/gemini/keys'))
  await screen.findByText('API keys saved successfully!')
  await waitFor(() => expect(within(screen.getByRole('navigation', { name: 'Exchanges' })).getByRole('link', { name: /Gemini/ }).textContent).toContain('Configured'))
  expect(screen.getByRole('region', { name: 'Fund setup return' }).textContent).toContain('Setting up Coinbase / BTC-USDC')
  expect(screen.getByRole('region', { name: 'Fund setup return' }).textContent).not.toContain('Saved')
})

it('turns the banner green and refreshes the target badge when the target exchange keys are saved (#3665)', async () => {
  renderSetupReturnFlow({})
  const returnBanner = await screen.findByRole('region', { name: 'Fund setup return' })
  await saveCoinbaseKeys(returnBanner)
  await waitFor(() => expect(within(screen.getByRole('navigation', { name: 'Exchanges' })).getByRole('link', { name: /Coinbase/ }).textContent).toContain('Configured'))
})

it('returns the banner to "Setting up" when the target exchange keys are deleted after saving (#3665)', async () => {
  renderSetupReturnFlow({})
  const returnBanner = await screen.findByRole('region', { name: 'Fund setup return' })
  await saveCoinbaseKeys(returnBanner)

  fireEvent.click(await screen.findByRole('button', { name: 'Delete Keys' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Delete Coinbase keys' }))

  await waitFor(() => expect(returnBanner.textContent).toContain('Setting up Coinbase / BTC-USDC'))
  expect(returnBanner.textContent).not.toContain('Saved')
})

it('runs the page onSave prop after saving and after deleting keys (#3665)', async () => {
  const onSave = vi.fn()
  mockApi([
    'GET /api/coinbase/keys',
    'GET /api/gemini/keys',
    'GET /api/cryptocom/keys',
    'PUT /api/coinbase/keys',
    'DELETE /api/coinbase/keys',
  ], async (url, options) => {
    if (options?.method === 'PUT' || options?.method === 'DELETE') return jsonReply({ success: true })
    return jsonReply({ configured: url.startsWith('/api/coinbase'), fields: {} })
  })

  window.history.replaceState({}, '', '/keys/coinbase')
  renderWithToasts(
    <BrowserRouter>
      <ExchangeKeysPage funds={[]} onSave={onSave} />
    </BrowserRouter>,
  )

  fireEvent.change(await screen.findByLabelText(/API Key Name/), { target: { value: 'organizations/org/apiKeys/key' } })
  fireEvent.change(screen.getByLabelText(/Private Key/), { target: { value: '-----BEGIN EC PRIVATE KEY-----\nabc\n-----END EC PRIVATE KEY-----' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Keys' }))
  await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))

  fireEvent.click(await screen.findByRole('button', { name: 'Delete Keys' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Delete Coinbase keys' }))
  await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2))
})

it('shows Unreadable file badge on exchange tab and card when backend reports KEYS_UNREADABLE', async () => {
  mockApi([
    'GET /api/coinbase/keys',
    'GET /api/gemini/keys',
    'GET /api/cryptocom/keys',
  ], async (url) => {
    if (url === '/api/coinbase/keys') {
      return jsonReply({ configured: false, code: 'KEYS_UNREADABLE', error: 'Saved exchange key file could not be read.' }, 500)
    }
    return jsonReply({ configured: false, fields: {} })
  })

  window.history.replaceState({}, '', '/keys/coinbase')
  renderWithToasts(
    <BrowserRouter>
      <ExchangeKeysPage funds={[]} />
    </BrowserRouter>,
  )

  const switcher = screen.getByRole('navigation', { name: 'Exchanges' })
  await waitFor(() => {
    expect(within(switcher).getByRole('link', { name: /Coinbase/ }).textContent).toContain('Unreadable file')
    expect(within(switcher).getByRole('link', { name: /Gemini/ }).textContent).toContain('Not configured')
  })
  expect(await screen.findByRole('heading', { name: 'Saved Coinbase key file is unreadable' })).toBeTruthy()
})

it('preserves Unreadable file tab badge across a transient 503 Retry Check until a definitive recovered read', async () => {
  let phase = 'corrupt'
  mockApi([
    'GET /api/coinbase/keys',
    'GET /api/gemini/keys',
    'GET /api/cryptocom/keys',
  ], async (url) => {
    if (url === '/api/coinbase/keys') {
      if (phase === 'corrupt') {
        return jsonReply({ configured: false, code: 'KEYS_CORRUPT', error: 'Saved exchange key file is corrupt.' }, 500)
      }
      if (phase === 'transient') {
        return jsonReply({ error: 'Service temporarily unavailable' }, 503)
      }
      return jsonReply({ configured: true, fields: { name: true, privateKey: true } })
    }
    return jsonReply({ configured: false, fields: {} })
  })

  window.history.replaceState({}, '', '/keys/coinbase')
  renderWithToasts(
    <BrowserRouter>
      <ExchangeKeysPage funds={[]} />
    </BrowserRouter>,
  )

  const switcher = screen.getByRole('navigation', { name: 'Exchanges' })
  await waitFor(() => {
    expect(within(switcher).getByRole('link', { name: /Coinbase/ }).textContent).toContain('Unreadable file')
  })

  // Retry Check hits transient 503 -> tab badge stays Unreadable file
  phase = 'transient'
  fireEvent.click(screen.getByRole('button', { name: 'Retry Check' }))
  await screen.findByText('Failed to load keys')
  expect(within(switcher).getByRole('link', { name: /Coinbase/ }).textContent).toContain('Unreadable file')

  // Retry Check succeeds -> tab badge updates to Configured
  phase = 'recovered'
  fireEvent.click(screen.getByRole('button', { name: 'Retry Check' }))
  await waitFor(() => {
    expect(within(switcher).getByRole('link', { name: /Coinbase/ }).textContent).toContain('Configured')
  })
})

