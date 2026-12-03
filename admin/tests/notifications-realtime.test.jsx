import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, screen, within } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import NotificationsConfig from '../src/components/NotificationsConfig'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { mockApi } from './fixtures/vitestApi'

afterEach(() => { cleanup(); vi.useRealTimers() })

it('updates counters when delivery settles after the original trade event', async () => {
  let stats = { sent: 0, errors: 0, queueDepth: 1, isRunning: true, lastSentAt: null }
  vi.useFakeTimers()
  const realtime = fakeRealtime({ shared: true })
  mockApi({
    'GET /api/notifications/config': { enabled: true, telegram: { botToken: '••••', chatId: '123' }, events: {}, rateLimitMs: 5000, dailySummaryHour: 8, quietHours: { enabled: false, start: 23, end: 7 } },
    'GET /api/notifications/stats': () => stats,
  })
  await act(async () => { render(<NotificationsConfig />) })
  const sent = within(screen.getByRole('group', { name: 'Messages Sent' }))
  const queue = within(screen.getByRole('group', { name: 'Queue Depth' }))
  expect(sent.getByText('0')).toBeTruthy()
  expect(queue.getByText('1')).toBeTruthy()

  // Finish the connection's initial refresh, then deliver a later stats event.
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  stats = { ...stats, sent: 1, queueDepth: 0, lastSentAt: '2026-10-28T12:00:00Z' }
  await act(async () => {
    realtime.emit('notifications:stats', {})
    await vi.advanceTimersByTimeAsync(5000)
  })
  expect(sent.getByText('1')).toBeTruthy()
  expect(queue.getByText('0')).toBeTruthy()
})
