import React from 'react'
import { describe, expect, it } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import AlertBanner from '../src/components/sentinel/AlertBanner'
import SentinelDashboard from '../src/components/sentinel/Dashboard'
import SentinelProvider from '../src/components/sentinel/SentinelProvider'
import { BrowserRouter } from '../src/lib/router'
import { fakeRealtime } from './fixtures/fakeRealtime'
import { jsonReply, mockApi } from './fixtures/vitestApi'
import { renderWithToasts as render } from './renderWithToasts'

const baseConfig = {
  enabled: true,
  feeds: [{ name: 'Market News', url: 'https://news.example/rss', enabled: true }],
  pollIntervalMs: 300_000,
  maxAlerts: 200,
  aiClassification: { enabled: false, maxPerHour: 0 },
  keywords: { critical: [], warning: [], info: [] },
}

const deferred = () => {
  let resolve
  const promise = new Promise(res => { resolve = res })
  return { promise, resolve }
}

const Shell = ({ isSentinelRoute }) => (
  <BrowserRouter>
    <SentinelProvider isSentinelRoute={isSentinelRoute}>
      <AlertBanner />
      {isSentinelRoute && <SentinelDashboard />}
    </SentinelProvider>
  </BrowserRouter>
)

describe('SentinelProvider route transitions and announcement ordering', () => {
  it('keeps live alerts visible on AlertBanner after / -> /sentinel (Force Poll) -> / without stale empty banner shadowing', async () => {
    const socket = fakeRealtime({ shared: true, startConnected: true })
    const now = new Date().toISOString()
    let polled = false

    mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts',
      'POST /api/sentinel/poll',
    ], async (url, options) => {
      if (url === '/api/sentinel/status') {
        return jsonReply({
          running: true,
          pollCount: polled ? 2 : 1,
          totalAlerts: polled ? 1 : 0,
          activeAlerts: polled ? 1 : 0,
          criticalAlerts: polled ? 1 : 0,
          warningAlerts: 0,
          config: baseConfig,
        })
      }
      if (url === '/api/sentinel/poll' && options?.method === 'POST') {
        polled = true
        return jsonReply({
          success: true,
          acquisition: 'healthy',
          running: true,
          pollCount: 2,
          totalAlerts: 1,
          activeAlerts: 1,
          criticalAlerts: 1,
          warningAlerts: 0,
          feedState: 'healthy',
        })
      }
      return jsonReply({
        items: polled
          ? [{ id: 'c1', severity: 'critical', title: 'Exchange outage', detectedAt: now, dismissed: false }]
          : [],
        total: polled ? 1 : 0,
        limit: 500,
        offset: 0,
      })
    })

    const { rerender } = render(<Shell isSentinelRoute={false} />)
    await waitFor(() => {
      expect(socket.frames.filter(f => f.t === 'sub' && f.r === 'sentinel')).toHaveLength(1)
    })
    expect(screen.queryByRole('link', { name: /View details/ })).toBeNull()

    // Navigate to /sentinel and run Force Poll so a live critical alert arrives.
    rerender(<Shell isSentinelRoute />)
    await screen.findByText('Polls: 1')
    fireEvent.click(screen.getByRole('button', { name: 'Force Poll' }))

    await screen.findByText('Polls: 2')
    const linkOnSentinel = await screen.findByRole('link', { name: /View details/ })
    expect(linkOnSentinel.textContent).toContain('Exchange outage')

    // Navigate back to /: the stale pre-/sentinel empty banner must not hide the live alert.
    rerender(<Shell isSentinelRoute={false} />)
    const linkBackHome = await screen.findByRole('link', { name: /View details/ })
    expect(linkBackHome.textContent).toContain('Exchange outage')

    // Route transitions must not unsubscribe/resubscribe the shared sentinel room.
    expect(socket.frames.filter(f => f.t === 'sub' && f.r === 'sentinel')).toHaveLength(1)
    expect(socket.frames.filter(f => f.t === 'unsub' && f.r === 'sentinel')).toHaveLength(0)
  })

  it('refreshes status when navigating from / to /sentinel after an initial status failure', async () => {
    fakeRealtime({ shared: true, startConnected: true })
    let statusAttempts = 0

    const api = mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts',
    ], async (url) => {
      if (url === '/api/sentinel/status') {
        statusAttempts += 1
        if (statusAttempts === 1) return Response.json({ error: 'unavailable' }, { status: 503 })
        return jsonReply({ running: true, criticalAlerts: 0, warningAlerts: 0, config: baseConfig })
      }
      return jsonReply({ items: [], total: 0, limit: 500, offset: 0 })
    })

    const { rerender } = render(<Shell isSentinelRoute={false} />)
    await waitFor(() => expect(statusAttempts).toBe(1))

    rerender(<Shell isSentinelRoute />)
    fireEvent.click(await screen.findByRole('tab', { name: /Feeds & Settings/ }))
    expect(await screen.findByText('Market News')).toBeTruthy()
    expect(api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/status')).toHaveLength(2)
  })

  it('refreshes status when navigating from / to /sentinel if cached status lacks config.feeds', async () => {
    fakeRealtime({ shared: true, startConnected: true })
    let statusAttempts = 0

    mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts',
    ], async (url) => {
      if (url === '/api/sentinel/status') {
        statusAttempts += 1
        if (statusAttempts === 1) return jsonReply({ running: true, criticalAlerts: 0, warningAlerts: 0 })
        return jsonReply({ running: true, criticalAlerts: 0, warningAlerts: 0, config: baseConfig })
      }
      return jsonReply({ items: [], total: 0, limit: 500, offset: 0 })
    })

    const { rerender } = render(<Shell isSentinelRoute={false} />)
    await waitFor(() => expect(statusAttempts).toBe(1))

    rerender(<Shell isSentinelRoute />)
    fireEvent.click(await screen.findByRole('tab', { name: /Feeds & Settings/ }))
    expect(await screen.findByText('Market News')).toBeTruthy()
    expect(statusAttempts).toBe(2)
  })

  it('does not emit spurious screen-reader announcements on /sentinel when Sentinel is disabled and alerts resolve before status', async () => {
    fakeRealtime({ shared: true, startConnected: true })
    const now = new Date().toISOString()
    const statusGate = deferred()

    mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts',
    ], async (url) => {
      if (url === '/api/sentinel/status') {
        await statusGate.promise
        return jsonReply({
          running: false,
          criticalAlerts: 0,
          warningAlerts: 0,
          config: { ...baseConfig, enabled: false },
        })
      }
      return jsonReply({
        items: [{ id: 'c1', severity: 'critical', title: 'Stale disabled alert', detectedAt: now, dismissed: false }],
        total: 1,
        limit: 500,
        offset: 0,
      })
    })

    render(<Shell isSentinelRoute />)

    // Alerts load first while status is still pending.
    expect(await screen.findByText('Stale disabled alert')).toBeTruthy()
    const slot = within(screen.getByTestId('alert-banner-slot'))
    expect(slot.getByRole('alert').textContent).toBe('')
    expect(slot.getByRole('status').textContent).toBe('')
    expect(screen.queryByRole('link', { name: /View details/ })).toBeNull()

    // Status resolves with enabled: false — still no alert or cleared announcement.
    statusGate.resolve()
    expect(await screen.findByText('Disabled')).toBeTruthy()
    expect(slot.getByRole('alert').textContent).toBe('')
    expect(slot.getByRole('status').textContent).toBe('')
    expect(screen.queryByRole('link', { name: /View details/ })).toBeNull()
  })

  it('announces active alerts on /sentinel once status resolves enabled after alerts loaded first', async () => {
    fakeRealtime({ shared: true, startConnected: true })
    const now = new Date().toISOString()
    const statusGate = deferred()

    mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts',
    ], async (url) => {
      if (url === '/api/sentinel/status') {
        await statusGate.promise
        return jsonReply({
          running: true,
          criticalAlerts: 1,
          warningAlerts: 0,
          config: baseConfig,
        })
      }
      return jsonReply({
        items: [{ id: 'c1', severity: 'critical', title: 'Live outage', detectedAt: now, dismissed: false }],
        total: 1,
        limit: 500,
        offset: 0,
      })
    })

    render(<Shell isSentinelRoute />)

    expect(await screen.findByText('Live outage')).toBeTruthy()
    const slot = within(screen.getByTestId('alert-banner-slot'))
    expect(slot.getByRole('alert').textContent).toBe('')

    statusGate.resolve()
    const link = await screen.findByRole('link', { name: /View details/ })
    expect(link.textContent).toContain('Live outage')
    expect(slot.getByRole('alert').textContent).toContain('1 critical alert: Live outage')
  })
})
