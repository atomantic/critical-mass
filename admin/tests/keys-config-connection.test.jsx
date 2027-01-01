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

function mockDeletableKeys({ deleteStatus = 200 } = {}) {
  const state = { configured: true }
  mockApi(['GET /api/gemini/keys', 'DELETE /api/gemini/keys'], async (url, options) => {
    if (options?.method === 'DELETE') {
      if (deleteStatus !== 200) return Response.json({ error: 'Key store offline' }, { status: deleteStatus })
      state.configured = false
      return Response.json({ success: true })
    }
    return Response.json({ configured: state.configured, fields: {} })
  })
}

it('moves focus to the first credential field after a confirmed delete (#3602)', async () => {
  mockDeletableKeys()
  render(<KeysConfig exchange="gemini" funds={[]} />)
  const firstField = await screen.findByLabelText(/API Key/)
  fireEvent.click(screen.getByRole('button', { name: 'Delete Keys' }))
  fireEvent.click(screen.getByRole('button', { name: 'Delete Gemini keys' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete Keys' })).toBeNull())
  await waitFor(() => expect(document.activeElement).toBe(firstField))
})

it('keeps focus where it was after Cancel on the delete confirmation (#3602)', async () => {
  mockDeletableKeys()
  render(<KeysConfig exchange="gemini" funds={[]} />)
  const firstField = await screen.findByLabelText(/API Key/)
  const trigger = screen.getByRole('button', { name: 'Delete Keys' })
  trigger.focus()
  fireEvent.click(trigger)
  fireEvent.click(screen.getByRole('button', { name: 'Keep keys' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await waitFor(() => expect(document.activeElement).toBe(trigger))
  expect(document.activeElement).not.toBe(firstField)
})

it('does not move focus to the first field when the delete fails (#3602)', async () => {
  mockDeletableKeys({ deleteStatus: 500 })
  render(<KeysConfig exchange="gemini" funds={[]} />)
  const firstField = await screen.findByLabelText(/API Key/)
  fireEvent.click(screen.getByRole('button', { name: 'Delete Keys' }))
  fireEvent.click(screen.getByRole('button', { name: 'Delete Gemini keys' }))
  await screen.findByText(/Key store offline/)
  expect(document.activeElement).not.toBe(firstField)
})

it('shows Unreadable file badge, recovery alert with Retry Check, and confirms before overwriting corrupt keys', async () => {
  let state = 'corrupt'
  const putBodies = []
  const api = mockApi(['GET /api/coinbase/keys', 'PUT /api/coinbase/keys'], async (_url, options) => {
    if (options?.method === 'PUT') {
      putBodies.push(JSON.parse(options.body))
      state = 'configured'
      return Response.json({ success: true })
    }
    if (state === 'corrupt') {
      return Response.json({
        configured: false,
        code: 'KEYS_CORRUPT',
        error: 'Saved exchange key file is corrupt and could not be parsed.',
      }, { status: 500 })
    }
    return Response.json({ configured: true, fields: { name: true, privateKey: true } })
  })

  render(<KeysConfig exchange="coinbase" funds={[]} />)

  expect(await screen.findByText('Unreadable file')).toBeTruthy()
  expect(screen.getByRole('heading', { name: 'Saved Coinbase key file is unreadable' })).toBeTruthy()
  const retryButton = screen.getByRole('button', { name: 'Retry Check' })
  expect(retryButton).toBeTruthy()
  expect(screen.queryByText('Failed to load keys')).toBeNull()

  // Clicking Retry Check re-fetches key status
  const callsBeforeRetry = api.calls.length
  fireEvent.click(retryButton)
  await waitFor(() => expect(api.calls.length).toBeGreaterThan(callsBeforeRetry))

  // Typing new keys and clicking Save Keys opens DestructiveConfirmation instead of writing immediately
  fireEvent.change(screen.getByLabelText(/API Key Name/), { target: { value: 'organizations/org/apiKeys/key' } })
  fireEvent.change(screen.getByLabelText(/Private Key/), { target: { value: '-----BEGIN EC PRIVATE KEY-----\nabc\n-----END EC PRIVATE KEY-----' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Keys' }))

  const dialog = await screen.findByRole('dialog', { name: 'Overwrite unreadable Coinbase key file?' })
  expect(api.calls.filter(c => c.method === 'PUT')).toHaveLength(0)

  // Cancelling keeps the unreadable state and sends no PUT
  fireEvent.click(dialog.querySelector('button[type="button"]'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(api.calls.filter(c => c.method === 'PUT')).toHaveLength(0)

  // Confirming overwrite sends PUT and recovers to Configured
  fireEvent.click(screen.getByRole('button', { name: 'Save Keys' }))
  await screen.findByRole('dialog', { name: 'Overwrite unreadable Coinbase key file?' })
  fireEvent.click(screen.getByRole('button', { name: 'Overwrite Coinbase keys' }))

  await waitFor(() => expect(putBodies).toHaveLength(1))
  expect(putBodies[0]).toMatchObject({ confirmOverwrite: true })
  await waitFor(() => expect(screen.getByText('Configured')).toBeTruthy())
  expect(screen.queryByText('Unreadable file')).toBeNull()
})

it('preserves overwrite confirmation after Retry Check returns a transient 503 following KEYS_CORRUPT', async () => {
  let getCount = 0
  let saved = false
  const putBodies = []
  mockApi(['GET /api/coinbase/keys', 'PUT /api/coinbase/keys'], async (_url, options) => {
    if (options?.method === 'PUT') {
      const body = JSON.parse(options.body)
      putBodies.push(body)
      if (body.confirmOverwrite !== true) {
        return Response.json({
          success: false,
          code: 'KEYS_CORRUPT',
          requiresOverwriteConfirmation: true,
          error: 'Saved exchange key file is corrupt and could not be parsed.',
        }, { status: 409 })
      }
      saved = true
      return Response.json({ success: true })
    }
    getCount += 1
    if (saved) return Response.json({ configured: true, fields: { name: true, privateKey: true } })
    if (getCount === 1) {
      return Response.json({
        configured: false,
        code: 'KEYS_CORRUPT',
        error: 'Saved exchange key file is corrupt and could not be parsed.',
      }, { status: 500 })
    }
    // Transient 503 on Retry Check — file is still corrupt on disk
    return Response.json({ error: 'Service temporarily unavailable' }, { status: 503 })
  })

  render(<KeysConfig exchange="coinbase" funds={[]} />)
  expect(await screen.findByText('Unreadable file')).toBeTruthy()
  expect(screen.getByRole('heading', { name: 'Saved Coinbase key file is unreadable' })).toBeTruthy()

  // Retry Check gets transient 503 -> known-unreadable state must be preserved
  fireEvent.click(screen.getByRole('button', { name: 'Retry Check' }))
  await screen.findByText('Failed to load keys')
  expect(screen.getByText('Unreadable file')).toBeTruthy()
  expect(screen.getByRole('heading', { name: 'Saved Coinbase key file is unreadable' })).toBeTruthy()

  // Saving replacement keys MUST still open overwrite confirmation and send no immediate PUT
  fireEvent.change(screen.getByLabelText(/API Key Name/), { target: { value: 'organizations/org/apiKeys/replacement' } })
  fireEvent.change(screen.getByLabelText(/Private Key/), { target: { value: '-----BEGIN EC PRIVATE KEY-----\nfake\n-----END EC PRIVATE KEY-----' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Keys' }))

  await screen.findByRole('dialog', { name: 'Overwrite unreadable Coinbase key file?' })
  expect(putBodies).toHaveLength(0)

  // Confirming overwrite sends PUT with confirmOverwrite: true and clears unreadable state after definitive 200 read
  fireEvent.click(screen.getByRole('button', { name: 'Overwrite Coinbase keys' }))
  await waitFor(() => expect(putBodies).toHaveLength(1))
  expect(putBodies[0]).toMatchObject({ confirmOverwrite: true })
  await waitFor(() => expect(screen.getByText('Configured')).toBeTruthy())
  expect(screen.queryByText('Unreadable file')).toBeNull()
})

it('opens overwrite confirmation if server returns 409 KEYS_CORRUPT during an unconfirmed PUT', async () => {
  let saved = false
  const putBodies = []
  mockApi(['GET /api/gemini/keys', 'PUT /api/gemini/keys'], async (_url, options) => {
    if (options?.method === 'PUT') {
      const body = JSON.parse(options.body)
      putBodies.push(body)
      if (body.confirmOverwrite !== true) {
        return Response.json({
          success: false,
          code: 'KEYS_CORRUPT',
          requiresOverwriteConfirmation: true,
          error: 'Saved exchange key file is corrupt and could not be parsed.',
        }, { status: 409 })
      }
      saved = true
      return Response.json({ success: true })
    }
    if (saved) return Response.json({ configured: true, fields: { apiKey: true, apiSecret: true } })
    return Response.json({ error: 'Temporary outage' }, { status: 503 })
  })

  render(<KeysConfig exchange="gemini" funds={[]} />)
  await screen.findByText('Failed to load keys')

  fireEvent.change(screen.getByLabelText(/API Key/), { target: { value: 'account-replacement' } })
  fireEvent.change(screen.getByLabelText(/API Secret/), { target: { value: 'secret-replacement' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save Keys' }))

  await screen.findByRole('dialog', { name: 'Overwrite unreadable Gemini key file?' })
  expect(putBodies).toHaveLength(1)
  expect(putBodies[0].confirmOverwrite).toBeUndefined()

  fireEvent.click(screen.getByRole('button', { name: 'Overwrite Gemini keys' }))
  await waitFor(() => expect(putBodies).toHaveLength(2))
  expect(putBodies[1]).toMatchObject({ confirmOverwrite: true })
  await waitFor(() => expect(screen.getByText('Configured')).toBeTruthy())
})

it('formats raw adapter errors on failed saved-key test, announces formatted copy, and tucks raw detail behind Technical details', async () => {
  mockApi(['GET /api/coinbase/keys', 'POST /api/coinbase/test-connection'], async url => Response.json(
    url.endsWith('/keys')
      ? { configured: true, fields: { name: true, privateKey: true } }
      : { success: false, error: 'Coinbase API 401: Unauthorized' },
    { status: url.endsWith('/keys') ? 200 : 400 },
  ))

  render(<KeysConfig exchange="coinbase" funds={[]} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Test Connection' }))

  const expectedMessage = 'Coinbase could not verify these credentials. Check that the ECDSA private key matches your API key name and has account read permissions.'
  expect(await screen.findByText(expectedMessage)).toBeTruthy()
  expect(screen.queryByText('Coinbase API 401: Unauthorized')).toBeNull()

  // Screen-reader live region announces the formatted operator message, not the raw backend string
  const populatedAlerts = () => screen.getAllByRole('alert').filter(el => el.textContent.trim().length > 0)
  await waitFor(() => expect(populatedAlerts()).toHaveLength(1))
  const [srAlert] = populatedAlerts()
  expect(srAlert.className).toContain('sr-only')
  expect(srAlert.textContent).toBe(`Connection failed ${expectedMessage}`)
  expect(srAlert.textContent).not.toContain('Coinbase API 401')

  // Visible styled result container is non-live (role="group") so the error is not announced twice
  const resultGroup = screen.getByRole('group', { name: 'Connection test result' })
  expect(resultGroup.textContent).toContain('Connection failed')
  expect(resultGroup.textContent).toContain(expectedMessage)

  // Technical details toggle is collapsed by default, remains accessible, and reveals raw error without duplicating alerts
  const toggle = screen.getByRole('button', { name: 'Technical details' })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(screen.getByText('Coinbase API 401: Unauthorized')).toBeTruthy()
  expect(populatedAlerts()).toHaveLength(1)
  expect(populatedAlerts()[0].textContent).toBe(`Connection failed ${expectedMessage}`)
})

it('includes safe retry guidance on read-only connection test 5xx failures', async () => {
  mockApi(['GET /api/gemini/keys', 'POST /api/gemini/test-connection'], async url => Response.json(
    url.endsWith('/keys')
      ? { configured: true, fields: { apiKey: true, apiSecret: true } }
      : { success: false, error: 'Gemini API 503: Service Unavailable' },
    { status: url.endsWith('/keys') ? 200 : 503 },
  ))

  render(<KeysConfig exchange="gemini" funds={[]} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Test Connection' }))

  expect(await screen.findByText('Gemini is temporarily unavailable. Wait a moment and try again.')).toBeTruthy()
  const populatedAlerts = () => screen.getAllByRole('alert').filter(el => el.textContent.trim().length > 0)
  await waitFor(() => expect(populatedAlerts()).toHaveLength(1))
  expect(populatedAlerts()[0].textContent).toBe('Connection failed Gemini is temporarily unavailable. Wait a moment and try again.')
})

it('formats raw transport errors with exchange context and omits Technical details when error is already plain language', async () => {
  let attempt = 0
  mockApi(['GET /api/gemini/keys', 'POST /api/gemini/test-connection'], async url => {
    if (url.endsWith('/keys')) return Response.json({ configured: true, fields: { apiKey: true, apiSecret: true } })
    attempt += 1
    return Response.json(
      {
        success: false,
        error: attempt === 1
          ? 'IPC request timeout'
          : 'API keys not configured or invalid. Please save valid API keys first.',
      },
      { status: 400 },
    )
  })

  render(<KeysConfig exchange="gemini" funds={[]} />)
  const testButton = await screen.findByRole('button', { name: 'Test Connection' })

  // First test: raw transport error gets formatted with active exchange context and offers Technical details
  fireEvent.click(testButton)
  expect(await screen.findByText(/Gemini engine did not respond in time/)).toBeTruthy()
  expect(screen.queryByText('IPC request timeout')).toBeNull()
  const toggle = screen.getByRole('button', { name: 'Technical details' })
  fireEvent.click(toggle)
  expect(screen.getByText('IPC request timeout')).toBeTruthy()

  // Second test: plain-language error does not show a redundant Technical details toggle
  fireEvent.click(testButton)
  expect(await screen.findByText('API keys not configured or invalid. Please save valid API keys first.')).toBeTruthy()
  expect(screen.queryByRole('button', { name: /technical details/i })).toBeNull()
})


