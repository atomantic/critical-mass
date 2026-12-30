import React from 'react'
import { expect, it } from 'vitest'
import { act, fireEvent, screen, within } from '@testing-library/react'
import NotificationsConfig from '../src/components/NotificationsConfig'
import AlertBanner from '../src/components/sentinel/AlertBanner'
import SentinelDashboard from '../src/components/sentinel/Dashboard'
import SentinelProvider from '../src/components/sentinel/SentinelProvider'
import { BrowserRouter } from '../src/lib/router'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'


const CONFIG = {
  enabled: true,
  telegram: { botToken: '••••', chatId: '123' },
  events: { sentinel_critical: true, sentinel_warning: false },
  rateLimitMs: 5000,
  dailySummaryHour: 8,
  quietHours: { enabled: false, start: 23, end: 7 },
}

const setupRoutes = () => mockApi({
  'GET /api/notifications/config': CONFIG,
  'GET /api/notifications/stats': {},
  'PUT /api/notifications/config': { success: true, config: CONFIG },
})

const newsSentinelGroup = async () => screen.findByRole('group', { name: 'News Sentinel' })

it('renders Critical News Alerts and News Warnings toggles under News Sentinel', async () => {
  fakeRealtime({ shared: true })
  setupRoutes()
  await act(async () => { render(<NotificationsConfig />) })

  const group = await newsSentinelGroup()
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
  await act(async () => { fireEvent.click(within(group).getByLabelText('Critical News Alerts')) })

  const save = await screen.findByRole('button', { name: 'Save' })
  await act(async () => { fireEvent.click(save) })
  const put = await api.calls.find(call => call.method === 'PUT')
  expect(put).toBeTruthy()
  const body = await put.json()
  expect(body.events.sentinel_critical).toBe(false)
  expect(body.events.sentinel_warning).toBe(false)
})

it('requests only active critical and warning alerts from AlertBanner on non-/sentinel routes', async () => {
  fakeRealtime({ shared: true, startConnected: true })
  const now = new Date().toISOString()
  const api = mockApi([
    'GET /api/sentinel/status',
    'GET /api/sentinel/alerts?activeOnly=true&severities=critical&limit=10',
  ], async (url) => {
    if (url === '/api/sentinel/status') {
      return jsonReply({
        running: true,
        criticalAlerts: 1,
        warningAlerts: 1,
        config: { enabled: true, feeds: [] },
      })
    }
    return jsonReply({
      items: [
        { id: 'c1', severity: 'critical', title: 'Exchange outage', detectedAt: now, dismissed: false },
        { id: 'w1', severity: 'warning', title: 'Elevated latency', detectedAt: now, dismissed: false },
      ],
      total: 2,
      limit: 500,
      offset: 0,
    })
  })

  render(
    <BrowserRouter>
      <SentinelProvider>
        <AlertBanner />
      </SentinelProvider>
    </BrowserRouter>,
  )

  const link = await screen.findByRole('link', { name: /View details/ })
  expect(link.textContent).toContain('Exchange outage')
  expect(link.textContent).toContain('(+1 more)')

  const requestedPaths = api.calls.map(call => {
    const parsed = new URL(call.url)
    return `${parsed.pathname}${parsed.search}`
  })
  expect(requestedPaths).toEqual([
    '/api/sentinel/status',
    '/api/sentinel/alerts?activeOnly=true&severities=critical&limit=10',
  ])
})

it('deduplicates status and alerts fetches when AlertBanner and SentinelDashboard share SentinelProvider', async () => {
  fakeRealtime({ shared: true, startConnected: true })
  const now = new Date().toISOString()
  const api = mockApi([
    'GET /api/sentinel/status',
    'GET /api/sentinel/alerts?limit=50',
  ], async (url) => {
    if (url === '/api/sentinel/status') {
      return jsonReply({
        running: true,
        pollCount: 2,
        totalAlerts: 3,
        activeAlerts: 2,
        criticalAlerts: 1,
        warningAlerts: 1,
        config: {
          enabled: true,
          feeds: [{ name: 'Market News', url: 'https://news.example/rss', enabled: true }],
          pollIntervalMs: 300_000,
          maxAlerts: 200,
          aiClassification: { enabled: false, maxPerHour: 0 },
          keywords: { critical: [], warning: [], info: [] },
        },
      })
    }
    return jsonReply({
      items: [
        { id: 'c1', severity: 'critical', title: 'Exchange outage', detectedAt: now, dismissed: false },
        { id: 'w1', severity: 'warning', title: 'Elevated latency', detectedAt: now, dismissed: false },
        { id: 'i1', severity: 'info', title: 'Routine update', detectedAt: now, dismissed: false },
      ],
      total: 3,
      limit: 500,
      offset: 0,
    })
  })

  render(
    <BrowserRouter>
      <SentinelProvider isSentinelRoute>
        <AlertBanner />
        <SentinelDashboard />
      </SentinelProvider>
    </BrowserRouter>,
  )

  const link = await screen.findByRole('link', { name: /View details/ })
  expect(link.textContent).toContain('Exchange outage')
  expect(link.textContent).toContain('(+1 more)')
  expect(await screen.findByRole('heading', { name: 'News Sentinel' })).toBeTruthy()
  expect(await screen.findByText('Routine update')).toBeTruthy()

  const requestedPaths = api.calls.map(call => {
    const parsed = new URL(call.url)
    return `${parsed.pathname}${parsed.search}`
  })
  expect(requestedPaths.filter(path => path === '/api/sentinel/status')).toHaveLength(1)
  expect(requestedPaths.filter(path => path === '/api/sentinel/alerts?limit=50')).toHaveLength(1)
  expect(requestedPaths.filter(path => path.includes('activeOnly=true'))).toHaveLength(0)
})
