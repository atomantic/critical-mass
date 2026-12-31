import React from 'react'
import { expect, it } from 'vitest'
import { act, fireEvent, screen, within } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import KeysConfig from '../src/components/KeysConfig'
import NotificationsConfig from '../src/components/NotificationsConfig'
import Providers from '../src/components/ai/Providers'
import { mockApi } from './fixtures/vitestApi'

const expectNoAutofill = (el) => {
  expect(el.getAttribute('autocomplete')).toBe('off')
  expect(el.getAttribute('spellcheck')).toBe('false')
}

// Coinbase has a textarea private key; Gemini has a masked password API secret.
for (const exchange of ['coinbase', 'gemini']) {
  it(`turns off autofill and spellcheck on every ${exchange} credential input, including after Show Secrets`, async () => {
    mockApi([`GET /api/${exchange}/keys`], async () => Response.json({ configured: false, fields: {} }))
    await act(async () => { render(<KeysConfig exchange={exchange} funds={[]} />) })

    // The key field this case is about: Coinbase's private key textarea, Gemini's API secret input.
    const keySelector = exchange === 'coinbase' ? 'textarea#privateKey' : 'input#apiSecret'
    const keyField = document.querySelector(keySelector)
    expect(keyField).not.toBeNull()
    const secretFields = [...document.querySelectorAll('input, textarea')]
    expect(secretFields.length).toBeGreaterThan(0)
    for (const el of secretFields) expectNoAutofill(el)
    const masked = document.querySelectorAll('input[type="password"]').length
    if (exchange === 'gemini') expect(masked).toBeGreaterThan(0)

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Show Secrets/ })) })
    // Show Secrets unmasks the same fields in place.
    expect(document.querySelectorAll('input[type="password"]').length).toBe(0)
    expect(keyField.isConnected).toBe(true)
    expect(document.querySelector(keySelector)).toBe(keyField)
    for (const el of secretFields) {
      expect(el.isConnected).toBe(true)
      expectNoAutofill(el)
    }
  })
}

it('turns off autofill and spellcheck on the Telegram bot token and chat ID inputs', async () => {
  mockApi({
    'GET /api/notifications/config': { enabled: false, telegram: { botToken: '', chatId: '' }, events: {}, rateLimitMs: 5000, dailySummaryHour: 8, quietHours: { enabled: false, start: 23, end: 7 } },
    'GET /api/notifications/stats': { sent: 0, errors: 0, queueDepth: 0, isRunning: false, lastSentAt: null },
  })
  await act(async () => { render(<NotificationsConfig />) })

  expectNoAutofill(document.getElementById('bot-token'))
  expectNoAutofill(document.getElementById('chat-id'))
})

it('turns off autofill and spellcheck on the AI Provider API key input', async () => {
  mockApi({ 'GET /api/providers': { providers: [], activeProvider: null } })
  render(<Providers />)
  fireEvent.click(await screen.findByRole('button', { name: 'Add Provider' }))
  const dialog = within(screen.getByRole('dialog', { name: 'Add Provider' }))

  expectNoAutofill(dialog.getByLabelText('API Key'))
})
