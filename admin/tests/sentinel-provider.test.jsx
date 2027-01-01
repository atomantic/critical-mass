import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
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
      'GET /api/sentinel/alerts?limit=50',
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
      'GET /api/sentinel/alerts?limit=50',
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
      'GET /api/sentinel/alerts?limit=50',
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
      'GET /api/sentinel/alerts?limit=50',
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
      'GET /api/sentinel/alerts?limit=50',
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

  it('skips GET /api/sentinel/alerts when sentinel:status arrives with an unchanged alertRevision on / and /sentinel', async () => {
    const socket = fakeRealtime({ shared: true, startConnected: true })
    const now = new Date().toISOString()
    let pollCount = 1

    const api = mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts?activeOnly=true&severities=critical&limit=10',
      'GET /api/sentinel/alerts?limit=50',
    ], async (url) => {
      if (url === '/api/sentinel/status') {
        return jsonReply({
          running: true,
          pollCount,
          totalAlerts: 1,
          activeAlerts: 1,
          criticalAlerts: 1,
          warningAlerts: 0,
          undismissedAlerts: 1,
          alertRevision: 7, alertEpoch: 'epoch-a',
          config: baseConfig,
        })
      }
      return jsonReply({
        items: [{ id: 'c1', severity: 'critical', title: 'Pinned outage', detectedAt: now, dismissed: false }],
        total: 1,
        limit: 10,
        offset: 0,
      })
    })

    const countAlertCalls = () => api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/alerts').length
    const countStatusCalls = () => api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/status').length

    // Non-/sentinel route: initial status + 1 capped banner fetch.
    const { rerender } = render(<Shell isSentinelRoute={false} />)
    await screen.findByRole('link', { name: /View details/ })
    expect(countAlertCalls()).toBe(1)

    // Unchanged alertRevision on sentinel:status updates status without refetching alerts.
    pollCount = 2
    socket.emit('sentinel:status', { pollCount: 2, alertRevision: 7, alertEpoch: 'epoch-a' })
    await waitFor(() => expect(countStatusCalls()).toBe(2), { timeout: 4000 })
    expect(countAlertCalls()).toBe(1)

    // Navigate to /sentinel: loads page 1 (limit=50).
    rerender(<Shell isSentinelRoute />)
    await screen.findByText('Polls: 2')
    await waitFor(() => expect(countAlertCalls()).toBe(2))

    // Unchanged alertRevision on /sentinel updates poll metadata with zero alert refetches.
    pollCount = 3
    socket.emit('sentinel:status', { pollCount: 3, alertRevision: 7, alertEpoch: 'epoch-a' })
    await screen.findByText('Polls: 3', {}, { timeout: 4000 })
    expect(countAlertCalls()).toBe(2)
  })

  it('fetches at most 10 critical-first alerts with 200 active alerts (1 older critical + 199 newer warnings), displays exact counts, and dismisses via active-banner scope', async () => {
    fakeRealtime({ shared: true, startConnected: true })
    const now = new Date().toISOString()
    let dismissed = false
    const dismissBodies = []

    const api = mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts?activeOnly=true&severities=critical&limit=10',
      'POST /api/sentinel/dismiss-all',
    ], async (url, options) => {
      if (url === '/api/sentinel/status') {
        return jsonReply({
          running: true,
          pollCount: 5,
          totalAlerts: 200,
          activeAlerts: dismissed ? 0 : 200,
          criticalAlerts: dismissed ? 0 : 1,
          warningAlerts: dismissed ? 0 : 199,
          undismissedAlerts: dismissed ? 0 : 200,
          alertRevision: dismissed ? 2 : 1, alertEpoch: 'epoch-a',
          config: baseConfig,
        })
      }
      if (url === '/api/sentinel/dismiss-all' && options?.method === 'POST') {
        dismissBodies.push(JSON.parse(options.body))
        dismissed = true
        return jsonReply({ success: true, dismissed: 200 })
      }
      return jsonReply({
        items: dismissed
          ? []
          : [{ id: 'crit-old', severity: 'critical', title: 'Older critical alert', detectedAt: now, dismissed: false }],
        total: dismissed ? 0 : 1,
        limit: 10,
        offset: 0,
      })
    })

    render(<Shell isSentinelRoute={false} />)
    const link = await screen.findByRole('link', { name: /View details/ })
    expect(link.textContent).toContain('ALERT')
    expect(link.textContent).toContain('Older critical alert')
    expect(link.textContent).toContain('(+199 more)')

    const dismissButton = screen.getByRole('button', { name: 'Dismiss all (200)' })
    const alertCalls = api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/alerts')
    expect(alertCalls).toHaveLength(1)
    expect(new URL(alertCalls[0].url).search).toBe('?activeOnly=true&severities=critical&limit=10')

    fireEvent.click(dismissButton)
    await waitFor(() => expect(screen.queryByRole('link', { name: /View details/ })).toBeNull())
    expect(dismissBodies).toEqual([{ scope: 'active-banner' }])
  })

  it('loads limit=50 initially on /sentinel with 2,000 alerts, loads more on demand, refreshes only loaded pages on alertRevision change, and uses status counts for Clear all', async () => {
    const socket = fakeRealtime({ shared: true, startConnected: true })
    const now = new Date().toISOString()
    let alertRevision = 1
    const all2000 = Array.from({ length: 2000 }, (_, i) => ({
      id: `a-${i}`,
      severity: i === 0 ? 'critical' : 'warning',
      title: `Alert ${i}`,
      detectedAt: now,
      dismissed: i >= 1200,
    }))

    const api = mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts?limit=50',
      'GET /api/sentinel/alerts?limit=50&offset=50',
    ], async (url) => {
      if (url === '/api/sentinel/status') {
        return jsonReply({
          running: true,
          pollCount: alertRevision,
          totalAlerts: 2000,
          activeAlerts: 1200,
          criticalAlerts: 1,
          warningAlerts: 1199,
          undismissedAlerts: 1200,
          alertRevision, alertEpoch: 'epoch-a',
          config: baseConfig,
        })
      }
      const parsed = new URL(url, 'http://localhost')
      const limit = Number(parsed.searchParams.get('limit'))
      const offset = Number(parsed.searchParams.get('offset') || 0)
      return jsonReply({
        items: all2000.slice(offset, offset + limit),
        total: all2000.length,
        limit,
        offset,
      })
    })

    render(<Shell isSentinelRoute />)
    await screen.findByText('Alert 0')
    expect(screen.getByText('Showing 50 of 2000 alerts')).toBeTruthy()
    expect(api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/alerts')).toHaveLength(1)

    // Clear all uses status.totalAlerts & status.undismissedAlerts with zero extra alert fetches.
    fireEvent.click(screen.getByRole('button', { name: 'Clear all alerts' }))
    expect(await screen.findByRole('heading', { name: 'Clear all 2000 alerts?' })).toBeTruthy()
    expect(screen.getByText(/including 1200 undismissed/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/alerts')).toHaveLength(1)

    // Load page 2 on demand.
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await screen.findByText('Showing 100 of 2000 alerts')
    expect(api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/alerts')).toHaveLength(2)
    // Scroll the virtualized list down to verify page 2 items render on demand.
    const virtualList = document.querySelector('[data-virtualized-list]')
    const origRaf = window.requestAnimationFrame
    window.requestAnimationFrame = (cb) => { cb(0); return 1 }
    try {
      fireEvent.scroll(virtualList, { target: { scrollTop: 7000 } })
    } finally {
      window.requestAnimationFrame = origRaf
    }
    await screen.findByText('Alert 50')

    // A changed alertRevision refreshes ONLY the 2 loaded pages (offset=0 and offset=50), not all 40 pages.
    alertRevision = 2
    socket.emit('sentinel:status', { pollCount: 2, alertRevision: 2, alertEpoch: 'epoch-a' })
    await screen.findByText('Polls: 2', {}, { timeout: 4000 })
    await waitFor(() => {
      expect(api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/alerts')).toHaveLength(4)
    })
  })
})

describe('Sentinel partial snapshots and active-window changes', () => {
  it('re-fetches banner details when critical expires while warning remains at the same revision', async () => {
    const socket = fakeRealtime({ shared: true, startConnected: true })
    let expired = false
    const now = new Date().toISOString()
    const api = mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts?activeOnly=true&severities=critical&limit=10',
      'GET /api/sentinel/alerts?activeOnly=true&severities=critical,warning&limit=10',
    ], async url => {
      if (url === '/api/sentinel/status') return jsonReply({
        running: true, pollCount: expired ? 2 : 1, totalAlerts: 2,
        activeAlerts: expired ? 1 : 2, criticalAlerts: expired ? 0 : 1,
        warningAlerts: 1, undismissedAlerts: 2, alertRevision: 7, alertEpoch: 'epoch-a', config: baseConfig,
      })
      return jsonReply({
        items: [{
          id: expired ? 'w1' : 'c1',
          severity: expired ? 'warning' : 'critical',
          title: expired ? 'Remaining warning' : 'Expired critical',
          detectedAt: now, dismissed: false,
        }], total: 1, limit: 10, offset: 0,
      })
    })
    render(<Shell isSentinelRoute={false} />)
    expect((await screen.findByRole('link', { name: /View details/ })).textContent).toContain('Expired critical')
    expired = true
    socket.emit('sentinel:status', { pollCount: 2, alertRevision: 7, alertEpoch: 'epoch-a' })
    await waitFor(() => {
      const link = screen.getByRole('link', { name: /View details/ })
      expect(link.textContent).toContain('Remaining warning')
      expect(link.textContent).toContain('WARNING')
      expect(link.textContent).not.toContain('Expired critical')
    }, { timeout: 4000 })
    expect(api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/alerts')).toHaveLength(2)
  })

  it('refreshes at the visible alert expiry even without a realtime event', async () => {
    vi.useFakeTimers()
    try {
      fakeRealtime({ shared: true, startConnected: true })
      const expires = Date.now() + 5_000
      const detectedAt = new Date(expires - 48 * 60 * 60 * 1_000).toISOString()
      const api = mockApi([
        'GET /api/sentinel/status',
        'GET /api/sentinel/alerts?activeOnly=true&severities=critical&limit=10',
        'GET /api/sentinel/alerts?activeOnly=true&severities=critical,warning&limit=10',
      ], async url => {
        const expired = Date.now() > expires
        if (url === '/api/sentinel/status') return jsonReply({
          running: false, totalAlerts: 2, activeAlerts: expired ? 1 : 2,
          criticalAlerts: expired ? 0 : 1, warningAlerts: 1, undismissedAlerts: 2,
          alertRevision: 7, alertEpoch: 'epoch-a', config: baseConfig,
        })
        return jsonReply({
          items: [expired
            ? { id: 'w1', severity: 'warning', title: 'Remaining warning', detectedAt: new Date(expires).toISOString() }
            : { id: 'c1', severity: 'critical', title: 'Expiring critical', detectedAt }],
          total: 1, limit: 10, offset: 0,
        })
      })
      render(<Shell isSentinelRoute={false} />)
      await act(async () => {})
      expect(screen.getByRole('link', { name: /View details/ }).textContent).toContain('Expiring critical')
      await act(async () => { await vi.advanceTimersByTimeAsync(5_001) })
      expect(screen.getByRole('link', { name: /View details/ }).textContent).toContain('Remaining warning')
      expect(api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/status')).toHaveLength(2)
      expect(api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/alerts')).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('announces known critical severity before a held dashboard page resolves', async () => {
    fakeRealtime({ shared: true, startConnected: true })
    const pageGate = deferred()
    const now = new Date().toISOString()
    mockApi(['GET /api/sentinel/status', 'GET /api/sentinel/alerts?limit=50'], async url => {
      if (url.endsWith('/status')) return jsonReply({
        running: true, totalAlerts: 1, activeAlerts: 1, criticalAlerts: 1,
        warningAlerts: 0, undismissedAlerts: 1, alertRevision: 7, alertEpoch: 'epoch-a', config: baseConfig,
      })
      await pageGate.promise
      return jsonReply({ items: [{ id: 'c1', severity: 'critical', title: 'Details arrived', detectedAt: now }], total: 1, limit: 50, offset: 0, alertRevision: 7, alertEpoch: 'epoch-a' })
    })
    render(<Shell isSentinelRoute />)
    const link = await screen.findByRole('link', { name: /View details/ })
    expect(link.textContent).toContain('Critical alert details not loaded')
    expect(within(screen.getByTestId('alert-banner-slot')).getByRole('alert').textContent).toContain('1 critical alert')
    pageGate.resolve()
    await screen.findByRole('heading', { name: 'Details arrived' })
    expect(link.textContent).toContain('Details arrived')
  })

  it('refreshes at the server-reported hidden critical expiry even while the visible warnings are much newer', async () => {
    vi.useFakeTimers()
    try {
      fakeRealtime({ shared: true, startConnected: true })
      const expires = Date.now() + 5_000
      const now = new Date().toISOString()
      const api = mockApi([
        'GET /api/sentinel/status', 'GET /api/sentinel/alerts?limit=50',
      ], async url => {
        const expired = Date.now() >= expires
        if (url === '/api/sentinel/status') return jsonReply({
          running: false, totalAlerts: 51, activeAlerts: expired ? 50 : 51,
          criticalAlerts: expired ? 0 : 1, warningAlerts: 50, undismissedAlerts: 51,
          alertRevision: 7, alertEpoch: 'epoch-a', nextBannerExpiryAt: expired ? Date.parse(now) + 48 * 60 * 60 * 1000 + 1 : expires,
          config: baseConfig,
        })
        return jsonReply({
          items: Array.from({ length: 50 }, (_, i) => ({ id: 'w' + i, severity: 'warning', title: 'Warning ' + i, detectedAt: now, dismissed: false })),
          total: 51, limit: 50, offset: 0, alertRevision: 7, alertEpoch: 'epoch-a',
        })
      })
      render(<Shell isSentinelRoute />)
      await act(async () => {})
      expect(screen.getByRole('link', { name: /View details/ }).textContent).toContain('ALERT')
      expect(screen.getByRole('link', { name: /View details/ }).textContent).toContain('Critical alert details not loaded')
      await act(async () => { await vi.advanceTimersByTimeAsync(5_001) })
      expect(screen.getByRole('link', { name: /View details/ }).textContent).toContain('WARNING')
      expect(screen.getByRole('link', { name: /View details/ }).textContent).toContain('Warning 0')
      expect(api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/status')).toHaveLength(2)
      expect(api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/alerts')).toHaveLength(2)
    } finally { vi.useRealTimers() }
  })

  it('uses only bounded status refreshes for hidden details when an older status has no expiry timestamp', async () => {
    vi.useFakeTimers()
    try {
      const socket = fakeRealtime({ shared: true, startConnected: true })
      socket.latest().accept({ pingInterval: 1_000_000, pingTimeout: 1_000_000 })
      const now = new Date().toISOString()
      const api = mockApi([
        'GET /api/sentinel/status', 'GET /api/sentinel/alerts?activeOnly=true&severities=critical&limit=10',
      ], async url => {
        if (url === '/api/sentinel/status') return jsonReply({
          running: false, totalAlerts: 51, activeAlerts: 51, criticalAlerts: 1,
          warningAlerts: 50, alertRevision: 7, alertEpoch: 'epoch-a', config: baseConfig,
        })
        return jsonReply({ items: [{ id:'c1', severity:'critical', title:'Critical', detectedAt:now }], total:1, limit:10, offset:0 })
      })
      render(<Shell isSentinelRoute={false} />)
      await act(async () => {})
      expect(screen.getByRole('link', { name: /View details/ }).textContent).toContain('Critical')
      await act(async () => { await vi.advanceTimersByTimeAsync(59_999) })
      expect(api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/status')).toHaveLength(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      expect(api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/status')).toHaveLength(2)
      expect(api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/alerts')).toHaveLength(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/status')).toHaveLength(3)
      expect(api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/alerts')).toHaveLength(1)
    } finally { vi.useRealTimers() }
  })

  it('does not downgrade a critical alert hidden beyond the loaded page or describe a partial filter as empty', async () => {
    fakeRealtime({ shared: true, startConnected: true })
    const now = new Date().toISOString()
    const dismissBodies = []
    const critical = { id: 'crit-old', severity: 'critical', title: 'Older critical', detectedAt: now, dismissed: false }
    let dismissed = false
    mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts?limit=50',
      'GET /api/sentinel/alerts?limit=50&offset=50',
      'GET /api/sentinel/alerts?limit=50&severity=critical',
      'POST /api/sentinel/dismiss-all',
    ], async (url, options) => {
      if (url === '/api/sentinel/status') return jsonReply({
        running: true, pollCount: 1, totalAlerts: 51,
        activeAlerts: dismissed ? 1 : 51, criticalAlerts: 1,
        warningAlerts: dismissed ? 0 : 50, undismissedAlerts: dismissed ? 1 : 51,
        alertRevision: dismissed ? 2 : 1, alertEpoch: 'epoch-a', config: baseConfig,
      })
      if (options?.method === 'POST') {
        dismissBodies.push(JSON.parse(options.body))
        dismissed = true
        return jsonReply({ success: true, dismissed: 50 })
      }
      if (url.includes('severity=critical')) return jsonReply({ items: [critical], total: 1, limit: 50, offset: 0 })
      return jsonReply({
        items: url.includes('offset=50') ? [critical]
          : Array.from({ length: 50 }, (_, i) => ({
            id: 'w' + i, severity: 'warning', title: 'Warning ' + i,
            detectedAt: now, dismissed,
          })),
        total: 51, limit: 50, offset: url.includes('offset=50') ? 50 : 0,
      })
    })
    render(<Shell isSentinelRoute />)
    await screen.findByText('Warning 0')
    const link = screen.getByRole('link', { name: /View details/ })
    expect(link.textContent).toContain('ALERT')
    expect(link.textContent).toContain('Critical alert details not loaded.')
    expect(link.textContent).not.toContain('Warning 0')
    expect(screen.getByText('Showing 50 of 51 alerts')).toBeTruthy()
    expect(within(screen.getByTestId('alert-banner-slot')).getByRole('alert').textContent).toContain('1 critical alert')
    fireEvent.change(screen.getByLabelText('Alert filter'), { target: { value: 'critical' } })
    // The severity filter is read from the server, so it finds the older alert.
    await screen.findByRole('heading', { name: 'Older critical' })
    expect(screen.queryByRole('heading', { name: 'Warning 0' })).toBeNull()

    fireEvent.change(screen.getByLabelText('Alert filter'), { target: { value: 'all' } })
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss loaded active (50)' }))
    await screen.findByText('No active alerts in loaded results')
    expect(dismissBodies).toEqual([{ ids: Array.from({ length: 50 }, (_, i) => 'w' + i) }])
    expect(screen.queryByText('All alerts have been dismissed.')).toBeNull()
    expect(link.textContent).toContain('ALERT')

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await screen.findByRole('heading', { name: 'Older critical' })
    expect(link.textContent).toContain('Older critical')
  })

  it('re-reads contradictory cached totals before offering a whole-history clear', async () => {
    fakeRealtime({ shared: true, startConnected: true })
    const now = new Date().toISOString()
    let statusReads = 0
    mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts?limit=50',
    ], async url => {
      if (url === '/api/sentinel/status') {
        statusReads++
        const count = statusReads === 1 ? 1 : 51
        return jsonReply({ running: true, totalAlerts: count, activeAlerts: count,
          criticalAlerts: 0, warningAlerts: count, undismissedAlerts: count, alertRevision: statusReads, alertEpoch: 'epoch-a', config: baseConfig })
      }
      return jsonReply({
        items: Array.from({ length: 50 }, (_, i) => ({
          id: 'w' + i, severity: 'warning', title: 'Warning ' + i, detectedAt: now, dismissed: false,
        })),
        total: 51, limit: 50, offset: 0,
      })
    })
    render(<Shell isSentinelRoute />)
    await screen.findByRole('heading', { name: 'Warning 0' })
    fireEvent.click(screen.getByRole('button', { name: 'Clear all alerts' }))
    expect(await screen.findByRole('heading', { name: 'Clear all 51 alerts?' })).toBeTruthy()
    expect(screen.getByText(/including 51 undismissed/)).toBeTruthy()
    expect(statusReads).toBe(2)
  })

  it('re-reads the same numeric revision/count when the gateway epoch changes', async () => {
    const socket = fakeRealtime({ shared: true, startConnected: true })
    const now = new Date().toISOString()
    let epoch = 'old-boot'
    const api = mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts?activeOnly=true&severities=critical&limit=10',
    ], async url => {
      if (url.endsWith('/status')) return jsonReply({
        running: true, totalAlerts: 1, activeAlerts: 1, criticalAlerts: 1, warningAlerts: 0,
        undismissedAlerts: 1, alertRevision: 1, alertEpoch: epoch, config: baseConfig,
      })
      return jsonReply({ items: [{ id: epoch, severity: 'critical', title: epoch, detectedAt: now }],
        total: 1, limit: 10, offset: 0, alertRevision: 1, alertEpoch: epoch })
    })
    render(<Shell isSentinelRoute={false} />)
    expect((await screen.findByRole('link', { name: /View details/ })).textContent).toContain('old-boot')
    epoch = 'new-boot'
    socket.emit('sentinel:status', { alertRevision: 1, alertEpoch: epoch })
    await waitFor(() => expect(screen.getByRole('link', { name: /View details/ }).textContent).toContain('new-boot'), { timeout: 4000 })
    expect(api.calls.filter(c => new URL(c.url).pathname === '/api/sentinel/alerts')).toHaveLength(2)
  })

  it('does not clear a changed cohort after the operator confirms an older revision', async () => {
    fakeRealtime({ shared: true, startConnected: true })
    const now = new Date().toISOString()
    const clearBodies = []
    mockApi([
      'GET /api/sentinel/status', 'GET /api/sentinel/alerts?limit=50', 'DELETE /api/sentinel/alerts',
    ], async (url, options) => {
      if (url === '/api/sentinel/status') return jsonReply({
        running: true, totalAlerts: 2, activeAlerts: 2, criticalAlerts: 0,
        warningAlerts: 2, undismissedAlerts: 2, alertRevision: 7, alertEpoch: 'epoch-a', config: baseConfig,
      })
      if (options?.method === 'DELETE') {
        clearBodies.push(JSON.parse(options.body))
        return jsonReply({ success: false, error: 'Alerts changed since confirmation. Cancel and review the current count before clearing them.' }, 409)
      }
      return jsonReply({ items: [{ id:'w1', severity:'warning', title:'First warning', detectedAt:now }, { id:'w2', severity:'warning', title:'Second warning', detectedAt:now }], total:2, limit:50, offset:0, alertRevision:7 })
    })
    render(<Shell isSentinelRoute />)
    await screen.findByRole('heading', { name: 'First warning' })
    fireEvent.click(screen.getByRole('button', { name: 'Clear all alerts' }))
    expect(await screen.findByRole('heading', { name: 'Clear all 2 alerts?' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Clear alerts' }))
    await screen.findByText(/Alerts changed since confirmation/)
    expect(clearBodies).toEqual([{ expectedTotal: 2, expectedUndismissed: 2, expectedRevision: 7, expectedEpoch: 'epoch-a' }])
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'First warning' })).toBeTruthy()
  })

  it.each([51, undefined])('refuses destructive clear when status counts are unavailable and page total is %s', async total => {
    fakeRealtime({ shared: true, startConnected: true })
    const now = new Date().toISOString()
    const api = mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts?limit=50',
      'GET /api/sentinel/alerts?limit=50&severity=critical',
    ], async url => {
      if (url === '/api/sentinel/status') return jsonReply({ running: true, config: baseConfig })
      if (url.includes('severity=critical')) return jsonReply({ items: [], total: 0, limit: 50, offset: 0 })
      return jsonReply({
        items: [{ id: 'w1', severity: 'warning', title: 'Loaded warning', detectedAt: now, dismissed: false }],
        total, limit: 50, offset: 0,
      })
    })
    render(<Shell isSentinelRoute />)
    await screen.findByRole('heading', { name: 'Loaded warning' })
    expect(screen.getByRole('button', { name: 'Dismiss loaded active (1)' })).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Alert filter'), { target: { value: 'critical' } })
    // The filtered view is complete and empty; it still says nothing about the other severities.
    await screen.findByText('No matching alerts.')
    fireEvent.click(screen.getByRole('button', { name: 'Clear all alerts' }))
    await screen.findByText('Unable to load alerts. Please try again before clearing them.')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.calls.every(c => c.method === 'GET')).toBeTruthy()
  })
})
