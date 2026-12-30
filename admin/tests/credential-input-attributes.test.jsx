import React from 'react'
import { expect, it } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import KeysConfig from '../src/components/KeysConfig'
import NotificationsConfig from '../src/components/NotificationsConfig'
import { mockApi } from './fixtures/vitestApi'

const expectNoAutofill = (el) => {
  expect(el.getAttribute('autocomplete')).toBe('off')
  expect(el.getAttribute('spellcheck')).toBe('false')
}

it('turns off autofill and spellcheck on every exchange credential input, including after Show Secrets', async () => {
  mockApi(['GET /api/coinbase/keys'], async () => Response.json({ configured: false, fields: {} }))
  await act(async () => { render(<KeysConfig exchange="coinbase" funds={[]} />) })

  const secretFields = document.querySelectorAll('input, textarea')
  expect(secretFields.length).toBeGreaterThan(0)
  for (const el of secretFields) expectNoAutofill(el)

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Show Secrets/ })) })
  for (const el of document.querySelectorAll('input, textarea')) expectNoAutofill(el)
})

it('turns off autofill and spellcheck on the Telegram bot token and chat ID inputs', async () => {
  mockApi({
    'GET /api/notifications/config': { enabled: false, telegram: { botToken: '', chatId: '' }, events: {}, rateLimitMs: 5000, dailySummaryHour: 8, quietHours: { enabled: false, start: 23, end: 7 } },
    'GET /api/notifications/stats': { sent: 0, errors: 0, queueDepth: 0, isRunning: false, lastSentAt: null },
  })
  await act(async () => { render(<NotificationsConfig />) })

  expectNoAutofill(document.getElementById('bot-token'))
  expectNoAutofill(document.getElementById('chat-id'))
})
