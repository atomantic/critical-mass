import React from 'react'
import { afterEach, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import NotificationsConfig from '../src/components/NotificationsConfig'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'

afterEach(cleanup)

const CONFIG = {
  enabled: true,
  telegram: { botToken: '••••', chatId: '123' },
  events: { sentinel_critical: true, sentinel_warning: false },
  rateLimitMs: 5000,
  dailySummaryHour: 8,
  quietHours: { enabled: false, start: 23, end: 7 },
}

const setupRoutes = (api) => mockApi({
  'GET /api/notifications/config': CONFIG,
  'GET /api/notifications/stats': {},
  'PUT /api/notifications/config': undefined,
  ...api,
})

const newsSentinelGroup = () => screen.findByText('News Sentinel').then(heading => heading.parentElement)

it('renders Critical News Alerts and News Warnings toggles under News Sentinel', async () => {
  fakeRealtime({ shared: true })
  setupRoutes()
  await act(async () => { render(<NotificationsConfig />) })

  const group = await newsSentinelGroup()
  expect(group).toBeTruthy()
  const critical = within(group).getByLabelText('Critical News Alerts')
  const warning = within(group).getByLabelText('News Warnings')
  expect(critical.checked).toBe(true)
  expect(warning.checked).toBe(false)
})

it('sends sentinel filter changes when the operator saves', async () => {
  fakeRealtime({ shared: true })
  const api = setupRoutes()
  await act(async () => { render(<NotificationsConfig />) })

  const group = await newsSentinelGroup()
  const critical = within(group).getByLabelText('Critical News Alerts')
  await act(async () => { fireEvent.click(critical) })
  expect(critical.checked).toBe(false)

  const save = await screen.findByRole('button', { name: 'Save' })
  await act(async () => { fireEvent.click(save) })
  const put = await api.calls.find(call => call.method === 'PUT')
  expect(put).toBeTruthy()
  const body = await put.json()
  expect(body.events.sentinel_critical).toBe(false)
  expect(body.events.sentinel_warning).toBe(false)
})
