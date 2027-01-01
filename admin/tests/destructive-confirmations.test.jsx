import React from 'react'
import { beforeEach, expect, it } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import TradeHistory from '../src/components/updown/TradeHistory'
import SentinelDashboard from '../src/components/sentinel/Dashboard'
import AIProviders from '../src/components/ai/Providers'
import KeysConfig from '../src/components/KeysConfig'
import DestructiveConfirmation from '../src/components/ui/DestructiveConfirmation'
import { jsonReply, mockApi } from './fixtures/vitestApi'
const trade = { id: 7, date: '2026-09-09', direction: 'up', cost: 500, returnAmount: 600 }
let alerts, writes, fail, failMessage, release, providers
beforeEach(() => {
  alerts = [{ id: '1', title: 'News', severity: 'critical', dismissed: false }]
  writes = []; fail = false; failMessage = 'Delete failed'; release = null
  providers = [{ id: 'provider-1', name: 'OpenAI', type: 'api', enabled: true, endpoint: 'https://api.example.com' }]
  mockApi([
    'DELETE /api/providers/provider-1',
    'DELETE /api/sentinel/alerts',
    'DELETE /api/updown/trades/7',
    'GET /api/providers',
    'GET /api/sentinel/alerts?limit=50',
    'GET /api/sentinel/status',
    'GET /api/updown/trades?order=desc&limit=50&offset=0',
    'PUT /api/sentinel/config',
  ], async (url, options) => {
    if (options?.method && options.method !== 'GET') {
      writes.push({ url, ...options })
      if (release) await release
      if (options.method === 'DELETE' && !fail) providers = []
      const saved = url === '/api/sentinel/config' ? { success: true, config: { feeds: [] } } : {}
      return jsonReply(fail ? { error: failMessage } : saved, fail ? 400 : 200)
    }
    return Response.json(url === '/api/providers' ? { providers, activeProvider: 'provider-1' } : url.includes('updown') ? { success: true, items: [trade] } : url.endsWith('status') ? { config: { feeds: [{ name: 'Example', url: 'https://example.com/rss', enabled: true }] } } : { items: alerts, total: alerts.length })
  })
})
function escape() {
  const dialog = screen.getByRole('dialog')
  const event = new Event('cancel', { cancelable: true })
  if (dialog.dispatchEvent(event)) dialog.close()
  return event
}
it('trade delete requires confirmation; Cancel and Escape preserve data; failed writes retain dialog and rows', async () => {
  render(<TradeHistory />, { wrapper: undefined }) // TradeHistory toasts too; this test pins its inline dialog error
  const trigger = await screen.findByRole('button', { name: /Delete trade from/ })
  fireEvent.click(trigger)
  expect(writes).toHaveLength(0)
  expect(document.activeElement.textContent).toBe('Cancel')
  expect(screen.getByText(/Trade from 2026-09-09.*cost \$500.00/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  fireEvent.click(trigger); act(() => { escape() })
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(trigger); fail = true
  fireEvent.click(screen.getByRole('button', { name: 'Delete trade' }))
  await screen.findByRole('alert')
  expect(screen.getByRole('dialog')).toBeTruthy()
  expect(screen.getByRole('button', { name: /Delete trade from/ })).toBeTruthy()
  expect(writes).toHaveLength(1)
})
it('provider delete names the default provider, waits for confirmation, and stays open with the server error', async () => {
  render(<AIProviders />)
  const trigger = await screen.findByRole('button', { name: 'Delete OpenAI' })
  fireEvent.click(trigger)
  expect(writes).toHaveLength(0)
  expect(screen.getByRole('heading', { name: 'Delete provider "OpenAI"?' })).toBeTruthy()
  expect(screen.getByText(/This is your default provider\./)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(trigger)
  act(() => { escape() })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(writes).toHaveLength(0)
  fireEvent.click(trigger)
  fail = true
  failMessage = 'Provider is in use by a running prompt'
  fireEvent.click(screen.getByRole('button', { name: 'Delete provider' }))
  expect((await screen.findByRole('alert')).textContent).toContain(failMessage)
  expect(screen.getByRole('dialog')).toBeTruthy()
  expect(screen.getByRole('heading', { name: 'Delete provider "OpenAI"?' })).toBeTruthy()
  expect(writes).toHaveLength(1)
  expect(writes[0]).toMatchObject({ url: '/api/providers/provider-1', method: 'DELETE' })
  fail = false
  fireEvent.click(screen.getByRole('button', { name: 'Delete provider' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(writes).toHaveLength(2)
})
it.each([1, 3])('clear counts all %i alerts including those hidden by filtering and guards pending dismissal', async count => {
  alerts = Array.from({ length: count }, (_, id) => ({ id: String(id), title: 'News', severity: 'info', dismissed: id > 0 }))
  render(<SentinelDashboard />)
  fireEvent.click(await screen.findByRole('button', { name: 'Clear all alerts' }))
  await screen.findByRole('heading', { name: `Clear all ${count} ${count === 1 ? 'alert' : 'alerts'}?` })
  expect(screen.getByText(/including 1 undismissed/)).toBeTruthy()
  expect(writes).toHaveLength(0)
  expect(document.activeElement.textContent).toBe('Cancel')
  const { promise, resolve: finish } = Promise.withResolvers()
  release = promise
  fireEvent.click(screen.getByRole('button', { name: 'Clear alerts' }))
  expect(escape().defaultPrevented).toBe(true)
  expect(screen.getByRole('button', { name: 'Cancel' }).disabled).toBe(true)
  finish()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(writes[0].method).toBe('DELETE')
  expect(JSON.parse(writes[0].body)).toEqual({
    expectedTotal: count, expectedUndismissed: 1, expectedIds: Array.from({ length: count }, (_, id) => String(id)),
  })
})
it('feed removal confirms the named feed, preserves it on failure, and succeeds on retry', async () => {
  render(<SentinelDashboard />)
  fireEvent.click(await screen.findByRole('tab', { name: /Feeds & Settings/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Remove Example feed' }))
  expect(writes).toHaveLength(0)
  expect(screen.getByRole('heading', { name: 'Remove feed "Example"?' })).toBeTruthy()
  fail = true
  fireEvent.click(screen.getByRole('button', { name: 'Remove feed' }))
  await screen.findByRole('alert')
  expect(screen.getByRole('button', { name: 'Remove Example feed' })).toBeTruthy()
  fail = false
  fireEvent.click(screen.getByRole('button', { name: 'Remove feed' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(JSON.parse(writes[1].body).feeds).toEqual([])
})

it('clearing alerts retains rows after a failed write', async () => {
  render(<SentinelDashboard />)
  fireEvent.click(await screen.findByRole('button', { name: 'Clear all alerts' }))
  await screen.findByRole('button', { name: 'Clear alerts' })
  fail = true
  fireEvent.click(screen.getByRole('button', { name: 'Clear alerts' }))
  await screen.findByRole('alert')
  expect(screen.getByText('News')).toBeTruthy()
  expect(screen.getByRole('dialog')).toBeTruthy()
  expect(writes).toHaveLength(1)
})

it('shared API key deletion names every fund and the running-fund impact', async () => {
  mockApi(['GET /api/gemini/keys'], async () => Response.json({ configured: true }))
  const funds = [
    { pair: 'BTCUSD', regimeRunning: true },
    { pair: 'ETHUSD', regimeRunning: false },
  ]
  render(<KeysConfig exchange="gemini" funds={funds} />)
  expect(await screen.findByText('These keys are shared by all 2 Gemini funds: BTCUSD, ETHUSD.')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Delete Keys' }))
  expect(screen.getByRole('heading', { name: 'Delete Gemini API keys?' })).toBeTruthy()
  expect(screen.getByText(/Every Gemini fund \(BTCUSD, ETHUSD\) uses these keys\. 1 running fund will immediately fail/)).toBeTruthy()
  expect(screen.getByText(/Requires Heartbeat.*cancels its open orders about 5 minutes/)).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Keep keys' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Delete Gemini keys' })).toBeTruthy()
})

it.each([['coinbase', 'Coinbase'], ['cryptocom', 'Crypto.com']])('%s uses its display name and omits Gemini heartbeat guidance', async (exchange, name) => {
  mockApi(['GET /api/coinbase/keys', 'GET /api/cryptocom/keys'], async () => Response.json({ configured: true }))
  render(<KeysConfig exchange={exchange} funds={[{ pair: 'BTCUSD', regimeRunning: false }]} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Delete Keys' }))
  expect(screen.getByRole('heading', { name: `Delete ${name} API keys?` })).toBeTruthy()
  expect(screen.getByText(/Every .* fund \(BTCUSD\) uses these keys/)).toBeTruthy()
  expect(screen.getByRole('dialog').textContent).not.toMatch(/Requires Heartbeat/)
  expect(screen.getByRole('button', { name: `Delete ${name} keys` })).toBeTruthy()
})

it('DestructiveConfirmation formats raw transport errors and hides raw detail behind collapsed Technical details', async () => {
  render(
    <DestructiveConfirmation
      title="Delete Archive"
      confirmLabel="Delete Archive"
      onConfirm={async () => { throw new Error('Engine coinbase is disconnected') }}
      onClose={() => {}}
    >
      <p>Delete this archive?</p>
    </DestructiveConfirmation>,
  )

  fireEvent.click(screen.getByRole('button', { name: 'Delete Archive' }))
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Coinbase engine is offline')
  expect(alert.textContent).not.toContain('Engine coinbase is disconnected')

  const toggle = screen.getByRole('button', { name: 'Technical details' })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(screen.getByRole('dialog').textContent).toContain('Engine coinbase is disconnected')
})

it('DestructiveConfirmation omits Technical details when the error message is already plain language', async () => {
  render(
    <DestructiveConfirmation
      title="Delete Archive"
      confirmLabel="Delete Archive"
      onConfirm={async () => { throw new Error('Archive is currently locked by another backup') }}
      onClose={() => {}}
    >
      <p>Delete this archive?</p>
    </DestructiveConfirmation>,
  )

  fireEvent.click(screen.getByRole('button', { name: 'Delete Archive' }))
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Archive is currently locked by another backup')
  expect(screen.queryByRole('button', { name: 'Technical details' })).toBeNull()
})

it('DestructiveConfirmation scrubs fabricated authorization, secret, and password fields from summary and Technical details', async () => {
  const err = new Error('Proxy 502: Authorization: Bearer fab-tok-111; password="fab-password-222"')
  err.technicalDetail = 'Upstream proxy error: api_secret=fab-secret-333; Cookie: cm_session=fab-cookie-444; sk-fabtoken555666777'

  render(
    <DestructiveConfirmation
      title="Delete Archive"
      confirmLabel="Delete Archive"
      onConfirm={async () => { throw err }}
      onClose={() => {}}
    >
      <p>Delete this archive?</p>
    </DestructiveConfirmation>,
  )

  fireEvent.click(screen.getByRole('button', { name: 'Delete Archive' }))
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Bearer [REDACTED]')
  expect(alert.textContent).toContain('password="[REDACTED]"')
  expect(alert.textContent).not.toContain('fab-tok-111')
  expect(alert.textContent).not.toContain('fab-password-222')

  const toggle = screen.getByRole('button', { name: 'Technical details' })
  fireEvent.click(toggle)
  const dialogText = screen.getByRole('dialog').textContent
  expect(dialogText).toContain('api_secret=[REDACTED]')
  expect(dialogText).toContain('Cookie: [REDACTED]')
  expect(dialogText).not.toContain('fab-secret-333')
  expect(dialogText).not.toContain('fab-cookie-444')
  expect(dialogText).not.toContain('sk-fabtoken555666777')
})

it('DestructiveConfirmation expanded TechnicalDetails redacts Set-Cookie header arrays and folded Cookie continuations', async () => {
  const err = new Error('Engine coinbase is disconnected')
  err.technicalDetail = [
    JSON.stringify({
      headers: {
        'set-cookie': [
          'session=synthetic-first-value; HttpOnly',
          'csrf=synthetic-second-value; Secure',
        ],
      },
    }),
    'Cookie: session=synthetic-fold-one;\r\n  csrf=synthetic-fold-two',
  ].join('\n')

  render(
    <DestructiveConfirmation
      title="Delete Archive"
      confirmLabel="Delete Archive"
      onConfirm={async () => { throw err }}
      onClose={() => {}}
    >
      <p>Delete this archive?</p>
    </DestructiveConfirmation>,
  )

  fireEvent.click(screen.getByRole('button', { name: 'Delete Archive' }))
  await screen.findByRole('alert')

  const toggle = screen.getByRole('button', { name: 'Technical details' })
  fireEvent.click(toggle)
  const dialogText = screen.getByRole('dialog').textContent
  expect(dialogText).toContain('"set-cookie":["[REDACTED]"]')
  expect(dialogText).toContain('Cookie: [REDACTED]')
  expect(dialogText).not.toContain('synthetic-first-value')
  expect(dialogText).not.toContain('synthetic-second-value')
  expect(dialogText).not.toContain('synthetic-fold-one')
  expect(dialogText).not.toContain('synthetic-fold-two')
})
