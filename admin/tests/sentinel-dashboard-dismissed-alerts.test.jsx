import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithToasts as render } from './renderWithToasts'
import SentinelDashboard from '../src/components/sentinel/Dashboard.jsx'
import { jsonReply, mockApi } from './fixtures/vitestApi'

const baseStatus = {
  running: true,
  config: { enabled: true, feeds: [{ name: 'Market News', url: 'https://news.example/rss', enabled: true }] },
  pollCount: 4,
  totalAlerts: 4,
  activeAlerts: 2,
}

const sampleAlerts = [
  { id: 'alert-crit', severity: 'critical', source: 'Market News', title: 'Exchange outage', publishedAt: Date.now(), dismissed: false },
  { id: 'alert-warn', severity: 'warning', source: 'Market News', title: 'Elevated volatility', publishedAt: Date.now(), dismissed: false },
  { id: 'alert-old-warn', severity: 'warning', source: 'Market News', title: 'Resolved warning', publishedAt: Date.now(), dismissed: true },
  { id: 'alert-old-info', severity: 'info', source: 'Market News', title: 'Archived notice', publishedAt: Date.now(), dismissed: true },
]

describe('Sentinel dashboard dismissed alerts separation and bulk dismissal', () => {
  let alerts
  let status
  let dismissAllRequests
  let dismissAllFailure

  beforeEach(() => {
    alerts = structuredClone(sampleAlerts)
    status = structuredClone(baseStatus)
    dismissAllRequests = []
    dismissAllFailure = null

    mockApi([
      'GET /api/sentinel/status',
      'GET /api/sentinel/alerts?limit=50',
      'GET /api/sentinel/alerts?limit=50&severity=warning',
      'POST /api/sentinel/dismiss-all',
    ], async (url, options) => {
      if (url === '/api/sentinel/status') return Response.json(status)
      if (url.startsWith('/api/sentinel/alerts')) {
        const severity = new URL(url, 'http://localhost').searchParams.get('severity')
        const items = severity ? alerts.filter(a => a.severity === severity) : alerts
        return Response.json({ items, total: items.length })
      }
      if (url === '/api/sentinel/dismiss-all' && options?.method === 'POST') {
        const body = JSON.parse(options.body)
        dismissAllRequests.push(body)
        if (dismissAllFailure) return jsonReply(dismissAllFailure.body, dismissAllFailure.status)
        const idSet = new Set(body.ids || [])
        alerts = alerts.map(a => (idSet.has(a.id) ? { ...a, dismissed: true } : a))
        status = { ...status, activeAlerts: alerts.filter(a => !a.dismissed).length }
        return Response.json({ success: true, dismissed: idSet.size })
      }
      return Response.json({ success: true })
    })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('shows only active alerts by default and hides dismissed alerts behind a collapsed toggle', async () => {
    render(<SentinelDashboard />)

    await screen.findByText('Exchange outage')
    expect(screen.getByText('Elevated volatility')).toBeTruthy()
    expect(screen.queryByText('Resolved warning')).toBeNull()
    expect(screen.queryByText('Archived notice')).toBeNull()

    const toggle = screen.getByRole('button', { name: 'Show 2 dismissed alerts' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.className).toContain('min-h-11')

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.textContent).toBe('Hide 2 dismissed alerts')
    expect(screen.getByText('Resolved warning')).toBeTruthy()
    expect(screen.getByText('Archived notice')).toBeTruthy()

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('Resolved warning')).toBeNull()
  })

  it('dismisses only the visible filtered active alerts via POST /api/sentinel/dismiss-all and refreshes status counts', async () => {
    render(<SentinelDashboard />)
    await screen.findByText('Exchange outage')

    // Filter to warning so only alert-warn is active and alert-old-warn is dismissed.
    fireEvent.change(screen.getByLabelText('Alert filter'), { target: { value: 'warning' } })
    await screen.findByText('Elevated volatility')
    expect(screen.queryByText('Exchange outage')).toBeNull()
    expect(screen.getByRole('button', { name: 'Show 1 dismissed alert' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss matching (1)' }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Show 2 dismissed alerts' })).toBeTruthy()
    })
    expect(dismissAllRequests).toEqual([{ ids: ['alert-warn'] }])
    expect(screen.queryByText('Elevated volatility')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Dismiss matching (1)' })).toBeNull()
    expect(screen.getByText('No undismissed matching alerts.')).toBeTruthy()
    expect(screen.getByText('Active (last 48 h): 1')).toBeTruthy()

    // Switching back to All still shows the untouched critical alert as active and 3 dismissed.
    fireEvent.change(screen.getByLabelText('Alert filter'), { target: { value: 'all' } })
    expect(screen.getByText('Exchange outage')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Show 3 dismissed alerts' })).toBeTruthy()

    // Dismissing the remaining active alert moves everything into dismissed without deleting history.
    fireEvent.click(screen.getByRole('button', { name: /^Dismiss all in list \(\d+\)$/ }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Show 4 dismissed alerts' })).toBeTruthy()
    })
    expect(dismissAllRequests).toEqual([{ ids: ['alert-warn'] }, { ids: ['alert-crit'] }])
    expect(screen.getByText('No undismissed alerts')).toBeTruthy()
    expect(screen.getByText('Active (last 48 h): 0')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Clear all alerts' })).toBeTruthy()
  })

  it('keeps active alerts visible and surfaces an error if dismiss-all fails', async () => {
    dismissAllFailure = { status: 503, body: { error: 'Dismiss service unavailable' } }
    render(<SentinelDashboard />)
    await screen.findByText('Exchange outage')

    fireEvent.click(screen.getByRole('button', { name: /^Dismiss all in list \(\d+\)$/ }))

    expect((await screen.findByRole('alert')).textContent).toContain('Dismiss service unavailable')
    expect(screen.getByText('Exchange outage')).toBeTruthy()
    expect(screen.getByText('Elevated volatility')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Show 2 dismissed alerts' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Dismiss all in list \(\d+\)$/ }).disabled).toBe(false)
  })
})
