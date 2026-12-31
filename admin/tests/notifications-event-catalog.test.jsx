import React from 'react'
import { expect, it } from 'vitest'
import { act, fireEvent, screen, within } from '@testing-library/react'
import NotificationsConfig from '../src/components/NotificationsConfig'
import { NOTIFICATION_SWITCHES } from '../../shared/notification-events.mjs'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'

// Issue #2619: the event switches render from the shared catalog, including the
// eight types that used to be impossible to mute.
const CONFIG = {
  enabled: true,
  telegram: { botToken: '••••', chatId: '123' },
  events: {
    buy_filled: true, entry_filled: true, depth_pause: false, sell_placed: true, orders_consolidated: true,
  },
  rateLimitMs: 5000,
  dailySummaryHour: 8,
  quietHours: { enabled: false, start: 23, end: 7 },
}

const NEW_SWITCHES = [
  ['Critical', 'API Key Denied'],
  ['Trading', 'Entry Placed'],
  ['Trading', 'Ladder Placed'],
  ['Trading', 'Body Roll-up'],
  ['Informational', 'TP Range Adjusted'],
  ['Informational', 'Size Adjusted'],
  ['Informational', 'Fund Draining'],
  ['Informational', 'Fund Closed'],
]

const setup = async () => {
  fakeRealtime({ shared: true })
  const api = mockApi({
    'GET /api/notifications/config': CONFIG,
    'GET /api/notifications/stats': {},
    'PUT /api/notifications/config': undefined,
  })
  await act(async () => { render(<NotificationsConfig />) })
  return api
}

const groupOf = async (name) => screen.findByRole('group', { name: new RegExp(`^${name}`) })

it('renders the eight formerly unmutable event types, on by default, each with its own label', async () => {
  await setup()
  for (const [group, label] of NEW_SWITCHES) {
    const box = within(await groupOf(group)).getByLabelText(label)
    expect(box.checked, label).toBe(true)
  }
})

it('explains the quiet-hours bypass under Critical and News Sentinel', async () => {
  await setup()
  const critical = await groupOf('Critical')
  expect(within(critical).getByText(/Always sent, even during quiet hours, when enabled\. Critical News Alerts under News Sentinel also bypass quiet hours\./)).toBeTruthy()
  const sentinel = await groupOf('News Sentinel')
  expect(within(sentinel).getByText('Critical News Alerts bypass quiet hours when enabled.')).toBeTruthy()
})

it('renders no Simple DCA heading', async () => {
  await setup()
  await groupOf('Critical')
  expect(screen.queryByRole('group', { name: /^Simple DCA/ })).toBeNull()
})

it('never renders the legacy keys and strips them on save, while a new switch is sent', async () => {
  const api = await setup()
  expect(screen.queryByLabelText('Entry Filled')).toBeNull()
  expect(screen.queryByLabelText('Depth Pause')).toBeNull()
  expect(screen.queryByLabelText('Sell Placed')).toBeNull()
  expect(screen.queryByLabelText('Orders Consolidated')).toBeNull()

  const critical = await groupOf('Critical')
  await act(async () => { fireEvent.click(within(critical).getByLabelText('API Key Denied')) })
  await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Save' })) })

  const put = api.calls.find(call => call.method === 'PUT')
  const body = await put.json()
  expect(body.events.api_key_denied).toBe(false)
  expect(body.events).not.toHaveProperty('entry_filled')
  expect(body.events).not.toHaveProperty('depth_pause')
  expect(body.events).not.toHaveProperty('sell_placed')
  expect(body.events).not.toHaveProperty('orders_consolidated')
})

it('renders one control per catalog switch that is not legacy', async () => {
  await setup()
  const expected = NOTIFICATION_SWITCHES.filter(event => !event.legacy)
  for (const { label } of expected) {
    expect(screen.getAllByRole('checkbox', { name: label }).length, label).toBe(1)
  }
})
