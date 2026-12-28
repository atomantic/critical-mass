import React from 'react'
import { expect, it } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import KeysConfig from '../src/components/KeysConfig'
import { BrowserRouter, Link, Route, Routes } from '../src/lib/router'
import { mockApi } from './fixtures/vitestApi'


async function showConnectionResult(result) {
  mockApi(['GET /api/gemini/keys', 'POST /api/gemini/test-connection'], async url => Response.json(url.endsWith('/keys')
      ? { configured: true, fields: {} }
      : result))
  render(<KeysConfig exchange="gemini" funds={[]} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Test Connection' }))
  return screen.findByText(/Connected to Gemini/)
}

it('labels the checked quote currency and announces the same zero-balance result', async () => {
  await showConnectionResult({
    success: true,
    productId: 'BTC-USDC',
    quoteCurrency: 'USDC',
    balance: { available: 0 },
  })

  expect(screen.getByText('Available USDC: 0.00 (quote currency of BTC-USDC) No USDC balance found on this account.')).toBeTruthy()
  await waitFor(() => expect(
    screen.getAllByRole('status').some(el => el.textContent === '✓ Connected to Gemini Available USDC: 0.00 (quote currency of BTC-USDC) No USDC balance found on this account.'),
  ).toBe(true))
  expect(document.body.textContent).not.toContain('$')
})

it('uses eight decimals for crypto balances and omits a missing currency unit', async () => {
  await showConnectionResult({ success: true, quoteCurrency: 'BTC', productId: 'ETH-BTC', balance: { available: 0.123456789 } })
  expect(screen.getByText('Available BTC: 0.12345679 (quote currency of ETH-BTC)')).toBeTruthy()
})

it('shows the amount without a unit when the response has no quote currency', async () => {
  await showConnectionResult({ success: true, balance: { available: 0.12 } })
  expect(screen.getByText('Available: 0.12')).toBeTruthy()
})

it('says a key save may have been applied when no reply was read', async () => {
  mockApi(['GET /api/gemini/keys', 'PUT /api/gemini/keys'], async (url, options) => {
    if (options?.method === 'PUT') throw new TypeError('Failed to fetch')
    return Response.json({ configured: false, fields: {} })
  })
  render(<KeysConfig exchange="gemini" funds={[]} />)
  fireEvent.change(await screen.findByLabelText(/API Key/), { target: { value: 'account-abc' } })
  fireEvent.change(screen.getByLabelText(/API Secret/), { target: { value: 'secret' } })
  fireEvent.click(screen.getByRole('button', { name: /save/i }))

  expect((await screen.findAllByText(/may have reached the server/)).length).toBeGreaterThan(0)
})

it('ExchangeKeysPage keys KeysConfig by exchange so a failed load on a new exchange shows no stale configured state', async () => {
  const { default: pageSource } = await import('../src/components/ExchangeKeysPage.jsx?raw')
  expect(pageSource).toMatch(/<KeysConfig[\s\S]*key=\{selectedExchange\}/)

  mockApi(['GET /api/gemini/keys', 'GET /api/kraken/keys'], async url => url.includes('/gemini/')
    ? Response.json({ configured: true, fields: {}, createdAt: '2026-01-01T00:00:00Z' })
    : Response.json({}, { status: 500 }))
  const view = render(<KeysConfig key="gemini" exchange="gemini" funds={[]} />)
  await screen.findByRole('button', { name: 'Test Connection' })
  view.rerender(<KeysConfig key="kraken" exchange="kraken" funds={[]} />)
  await screen.findByText(/Failed to load keys/)
  expect(screen.queryByText(/Stored on/)).toBeNull()
  expect(screen.queryByText('Configured')).toBeNull()
})

it('guards unsaved key edits against route navigation and page unload until discarded or saved', async () => {
  window.history.replaceState({}, '', '/gemini/BTCUSD/keys')
  mockApi(['GET /api/gemini/keys', 'PUT /api/gemini/keys'], async (url, options) => {
    if (options?.method === 'PUT') return Response.json({ success: true })
    return Response.json({ configured: false, fields: {} })
  })

  render(
    <BrowserRouter>
      <Link to="/gateway">Leave page</Link>
      <Routes>
        <Route path="/gemini/BTCUSD/keys" element={<KeysConfig exchange="gemini" funds={[]} />} />
        <Route path="/gateway" element={<div>Gateway destination</div>} />
      </Routes>
    </BrowserRouter>,
  )

  const apiKeyInput = await screen.findByLabelText(/API Key/)
  fireEvent.change(apiKeyInput, { target: { value: 'account-unsaved' } })

  // beforeunload is prevented while keys are typed
  const unload = new Event('beforeunload', { cancelable: true })
  expect(window.dispatchEvent(unload)).toBe(false)

  // Navigating away opens Discard Unsaved Changes?
  fireEvent.click(screen.getByRole('link', { name: 'Leave page' }))
  expect(await screen.findByRole('dialog', { name: 'Discard Unsaved Changes?' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Keep Editing' }))
  expect(screen.queryByText('Gateway destination')).toBeNull()
  expect(apiKeyInput.value).toBe('account-unsaved')

  // Discarding clears the unsaved-changes guard so navigation succeeds immediately
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
  fireEvent.click(screen.getByRole('link', { name: 'Leave page' }))
  expect(await screen.findByText('Gateway destination')).toBeTruthy()
  window.history.replaceState({}, '', '/')
})

it('reserves scroll room for the sticky Save bar and releases it on discard (#3426)', async () => {
  mockApi(['GET /api/gemini/keys'], async () => Response.json({ configured: false, fields: {} }))
  render(<KeysConfig exchange="gemini" funds={[]} />)
  const published = () => document.documentElement.style.getPropertyValue('--sticky-bottom-height')
  fireEvent.change(await screen.findByLabelText(/API Key/), { target: { value: 'account-abc' } })
  expect(document.querySelector('[data-settings-save-bar]').className).toContain('[@media(min-height:480px)]:sticky')
  expect(published()).toMatch(/px$/)
  document.documentElement.style.setProperty('--sticky-bottom-height', '70px')
  fireEvent.click(screen.getByRole('button', { name: /discard/i }))
  await waitFor(() => expect(published()).toBe('0px'))
})
