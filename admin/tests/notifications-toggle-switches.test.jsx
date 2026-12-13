import React from 'react'
import { expect, it } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import NotificationsConfig from '../src/components/NotificationsConfig'
import { mockApi } from './fixtures/vitestApi'

it('exposes the connection and quiet-hours toggles as named switches that flip their draft value', async () => {
  mockApi({
    'GET /api/notifications/config': { enabled: false, telegram: { botToken: '', chatId: '' }, events: {}, rateLimitMs: 5000, dailySummaryHour: 8, quietHours: { enabled: false, start: 23, end: 7 } },
    'GET /api/notifications/stats': { sent: 0, errors: 0, queueDepth: 0, isRunning: false, lastSentAt: null },
  })
  await act(async () => { render(<NotificationsConfig />) })

  const enable = screen.getByRole('switch', { name: 'Enable notifications' })
  expect(enable.getAttribute('aria-checked')).toBe('false')
  await act(async () => { fireEvent.click(enable) })
  expect(screen.getByRole('switch', { name: 'Enable notifications' }).getAttribute('aria-checked')).toBe('true')

  // A config without the field reads as on.
  const summary = screen.getByRole('switch', { name: 'Daily Summary' })
  expect(summary.getAttribute('aria-checked')).toBe('true')
  await act(async () => { fireEvent.click(summary) })
  expect(screen.getByRole('switch', { name: 'Daily Summary' }).getAttribute('aria-checked')).toBe('false')

  const quiet = screen.getByRole('switch', { name: 'Quiet Hours' })
  expect(quiet.getAttribute('aria-checked')).toBe('false')
  await act(async () => { fireEvent.click(quiet) })
  expect(screen.getByRole('switch', { name: 'Quiet Hours' }).getAttribute('aria-checked')).toBe('true')
})
